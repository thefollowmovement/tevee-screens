// T14p — QA : arrêt (stop) reçu pendant la synchro des écrans, cas limites.
// - stop() avant run() ; stop() pendant une synchro qui lève ; stop() alors
//   que la réconciliation et le nettoyage des fichiers d'envoi sont dus ;
// - e-mail d'alerte : stop() pendant la 2e synchro (le 1er e-mail est parti,
//   un 2e serait dû) → aucun nouvel envoi, aucune alerte laissée « réservée »,
//   plus aucun accès à la base après la fin de run() ;
// - redémarrage : la boucle arrêtée ne repart pas ; un NOUVEAU worker fait les
//   étapes sautées (vraie fin de diffusion express en base : rien n'est perdu).
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import type { Database } from "@/server/db";
import { alerts, expressBroadcasts, expressBroadcastScreens, jobs, media } from "@/server/db/schema";
import { scheduleExpressCleanups } from "./jobs/express";
import { createWorkerLoop, type WorkerSteps } from "./loop";
import { createAlertNotifier, type AlertMail, type AlertMailer, type AlertNotifier } from "./notify";
import type { SyncResult } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const MIN = 60_000;
const SYNC_OK: SyncResult = { ok: true, updated: 0, created: 0, newlyMissing: 0 };
const ENV = {
  ALERT_SMTP_URL: "smtp://alertes%40example.com:factice-Pa55@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
};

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

async function finishes(running: Promise<void>, maxMs = 3000) {
  return Promise.race([running.then(() => true), sleep(maxMs).then(() => false)]);
}

/** Étapes après la synchro, toutes notées dans `after`. */
function recordingSteps(after: string[], sync: WorkerSteps["sync"]): WorkerSteps {
  return {
    sync,
    runJob: async () => {
      after.push("tâche");
      return false;
    },
    maintain: async () => {
      after.push("entretien");
      return { expired: 0, purged: 0 };
    },
    expressCleanups: async () => {
      after.push("fin des express");
      return 0;
    },
    cleanIncoming: (async () => {
      after.push("nettoyage");
      return { removed: 0 };
    }) as unknown as WorkerSteps["cleanIncoming"],
    reconcile: (async () => {
      after.push("réconciliation");
      return {};
    }) as unknown as WorkerSteps["reconcile"],
  };
}

const recordingNotifier = (after: string[]): AlertNotifier => ({
  run: async () => {
    after.push("e-mail");
    return { sent: 0 };
  },
});

/** Base qui note tout accès après `close()`. */
function guardedDb(db: Database) {
  let closed = false;
  const afterClose: string[] = [];
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (closed) afterClose.push(String(prop));
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
  return {
    db: proxy,
    afterClose,
    close() {
      closed = true;
    },
  };
}

class FakeMailer implements AlertMailer {
  sent: AlertMail[] = [];
  async send(mail: AlertMail) {
    this.sent.push(mail);
  }
}

async function insertAlerts(prefix: string, n: number): Promise<string[]> {
  const rows = await b.handle.db
    .insert(alerts)
    .values(
      Array.from({ length: n }, (_, i) => ({
        clientId: b.ids.A,
        type: "job_failed",
        message: `échec ${prefix} ${i}`,
        targetType: "job",
        targetId: `job-t14p-${prefix}-${i}`,
      })),
    )
    .returning({ id: alerts.id });
  return rows.map((r) => r.id);
}

