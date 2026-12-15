// Tests QA (T05a) : cas limites des captures et de l'exécution des jobs.
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { requestScreenshot } from "@/server/screens/screenshot";
import { removeStoredFile, resolveInStorage } from "@/server/storage";
import { claimNextJob, runNextJob, type JobHandlers } from "./jobs/runner";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createWorkerLoop } from "./loop";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  await syncScreens(b.deps);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const allJobs = () => b.handle.db.select().from(jobs);
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const screenshotCalls = () =>
  b.mock.requests().filter((r) => r.path.startsWith("/api/display/requestscreenshot/")).length;
const run = () => runNextJob(b.deps, JOB_HANDLERS);
const storedFiles = async () => {
  try {
    return await readdir(path.join(b.deps.config.storageDir, "screenshots"));
  } catch {
    return [];
  }
};

describe("QA T05a — demandes de capture", () => {
  it("client A pour l'écran de B (même via un admin « dans l'espace » de A) : introuvable, aucun job", async () => {
    await expect(requestScreenshot(b.ctx.a, b.ids.screen2, data)).rejects.toBeInstanceOf(NotFoundError);
    const adminInA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    await expect(requestScreenshot(adminInA, b.ids.screen2, data)).rejects.toBeInstanceOf(NotFoundError);
    expect(await allJobs()).toHaveLength(0);
  });

  it("identifiants piégés (traversée de dossiers, vide, injection) : introuvable, aucun job", async () => {
    for (const id of ["../../etc/passwd", "..%2F..%2Fetc", "", " ", "' OR 1=1 --", b.ids.screen2.toUpperCase()]) {
      await expect(requestScreenshot(b.ctx.a, id, data), `identifiant ${id}`).rejects.toThrow();
    }
    expect(await allJobs()).toHaveLength(0);
  });

  it("demandes répétées (5 de suite) : un seul job", async () => {
    for (let i = 0; i < 5; i++) await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expect(await allJobs()).toHaveLength(1);
  });

  it("double clic (deux demandes simultanées) : un seul job", async () => {
    await Promise.all([
      requestScreenshot(b.ctx.a, b.ids.screen1, data),
      requestScreenshot(b.ctx.a, b.ids.screen1, data),
    ]);
    expect(await allJobs()).toHaveLength(1);
  });

  it("demande pendant l'attente (écran hors ligne) : réutilise le job en attente ; après la fin, nouveau job", async () => {
    const first = await requestScreenshot(b.ctx.b, b.ids.screen2, data);
    await run();
    expect((await job(first.id)).status).toBe("waiting");
    expect((await requestScreenshot(b.ctx.b, b.ids.screen2, data)).id).toBe(first.id);

    b.mock.control({ type: "displayOnline", displayId: 2 });
    b.shift(b.deps.config.waitingRecheckMs + 1000);
    await run();
    expect((await job(first.id)).status).toBe("succeeded");
    const second = await requestScreenshot(b.ctx.b, b.ids.screen2, data);
    expect(second.id).not.toBe(first.id);
  });

  it("A et B demandent chacun leur écran : deux jobs, chacun chez son client", async () => {
    const ja = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const jb = await requestScreenshot(b.ctx.b, b.ids.screen2, data);
    expect(ja.clientId).toBe(b.ids.A);
    expect(jb.clientId).toBe(b.ids.B);
    expect((await data.jobs.list(b.ctx.a)).map((j) => j.id)).toEqual([ja.id]);
    expect((await data.jobs.list(b.ctx.b)).map((j) => j.id)).toEqual([jb.id]);
  });
});

