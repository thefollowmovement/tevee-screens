// T10a2 — QA : cas limites de la boucle du worker après la correction « au
// moins une tâche par tour » (src/worker/loop.ts).
// - Étapes factices (synchro, tâches) : synchro toujours plus longue que
//   l'intervalle, synchro/entretien/fin des express qui lèvent, arrêt pendant
//   la synchro ou pendant une tâche, absence de tâche (pas de boucle serrée).
// - Parcours réel contre le Xibo simulé avec DEUX boucles en parallèle et une
//   synchro lente : préparation d'écran, publication, diffusion express puis
//   sa fin automatique ; aucune tâche exécutée deux fois, aucune alerte.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_PRIORITY } from "@/server/express/rules";
import { createExpressBroadcast } from "@/server/express/service";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { maintainScreenshotJobs } from "./alerts";
import { scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob, type JobHandler, type JobHandlers } from "./jobs/runner";
import { createWorkerLoop, type WorkerSteps } from "./loop";
import { createAlertNotifier, type AlertMail, type AlertMailer } from "./notify";
import { syncScreens, type SyncResult } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 3000, publishPollMs: 20 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const MIN = 60_000;
const SYNC_OK: SyncResult = { ok: true, updated: 0, created: 0, newlyMissing: 0 };

/** Barrière qu'on ouvre à la main (pour arrêter la boucle au milieu d'une étape). */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { opened, open };
}

async function waitFor(cond: () => boolean | Promise<boolean>, maxMs = 5000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await sleep(5);
  }
  return false;
}

/**
 * Attend `cond` (T43 : ce que le test vérifie ensuite ; 5 s au plus, sinon
 * `ok` est faux), sans arrêter d'observer avant `minMs`. `elapsedMs` : temps
 * réellement écoulé, pour calculer un maximum.
 */
async function observe(cond: () => boolean, minMs: number) {
  const start = performance.now();
  const ok = await waitFor(cond);
  await sleep(Math.max(0, minMs - (performance.now() - start)));
  return { ok, elapsedMs: performance.now() - start };
}

/** Résultat de `run()` avec une limite : la boucle doit rendre la main. */
async function finishes(running: Promise<void>, maxMs = 2000) {
  return Promise.race([running.then(() => true), sleep(maxMs).then(() => false)]);
}

const loopWith = (steps: WorkerSteps, syncIntervalMs: number, jobPollMs: number) =>
  createWorkerLoop({ ...b.deps, config: { ...b.deps.config, syncIntervalMs, jobPollMs } }, {}, steps);

/** File de tâches factice : `runJob` en consomme une à chaque appel. */
function fakeQueue(count: number) {
  const q = { left: count, done: 0, calls: 0 };
  const runJob: WorkerSteps["runJob"] = async () => {
    q.calls++;
    if (q.left <= 0) return false;
    q.left--;
    q.done++;
    return true;
  };
  return { q, runJob };
}

