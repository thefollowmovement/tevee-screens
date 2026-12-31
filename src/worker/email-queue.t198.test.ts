// T198 : mécanique commune des files d'envoi d'e-mails (./email-queue.ts),
// essayée seule avec une file en mémoire (sans base) : envoi réussi, délai
// coupé, arrêt du worker pendant un envoi, erreur puis nouvel essai, abandon
// (essais épuisés ou expiration), masquage avant la coupe, compteurs.
import { describe, expect, it } from "vitest";
import type { AlertEmailConfig } from "@/server/alerts/email-config";
import { createEmailQueue, type EmailQueueDeps, type EmailQueueOutcome, type EmailQueueSpec } from "./email-queue";
import type { AlertMail, AlertMailer } from "./notify";

const SMTP_PASSWORD = "motdepasse-smtp-t198";
const CONFIG: AlertEmailConfig = {
  enabled: true,
  smtpUrl: `smtp://tevee:${SMTP_PASSWORD}@smtp.exemple.test:587`,
  to: ["equipe@exemple.test"],
  from: "Tevee Screens <ne-pas-repondre@exemple.test>",
  server: "smtp.exemple.test:587",
};
const LABEL = "E-mail d'essai";
const STALE_MS = 5 * 60_000;

interface Item {
  id: string;
  attempts: number;
}

interface Row {
  id: string;
  attempts: number;
  status: "pending" | "sending" | "sent" | "failed";
  nextAt: Date | null;
  outcomes: EmailQueueOutcome[];
}

/** File en mémoire, horloge réglable, journal et état du serveur d'e-mail notés. */
function harness(ids: string[], options: Partial<EmailQueueSpec<Item>> = {}) {
  let clock = new Date("2026-03-29T00:30:00Z");
  const logs: string[] = [];
  const serviceWrites: Record<string, unknown>[] = [];
  const rows: Row[] = ids.map((id) => ({ id, attempts: 0, status: "pending", nextAt: null, outcomes: [] }));
  const calls = { expire: 0, claim: 0 };
  const db = {
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoUpdate: () => {
          serviceWrites.push(values);
          return Promise.resolve();
        },
      }),
    }),
  };
  const deps: EmailQueueDeps = {
    db: db as unknown as EmailQueueDeps["db"],
    logger: {
      info: (m: string) => void logs.push(`info ${m}`),
      warn: (m: string) => void logs.push(`warn ${m}`),
      error: (m: string) => void logs.push(`error ${m}`),
    },
    now: () => clock,
  };
  const spec: EmailQueueSpec<Item> = {
    config: CONFIG,
    mailer: null,
    timeoutMs: 60_000,
    claimStaleMs: STALE_MS,
    maxAttempts: 3,
    timeoutTooLong: "Délai d'envoi des essais trop long par rapport au délai de reprise.",
    label: LABEL,
    async expire() {
      calls.expire++;
    },
    async claimOne(d) {
      calls.claim++;
      const now = d.now();
      const row = rows.find((r) => r.status === "pending" && (r.attempts === 0 || (r.nextAt !== null && r.nextAt <= now)));
      if (!row) return null;
      row.status = "sending";
      row.attempts++;
      return { id: row.id, attempts: row.attempts };
    },
    prepare: (_d, item) => ({ mail: { to: [`${item.id}@exemple.test`], subject: `Sujet ${item.id}`, text: "Bonjour" } }),
    async settle(_d, item, outcome) {
      const row = rows.find((r) => r.id === item.id)!;
      row.outcomes.push(outcome);
      row.status = outcome.emailStatus;
      if (outcome.emailAttempts !== undefined) row.attempts = outcome.emailAttempts;
      if (outcome.emailNextAttemptAt) row.nextAt = outcome.emailNextAttemptAt;
    },
    ...options,
  };
  return {
    deps,
    logs,
    rows,
    calls,
    serviceWrites,
    spec,
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
    at: () => clock,
  };
}