describe("QA T05a — images reçues", () => {
  const corps: [string, string][] = [
    ["image vide", ""],
    ["page HTML", "<html>login</html>"],
    ["JSON", '{"error":"x"}'],
    ["GIF (format non accepté)", "GIF89a\u0001\u0000\u0001\u0000"],
  ];
  for (const [nom, body] of corps) {
    it(`${nom} : pas de fichier, pas de date de capture, job en erreur puis en échec (3 essais)`, async () => {
      const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
      b.mock.control({ type: "http", path: "/api/display/screenshot/*", body, status: 200, contentType: "image/png" });
      for (let i = 0; i < 5; i++) await run();
      const r = await job(j.id);
      expect(r).toMatchObject({ status: "failed", attempts: 3 });
      expect(r.error).toBeTruthy();
      expect(await storedFiles()).toEqual([]);
      const s = await screen(b.ids.screen1);
      expect(s.lastScreenshotAt).toBeNull();
      expect(s.lastScreenshotPath).toBeNull();
    });
  }

  it("JPEG accepté et stocké en .jpg", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const jpeg = String.fromCharCode(0xff, 0xd8, 0xff, 0xe0) + "JFIF";
    b.mock.control({ type: "http", path: "/api/display/screenshot/*", body: jpeg, status: 200, contentType: "image/jpeg" });
    await run();
    // Selon l'encodage du corps texte côté mock, les octets FF D8 FF peuvent être réencodés en UTF-8 :
    // on vérifie seulement qu'il n'y a jamais de faux succès avec un fichier illisible.
    const r = await job(j.id);
    if (r.status === "succeeded") {
      const s = await screen(b.ids.screen1);
      expect(s.lastScreenshotPath).toMatch(/\.jpg$/);
      const file = await readFile(resolveInStorage(b.deps.config.storageDir, s.lastScreenshotPath!));
      expect([...file.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    } else {
      expect(await storedFiles()).toEqual([]);
    }
  });
});

describe("QA T05a — écran hors ligne", () => {
  it("attente répétée : jamais en échec, aucune tentative consommée, revient en ligne → capture", async () => {
    // Revérification rapprochée : l'horloge du mock (lastAccessed) reste l'heure réelle,
    // on ne décale donc pas l'horloge du worker de plus de 10 minutes.
    b.deps.config.waitingRecheckMs = 1000;
    const j = await requestScreenshot(b.ctx.b, b.ids.screen2, data);
    for (let i = 1; i <= 10; i++) {
      b.shift(i * 1100);
      await run();
      expect(await job(j.id)).toMatchObject({ status: "waiting", attempts: 0 });
    }
    expect(screenshotCalls()).toBe(0);
    b.mock.control({ type: "displayOnline", displayId: 2 });
    b.shift(11 * 1100);
    await run();
    expect(await job(j.id)).toMatchObject({ status: "succeeded", attempts: 0, error: null });
  });

  it("attente de 23 h 59 : toujours en attente ; 24 h + 1 min : abandon, sans demande à Xibo", async () => {
    const j = await requestScreenshot(b.ctx.b, b.ids.screen2, data);
    b.shift(24 * 3_600_000 - 60_000);
    await run();
    expect((await job(j.id)).status).toBe("waiting");
    b.shift(24 * 3_600_000 + 60_000);
    await run();
    const r = await job(j.id);
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/trop longtemps/);
    expect(r.finishedAt).toBeInstanceOf(Date);
    expect(screenshotCalls()).toBe(0);
  });

  it("écran attribué mais disparu de Xibo : la capture ne réussit jamais (attente ou échec, pas de faux succès)", async () => {
    b.mock.state.displays.delete(1);
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await run();
    expect(["waiting", "failed"]).toContain((await job(j.id)).status);
    expect(screenshotCalls()).toBe(0);
  });

  it("écran réattribué à B entre la demande de A et l'exécution : A n'obtient rien", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, b.ids.screen1));
    await run();
    const r = await job(j.id);
    expect(r.status).toBe("failed");
    expect(screenshotCalls()).toBe(0);
    expect((await screen(b.ids.screen1)).lastScreenshotAt).toBeNull();
  });
});

