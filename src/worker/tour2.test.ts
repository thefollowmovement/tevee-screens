// Corrections du tour 2 (revue et QA) : plafond des tentatives, erreurs
// imprévues, robustesse de la boucle, chemin des captures, synchro.
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccessDeniedError, createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, screens } from "@/server/db/schema";
import { requestScreenshot } from "@/server/screens/screenshot";
import type { XiboClient, XiboDisplay } from "@/server/xibo";
import { jobAccessContext, WORKER_USER_ID } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import {
  INTERNAL_ERROR_FINAL,
  INTERNAL_ERROR_RETRY,
  INTERRUPTED_TOO_OFTEN,
  runNextJob,
  type JobHandlers,
} from "./jobs/runner";
import { createWorkerLoop } from "./loop";
import { syncScreens } from "./sync";
import { clientAlertText, JOB_FAILED_ALERT } from "@/server/alerts/types";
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
// T12 : l'erreur interne est portée par l'alerte « tâche en échec » (details.internal).
const internalAlerts = async () =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT))).filter((a) => a.details.internal === true);

describe("plafond des tentatives à la reprise", () => {
  for (const status of ["pending", "running"] as const) {
    it(`job « ${status} » déjà à ${3} tentatives : échec sans exécution, résultat incertain`, async () => {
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
      const [j] = await b.handle.db
        .insert(jobs)
        .values({
          type: "publish",
          clientId: b.ids.A,
          status,
          attempts: b.deps.config.jobMaxAttempts,
          runAfter: new Date(Date.now() - 1000),
        })
        .returning();
      await runNextJob(b.deps, handlers);
      expect(calls).toBe(0);
      expect(await job(j!.id)).toMatchObject({
        status: "failed",
        resultUncertain: true,
        error: INTERRUPTED_TOO_OFTEN,
        attempts: b.deps.config.jobMaxAttempts,
      });
    });
  }

  it("un job qui fait tomber le worker à chaque fois s'exécute 3 fois au plus", async () => {
    let calls = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => "retry",
        run: async () => {
          calls++;
          // Le worker « meurt » : le job reste « running », son bail expirera.
          await new Promise(() => undefined).catch(() => undefined);
          return { status: "succeeded" };
        },
      },
    };
    const j = await data.jobs.create(b.ctx.a, { type: "publish" });
    for (let crash = 0; crash < 6; crash++) {
      b.shift(crash * (b.deps.config.jobLeaseMs + 1000));
      // On n'attend pas la fin du handler (il ne finit jamais) : simule le plantage.
      void runNextJob(b.deps, handlers);
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(calls).toBe(3);
    expect(await job(j.id)).toMatchObject({ status: "failed", error: INTERRUPTED_TOO_OFTEN });
  });
});