describe("T14p QA — stop() et étapes après la synchro (étapes factices)", () => {
  it("stop() avant run() : run() rend la main sans synchro ni aucune étape", async () => {
    const after: string[] = [];
    let syncs = 0;
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5 } },
      {},
      recordingSteps(after, async () => {
        syncs++;
        return SYNC_OK;
      }),
      recordingNotifier(after),
    );
    loop.stop();
    expect(await finishes(loop.run())).toBe(true);
    expect(syncs).toBe(0);
    expect(after).toEqual([]);
    expect(b.logs.some((l) => l.message.includes("Arrêt propre"))).toBe(true);
  });

  it("stop() pendant une synchro qui finit par LEVER : erreur journalisée, puis aucune étape (ni tâche, entretien, express, nettoyage, e-mail, réconciliation)", async () => {
    const after: string[] = [];
    const g = gate();
    let syncStarted = false;
    const loop = createWorkerLoop(
      // Réconciliation due tout de suite (intervalle 0) et nettoyage dû au premier tour.
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5, reconcileIntervalMs: 0 } },
      {},
      recordingSteps(after, async () => {
        syncStarted = true;
        await g.opened;
        throw new Error("Xibo injoignable (simulé)");
      }),
      recordingNotifier(after),
    );
    const running = loop.run();
    expect(await waitFor(() => syncStarted)).toBe(true);
    await sleep(20);
    loop.stop();
    g.open();
    expect(await finishes(running)).toBe(true);
    expect(after).toEqual([]);
    expect(b.logs.some((l) => l.level === "error" && l.message.includes("Synchro des écrans interrompue"))).toBe(true);
    expect(b.logs.some((l) => l.message.includes("Arrêt propre"))).toBe(true);
  });

  it("stop() pendant la synchro alors que la réconciliation et le nettoyage sont dus : ni l'une ni l'autre", async () => {
    const after: string[] = [];
    const g = gate();
    let syncStarted = false;
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5, reconcileIntervalMs: 0 } },
      {},
      recordingSteps(after, async () => {
        syncStarted = true;
        await g.opened;
        return SYNC_OK;
      }),
      recordingNotifier(after),
    );
    const running = loop.run();
    expect(await waitFor(() => syncStarted)).toBe(true);
    loop.stop();
    g.open();
    expect(await finishes(running)).toBe(true);
    expect(after).toEqual([]);
  });

  it("témoin : sans stop(), les mêmes étapes tournent bien après la synchro (le test ci-dessus n'est pas vide de sens)", async () => {
    const after: string[] = [];
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 60_000, jobPollMs: 5, reconcileIntervalMs: 0 } },
      {},
      recordingSteps(after, async () => SYNC_OK),
      recordingNotifier(after),
    );
    const running = loop.run();
    expect(await waitFor(() => after.includes("réconciliation") && after.includes("tâche"))).toBe(true);
    loop.stop();
    expect(await finishes(running)).toBe(true);
    for (const step of ["entretien", "fin des express", "nettoyage", "e-mail", "réconciliation", "tâche"]) {
      expect(after).toContain(step);
    }
  });

  it("stop() appelé deux fois pendant la synchro : même résultat, run() rend la main une seule fois", async () => {
    const after: string[] = [];
    const g = gate();
    let syncStarted = false;
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5 } },
      {},
      recordingSteps(after, async () => {
        syncStarted = true;
        await g.opened;
        return SYNC_OK;
      }),
      recordingNotifier(after),
    );
    const running = loop.run();
    expect(await waitFor(() => syncStarted)).toBe(true);
    loop.stop();
    loop.stop();
    g.open();
    expect(await finishes(running)).toBe(true);
    expect(after).toEqual([]);
    expect(b.logs.filter((l) => l.message.includes("Arrêt propre"))).toHaveLength(1);
  });

  it("redémarrage : la boucle arrêtée pendant la synchro ne repart pas si run() est rappelé", async () => {
    const after: string[] = [];
    const g = gate();
    let syncs = 0;
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5 } },
      {},
      recordingSteps(after, async () => {
        syncs++;
        await g.opened;
        return SYNC_OK;
      }),
      recordingNotifier(after),
    );
    const running = loop.run();
    expect(await waitFor(() => syncs === 1)).toBe(true);
    loop.stop();
    g.open();
    expect(await finishes(running)).toBe(true);
    expect(await finishes(loop.run())).toBe(true);
    expect(syncs).toBe(1);
    expect(after).toEqual([]);
  });
});