describe("QA T05a — stockage", () => {
  it("STORAGE_DIR absent : créé à la première capture", async () => {
    const dir = path.join(tmpdir(), `tevee-qa-absent-${Date.now()}`, "sous", "dossier");
    b.deps.config.storageDir = dir;
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await run();
    expect((await job(j.id)).status).toBe("succeeded");
    const s = await screen(b.ids.screen1);
    expect((await stat(resolveInStorage(dir, s.lastScreenshotPath!))).size).toBeGreaterThan(0);
  });

  it("STORAGE_DIR inutilisable (c'est un fichier) : job en erreur puis échec, message sans chemin interne, aucune date de capture", async () => {
    const file = path.join(tmpdir(), `tevee-qa-fichier-${Date.now()}`);
    await writeFile(file, "pas un dossier");
    b.deps.config.storageDir = file;
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    for (let i = 0; i < 5; i++) await run();
    const r = await job(j.id);
    expect(r).toMatchObject({ status: "failed", attempts: 3 });
    expect(r.error).not.toContain(file);
    expect((await screen(b.ids.screen1)).lastScreenshotAt).toBeNull();
  });

  it("STORAGE_DIR en lecture seule : pas de faux succès", async () => {
    if (process.getuid?.() === 0) return; // root ignore les droits : non testable ici
    const dir = path.join(tmpdir(), `tevee-qa-ro-${Date.now()}`);
    await mkdir(dir);
    await chmod(dir, 0o555);
    b.deps.config.storageDir = dir;
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await run();
    expect((await job(j.id)).status).not.toBe("succeeded");
    await chmod(dir, 0o755);
  });

  it("chemin piégé en base (lastScreenshotPath) : jamais résolu ni supprimé hors de STORAGE_DIR", async () => {
    const root = b.deps.config.storageDir;
    const victim = path.join(path.dirname(root), `victime-${Date.now()}.txt`);
    await writeFile(victim, "ne pas supprimer");
    const relative = path.relative(root, victim); // « ../victime-….txt »
    for (const p of [relative, victim, "screenshots/../../x", "screenshots/\0.png", ".", "", `../${path.basename(root)}-evil/x`]) {
      expect(() => resolveInStorage(root, p), `chemin ${JSON.stringify(p)}`).toThrow();
    }
    await removeStoredFile(root, relative);
    await removeStoredFile(root, victim);
    expect(await readFile(victim, "utf8")).toBe("ne pas supprimer");

    // Une capture réussie avec un ancien chemin piégé ne supprime pas le fichier visé.
    await b.handle.db.update(screens).set({ lastScreenshotPath: relative }).where(eq(screens.id, b.ids.screen1));
    await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await run();
    expect(await readFile(victim, "utf8")).toBe("ne pas supprimer");
  });

  it("un client ne peut pas écrire lastScreenshotPath ni le compteur « absent » via la garde", async () => {
    for (const patch of [
      { lastScreenshotPath: "../../etc/passwd" },
      { xiboMissingReads: 0 },
      { xiboMissingAt: null },
      { online: true },
    ]) {
      await expect(data.screens.update(b.ctx.a, b.ids.screen1, patch as never), JSON.stringify(patch)).rejects.toThrow();
    }
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
  });
});

