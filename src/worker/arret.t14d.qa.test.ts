// T14d — tests QA (tour 1) : arrêt du worker avec un e-mail d'alerte en cours.
// Cas limites : arrêt pendant la réservation ou au moment exact où l'envoi
// démarre, envoi qui aboutit juste avant / juste après les 20 s, échec SMTP
// pendant l'attente, réservation reprise par un autre passage, deux `drain`
// concurrents. Faux SMTP (aucun envoi réel, adresses example.com).
//
// « Aucune écriture après la fermeture » est vérifié avec une base dont les
// écritures (`update … set … where`) sont ralenties et journalisées : on note
// le moment où `loop.run()` / `drain()` rend la main (index.ts ferme la base
// juste après) et on vérifie qu'aucune écriture n'est encore en cours ou ne
// commence ensuite.
import { inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import type { Database } from "@/server/db";
import { alerts } from "@/server/db/schema";
import { createWorkerLoop, type WorkerSteps } from "./loop";
import { createAlertNotifier, SHUTDOWN_EMAIL_WAIT_MS, type AlertMail, type AlertMailer, type AlertNotifier } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SMTP_PASSWORD = "Smtp-Secret-QA-77";
const ENV = {
  ALERT_SMTP_URL: `smtps://alertes%40example.com:${SMTP_PASSWORD}@smtp.example.com:465`,
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
};

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  vi.useRealTimers();
  await b?.close();
});
afterAll(closeSharedDatabase);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const steps: WorkerSteps = {
  sync: (async () => ({ ok: true })) as unknown as WorkerSteps["sync"],
  runJob: async () => false,
};

/**
 * Base journalisée : chaque écriture `update().set().where()` est retardée de
 * `writeDelayMs` et notée ; `transaction` peut être retenue par une barrière
 * (pour placer un arrêt pendant la réservation). `mark(label)` place un repère
 * dans le même journal (ex. « run() a rendu la main »).
 */
function journaledDb(db: Database, writeDelayMs = 0) {
  const events: string[] = [];
  let pending = 0;
  let gate: Promise<void> | null = null;
  let onTransactionDone: (() => void) | null = null;
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "update") {
        return (table: Parameters<Database["update"]>[0]) => {
          const builder = target.update(table);
          return {
            set(values: Parameters<typeof builder.set>[0]) {
              const setQ = builder.set(values);
              return {
                where(cond: Parameters<typeof setQ.where>[0]) {
                  const q = setQ.where(cond);
                  const kind = "notifiedAt" in values ? "markSent" : "releaseClaim";
                  return {
                    then<T1, T2>(res: (v: unknown) => T1, rej: (e: unknown) => T2) {
                      pending++;
                      events.push(`write-start:${kind}`);
                      return sleep(writeDelayMs)
                        .then(() => q)
                        .finally(() => {
                          pending--;
                          events.push(`write-end:${kind}`);
                        })
                        .then(res, rej);
                    },
                  };
                },
              };
            },
          };
        };
      }
      if (prop === "transaction") {
        return async (...args: Parameters<Database["transaction"]>) => {
          const result = await target.transaction(...args);
          events.push("claim-done");
          onTransactionDone?.();
          if (gate) await gate;
          return result;
        };
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
  return {
    db: proxy as Database,
    events,
    pending: () => pending,
    mark: (label: string) => events.push(label),
    /** Retient la fin de la réservation jusqu'à `open()`. */
    holdClaim() {
      let open!: () => void;
      gate = new Promise<void>((r) => (open = r));
      return () => {
        gate = null;
        open();
      };
    },
    /** Appelé de façon synchrone dès que la transaction de réservation a abouti. */
    onClaimDone(fn: () => void) {
      onTransactionDone = fn;
    },
  };
}

/** Événements notés après le repère `label`. */
function after(events: string[], label: string): string[] {
  const i = events.indexOf(label);
  expect(i, `repère « ${label} » absent : ${events.join(", ")}`).toBeGreaterThanOrEqual(0);
  return events.slice(i + 1);
}