describe("T14p QA — e-mail d'alerte réel : stop() pendant la 2e synchro", () => {
  it("le 1er e-mail est parti ; un 2e serait dû : pas de nouvel envoi, nouvelles alertes ni réservées ni marquées, aucun accès base après run()", async () => {
    const first = await insertAlerts("avant", 2);
    const mailer = new FakeMailer();
    const real = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    let runs = 0;
    const notifier: AlertNotifier = {
      run: (deps) => {
        runs++;
        return real.run(deps);
      },
      drain: real.drain?.bind(real),
    };
    const guard = guardedDb(b.handle.db);
    const g = gate();
    let syncs = 0;
    const loop = createWorkerLoop(
      { ...b.deps, db: guard.db, config: { ...b.deps.config, syncIntervalMs: 30, jobPollMs: 5 } },
      {},
      {
        sync: async () => {
          syncs++;
          if (syncs >= 2) await g.opened;
          return SYNC_OK;
        },
        runJob: async () => false,
      },
      notifier,
    );
    const running = loop.run();
    // 1er tour : l'e-mail des deux premières alertes part.
    expect(await waitFor(() => mailer.sent.length === 1)).toBe(true);
    expect(await waitFor(() => syncs === 2)).toBe(true);
    // Pendant la 2e synchro : de nouvelles alertes s'ouvrent, et le délai entre
    // deux e-mails est écoulé (un nouvel envoi serait fait sans l'arrêt).
    const second = await insertAlerts("pendant", 3);
    b.shift(5 * MIN);
    loop.stop();
    g.open();
    expect(await finishes(running)).toBe(true);
    guard.close();

    expect(runs).toBe(1);
    expect(mailer.sent).toHaveLength(1);
    const rows = await b.handle.db.select().from(alerts).where(inArray(alerts.id, [...first, ...second]));
    for (const row of rows) {
      if (first.includes(row.id)) expect(row.notifiedAt).toBeInstanceOf(Date);
      else expect({ id: row.id, notifiedAt: row.notifiedAt }).toEqual({ id: row.id, notifiedAt: null });
    }
    await sleep(50);
    expect(guard.afterClose).toEqual([]);
  });

  it("un nouveau worker démarré ensuite envoie les alertes restées en attente (rien n'est perdu)", async () => {
    const ids = await insertAlerts("attente", 2);
    const g = gate();
    let syncStarted = false;
    const mailer1 = new FakeMailer();
    const loop1 = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5 } },
      {},
      {
        sync: async () => {
          syncStarted = true;
          await g.opened;
          return SYNC_OK;
        },
        runJob: async () => false,
      },
      createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: mailer1 }),
    );
    const running1 = loop1.run();
    expect(await waitFor(() => syncStarted)).toBe(true);
    loop1.stop();
    g.open();
    expect(await finishes(running1)).toBe(true);
    expect(mailer1.sent).toHaveLength(0);
    const pending = await b.handle.db.select().from(alerts).where(inArray(alerts.id, ids));
    expect(pending.every((a) => a.notifiedAt === null)).toBe(true);

    const mailer2 = new FakeMailer();
    const loop2 = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 60_000, jobPollMs: 5 } },
      {},
      { sync: async () => SYNC_OK, runJob: async () => false },
      createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: mailer2 }),
    );
    const running2 = loop2.run();
    const sent = await waitFor(() => mailer2.sent.length === 1);
    loop2.stop();
    expect(await finishes(running2)).toBe(true);
    expect(sent).toBe(true);
    const done = await b.handle.db.select().from(alerts).where(inArray(alerts.id, ids));
    expect(done.every((a) => a.notifiedAt instanceof Date)).toBe(true);
  });
});

describe("T14p QA — vraie fin de diffusion express : sautée à l'arrêt, faite au redémarrage", () => {
  async function endedBroadcast() {
    const [m] = await b.handle.db
      .insert(media)
      .values({ clientId: b.ids.A, name: "promo.png", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: 999 })
      .returning();
    const now = b.deps.now().getTime();
    const [bc] = await b.handle.db
      .insert(expressBroadcasts)
      .values({
        clientId: b.ids.A,
        mediaId: m!.id,
        startsAt: new Date(now - 30 * MIN),
        endsAt: new Date(now - 5 * MIN),
        status: "active",
        xiboEventId: 4242,
      })
      .returning();
    await b.handle.db.insert(expressBroadcastScreens).values({ broadcastId: bc!.id, screenId: b.ids.screen1 });
    return bc!;
  }

  const endJobs = async (broadcastId: string) =>
    (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter(
      (j) => (j.payload as { broadcastId?: string }).broadcastId === broadcastId,
    );

  it("stop() pendant la synchro : aucune tâche de fin créée ; un nouveau worker la crée une seule fois", async () => {
    const bc = await endedBroadcast();
    const g = gate();
    let syncStarted = false;
    const loop1 = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5 } },
      {},
      {
        sync: async () => {
          syncStarted = true;
          await g.opened;
          return SYNC_OK;
        },
        runJob: async () => false,
        expressCleanups: scheduleExpressCleanups,
      },
    );
    const running1 = loop1.run();
    expect(await waitFor(() => syncStarted)).toBe(true);
    loop1.stop();
    g.open();
    expect(await finishes(running1)).toBe(true);
    expect(await endJobs(bc.id)).toHaveLength(0);

    const loop2 = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 20, jobPollMs: 5 } },
      {},
      { sync: async () => SYNC_OK, runJob: async () => false, expressCleanups: scheduleExpressCleanups },
    );
    const running2 = loop2.run();
    const created = await waitFor(async () => (await endJobs(bc.id)).length > 0);
    await sleep(100); // plusieurs tours : pas de doublon
    loop2.stop();
    expect(await finishes(running2)).toBe(true);
    expect(created).toBe(true);
    expect(await endJobs(bc.id)).toHaveLength(1);
  });
});