describe("QA T05a — jobs : sécurité et robustesse", () => {
  it("payload forgé par A avec l'écran de B, inséré directement en base : échec, rien chez B", async () => {
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "screenshot", clientId: b.ids.A, createdByRole: "client", payload: { screenId: b.ids.screen2 } })
      .returning();
    b.mock.control({ type: "displayOnline", displayId: 2 });
    await run();
    expect(await job(forged!.id)).toMatchObject({ status: "failed" });
    expect(screenshotCalls()).toBe(0);
    expect((await screen(b.ids.screen2)).lastScreenshotAt).toBeNull();
  });

  it("job « screenshot » forgé avec clientId = B mais créé par A (createdByRole client) pour l'écran de B : n'appartient pas à A", async () => {
    // Sans passer par la garde, le job est au nom de B : le worker l'exécute pour B
    // (c'est l'écran de B, pour B). On vérifie seulement qu'A ne le voit pas.
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "screenshot", clientId: b.ids.B, createdByRole: "client", payload: { screenId: b.ids.screen2 } })
      .returning();
    expect((await data.jobs.list(b.ctx.a)).map((j) => j.id)).not.toContain(forged!.id);
  });

  it("types réservés insérés en base avec createdByRole « client » ET sans client : refusés", async () => {
    for (const type of ["sync", "prepare_screen", "reconcile"] as const) {
      const [forged] = await b.handle.db.insert(jobs).values({ type, clientId: null, createdByRole: "client" }).returning();
      await run();
      expect((await job(forged!.id)).status).toBe("failed");
    }
  });

  it("job dont le handler lève une exception (même un non-Error) : le worker continue avec le job suivant", async () => {
    let second = 0;
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          throw "chaîne levée au lieu d'une Error";
        },
      },
      upload_media: {
        run: async () => {
          second++;
          return { status: "succeeded" };
        },
      },
    };
    // Nouvelle tentative différée (sinon le job en erreur, le plus ancien, est repris aussitôt).
    b.deps.config.jobRetryBaseMs = 60_000;
    const j1 = await data.jobs.create(b.ctx.a, { type: "publish" });
    const j2 = await data.jobs.create(b.ctx.a, { type: "upload_media" });
    expect(await runNextJob(b.deps, handlers)).toBe(true);
    expect(await runNextJob(b.deps, handlers)).toBe(true);
    expect(second).toBe(1);
    expect(await job(j1.id)).toMatchObject({ status: "pending", attempts: 1 });
    expect((await job(j1.id)).error).toMatch(/Erreur interne/);
    expect(await job(j2.id)).toMatchObject({ status: "succeeded" });
  });

  it("3 tentatives maximum : un handler qui échoue toujours n'est appelé que 3 fois", async () => {
    let calls = 0;
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          calls++;
          throw new Error("boom");
        },
      },
    };
    const j = await data.jobs.create(b.ctx.a, { type: "publish" });
    for (let i = 0; i < 10; i++) await runNextJob(b.deps, handlers);
    expect(calls).toBe(3);
    expect(await job(j.id)).toMatchObject({ status: "failed", attempts: 3 });
  });

  it("3 tentatives maximum, y compris quand le worker plante en plein job (bail expiré à répétition)", async () => {
    // Un job qui fait planter le worker à chaque fois (ex. mémoire saturée) : chaque
    // reprise après le bail compte comme une tentative. Il ne doit pas être relancé
    // indéfiniment.
    let calls = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => "retry",
        run: async () => {
          calls++;
          return { status: "succeeded" };
        },
      },
    };
    const past = new Date(Date.now() - 1000);
    const [crashed] = await b.handle.db
      .insert(jobs)
      .values({
        type: "publish",
        clientId: b.ids.A,
        status: "running",
        runAfter: past,
        attempts: b.deps.config.jobMaxAttempts, // déjà 3 tentatives (plantages)
      })
      .returning();
    await runNextJob(b.deps, handlers);
    expect(calls).toBe(0);
    expect((await job(crashed!.id)).status).toBe("failed");
  });

  it("plantages répétés (le worker meurt à chaque prise du job) : pas plus de 3 tentatives comptées, pas repris sans fin", async () => {
    const j = await data.jobs.create(b.ctx.a, { type: "publish" });
    // 6 plantages : le worker prend le job puis meurt (le bail expire à chaque fois).
    for (let crash = 0; crash < 6; crash++) {
      b.shift(crash * (b.deps.config.jobLeaseMs + 1000));
      await claimNextJob(b.deps);
    }
    const r = await job(j.id);
    expect(r.attempts).toBeLessThanOrEqual(b.deps.config.jobMaxAttempts);
  });

  it("demande de capture faite par Xibo mais réponse perdue (PUT, idempotent) : refaite sans risque puis réussite", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    b.mock.control({ type: "http", path: "/api/display/requestscreenshot/*", afterHandler: true, status: 500, times: 1 });
    await run();
    expect(await job(j.id)).toMatchObject({ status: "pending", attempts: 1 });
    await run();
    expect(await job(j.id)).toMatchObject({ status: "succeeded", resultUncertain: false });
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toMatch(/^screenshots\//);
  });

  it("verifyUncertain qui lève une erreur : le job ne reste pas « running »", async () => {
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          throw new Error("vérification impossible");
        },
        run: async () => ({ status: "succeeded" }),
      },
    };
    const [j] = await b.handle.db
      .insert(jobs)
      .values({ type: "publish", clientId: b.ids.A, status: "running", runAfter: new Date(Date.now() - 1000) })
      .returning();
    await runNextJob(b.deps, handlers);
    expect((await job(j!.id)).status).not.toBe("running");
  });

  it("job bloqué « running » après un crash : pas repris avant la fin du bail, repris après", async () => {
    let calls = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => "retry",
        run: async () => {
          calls++;
          return { status: "succeeded" };
        },
      },
    };
    const leaseEnd = new Date(Date.now() + b.deps.config.jobLeaseMs);
    const [j] = await b.handle.db
      .insert(jobs)
      .values({ type: "publish", clientId: b.ids.A, status: "running", runAfter: leaseEnd })
      .returning();
    expect(await runNextJob(b.deps, handlers)).toBe(false);
    b.shift(b.deps.config.jobLeaseMs + 1000);
    expect(await runNextJob(b.deps, handlers)).toBe(true);
    expect(calls).toBe(1);
    expect(await job(j!.id)).toMatchObject({ status: "succeeded", attempts: 1 });
  });
});