describe("erreurs imprévues d'un handler", () => {
  const throwers: [string, () => never][] = [
    ["Error", () => { throw new Error("boom interne"); }],
    ["TypeError", () => { throw new TypeError("x is undefined"); }],
    ["chaîne", () => { throw "chaîne levée"; }],
  ];
  for (const [nom, lever] of throwers) {
    it(`${nom} : nouvel essai, puis échec avec alerte admin ; le job suivant est exécuté`, async () => {
      let next = 0;
      const handlers: JobHandlers = {
        publish: { run: async () => lever() },
        upload_media: {
          run: async () => {
            next++;
            return { status: "succeeded" };
          },
        },
      };
      const bad = await data.jobs.create(b.ctx.a, { type: "publish" });
      await runNextJob(b.deps, handlers);
      expect(await job(bad.id)).toMatchObject({ status: "pending", attempts: 1, error: INTERNAL_ERROR_RETRY });
      await runNextJob(b.deps, handlers);
      await runNextJob(b.deps, handlers);
      const failed = await job(bad.id);
      expect(failed).toMatchObject({ status: "failed", attempts: 3, error: INTERNAL_ERROR_FINAL });

      const list = await internalAlerts();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ clientId: b.ids.A, level: "critical", resolved: false, adminOnly: false });
      expect(list[0]!.message).toContain(bad.id);
      // Le client voit l'alerte de sa tâche, avec un texte de la liste fermée (jamais le détail technique).
      const seen = (await data.alerts.list(b.ctx.a)).find((a) => a.id === list[0]!.id)!;
      expect(clientAlertText(seen)).not.toMatch(/boom|undefined|chaîne levée|Error/);
      // Ni le client ni l'admin « dans l'espace » ne reçoivent le détail technique (list et get).
      const adminInA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
      for (const ctx of [b.ctx.a, adminInA]) {
        const received = [
          (await data.alerts.list(ctx)).find((a) => a.id === list[0]!.id),
          await data.alerts.get(ctx, list[0]!.id),
        ];
        for (const row of received) {
          expect(row).toBeDefined();
          expect(row).not.toHaveProperty("message");
          expect(JSON.stringify(row)).not.toMatch(/boom|x is undefined|chaîne levée/);
        }
      }
      expect((await data.alerts.list(b.ctx.b)).some((a) => a.id === list[0]!.id)).toBe(false);

      const good = await data.jobs.create(b.ctx.a, { type: "upload_media" });
      await runNextJob(b.deps, handlers);
      expect(next).toBe(1);
      expect(await job(good.id)).toMatchObject({ status: "succeeded" });
    });
  }

  it("même job relancé puis de nouveau en échec : pas de deuxième alerte", async () => {
    const handlers: JobHandlers = { publish: { run: async () => { throw new Error("boom"); } } };
    const bad = await data.jobs.create(b.ctx.a, { type: "publish" });
    for (let i = 0; i < 3; i++) await runNextJob(b.deps, handlers);
    await data.jobs.update(b.ctx.admin, bad.id, { status: "pending", attempts: 0 });
    for (let i = 0; i < 3; i++) await runNextJob(b.deps, handlers);
    expect((await job(bad.id)).status).toBe("failed");
    expect(await internalAlerts()).toHaveLength(1);
  });

  it("aucun message ne prétend que l'équipe est prévenue sans alerte", async () => {
    const src = await readFile(path.join(__dirname, "jobs", "runner.ts"), "utf8");
    expect(src).not.toContain("est prévenue");
  });
});

describe("boucle du worker : une exception ne l'arrête pas", () => {
  it("runNextJob lève une fois : journalisé, la boucle continue puis s'arrête sur stop()", async () => {
    let throws = 1;
    let executed = 0;
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 60_000, jobPollMs: 5 } },
      JOB_HANDLERS,
      {
        sync: syncScreens,
        runJob: async (deps, handlers) => {
          if (throws-- > 0) throw new Error("base de données indisponible (simulé)");
          const ran = await runNextJob(deps, handlers);
          if (ran) executed++;
          return ran;
        },
      },
    );
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const running = loop.run();
    for (let i = 0; i < 200 && (await job(j.id)).status !== "succeeded"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    loop.stop();
    await running;
    expect(executed).toBe(1);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(b.logs.some((l) => l.level === "error" && l.message.includes("base de données indisponible"))).toBe(true);
    expect(b.logs.some((l) => l.message.includes("Arrêt propre"))).toBe(true);
  });

  it("la synchro lève (base indisponible) : journalisé, la boucle continue", async () => {
    let syncCalls = 0;
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5 } },
      JOB_HANDLERS,
      {
        sync: async () => {
          syncCalls++;
          throw new Error("panne de base (simulée)");
        },
        runJob: runNextJob,
      },
    );
    const running = loop.run();
    for (let i = 0; i < 100 && syncCalls < 3; i++) await new Promise((r) => setTimeout(r, 10));
    loop.stop();
    await running;
    expect(syncCalls).toBeGreaterThanOrEqual(3);
  });
});