describe("synchro toujours plus longue que l'intervalle (étapes factices)", () => {
  it("toutes les tâches en attente finissent par passer, une synchro après l'autre", async () => {
    const { q, runJob } = fakeQueue(6);
    let syncs = 0;
    const loop = loopWith(
      {
        sync: async () => {
          syncs++;
          await sleep(25); // intervalle : 5 ms
          return SYNC_OK;
        },
        runJob,
      },
      5,
      5,
    );
    const running = loop.run();
    const ok = await waitFor(() => q.done === 6, 4000);
    loop.stop();
    expect(await finishes(running)).toBe(true);
    expect(ok).toBe(true);
    expect(q.done).toBe(6);
    expect(syncs).toBeGreaterThanOrEqual(1);
  });

  it("la synchro lève après avoir dépassé l'intervalle : erreur journalisée, les tâches avancent quand même", async () => {
    const { q, runJob } = fakeQueue(3);
    const loop = loopWith(
      {
        sync: async () => {
          await sleep(20);
          throw new Error("Xibo injoignable (simulé)");
        },
        runJob,
      },
      5,
      5,
    );
    const running = loop.run();
    const ok = await waitFor(() => q.done === 3, 4000);
    loop.stop();
    expect(await finishes(running)).toBe(true);
    expect(ok).toBe(true);
    expect(b.logs.some((l) => l.level === "error" && l.message.includes("Synchro des écrans interrompue"))).toBe(true);
  });

  it("synchro, entretien et fin des diffusions express : toutes lentes ET en erreur → les tâches avancent", async () => {
    const { q, runJob } = fakeQueue(3);
    const slowThrow = async () => {
      await sleep(10);
      throw new Error("panne (simulée)");
    };
    const loop = loopWith({ sync: slowThrow, maintain: slowThrow, expressCleanups: slowThrow, runJob }, 5, 5);
    const running = loop.run();
    const ok = await waitFor(() => q.done === 3, 4000);
    loop.stop();
    expect(await finishes(running)).toBe(true);
    expect(ok).toBe(true);
    for (const what of ["Synchro des écrans", "Entretien des tâches", "Fin des diffusions express"]) {
      expect(b.logs.some((l) => l.level === "error" && l.message.startsWith(what))).toBe(true);
    }
  });

  it("une tâche qui lève à chaque fois (base indisponible) : journalisé, la boucle continue sans tourner à vide", async () => {
    let calls = 0;
    let syncs = 0;
    const loop = loopWith(
      {
        sync: async () => {
          syncs++;
          await sleep(20);
          return SYNC_OK;
        },
        runJob: async () => {
          calls++;
          throw new Error("base indisponible (simulée)");
        },
      },
      5,
      5,
    );
    const running = loop.run();
    const logged = () => b.logs.some((l) => l.message.includes("Exécution des tâches interrompue"));
    const { ok } = await observe(() => calls >= 2 && logged(), 300);
    loop.stop();
    expect(await finishes(running)).toBe(true);
    expect(ok, `au moins 2 tentatives et une erreur journalisée attendues en 5 s (vu : ${calls} tentative(s))`).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
    // Une tentative par tour au plus : jamais de rafale.
    expect(calls).toBeLessThanOrEqual(syncs + 1);
    expect(logged()).toBe(true);
  });
});