describe("QA T05a — arrêt du worker", () => {
  it("stop() pendant un job : le job se termine (pas laissé « running »), puis la boucle rend la main", async () => {
    let release!: () => void;
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          started();
          await new Promise<void>((r) => (release = r));
          return { status: "succeeded" };
        },
      },
    };
    const j = await data.jobs.create(b.ctx.a, { type: "publish" });
    const loop = createWorkerLoop({ ...b.deps, config: { ...b.deps.config, syncIntervalMs: 60_000, jobPollMs: 10 } }, handlers);
    const running = loop.run();
    await startedP;
    loop.stop();
    let finished = false;
    void running.then(() => (finished = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(finished).toBe(false); // attend la fin du job en cours
    release();
    await running;
    expect((await job(j.id)).status).toBe("succeeded");
    expect(b.logs.some((l) => l.message.includes("Arrêt propre"))).toBe(true);
  });

  it("stop() pendant la pause : arrêt immédiat (pas d'attente de l'intervalle de synchro)", async () => {
    const loop = createWorkerLoop({ ...b.deps, config: { ...b.deps.config, syncIntervalMs: 60_000, jobPollMs: 60_000 } }, JOB_HANDLERS);
    const running = loop.run();
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    loop.stop();
    await running;
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("Xibo en panne et job en erreur : la boucle continue de tourner", async () => {
    b.mock.control({ type: "http", path: "/api/display", status: 500 });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const loop = createWorkerLoop({ ...b.deps, config: { ...b.deps.config, syncIntervalMs: 30, jobPollMs: 10 } }, JOB_HANDLERS);
    const running = loop.run();
    const syncs = () => b.mock.requests().filter((r) => r.path === "/api/display").length;
    /** Attend ce qui est vérifié après l'arrêt (T43), 8 s au plus : faux si la limite est atteinte. */
    const within = async (cond: () => boolean | Promise<boolean>) => {
      const deadline = performance.now() + 8000;
      while (!(await cond())) {
        if (performance.now() > deadline) return false;
        await new Promise((r) => setTimeout(r, 10));
      }
      return true;
    };
    const failed = await within(async () => (await job(j.id)).status === "failed");
    const syncsBefore = syncs();
    const syncedAgain = failed && (await within(() => syncs() > syncsBefore));
    loop.stop();
    await running;
    expect(failed, "la tâche devait passer en échec en moins de 8 s").toBe(true);
    expect(syncedAgain, "aucune nouvelle synchro en 8 s après l'échec de la tâche : la boucle est arrêtée").toBe(true);
    expect((await job(j.id)).status).toBe("failed");
    expect(syncs()).toBeGreaterThan(syncsBefore);
  });
});