/** Faux SMTP : l'envoi finit (ou échoue) quand le test le décide ; ignore l'abandon comme un serveur lent. */
function controllableMailer(onSend?: () => void) {
  let finish: (() => void) | undefined;
  let fail: ((e: Error) => void) | undefined;
  let started!: () => void;
  const startedP = new Promise<void>((r) => (started = r));
  const state = { calls: 0, delivered: [] as AlertMail[], signal: undefined as AbortSignal | undefined };
  const mailer: AlertMailer = {
    send(mail, signal) {
      state.calls++;
      state.signal = signal;
      onSend?.();
      started();
      return new Promise<void>((resolve, reject) => {
        finish = () => {
          state.delivered.push(mail);
          resolve();
        };
        fail = reject;
      });
    },
  };
  return { mailer, state, started: startedP, finish: () => finish?.(), fail: (e: Error) => fail?.(e) };
}

async function insertAlerts(n: number): Promise<string[]> {
  const rows = await b.handle.db
    .insert(alerts)
    .values(
      Array.from({ length: n }, (_, i) => ({
        clientId: b.ids.A,
        type: "job_failed",
        message: `échec QA ${i}`,
        targetType: "job",
        targetId: `job-t14d-qa-${i}`,
      })),
    )
    .returning({ id: alerts.id });
  return rows.map((r) => r.id);
}

const alertRows = (ids: string[]) => b.handle.db.select().from(alerts).where(inArray(alerts.id, ids));
const logText = () => b.logs.map((l) => l.message).join("\n");

function newNotifier(mailer: AlertMailer): AlertNotifier {
  return createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
}

function startLoop(notifier: AlertNotifier, db: Database, shutdownEmailWaitMs?: number) {
  const loop = createWorkerLoop(
    { ...b.deps, db, config: { ...b.deps.config, syncIntervalMs: 60_000, jobPollMs: 5 } },
    {},
    steps,
    notifier,
    shutdownEmailWaitMs === undefined ? {} : { shutdownEmailWaitMs },
  );
  return { loop, running: loop.run() };
}

describe("QA T14d — arrêt pendant la réservation / au démarrage de l'envoi", () => {
  it("arrêt pendant la réservation (boucle réelle) : rien n'est envoyé, réservation levée AVANT que run() rende la main", async () => {
    const ids = await insertAlerts(2);
    const smtp = controllableMailer();
    const j = journaledDb(b.handle.db, 150);
    const openClaim = j.holdClaim();
    let claimed!: () => void;
    const claimedP = new Promise<void>((r) => (claimed = r));
    j.onClaimDone(() => claimed());
    const { loop, running } = startLoop(newNotifier(smtp.mailer), j.db);
    await claimedP; // la réservation est écrite en base, l'envoi n'a pas commencé
    expect((await alertRows(ids)).every((a) => a.notifyClaimedAt !== null)).toBe(true);

    const t0 = Date.now();
    loop.stop();
    openClaim();
    await running;
    j.mark("run-resolved");

    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(smtp.state.calls).toBe(0);
    expect(j.pending()).toBe(0);
    expect(after(j.events, "run-resolved")).toEqual([]);
    const rows = await alertRows(ids);
    expect(rows.every((a) => a.notifyClaimedAt === null && a.notifiedAt === null)).toBe(true);
    await sleep(200);
    expect(after(j.events, "run-resolved")).toEqual([]);
  });

  it("arrêt au moment exact où la réservation aboutit (juste avant l'appel SMTP) : aucun envoi, réservation levée", async () => {
    const ids = await insertAlerts(1);
    const smtp = controllableMailer();
    const j = journaledDb(b.handle.db);
    const notifier = newNotifier(smtp.mailer);
    let drained: Promise<void> | undefined;
    // `drain` appelé de façon synchrone dès la fin de la transaction de réservation.
    j.onClaimDone(() => {
      drained = notifier.drain!({ db: j.db, logger: b.deps.logger }, SHUTDOWN_EMAIL_WAIT_MS);
    });
    const run = notifier.run({ ...b.deps, db: j.db });
    expect(await run).toEqual({ sent: 0 });
    await drained;
    expect(smtp.state.calls).toBe(0);
    const [row] = await alertRows(ids);
    expect(row!.notifyClaimedAt).toBeNull();
    expect(row!.notifiedAt).toBeNull();
    expect(await notifier.run({ ...b.deps, db: j.db })).toEqual({ sent: 0 });
    expect(smtp.state.calls).toBe(0);
  });

  it("arrêt au moment exact où l'envoi SMTP démarre : l'envoi est attendu, il aboutit, notified_at écrit avant que run() rende la main", async () => {
    const ids = await insertAlerts(1);
    const ref: { loop?: { stop(): void } } = {};
    const smtp = controllableMailer(() => ref.loop?.stop()); // signal reçu dans l'appel SMTP même
    const j = journaledDb(b.handle.db, 100);
    const { loop, running } = startLoop(newNotifier(smtp.mailer), j.db);
    ref.loop = loop;
    await smtp.started;
    setTimeout(() => smtp.finish(), 200);
    await running;
    j.mark("run-resolved");

    expect(smtp.state.delivered).toHaveLength(1);
    expect(j.pending()).toBe(0);
    expect(after(j.events, "run-resolved")).toEqual([]);
    const [row] = await alertRows(ids);
    expect(row!.notifiedAt).toBeInstanceOf(Date);
    expect(logText()).toMatch(/attente de 20 s au plus/);
    expect(logText()).not.toMatch(/abandonné/);
  });
});