describe("arrêt demandé (stop) au mauvais moment", () => {
  it("pendant une synchro qui dépasse l'intervalle : aucune tâche n'est prise après stop, run() rend la main", async () => {
    const { q, runJob } = fakeQueue(10);
    const g = gate();
    let syncStarted = false;
    const loop = loopWith(
      {
        sync: async () => {
          syncStarted = true;
          await g.opened;
          return SYNC_OK;
        },
        runJob,
      },
      5,
      5,
    );
    const running = loop.run();
    expect(await waitFor(() => syncStarted)).toBe(true);
    await sleep(30); // la synchro a dépassé l'intervalle : la règle « au moins une tâche » s'appliquerait
    loop.stop();
    g.open();
    expect(await finishes(running)).toBe(true);
    expect(q.calls).toBe(0);
    expect(b.logs.some((l) => l.message.includes("Arrêt propre"))).toBe(true);
  });

  // Problème antérieur à T10a2, corrigé en T14p : après un stop() reçu pendant
  // la synchro, la boucle lançait quand même l'entretien, la fin des diffusions
  // express et un nouvel envoi d'e-mail (que run() attendait avant de rendre la
  // main, jusqu'au délai SMTP).
  it("pendant la synchro : ni entretien, ni fin des diffusions express, ni nouvel e-mail après stop", async () => {
    const g = gate();
    let syncStarted = false;
    const after: string[] = [];
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5 } },
      {},
      {
        sync: async () => {
          syncStarted = true;
          await g.opened;
          return SYNC_OK;
        },
        maintain: async () => {
          after.push("entretien");
          return { expired: 0, purged: 0 };
        },
        expressCleanups: async () => {
          after.push("fin des express");
          return 0;
        },
        runJob: async () => false,
      },
      {
        run: async () => {
          after.push("e-mail");
          return { sent: 0 };
        },
      },
    );
    const running = loop.run();
    expect(await waitFor(() => syncStarted)).toBe(true);
    loop.stop();
    g.open();
    expect(await finishes(running)).toBe(true);
    expect(after).toEqual([]);
  });

  it("pendant la fin des diffusions express : aucune tâche n'est prise après stop", async () => {
    const { q, runJob } = fakeQueue(10);
    const g = gate();
    let started = false;
    const loop = loopWith(
      {
        sync: async () => SYNC_OK,
        expressCleanups: async () => {
          started = true;
          await g.opened;
          return 0;
        },
        runJob,
      },
      5,
      5,
    );
    const running = loop.run();
    expect(await waitFor(() => started)).toBe(true);
    await sleep(20);
    loop.stop();
    g.open();
    expect(await finishes(running)).toBe(true);
    expect(q.calls).toBe(0);
  });

  it("pendant une tâche (synchro dépassée, d'autres tâches en attente) : la tâche se termine, aucune autre ensuite", async () => {
    let calls = 0;
    const g = gate();
    let finished = false;
    const loop = loopWith(
      {
        sync: async () => {
          await sleep(20);
          return SYNC_OK;
        },
        runJob: async () => {
          calls++;
          await g.opened;
          finished = true;
          return true; // il reste toujours du travail
        },
      },
      5,
      5,
    );
    const running = loop.run();
    expect(await waitFor(() => calls === 1)).toBe(true);
    loop.stop();
    g.open();
    expect(await finishes(running)).toBe(true);
    expect(finished).toBe(true);
    expect(calls).toBe(1);
  });

  it("stop() juste après une tâche, au début du tour suivant : pas de nouvelle synchro ni de tâche", async () => {
    let syncs = 0;
    let calls = 0;
    const loop = loopWith(
      {
        sync: async () => {
          syncs++;
          await sleep(20);
          return SYNC_OK;
        },
        runJob: async () => {
          calls++;
          if (calls === 2) loop.stop();
          return true;
        },
      },
      5,
      5,
    );
    const running = loop.run();
    expect(await finishes(running)).toBe(true);
    expect(calls).toBe(2);
    expect(syncs).toBe(2);
  });
});

describe("aucune tâche en attente : pas de boucle serrée", () => {
  it("synchro rapide : une recherche de tâche par période de recherche, pas plus", async () => {
    let syncs = 0;
    const { q, runJob } = fakeQueue(0);
    const loop = loopWith(
      {
        sync: async () => {
          syncs++;
          return SYNC_OK;
        },
        runJob,
      },
      60_000,
      20,
    );
    const running = loop.run();
    const { ok, elapsedMs } = await observe(() => q.calls >= 3, 300);
    loop.stop();
    expect(await finishes(running)).toBe(true);
    expect(ok, `au moins 3 recherches de tâche attendues en 5 s (vu : ${q.calls})`).toBe(true);
    expect(syncs).toBe(1);
    expect(q.calls).toBeGreaterThanOrEqual(3);
    // 300 ms observées d'habitude ; plus si la machine est lente : même rythme maximal.
    expect(q.calls).toBeLessThanOrEqual(elapsedMs / 20 + 5);
  });

  it("synchro plus longue que l'intervalle : une recherche de tâche par synchro, pas de rafale", async () => {
    let syncs = 0;
    const { q, runJob } = fakeQueue(0);
    const loop = loopWith(
      {
        sync: async () => {
          syncs++;
          await sleep(30);
          return SYNC_OK;
        },
        runJob,
      },
      5,
      5,
    );
    const running = loop.run();
    await sleep(300);
    loop.stop();
    expect(await finishes(running)).toBe(true);
    expect(syncs).toBeLessThanOrEqual(300 / 30 + 2);
    expect(q.calls).toBeLessThanOrEqual(syncs + 1);
  });

  it("synchro qui lève immédiatement : rythmée par l'intervalle, pas en continu", async () => {
    let syncs = 0;
    const { q, runJob } = fakeQueue(0);
    const loop = loopWith(
      {
        sync: async () => {
          syncs++;
          throw new Error("panne (simulée)");
        },
        runJob,
      },
      50,
      10,
    );
    const running = loop.run();
    await sleep(300);
    loop.stop();
    expect(await finishes(running)).toBe(true);
    expect(syncs).toBeLessThanOrEqual(300 / 50 + 2);
    expect(q.calls).toBeLessThanOrEqual(300 / 10 + 5);
  });
});

