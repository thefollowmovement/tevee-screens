// Exécution des jobs : captures d'écran, isolation, types réservés, verrouillage, nouvelles tentatives.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccessDeniedError, createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { requestScreenshot } from "@/server/screens/screenshot";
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
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const screenshotCalls = () =>
  b.mock.requests().filter((r) => r.path.startsWith("/api/display/requestscreenshot/")).length;
const run = () => runNextJob(b.deps, JOB_HANDLERS);

describe("demande de capture (via la garde)", () => {
  it("un client demande une capture de son écran : job « screenshot » créé, sans doublon", async () => {
    const created = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expect(created).toMatchObject({
      type: "screenshot",
      clientId: b.ids.A,
      status: "pending",
      createdByRole: "client",
      payload: { screenId: b.ids.screen1 },
    });
    expect((await requestScreenshot(b.ctx.a, b.ids.screen1, data)).id).toBe(created.id);
  });

  it("pour l'écran d'un autre client : introuvable, aucun job créé", async () => {
    await expect(requestScreenshot(b.ctx.a, b.ids.screen2, data)).rejects.toBeInstanceOf(NotFoundError);
    await expect(requestScreenshot(b.ctx.a, "id-inexistant", data)).rejects.toBeInstanceOf(NotFoundError);
    expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
  });

  it("un client ne peut ni créer un type réservé ni choisir l'auteur du job", async () => {
    for (const type of ["sync", "prepare_screen", "reconcile"] as const) {
      await expect(data.jobs.create(b.ctx.a, { type })).rejects.toBeInstanceOf(AccessDeniedError);
    }
    await expect(
      data.jobs.create(b.ctx.a, { type: "screenshot", createdByRole: "admin" } as never),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
    expect(await data.jobs.create(b.ctx.admin, { type: "sync" })).toMatchObject({ createdByRole: "admin" });
  });
});

describe("exécution d'une capture", () => {
  it("image stockée sur disque sous un chemin généré, last_screenshot_at mis à jour", async () => {
    const before = new Date();
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expect(await run()).toBe(true);

    const done = await job(j.id);
    expect(done).toMatchObject({ status: "succeeded", error: null, attempts: 0 });
    expect(done.steps.map((s) => s.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect(done.finishedAt).toBeInstanceOf(Date);
    const s = await screen(b.ids.screen1);
    expect(s.lastScreenshotAt!.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect(s.lastScreenshotPath).toMatch(/^screenshots\/[0-9a-f-]{36}\.png$/);
    const file = await readFile(path.join(b.deps.config.storageDir, s.lastScreenshotPath!));
    expect([...file.subarray(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
    expect(screenshotCalls()).toBe(1);

    // Une nouvelle capture remplace l'ancienne (l'ancien fichier est supprimé).
    await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await run();
    const s2 = await screen(b.ids.screen1);
    expect(s2.lastScreenshotPath).not.toBe(s.lastScreenshotPath);
    await expect(stat(path.join(b.deps.config.storageDir, s.lastScreenshotPath!))).rejects.toThrow();
  });

  it("écran hors ligne : job « en attente » avec un message clair, pas en échec ; repris au retour", async () => {
    const j = await requestScreenshot(b.ctx.b, b.ids.screen2, data);
    await run();
    let w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.error).toMatch(/hors ligne/);
    expect(w.runAfter!.getTime()).toBeGreaterThan(Date.now());
    expect(screenshotCalls()).toBe(0);
    // Pas repris avant le délai.
    expect(await run()).toBe(false);

    b.mock.control({ type: "displayOnline", displayId: 2 });
    b.shift(b.deps.config.waitingRecheckMs + 1000);
    expect(await run()).toBe(true);
    w = await job(j.id);
    expect(w).toMatchObject({ status: "succeeded", error: null });
    expect((await screen(b.ids.screen2)).lastScreenshotAt).toBeInstanceOf(Date);
  });

  it("écran resté hors ligne trop longtemps : demande abandonnée avec un message", async () => {
    const j = await requestScreenshot(b.ctx.b, b.ids.screen2, data);
    b.shift(b.deps.config.screenshotGiveUpAfterMs + 1000);
    await run();
    expect(await job(j.id)).toMatchObject({ status: "failed" });
    expect((await job(j.id)).error).toMatch(/trop longtemps/);
  });

  it("panne passagère de Xibo : nouvelle tentative, puis réussite", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    b.mock.control({ type: "http", path: "/api/display/requestscreenshot/*", status: 500, times: 1 });
    await run();
    let r = await job(j.id);
    expect(r).toMatchObject({ status: "pending", attempts: 1 });
    expect(r.error).toMatch(/Xibo/);
    await run();
    r = await job(j.id);
    expect(r).toMatchObject({ status: "succeeded", attempts: 1, error: null });
  });

  it("panne durable : échec après le nombre maximal de tentatives", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    b.mock.control({ type: "http", path: "/api/display/requestscreenshot/*", status: 500 });
    for (let i = 0; i < 5; i++) await run();
    const r = await job(j.id);
    expect(r).toMatchObject({ status: "failed", attempts: 3 });
    expect(r.steps.find((s) => s.key === "request")!.status).toBe("failed");
  });

  it("l'écran n'envoie pas sa capture à temps : erreur passagère, pas de faux succès", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    b.deps.config.screenshotWaitMs = 50;
    // L'écran se déconnecte juste après la demande : l'image n'arrive jamais.
    const original = b.deps.xibo.requestScreenshot.bind(b.deps.xibo);
    b.deps.xibo.requestScreenshot = async (id) => {
      const display = await original(id);
      b.mock.state.displays.get(1)!.loggedIn = 0;
      return display;
    };
    await run();
    const r = await job(j.id);
    expect(r).toMatchObject({ status: "pending", attempts: 1 });
    expect(r.error).toMatch(/à temps/);
    expect((await screen(b.ids.screen1)).lastScreenshotAt).toBeNull();
  });
});

describe("sécurité des jobs (payload non fiable)", () => {
  it("job créé par un client avec l'écran d'un autre client : non exécuté, en échec avec une raison", async () => {
    const forged = await data.jobs.create(b.ctx.a, { type: "screenshot", payload: { screenId: b.ids.screen2 } });
    await run();
    const r = await job(forged.id);
    expect(r.status).toBe("failed");
    expect(r.error).toBe("Écran introuvable.");
    expect(screenshotCalls()).toBe(0);
    expect((await screen(b.ids.screen2)).lastScreenshotAt).toBeNull();
  });

  it("payload invalide (identifiant absent ou d'un autre type) : en échec", async () => {
    const j1 = await data.jobs.create(b.ctx.a, { type: "screenshot", payload: {} });
    const j2 = await data.jobs.create(b.ctx.a, { type: "screenshot", payload: { screenId: { $ne: null } } });
    await run();
    await run();
    expect((await job(j1.id)).status).toBe("failed");
    expect((await job(j2.id)).status).toBe("failed");
    expect(screenshotCalls()).toBe(0);
  });

  for (const type of ["sync", "prepare_screen", "reconcile"] as const) {
    it(`type réservé « ${type} » créé par un client (inséré en contournant la garde) : non exécuté`, async () => {
      const [forged] = await b.handle.db
        .insert(jobs)
        .values({ type, clientId: b.ids.A, createdByRole: "client" })
        .returning();
      const displayCalls = b.mock.requests().length;
      await run();
      const r = await job(forged!.id);
      expect(r.status).toBe("failed");
      expect(r.error).toMatch(/réservée à l'équipe Tevee/);
      expect(b.mock.requests().length).toBe(displayCalls);
      expect(b.logs.some((l) => l.level === "warn" && l.message.includes(forged!.id))).toBe(true);
    });
  }

  it("un job sans client attribué à un « client » (incohérent) n'est pas exécuté", async () => {
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "screenshot", clientId: null, createdByRole: "client", payload: { screenId: b.ids.screen2 } })
      .returning();
    await run();
    expect(await job(forged!.id)).toMatchObject({ status: "failed" });
    expect(screenshotCalls()).toBe(0);
  });

  it("un « sync » créé par l'équipe Tevee est exécuté", async () => {
    const j = await data.jobs.create(b.ctx.admin, { type: "sync" });
    await run();
    expect(await job(j.id)).toMatchObject({ status: "succeeded" });
  });

  // Depuis T13b (« reconcile »), tous les types ont un handler : on retire celui
  // de « reconcile » de la liste passée au worker pour simuler un type sans handler.
  it("type pas encore pris en charge : en échec avec une raison", async () => {
    const j = await data.jobs.create(b.ctx.admin, { type: "reconcile", payload: {} });
    const { reconcile: _ignored, ...withoutReconcile } = JOB_HANDLERS;
    void _ignored;
    await runNextJob(b.deps, withoutReconcile);
    expect((await job(j.id)).error).toMatch(/pas encore pris en charge/);
  });
});

describe("verrouillage et reprise", () => {
  it("deux workers en parallèle ne prennent pas le même job", async () => {
    for (let i = 0; i < 4; i++) await data.jobs.create(b.ctx.admin, { type: "sync" });
    const claimed = await Promise.all(Array.from({ length: 8 }, () => claimNextJob(b.deps)));
    const ids = claimed.filter((j) => j !== null).map((j) => j!.id);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
    expect(await claimNextJob(b.deps)).toBeNull();
  });

  it("deux boucles d'exécution concurrentes exécutent chaque job une seule fois", async () => {
    const created = await Promise.all([
      requestScreenshot(b.ctx.a, b.ids.screen1, data),
      requestScreenshot(b.ctx.a, b.ids.screen3, data),
    ]);
    const workerA = async () => {
      while (await runNextJob(b.deps, JOB_HANDLERS));
    };
    await Promise.all([workerA(), workerA()]);
    expect(screenshotCalls()).toBe(2);
    for (const j of created) expect((await job(j.id)).status).toBe("succeeded");
  });

  it("un job en cours (bail valide) n'est pas repris ; bail expiré : repris comme résultat incertain", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const claimed = await claimNextJob(b.deps);
    expect(claimed!.id).toBe(j.id);
    expect(await claimNextJob(b.deps)).toBeNull();

    b.shift(b.deps.config.jobLeaseMs + 1000);
    const again = await claimNextJob(b.deps);
    expect(again).toMatchObject({ id: j.id, resultUncertain: true, attempts: 1 });
  });

  it("résultat incertain : rejoué si le handler sait vérifier, sinon échec explicite", async () => {
    const past = new Date(Date.now() - 1000);
    const [shot] = await b.handle.db
      .insert(jobs)
      .values({ type: "screenshot", clientId: b.ids.A, payload: { screenId: b.ids.screen1 }, status: "running", runAfter: past })
      .returning();
    await run();
    expect(await job(shot!.id)).toMatchObject({ status: "succeeded", resultUncertain: false });

    let verifyCalls = 0;
    const handlers: JobHandlers = {
      publish: { run: async () => ({ status: "succeeded" }) },
      upload_media: {
        run: async () => ({ status: "succeeded" }),
        verifyUncertain: async () => {
          verifyCalls++;
          return "done";
        },
      },
    };
    const [publish] = await b.handle.db
      .insert(jobs)
      .values({ type: "publish", clientId: b.ids.A, status: "running", runAfter: past })
      .returning();
    await runNextJob(b.deps, handlers);
    const p = await job(publish!.id);
    expect(p).toMatchObject({ status: "failed", resultUncertain: true });
    expect(p.error).toMatch(/vérifier dans Xibo/);

    const [upload] = await b.handle.db
      .insert(jobs)
      .values({ type: "upload_media", clientId: b.ids.A, status: "running", runAfter: past })
      .returning();
    await runNextJob(b.deps, handlers);
    expect(verifyCalls).toBe(1);
    expect(await job(upload!.id)).toMatchObject({ status: "succeeded" });
  });

  it("erreur Xibo « résultat incertain » : le job n'est pas rejoué sans vérification", async () => {
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          // POST /displaygroup exécuté par Xibo mais réponse perdue (500 après l'action).
          b.mock.control({ type: "http", path: "/api/displaygroup", afterHandler: true, status: 500, times: 1 });
          await b.deps.xibo.createDisplayGroup({ displayGroup: "Test incertain" });
          return { status: "succeeded" };
        },
      },
    };
    const j = await data.jobs.create(b.ctx.a, { type: "publish" });
    await runNextJob(b.deps, handlers);
    let r = await job(j.id);
    expect(r).toMatchObject({ status: "pending", resultUncertain: true, attempts: 1 });
    await runNextJob(b.deps, handlers);
    r = await job(j.id);
    expect(r).toMatchObject({ status: "failed", resultUncertain: true });
    const groups = [...b.mock.state.displayGroups.values()].filter((g) => g.displayGroup === "Test incertain");
    expect(groups).toHaveLength(1);
  });
});

describe("boucle du worker", () => {
  it("synchronise, exécute les jobs et s'arrête proprement sur stop()", async () => {
    b.mock.control({ type: "displayOffline", displayId: 3 });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const loop = createWorkerLoop({ ...b.deps, config: { ...b.deps.config, syncIntervalMs: 50, jobPollMs: 10 } }, JOB_HANDLERS);
    const running = loop.run();
    for (let i = 0; i < 200 && (await job(j.id)).status !== "succeeded"; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    loop.stop();
    await running;
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await screen(b.ids.screen3)).online).toBe(false);
    expect(b.logs.some((l) => l.message.includes("Arrêt propre"))).toBe(true);
  });
});