describe("QA T14d — limite des 20 s (horloge simulée)", () => {
  // Envoi parti (réel), puis horloge simulée pour `drain` seulement.
  async function startSending() {
    const ids = await insertAlerts(2);
    const smtp = controllableMailer();
    const notifier = newNotifier(smtp.mailer);
    const run = notifier.run(b.deps);
    await smtp.started;
    return { ids, smtp, notifier, run };
  }

  it("l'envoi aboutit à 19,9 s : pas d'abandon, notified_at écrit", async () => {
    const { ids, smtp, notifier, run } = await startSending();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const drained = notifier.drain!(b.deps, SHUTDOWN_EMAIL_WAIT_MS);
    await vi.advanceTimersByTimeAsync(19_900);
    expect(smtp.state.signal?.aborted).toBe(false);
    vi.useRealTimers();
    smtp.finish();
    await drained;
    expect(await run).toEqual({ sent: 2 });
    const rows = await alertRows(ids);
    expect(rows.every((a) => a.notifiedAt instanceof Date)).toBe(true);
    expect(logText()).not.toMatch(/abandonné/);
  });

  it("l'envoi aboutirait à 20,1 s : abandonné à 20 s (signal), réservation levée, rien n'est noté envoyé ensuite", async () => {
    const { ids, smtp, notifier, run } = await startSending();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const drained = notifier.drain!(b.deps, SHUTDOWN_EMAIL_WAIT_MS);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(smtp.state.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(smtp.state.signal?.aborted).toBe(true);
    vi.useRealTimers();
    await drained;
    expect(await run).toEqual({ sent: 0 });
    // À 20,1 s, le serveur « répond » enfin : trop tard, aucune écriture.
    smtp.finish();
    await sleep(100);
    const rows = await alertRows(ids);
    expect(rows.every((a) => a.notifyClaimedAt === null && a.notifiedAt === null)).toBe(true);
    expect(logText()).toMatch(/n'est pas parti en 20 s\u00a0: envoi abandonné/);
    expect(logText()).not.toMatch(/finalement envoyé|E-mail d'alerte envoyé/);
  });
});

describe("QA T14d — issues de l'envoi pendant l'attente", () => {
  it("échec SMTP pendant l'attente : réservation levée, arrêt sans attendre les 20 s, aucun mot de passe SMTP au journal", async () => {
    const ids = await insertAlerts(2);
    const smtp = controllableMailer();
    const j = journaledDb(b.handle.db, 100);
    const { loop, running } = startLoop(newNotifier(smtp.mailer), j.db);
    await smtp.started;
    const t0 = Date.now();
    loop.stop();
    setTimeout(
      () => smtp.fail(new Error(`535 auth failed for ${ENV.ALERT_SMTP_URL} (password ${SMTP_PASSWORD})`)),
      150,
    );
    await running;
    j.mark("run-resolved");
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(j.pending()).toBe(0);
    expect(after(j.events, "run-resolved")).toEqual([]);
    const rows = await alertRows(ids);
    expect(rows.every((a) => a.notifyClaimedAt === null && a.notifiedAt === null)).toBe(true);
    expect(logText()).not.toContain(SMTP_PASSWORD);
    expect(logText()).not.toMatch(/envoi abandonné, il repartira/);
  });

  it("réservation reprise par un autre passage pendant l'attente, puis échec SMTP : la réservation de l'autre n'est pas levée", async () => {
    const ids = await insertAlerts(1);
    const smtp = controllableMailer();
    const { loop, running } = startLoop(newNotifier(smtp.mailer), b.handle.db);
    await smtp.started;
    loop.stop();
    const theirs = new Date(Date.now() + 30_000);
    await b.handle.db.update(alerts).set({ notifyClaimedAt: theirs }).where(inArray(alerts.id, ids));
    smtp.fail(new Error("421 service indisponible"));
    await running;
    const [row] = await alertRows(ids);
    expect(row!.notifyClaimedAt?.getTime()).toBe(theirs.getTime());
    expect(row!.notifiedAt).toBeNull();
  });

  it("réservation reprise par un autre passage pendant l'attente, puis abandon à l'échéance (fausse horloge) : la réservation de l'autre reste", async () => {
    const ids = await insertAlerts(1);
    const smtp = controllableMailer();
    const notifier = newNotifier(smtp.mailer);
    const run = notifier.run(b.deps);
    await smtp.started;
    const theirs = new Date(Date.now() + 30_000);
    await b.handle.db.update(alerts).set({ notifyClaimedAt: theirs }).where(inArray(alerts.id, ids));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const drained = notifier.drain!(b.deps, SHUTDOWN_EMAIL_WAIT_MS);
    await vi.advanceTimersByTimeAsync(SHUTDOWN_EMAIL_WAIT_MS);
    vi.useRealTimers();
    await drained;
    await run;
    const [row] = await alertRows(ids);
    expect(row!.notifyClaimedAt?.getTime()).toBe(theirs.getTime());
    expect(row!.notifiedAt).toBeNull();
  });

  it("aboutit juste avant l'échéance mais l'écriture de notified_at est lente : drain attend l'écriture (rien après), notified_at écrit", async () => {
    const ids = await insertAlerts(1);
    const smtp = controllableMailer();
    const j = journaledDb(b.handle.db, 400);
    const notifier = newNotifier(smtp.mailer);
    const run = notifier.run({ ...b.deps, db: j.db });
    await smtp.started;
    const drained = notifier.drain!({ db: j.db, logger: b.deps.logger }, 300);
    setTimeout(() => smtp.finish(), 250); // abouti à 250 ms, écriture jusqu'à ~650 ms
    await drained;
    j.mark("drain-resolved");
    expect(j.pending()).toBe(0);
    expect(after(j.events, "drain-resolved")).toEqual([]);
    await run;
    const [row] = await alertRows(ids);
    expect(row!.notifiedAt).toBeInstanceOf(Date);
  });
});

describe("QA T14d — deux `drain` concurrents", () => {
  it("les deux rendent la main, l'envoi n'est abandonné qu'une fois, la réservation est levée", async () => {
    const ids = await insertAlerts(1);
    const smtp = controllableMailer();
    const notifier = newNotifier(smtp.mailer);
    const run = notifier.run(b.deps);
    await smtp.started;
    const deps = { db: b.handle.db, logger: b.deps.logger };
    await Promise.all([notifier.drain!(deps, 100), notifier.drain!(deps, 150)]);
    await run;
    const [row] = await alertRows(ids);
    expect(row!.notifyClaimedAt).toBeNull();
    expect(row!.notifiedAt).toBeNull();
    expect(smtp.state.calls).toBe(1);
  });

  // Ancien DÉFAUT, corrigé au tour 2 de T14d (aucun chemin du worker n'appelle `drain` deux fois) :
  // le contrat de `AlertNotifier.drain` dit « une fois la promesse résolue, le
  // notificateur n'écrit plus jamais en base ». Avec deux `drain` concurrents,
  // le second (délai plus long) se résout dès que l'envoi abandonné par le
  // premier est réglé (`entry.done`), alors que la levée de réservation
  // (`releaseClaim`, lancée par `abandon()`) est encore en cours : `entry.done`
  // n'inclut pas l'écriture d'`abandon()`.
  it("le second drain ne rend la main qu'après la levée de réservation lancée par le premier", async () => {
    await insertAlerts(1);
    const smtp = controllableMailer();
    const j = journaledDb(b.handle.db, 300);
    const notifier = newNotifier(smtp.mailer);
    const run = notifier.run({ ...b.deps, db: j.db });
    await smtp.started;
    const deps = { db: j.db, logger: b.deps.logger };
    const first = notifier.drain!(deps, 100);
    const second = notifier.drain!(deps, 5_000);
    await second;
    j.mark("second-resolved");
    const pendingAtResolve = j.pending();
    await first;
    await run;
    expect(pendingAtResolve).toBe(0);
    expect(after(j.events, "second-resolved")).toEqual([]);
  });
});