// ---------------------------------------------------------------------------
// Parcours réel : deux boucles en parallèle, synchro lente, vrais handlers.
// ---------------------------------------------------------------------------

class FakeMailer implements AlertMailer {
  sent: AlertMail[] = [];
  async send(mail: AlertMail) {
    this.sent.push(mail);
  }
}
const ENV = {
  ALERT_SMTP_URL: "smtp://alertes%40example.com:factice-Pa55@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
};

const SLOW_SYNC_MS = 40;
const slowSteps: WorkerSteps = {
  sync: async (deps) => {
    const result = await syncScreens(deps);
    await sleep(SLOW_SYNC_MS);
    return result;
  },
  runJob: runNextJob,
  maintain: maintainScreenshotJobs,
  expressCleanups: scheduleExpressCleanups,
};

/** Enveloppe les vrais handlers : compte les exécutions par tâche et détecte une exécution simultanée. */
function instrument(handlers: JobHandlers) {
  const runs = new Map<string, number>();
  const inFlight = new Set<string>();
  const overlaps: string[] = [];
  const wrapped: JobHandlers = {};
  for (const [type, h] of Object.entries(handlers) as [keyof JobHandlers, JobHandler][]) {
    wrapped[type] = {
      ...h,
      run: async (run) => {
        const id = run.job.id;
        if (inFlight.has(id)) overlaps.push(id);
        inFlight.add(id);
        runs.set(id, (runs.get(id) ?? 0) + 1);
        try {
          return await h.run(run);
        } finally {
          inFlight.delete(id);
        }
      },
    };
  }
  return { wrapped, runs, overlaps };
}

/**
 * Chaque alerte envoyée apparaît une seule fois dans l'ensemble des e-mails des
 * deux boucles : nombre de puces = nombre d'alertes marquées « envoyée ».
 * (Le texte d'une puce n'identifie pas l'alerte : deux échecs du même client
 * donnent la même ligne.) Renvoie le nombre d'alertes envoyées.
 */
async function expectEachAlertMailedOnce(mailers: FakeMailer[]) {
  const bullets = mailers
    .flatMap((m) => m.sent)
    .flatMap((m) => m.text.split("\n").filter((l) => l.startsWith("• "))).length;
  const notified = (await b.handle.db.select().from(alerts)).filter((a) => a.notifiedAt !== null).length;
  expect(bullets).toBe(notified);
  return notified;
}

const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const broadcastRow = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;