/** Faux transport : chaque envoi suit `behave` (résout, lève ou ne finit jamais). */
function mailer(behave: (mail: AlertMail, n: number) => Promise<void>) {
  const sent: AlertMail[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const m: AlertMailer = {
    send(mail, signal) {
      sent.push(mail);
      signals.push(signal);
      return behave(mail, sent.length);
    },
  };
  return { m, sent, signals };
}
const never = () => new Promise<void>(() => {});
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
};

describe("T198 — file d'envoi commune (email-queue)", () => {
  it("création : délai × 2 au-delà du délai de reprise, ou délai nul → le message de la file", () => {
    const h = harness([]);
    expect(() => createEmailQueue({ ...h.spec, timeoutMs: STALE_MS / 2 + 1 })).toThrow(
      /^Délai d'envoi des essais trop long par rapport au délai de reprise\.$/,
    );
    expect(() => createEmailQueue({ ...h.spec, timeoutMs: 0 })).toThrow(/^Délai d'envoi des essais trop long/);
    expect(() => createEmailQueue({ ...h.spec, timeoutMs: STALE_MS / 2 })).not.toThrow();
  });

  it("envoi réussi : e-mail avec l'expéditeur du réglage, issue « envoyé », état du serveur noté, compteur", async () => {
    const box = mailer(async () => {});
    const h = harness(["q1"]);
    const queue = createEmailQueue({ ...h.spec, mailer: box.m });
    expect(await queue.run(h.deps)).toEqual({ sent: 1, failed: 0 });
    expect(box.sent).toEqual([{ from: CONFIG.from, to: ["q1@exemple.test"], subject: "Sujet q1", text: "Bonjour" }]);
    expect(Object.keys(box.sent[0]!)).toEqual(["from", "to", "subject", "text"]);
    expect(h.rows[0]!.outcomes).toEqual([{ emailStatus: "sent", emailSentAt: h.at(), emailClaimedAt: null, emailLastError: null }]);
    expect(h.logs).toEqual([`info ${LABEL} q1 envoyé.`]);
    expect(h.serviceWrites).toEqual([{ id: 1, emailLastOkAt: h.at(), emailFailingSince: null, emailLastError: null }]);
    expect(box.signals[0]?.aborted).toBe(false);
  });

  it("au plus 5 e-mails par passage, un à la fois", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const box = mailer(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
    });
    const h = harness(["a", "b", "c", "d", "e", "f", "g"]);
    const queue = createEmailQueue({ ...h.spec, mailer: box.m });
    expect(await queue.run(h.deps)).toEqual({ sent: 5, failed: 0 });
    expect(maxInFlight).toBe(1);
    expect(await queue.run(h.deps)).toEqual({ sent: 2, failed: 0 });
  });

  it("délai d'envoi coupé : envoi interrompu (signal), erreur notée, nouvel essai dans 1 min", async () => {
    const box = mailer(never);
    const h = harness(["q1"]);
    const queue = createEmailQueue({ ...h.spec, mailer: box.m, timeoutMs: 30 });
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    expect(box.signals[0]?.aborted).toBe(true);
    const error = "Error: délai d'envoi dépassé (0 s)";
    expect(h.rows[0]!.outcomes).toEqual([
      { emailStatus: "pending", emailClaimedAt: null, emailLastError: error, emailNextAttemptAt: new Date(h.at().getTime() + 60_000) },
    ]);
    expect(h.logs).toEqual([`error ${LABEL} q1 non envoyé (${error})\u00a0; nouvel essai dans 1 min.`]);
    expect(h.serviceWrites).toEqual([{ id: 1, emailFailingSince: h.at(), emailLastError: error }]);
  });

  it("arrêt du worker pendant un envoi : abandonné, essai non compté, plus rien ne part ensuite", async () => {
    const box = mailer(never);
    const h = harness(["q1", "q2"]);
    const queue = createEmailQueue({ ...h.spec, mailer: box.m });
    const running = queue.run(h.deps);
    // Pendant le passage : le même passage est rendu, pas un second.
    expect(queue.run(h.deps)).toBe(running);
    await until(() => box.sent.length === 1);
    await queue.drain(h.deps, 10);
    expect(await running).toEqual({ sent: 0, failed: 0 });
    expect(box.signals[0]?.aborted).toBe(true);
    expect(h.rows[0]!.outcomes).toEqual([{ emailStatus: "pending", emailClaimedAt: null, emailAttempts: 0 }]);
    expect(h.rows[0]!.attempts).toBe(0);
    expect(h.logs).toEqual([`warn ${LABEL} q1 non envoyé\u00a0: arrêt du worker\u00a0; il repartira au prochain démarrage.`]);
    expect(h.serviceWrites).toEqual([]);
    // q2 n'a pas été pris ; après l'arrêt, plus aucun passage.
    expect(h.calls.claim).toBe(1);
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    expect(h.calls).toEqual({ expire: 1, claim: 1 });
  });

  it("arrêt sans envoi en cours : rend la main tout de suite", async () => {
    const h = harness(["q1"]);
    const queue = createEmailQueue({ ...h.spec, mailer: mailer(async () => {}).m });
    await queue.drain(h.deps, 1_000_000);
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    expect(h.calls).toEqual({ expire: 0, claim: 0 });
  });

  it("erreur puis nouvel essai : pas avant l'heure, délai doublé, puis envoyé", async () => {
    const box = mailer(async (_mail, n) => {
      if (n <= 2) throw new Error(`refus temporaire ${n}`);
    });
    const h = harness(["q1"]);
    const queue = createEmailQueue({ ...h.spec, mailer: box.m });
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    expect(h.rows[0]!.nextAt).toEqual(new Date(h.at().getTime() + 60_000));
    h.advance(59_999);
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    expect(box.sent).toHaveLength(1);
    h.advance(1);
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    expect(h.rows[0]!.nextAt).toEqual(new Date(h.at().getTime() + 120_000));
    h.advance(120_000);
    expect(await queue.run(h.deps)).toEqual({ sent: 1, failed: 0 });
    expect(h.logs).toEqual([
      `error ${LABEL} q1 non envoyé (Error: refus temporaire 1)\u00a0; nouvel essai dans 1 min.`,
      `error ${LABEL} q1 non envoyé (Error: refus temporaire 2)\u00a0; nouvel essai dans 2 min.`,
      `info ${LABEL} q1 envoyé.`,
    ]);
    expect(h.rows[0]!.status).toBe("sent");
  });

  it("délai entre essais plafonné à 1 h", async () => {
    const h = harness(["q1"]);
    h.rows[0]!.attempts = 8;
    h.rows[0]!.nextAt = h.at();
    const queue = createEmailQueue({ ...h.spec, maxAttempts: 20, mailer: mailer(() => Promise.reject(new Error("refus"))).m });
    await queue.run(h.deps);
    expect(h.logs).toEqual([`error ${LABEL} q1 non envoyé (Error: refus)\u00a0; nouvel essai dans 60 min.`]);
    expect(h.rows[0]!.nextAt).toEqual(new Date(h.at().getTime() + 3_600_000));
  });

  it("abandon après le dernier essai permis : « échec », compté dans failed", async () => {
    const h = harness(["q1"]);
    h.rows[0]!.attempts = 2;
    h.rows[0]!.nextAt = h.at();
    const queue = createEmailQueue({ ...h.spec, mailer: mailer(() => Promise.reject(new Error("boîte inconnue"))).m });
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 1 });
    expect(h.rows[0]!.outcomes).toEqual([{ emailStatus: "failed", emailClaimedAt: null, emailLastError: "Error: boîte inconnue" }]);
    expect(h.logs).toEqual([`error ${LABEL} q1 non envoyé (Error: boîte inconnue)\u00a0; abandon après 3 essai(s).`]);
  });

  it("abandon dès le premier essai quand la file le dit (lien expiré)", async () => {
    const seen: [Item, Date][] = [];
    const h = harness(["q1"], {
      expiredAt: (item, at) => {
        seen.push([{ ...item }, at]);
        return true;
      },
    });
    const queue = createEmailQueue({ ...h.spec, mailer: mailer(() => Promise.reject(new Error("refus"))).m });
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 1 });
    expect(seen).toEqual([[{ id: "q1", attempts: 1 }, h.at()]]);
    expect(h.rows[0]!.status).toBe("failed");
    expect(h.logs).toEqual([`error ${LABEL} q1 non envoyé (Error: refus)\u00a0; abandon après 1 essai(s).`]);
  });

  it("e-mail refusé par la file avant l'envoi : rien ne part, compté dans failed", async () => {
    const box = mailer(async () => {});
    const refused: string[] = [];
    const h = harness(["q1"], {
      prepare: (_d, item) => ({
        refuse: async () => {
          refused.push(item.id);
        },
      }),
    });
    const queue = createEmailQueue({ ...h.spec, mailer: box.m });
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 1 });
    expect(refused).toEqual(["q1"]);
    expect(box.sent).toEqual([]);
  });

  it("secrets de la file et mot de passe SMTP masqués AVANT la coupe à 500 caractères", async () => {
    const secret = "jeton-tres-secret-0123456789abcdefghij";
    const h = harness(["q1"], {
      prepare: (_d, item) => ({ mail: { to: [`${item.id}@exemple.test`], subject: "s", text: "t" }, secrets: () => [secret] }),
    });
    // Le secret chevauche le 500e caractère : coupé d'abord, son début resterait.
    const message = `${"x".repeat(480)} ${secret} ${SMTP_PASSWORD}`;
    const queue = createEmailQueue({ ...h.spec, mailer: mailer(() => Promise.reject(new Error(message))).m });
    await queue.run(h.deps);
    const stored = h.rows[0]!.outcomes[0]!.emailLastError!;
    expect(stored.length).toBeLessThanOrEqual(500);
    expect(stored).not.toContain(secret.slice(0, 6));
    expect(stored).not.toContain(SMTP_PASSWORD.slice(0, 6));
    expect(stored).toContain("…");
    expect(h.logs.join("\n")).not.toContain(secret.slice(0, 6));
  });

  it("sans SMTP réglé : le balayage passe quand même, rien n'est pris", async () => {
    const h = harness(["q1"]);
    const off = createEmailQueue({ ...h.spec, config: { enabled: false, reason: "pas de réglage" }, mailer: mailer(async () => {}).m });
    expect(await off.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    const noMailer = createEmailQueue({ ...h.spec, mailer: null });
    expect(await noMailer.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    expect(h.calls).toEqual({ expire: 2, claim: 0 });
  });

  it("file illisible ou erreur inattendue : notée au journal, le passage rend la main sans lever", async () => {
    const h = harness(["q1"], {
      claimOne: () => Promise.reject(new Error("base injoignable")),
    });
    const queue = createEmailQueue({ ...h.spec, mailer: mailer(async () => {}).m });
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    const h2 = harness(["q1"], { expire: () => Promise.reject(new Error("panne")) });
    const queue2 = createEmailQueue({ ...h2.spec, mailer: mailer(async () => {}).m });
    expect(await queue2.run(h2.deps)).toEqual({ sent: 0, failed: 0 });
    expect(h.logs).toEqual([`error ${LABEL}\u00a0: lecture de la file impossible (Error: base injoignable).`]);
    expect(h2.logs).toEqual([`error ${LABEL}\u00a0: erreur inattendue (Error: panne).`]);
  });
});
