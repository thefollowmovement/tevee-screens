// T14d : arrêt propre du worker avec un e-mail d'alerte en cours d'envoi.
// Faux transport (aucun envoi réel, adresses example.com) ; la « fermeture de
// la base » est simulée par un garde qui note tout accès à la base après la
// fin de `loop.run()` (moment où index.ts ferme la base).
import { inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import type { Database } from "@/server/db";
import { alerts } from "@/server/db/schema";
import { createWorkerLoop, type WorkerSteps } from "./loop";
import { createAlertNotifier, SHUTDOWN_EMAIL_WAIT_MS, type AlertMail, type AlertMailer, type AlertNotifier } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const ENV = {
  ALERT_SMTP_URL: "smtps://alertes%40example.com:secret@smtp.example.com:465",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
};

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

/** Étapes de boucle neutres : pas de synchro Xibo, pas de tâche ; seul l'e-mail part après la « synchro ». */
const steps: WorkerSteps = {
  sync: (async () => ({ ok: true })) as unknown as WorkerSteps["sync"],
  runJob: async () => false,
};

/** Base qui note tout accès après `close()` (aucune écriture ne doit suivre la fermeture). */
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

/** Faux SMTP contrôlable : l'envoi ne finit que quand le test le décide (et ignore l'abandon). */
function controllableMailer() {
  let finish: (() => void) | undefined;
  let started: (() => void) | undefined;
  const startedP = new Promise<void>((r) => (started = r));
  const state = { calls: 0, delivered: [] as AlertMail[], signal: undefined as AbortSignal | undefined };
  const mailer: AlertMailer = {
    send(mail, signal) {
      state.calls++;
      state.signal = signal;
      started?.();
      return new Promise<void>((resolve) => {
        finish = () => {
          state.delivered.push(mail);
          resolve();
        };
      });
    },
  };
  return { mailer, state, started: startedP, finish: () => finish?.() };
}

async function insertAlerts(n: number): Promise<string[]> {
  const rows = await b.handle.db
    .insert(alerts)
    .values(
      Array.from({ length: n }, (_, i) => ({
        clientId: b.ids.A,
        type: "job_failed",
        message: `échec ${i}`,
        targetType: "job",
        targetId: `job-t14d-${i}`,
      })),
    )
    .returning({ id: alerts.id });
  return rows.map((r) => r.id);
}

const alertRows = (ids: string[]) => b.handle.db.select().from(alerts).where(inArray(alerts.id, ids));

function startLoop(notifier: AlertNotifier, guard: ReturnType<typeof guardedDb>, shutdownEmailWaitMs?: number) {
  const loop = createWorkerLoop(
    { ...b.deps, db: guard.db, config: { ...b.deps.config, syncIntervalMs: 60_000, jobPollMs: 5 } },
    {},
    steps,
    notifier,
    shutdownEmailWaitMs === undefined ? {} : { shutdownEmailWaitMs },
  );
  return { loop, running: loop.run() };
}

const logText = () => b.logs.map((l) => l.message).join("\n");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("arrêt du worker avec un e-mail en cours (T14d)", () => {
  it("attente maximale : 20 s par défaut", () => {
    expect(SHUTDOWN_EMAIL_WAIT_MS).toBe(20_000);
  });

  it("(a) l'envoi finit en 1 s : notified_at écrit, puis la boucle rend la main (base fermée après)", async () => {
    const ids = await insertAlerts(2);
    const smtp = controllableMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: smtp.mailer });
    const guard = guardedDb(b.handle.db);
    const { loop, running } = startLoop(notifier, guard); // attente par défaut (20 s)
    await smtp.started;

    const stoppedAt = Date.now();
    loop.stop();
    setTimeout(() => smtp.finish(), 1_000);
    await running;
    const waited = Date.now() - stoppedAt;
    guard.close(); // index.ts : handle.close() juste après run()

    expect(waited).toBeGreaterThanOrEqual(900);
    expect(waited).toBeLessThan(10_000);
    expect(smtp.state.delivered).toHaveLength(1);
    const rows = await alertRows(ids);
    expect(rows.every((a) => a.notifiedAt instanceof Date)).toBe(true);
    expect(logText()).toMatch(/Arrêt\u00a0: un e-mail d'alerte est en cours d'envoi, attente de 20 s au plus/);
    expect(logText()).not.toMatch(/abandonné/);
    await new Promise((r) => setTimeout(r, 50));
    expect(guard.afterClose).toEqual([]);
  });

  it("(b) l'envoi ne finit jamais : abandonné après le délai, réservation levée, il ne peut plus écrire même s'il « aboutit » plus tard", async () => {
    const ids = await insertAlerts(2);
    const smtp = controllableMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: smtp.mailer });
    const guard = guardedDb(b.handle.db);
    const { loop, running } = startLoop(notifier, guard, 300);
    await smtp.started;
    expect((await alertRows(ids)).every((a) => a.notifyClaimedAt !== null)).toBe(true);

    const stoppedAt = Date.now();
    loop.stop();
    await running;
    const waited = Date.now() - stoppedAt;
    guard.close();

    expect(waited).toBeGreaterThanOrEqual(250);
    expect(waited).toBeLessThan(5_000);
    // Abandon : même mécanisme que la limite dure (signal → transport.close()).
    expect(smtp.state.signal?.aborted).toBe(true);
    // Notre réservation est levée, rien n'est noté envoyé.
    let rows = await alertRows(ids);
    expect(rows.every((a) => a.notifyClaimedAt === null && a.notifiedAt === null)).toBe(true);
    expect(logText()).toMatch(/envoi abandonné, il repartira au prochain démarrage du worker/);

    // L'envoi abandonné « aboutit » plus tard : aucune écriture (la base est fermée).
    const before = guard.afterClose.length;
    smtp.finish();
    await new Promise((r) => setTimeout(r, 100));
    expect(guard.afterClose.slice(before)).toEqual([]);
    expect(guard.afterClose).toEqual([]);
    rows = await alertRows(ids);
    expect(rows.every((a) => a.notifiedAt === null)).toBe(true);
    expect(logText()).not.toMatch(/finalement envoyé/);
  });

  it("(b') réservation reprise entre-temps par un autre worker : seule la nôtre est levée", async () => {
    const ids = await insertAlerts(1);
    const smtp = controllableMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: smtp.mailer });
    const guard = guardedDb(b.handle.db);
    const { loop, running } = startLoop(notifier, guard, 200);
    await smtp.started;
    // Un autre worker a repris l'alerte (réservation plus récente que la nôtre).
    const theirs = new Date(Date.now() + 60_000);
    await b.handle.db.update(alerts).set({ notifyClaimedAt: theirs }).where(inArray(alerts.id, ids));
    loop.stop();
    await running;
    guard.close();
    const [row] = await alertRows(ids);
    expect(row!.notifyClaimedAt?.getTime()).toBe(theirs.getTime());
    expect(row!.notifiedAt).toBeNull();
  });

  it("échéance pendant l'écriture de notified_at (e-mail déjà parti) : pas de message « envoi abandonné », notified_at écrit", async () => {
    const ids = await insertAlerts(1);
    const smtp = controllableMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: smtp.mailer });
    // Écritures `update().set().where()` ralenties de 300 ms.
    const slowDb = new Proxy(b.handle.db, {
      get(target, prop, receiver) {
        if (prop !== "update") return Reflect.get(target, prop, receiver) as unknown;
        return (table: Parameters<Database["update"]>[0]) => ({
          set: (values: Parameters<ReturnType<Database["update"]>["set"]>[0]) => ({
            where: (cond: Parameters<ReturnType<ReturnType<Database["update"]>["set"]>["where"]>[0]) => {
              const query = target.update(table).set(values).where(cond);
              return { then: (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) => sleep(300).then(() => query).then(ok, ko) };
            },
          }),
        });
      },
    });
    const run = notifier.run({ ...b.deps, db: slowDb });
    await smtp.started;
    setTimeout(() => smtp.finish(), 20);
    await notifier.drain!({ db: slowDb, logger: b.deps.logger }, 100);
    await run;
    expect(smtp.state.signal?.aborted).toBe(false);
    expect((await alertRows(ids))[0]!.notifiedAt).toBeInstanceOf(Date);
    expect(logText()).not.toMatch(/abandonné/);
  });

  it("(c) arrêt sans envoi en cours : pas d'attente", async () => {
    const smtp = controllableMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: smtp.mailer });
    const guard = guardedDb(b.handle.db);
    const { loop, running } = startLoop(notifier, guard); // 20 s par défaut
    await new Promise((r) => setTimeout(r, 100)); // le passage d'e-mail ne trouve aucune alerte
    const stoppedAt = Date.now();
    loop.stop();
    await running;
    guard.close();
    expect(Date.now() - stoppedAt).toBeLessThan(1_000);
    expect(smtp.state.calls).toBe(0);
    expect(logText()).not.toMatch(/attente de/);
    expect(guard.afterClose).toEqual([]);
  });

  it("arrêt pendant la réservation (avant l'envoi) : rien n'est envoyé, réservation levée", async () => {
    const ids = await insertAlerts(1);
    const smtp = controllableMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: smtp.mailer });
    const run = notifier.run(b.deps); // réservation en cours (transaction)
    await notifier.drain!(b.deps, SHUTDOWN_EMAIL_WAIT_MS);
    expect(await run).toEqual({ sent: 0 });
    expect(smtp.state.calls).toBe(0);
    const [row] = await alertRows(ids);
    expect(row!.notifyClaimedAt).toBeNull();
    expect(row!.notifiedAt).toBeNull();
    // Après l'arrêt, plus aucun envoi.
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    expect(smtp.state.calls).toBe(0);
  });

  it("la boucle passe l'attente de 20 s au notificateur ; un notificateur sans `drain` est attendu comme avant", async () => {
    const drains: number[] = [];
    const notifier: AlertNotifier = {
      run: async () => ({ sent: 0 }),
      drain: async (_deps, timeoutMs) => {
        drains.push(timeoutMs);
      },
    };
    const guard = guardedDb(b.handle.db);
    const first = startLoop(notifier, guard);
    await new Promise((r) => setTimeout(r, 20));
    first.loop.stop();
    await first.running;
    expect(drains).toEqual([SHUTDOWN_EMAIL_WAIT_MS]);

    let finished = false;
    const legacy: AlertNotifier = {
      run: () => new Promise((r) => setTimeout(() => ((finished = true), r({ sent: 0 })), 200)),
    };
    const second = startLoop(legacy, guard);
    await new Promise((r) => setTimeout(r, 20));
    second.loop.stop();
    await second.running;
    expect(finished).toBe(true);
  });
});