describe("chemin de la capture", () => {
  it("via la garde, même l'admin ne peut que remettre le chemin à zéro", async () => {
    await expect(
      data.screens.update(b.ctx.admin, b.ids.screen1, { lastScreenshotPath: "screenshots/x.png" }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.screens.create(b.ctx.admin, { name: "X", xiboDisplayId: 99, lastScreenshotPath: "../x" }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await b.handle.db.update(screens).set({ lastScreenshotPath: "screenshots/a.png" }).where(eq(screens.id, b.ids.screen1));
    expect(await data.screens.update(b.ctx.admin, b.ids.screen1, { lastScreenshotPath: null })).toMatchObject({
      lastScreenshotPath: null,
    });
  });

  it("ancien chemin hors format : le fichier n'est pas supprimé", async () => {
    const dir = path.join(b.deps.config.storageDir, "screenshots");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "victime.png"), "garder");
    await b.handle.db
      .update(screens)
      .set({ lastScreenshotPath: "screenshots/victime.png" })
      .where(eq(screens.id, b.ids.screen1));
    await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await runNextJob(b.deps, JOB_HANDLERS);
    expect(await readFile(path.join(dir, "victime.png"), "utf8")).toBe("garder");
    expect((await screen(b.ids.screen1)).lastScreenshotPath).not.toBe("screenshots/victime.png");
  });

  it("captures successives : un seul fichier reste (pas d'orphelin)", async () => {
    for (let i = 0; i < 3; i++) {
      await requestScreenshot(b.ctx.a, b.ids.screen1, data);
      await runNextJob(b.deps, JOB_HANDLERS);
    }
    const files = await readdir(path.join(b.deps.config.storageDir, "screenshots"));
    expect(files).toEqual([path.basename((await screen(b.ids.screen1)).lastScreenshotPath!)]);
  });

  it("image de plus de 10 Mo : erreur, aucun fichier, aucune date de capture", async () => {
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    b.deps.xibo.getScreenshot = async () => ({ contentType: "image/png", data: big });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await runNextJob(b.deps, JOB_HANDLERS);
    const r = await job(j.id);
    expect(r.status).toBe("pending");
    expect(r.error).toMatch(/10 Mo/);
    const files = await readdir(path.join(b.deps.config.storageDir, "screenshots")).catch(() => []);
    expect(files).toEqual([]);
    expect((await screen(b.ids.screen1)).lastScreenshotAt).toBeNull();
  });
});

describe("contexte d'accès d'un job", () => {
  it("job d'un client : contexte « client » ; job de l'équipe : admin dans l'espace du client", () => {
    expect(jobAccessContext({ clientId: "c1", createdByRole: "client" })).toEqual({
      userId: WORKER_USER_ID,
      role: "client",
      clientId: "c1",
    });
    expect(jobAccessContext({ clientId: "c1", createdByRole: "admin" })).toMatchObject({
      role: "admin",
      actingAsClientId: "c1",
    });
    expect(jobAccessContext({ clientId: null, createdByRole: "system" })).toEqual({
      userId: WORKER_USER_ID,
      role: "admin",
      clientId: null,
    });
  });
});

describe("synchro : robustesse et rythme", () => {
  it("une erreur de lecture sur UN écran n'empêche pas la mise à jour des autres", async () => {
    b.mock.control({ type: "displayOffline", displayId: 1 });
    const real = b.xibo;
    const xibo = {
      listDisplays: async () => {
        const list = await real.listDisplays();
        return list.map((d) =>
          d.displayId === 3
            ? Object.defineProperty({ ...d }, "loggedIn", {
                get() {
                  throw new Error("valeur illisible");
                },
                enumerable: true,
              })
            : d,
        );
      },
    } as unknown as XiboClient;
    const result = await syncScreens({ ...b.deps, xibo });
    expect(result).toMatchObject({ ok: true });
    expect((await screen(b.ids.screen1)).online).toBe(false);
    expect((await screen(b.ids.screen3))).toMatchObject({ online: false, lastSeenAt: null });
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes("Écran Xibo 3"))).toBe(true);
  });

  it("horloge du CMS déréglée : journalisée une seule fois tant que ça dure", async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const list = (): XiboDisplay[] => [
      { displayId: 1, display: "É1", displayGroupId: 1, loggedIn: 1, lastAccessed: future, mediaInventoryStatus: 1 },
    ];
    const xibo = { listDisplays: async () => list() } as unknown as XiboClient;
    for (let i = 0; i < 3; i++) await syncScreens({ ...b.deps, xibo });
    expect(b.logs.filter((l) => l.message.includes("Horloge du CMS")).length).toBe(1);
    expect((await screen(b.ids.screen1)).online).toBe(false);
  });

  it("une synchro manuelle n'accélère pas « introuvable » : une lecture comptée par intervalle", async () => {
    b.deps.config.syncIntervalMs = 60_000;
    b.mock.state.displays.delete(3);
    for (let i = 0; i < 5; i++) await syncScreens(b.deps);
    expect(await screen(b.ids.screen3)).toMatchObject({ xiboMissingReads: 1, xiboMissingAt: null });
    b.shift(60_000);
    await syncScreens(b.deps);
    b.shift(120_000);
    await syncScreens(b.deps);
    const s = await screen(b.ids.screen3);
    expect(s.xiboMissingReads).toBe(3);
    expect(s.xiboMissingAt).toBeInstanceOf(Date);
  });
});