async function sentMedia(name: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

describe("parcours réel : deux boucles en parallèle, synchro plus longue que l'intervalle", () => {
  it(
    "préparation, publication, diffusion express et sa fin automatique : tout aboutit, chaque tâche exécutée une fois, aucune alerte de tâche, aucun e-mail en double",
    async () => {
      const { wrapped, runs, overlaps } = instrument(JOB_HANDLERS);
      const mailers = [new FakeMailer(), new FakeMailer()];
      const loops = mailers.map((mailer) =>
        createWorkerLoop(
          { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5 } },
          wrapped,
          slowSteps,
          createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer }),
        ),
      );
      const running = loops.map((l) => l.run());
      try {
        // 1. Attribution de l'écran 1 au client A : préparation dans Xibo.
        await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
        const { job: prep } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", {
          data,
          storageDir: b.deps.config.storageDir,
        });
        expect(await waitFor(async () => (await jobRow(prep.id)).status === "succeeded", 15_000)).toBe(true);

        // 2. Publication d'une image.
        const img = await sentMedia("promo.png");
        await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: img.id }, data);
        const { job: pub } = await requestPublish(b.ctx.a, b.ids.screen1, data);
        expect(await waitFor(async () => (await jobRow(pub.id)).status === "succeeded", 15_000)).toBe(true);

        // 3. Diffusion express de 10 min.
        const now = new Date(b.deps.now().getTime());
        const { broadcast, job: launch } = await createExpressBroadcast(
          b.ctx.a,
          { mediaId: img.id, screenIds: [b.ids.screen1], endsAt: new Date(now.getTime() + 10 * MIN) },
          { data, now },
        );
        expect(await waitFor(async () => (await jobRow(launch.id)).status === "succeeded", 15_000)).toBe(true);
        expect((await broadcastRow(broadcast.id)).status).toBe("active");
        expect([...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY)).toHaveLength(1);

        // 4. 11 minutes plus tard : la boucle crée la tâche de fin et l'exécute.
        b.shift(11 * MIN);
        expect(await waitFor(async () => (await broadcastRow(broadcast.id)).status === "ended", 15_000)).toBe(true);
        // Quelques tours de plus : rien ne doit être recréé.
        await sleep(300);
      } finally {
        loops.forEach((l) => l.stop());
        await Promise.all(running);
      }

      const expressJobs = (await b.handle.db.select().from(jobs)).filter((j) => j.type === "sync_express");
      expect(expressJobs).toHaveLength(2); // lancement + fin, pas de doublon
      expect(expressJobs.every((j) => j.status === "succeeded")).toBe(true);
      expect([...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY)).toHaveLength(0);
      expect(overlaps).toEqual([]);
      for (const [id, n] of runs) expect({ id, n }).toEqual({ id, n: 1 });
      expect((await b.handle.db.select().from(alerts)).filter((a) => a.type === JOB_FAILED_ALERT)).toHaveLength(0);
      await expectEachAlertMailedOnce(mailers);
    },
    30_000,
  );

  it(
    "plusieurs tâches en échec réparties sur deux clients : chacune exécutée une fois, une alerte chacune, un e-mail par alerte",
    async () => {
      const failing: JobHandlers = { publish: { run: async () => ({ status: "failed", message: "Xibo 500" }) } };
      const { wrapped, runs, overlaps } = instrument(failing);
      const created = [
        await data.jobs.create(b.ctx.a, { type: "publish", payload: { screenId: b.ids.screen1 } }),
        await data.jobs.create(b.ctx.a, { type: "publish", payload: { screenId: b.ids.screen3 } }),
        await data.jobs.create(b.ctx.b, { type: "publish", payload: { screenId: b.ids.screen2 } }),
      ];
      const mailers = [new FakeMailer(), new FakeMailer()];
      const loops = mailers.map((mailer) =>
        createWorkerLoop(
          { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5 } },
          wrapped,
          slowSteps,
          createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer }),
        ),
      );
      const running = loops.map((l) => l.run());
      let allFailed = false;
      try {
        allFailed = await waitFor(async () => {
          for (const j of created) if ((await jobRow(j.id)).status !== "failed") return false;
          return true;
        }, 10_000);
        // Attend le départ des 3 e-mails d'échec, puis quelques tours : rien ne doit repartir.
        await waitFor(async () => {
          const failed = (await b.handle.db.select().from(alerts)).filter((a) => a.type === JOB_FAILED_ALERT);
          return failed.length >= created.length && failed.every((a) => a.notifiedAt !== null);
        }, 10_000);
        await sleep(500);
      } finally {
        loops.forEach((l) => l.stop());
        await Promise.all(running);
      }
      expect(allFailed).toBe(true);
      expect(overlaps).toEqual([]);
      expect(created.map((j) => runs.get(j.id))).toEqual([1, 1, 1]);
      const failed = (await b.handle.db.select().from(alerts)).filter((a) => a.type === JOB_FAILED_ALERT);
      expect(failed.map((a) => a.targetId).sort()).toEqual(created.map((j) => j.id).sort());
      // Les 3 alertes « tâche en échec » sont parties, chacune une seule fois.
      expect(failed.every((a) => a.notifiedAt !== null)).toBe(true);
      expect(await expectEachAlertMailedOnce(mailers)).toBeGreaterThanOrEqual(3);
    },
    30_000,
  );
});
