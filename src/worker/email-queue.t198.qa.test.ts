// T198 — tests QA (cas limites) de la mécanique commune des files d'envoi
// (./email-queue.ts), seule, avec une file en mémoire : transport qui lève une
// erreur synchrone, qui rend une valeur sans promesse ou une promesse jamais
// résolue (le lot continue après la coupe), `settle` ou `prepare` qui lèvent,
// file illisible au milieu d'un lot (compteurs gardés), deux passages
// simultanés, arrêt au milieu d'un lot, erreur ordinaire pendant l'attente de
// l'arrêt, délais de création invalides (NaN, infini, négatif), suite complète
// des délais entre essais, secrets calculés seulement en cas d'échec, heure
// d'issue prise APRÈS l'envoi. Les attentes sont celles du code d'avant T198
// (`createInvitationSender` / `createEmailChangeNoticeSender` d'origine).
import { describe, expect, it } from "vitest";
import type { AlertEmailConfig } from "@/server/alerts/email-config";
import { createEmailQueue, type EmailQueueDeps, type EmailQueueOutcome, type EmailQueueSpec } from "./email-queue";
import { safeEmailError, type AlertMail, type AlertMailer } from "./notify";

const CONFIG: AlertEmailConfig = {
  enabled: true,
  smtpUrl: "smtp://tevee:motdepasse-smtp-qa-t198@smtp.example.com:587",
  to: ["equipe@example.com"],
  from: "Tevee Screens <ne-pas-repondre@example.com>",
  server: "smtp.example.com:587",
};
const LABEL = "E-mail QA";
const STALE_MS = 5 * 60_000;
const NBSP = "\u00a0";

interface Item {
  id: string;
  attempts: number;
}

function harness(ids: string[], options: Partial<EmailQueueSpec<Item>> = {}) {
  let clock = new Date("2026-10-25T00:30:00Z");
  const logs: string[] = [];
  const failures: string[] = [];
  const successes: Date[] = [];
  const outcomes: { id: string; outcome: EmailQueueOutcome }[] = [];
  const queue = ids.map((id) => ({ id, attempts: 0, status: "pending" as string, nextAt: null as Date | null }));
  const calls = { expire: 0, claim: 0, secrets: 0 };
  const db = {
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoUpdate: () => {
          if ("emailLastOkAt" in values) successes.push(values.emailLastOkAt as Date);
          else failures.push(String(values.emailLastError));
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
    maxAttempts: 8,
    timeoutTooLong: "Délai QA trop long.",
    label: LABEL,
    async expire() {
      calls.expire++;
    },
    async claimOne() {
      calls.claim++;
      // Comme les vraies files : premier essai tout de suite, les suivants à leur heure.
      const row = queue.find((r) => r.status === "pending" && (r.attempts === 0 || (r.nextAt !== null && r.nextAt <= clock)));
      if (!row) return null;
      row.status = "sending";
      row.attempts++;
      return { id: row.id, attempts: row.attempts };
    },
    prepare: (_d, item) => ({
      mail: { to: [`${item.id}@example.com`], subject: `Sujet ${item.id}`, text: "Bonjour" },
      secrets: () => {
        calls.secrets++;
        return [`secret-${item.id}`];
      },
    }),
    async settle(_d, item, outcome) {
      outcomes.push({ id: item.id, outcome });
      const row = queue.find((r) => r.id === item.id)!;
      row.status = outcome.emailStatus;
      if (outcome.emailAttempts !== undefined) row.attempts = outcome.emailAttempts;
      if (outcome.emailNextAttemptAt) row.nextAt = outcome.emailNextAttemptAt;
    },
    ...options,
  };
  return {
    deps,
    logs,
    failures,
    successes,
    outcomes,
    queue,
    calls,
    spec,
    setClock: (d: Date) => {
      clock = d;
    },
    at: () => clock,
  };
}

function transport(behave: (mail: AlertMail, n: number, signal: AbortSignal | undefined) => unknown) {
  const sent: AlertMail[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  let active = 0;
  let maxActive = 0;
  const m = {
    send(mail: AlertMail, signal?: AbortSignal) {
      sent.push(mail);
      signals.push(signal);
      active++;
      maxActive = Math.max(maxActive, active);
      const done = () => void active--;
      try {
        const r = behave(mail, sent.length, signal);
        if (r && typeof (r as Promise<unknown>).then === "function") (r as Promise<unknown>).then(done, done);
        else done();
        return r;
      } catch (error) {
        done();
        throw error;
      }
    },
  } as unknown as AlertMailer;
  return { m, sent, signals, maxActive: () => maxActive };
}
const never = () => new Promise<void>(() => {});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await wait(5);
  expect(check()).toBe(true);
}

describe("T198 QA — création de la file", () => {
  it("délais invalides (NaN, infini, négatif, nul) refusés avec le message de la file ; la moitié exacte du délai de reprise acceptée", () => {
    const h = harness([]);
    for (const timeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, STALE_MS / 2 + 1, STALE_MS]) {
      expect(() => createEmailQueue({ ...h.spec, timeoutMs }), String(timeoutMs)).toThrow(/^Délai QA trop long\.$/);
    }
    expect(() => createEmailQueue({ ...h.spec, timeoutMs: STALE_MS / 2 })).not.toThrow();
    expect(() => createEmailQueue({ ...h.spec, timeoutMs: 1 })).not.toThrow();
    // Rien n'est lu à la création.
    expect(h.calls).toEqual({ expire: 0, claim: 0, secrets: 0 });
  });
});

describe("T198 QA — transport qui se comporte mal", () => {
  it("erreur levée de façon synchrone : traitée comme un échec d'envoi (nouvel essai dans 1 min), le lot continue", async () => {
    const t = transport((_m, n) => {
      if (n === 1) throw new Error("panne synchrone");
      return Promise.resolve();
    });
    const h = harness(["s1", "s2"]);
    const result = await createEmailQueue({ ...h.spec, mailer: t.m }).run(h.deps);
    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(h.logs).toEqual([
      `error ${LABEL} s1 non envoyé (Error: panne synchrone)${NBSP}; nouvel essai dans 1 min.`,
      `info ${LABEL} s2 envoyé.`,
    ]);
    expect(h.outcomes[0]).toEqual({
      id: "s1",
      outcome: { emailStatus: "pending", emailClaimedAt: null, emailLastError: "Error: panne synchrone", emailNextAttemptAt: new Date(h.at().getTime() + 60_000) },
    });
    expect(h.failures).toEqual(["Error: panne synchrone"]);
    expect(t.signals[0]!.aborted).toBe(true);
  });

  it("valeur rendue sans promesse : envoyé", async () => {
    const t = transport(() => ({ rejected: [] }));
    const h = harness(["v1"]);
    expect(await createEmailQueue({ ...h.spec, mailer: t.m }).run(h.deps)).toEqual({ sent: 1, failed: 0 });
    expect(h.outcomes.map((o) => o.outcome.emailStatus)).toEqual(["sent"]);
    expect(t.signals[0]!.aborted).toBe(false);
  });

  it("promesse jamais résolue : coupée au délai (signal levé), erreur notée, l'e-mail suivant du lot part", async () => {
    const t = transport((_m, n) => (n === 1 ? never() : Promise.resolve()));
    const h = harness(["p1", "p2"]);
    const result = await createEmailQueue({ ...h.spec, mailer: t.m, timeoutMs: 40 }).run(h.deps);
    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(t.signals[0]!.aborted).toBe(true);
    expect(h.logs).toEqual([
      `error ${LABEL} p1 non envoyé (Error: délai d'envoi dépassé (0 s))${NBSP}; nouvel essai dans 1 min.`,
      `info ${LABEL} p2 envoyé.`,
    ]);
  });

  it("erreur qui n'est pas un objet Error (texte, objet) : notée comme avant, sans lever", async () => {
    const t = transport((_m, n) => Promise.reject(n === 1 ? "refus brut" : { code: 421 }));
    const h = harness(["e1", "e2"]);
    expect(await createEmailQueue({ ...h.spec, mailer: t.m }).run(h.deps)).toEqual({ sent: 0, failed: 0 });
    expect(h.logs).toHaveLength(2);
    expect(h.logs[0]).toMatch(new RegExp(`^error ${LABEL} e1 non envoyé \\(.*refus brut.*\\)${NBSP}; nouvel essai dans 1 min\\.$`));
    expect(h.queue.map((r) => r.status)).toEqual(["pending", "pending"]);
  });

  it("un seul envoi à la fois, même avec un transport lent", async () => {
    const t = transport(() => wait(5));
    const h = harness(["c1", "c2", "c3"]);
    expect(await createEmailQueue({ ...h.spec, mailer: t.m }).run(h.deps)).toEqual({ sent: 3, failed: 0 });
    expect(t.maxActive()).toBe(1);
  });
});

describe("T198 QA — issue, heure et secrets", () => {
  it("heure de l'issue lue APRÈS l'envoi (envoi qui dure) ; état du serveur d'e-mail à la même heure", async () => {
    const h = harness(["h1"]);
    const later = new Date("2026-10-25T01:59:59Z");
    const t = transport(() => {
      h.setClock(later);
      return Promise.resolve();
    });
    await createEmailQueue({ ...h.spec, mailer: t.m }).run(h.deps);
    expect(h.outcomes[0]!.outcome).toEqual({ emailStatus: "sent", emailSentAt: later, emailClaimedAt: null, emailLastError: null });
    expect(h.successes).toEqual([later]);
  });

  it("secrets calculés seulement en cas d'échec ; masqués dans l'issue, le journal et l'état du serveur", async () => {
    const t = transport((_m, n) => (n === 1 ? Promise.resolve() : Promise.reject(new Error("refus pour secret-k2 et motdepasse-smtp-qa-t198"))));
    const h = harness(["k1", "k2"]);
    await createEmailQueue({ ...h.spec, mailer: t.m }).run(h.deps);
    expect(h.calls.secrets).toBe(1);
    const all = JSON.stringify([h.logs, h.failures, h.outcomes]);
    expect(all).not.toContain("secret-k2");
    expect(all).not.toContain("motdepasse-smtp-qa-t198");
    const expected = safeEmailError(new Error("refus pour secret-k2 et motdepasse-smtp-qa-t198"), CONFIG, ["secret-k2"]);
    expect(expected).toMatch(/^Error: refus pour … et /);
    expect(h.failures).toEqual([expected]);
    expect(h.outcomes[1]!.outcome.emailLastError).toBe(expected);
  });

  it("suite des délais entre essais : 1, 2, 4, 8, 16, 32, 60 min puis abandon au 8e essai", async () => {
    const delays: string[] = [];
    const h = harness(["b1"], { maxAttempts: 8 });
    const t = transport(() => Promise.reject(new Error("non")));
    const queue = createEmailQueue({ ...h.spec, mailer: t.m });
    for (let n = 1; n <= 8; n++) {
      h.logs.length = 0;
      const result = await queue.run(h.deps);
      delays.push(h.logs[0]!.replace(`error ${LABEL} b1 non envoyé (Error: non)${NBSP}; `, ""));
      expect(result).toEqual({ sent: 0, failed: n === 8 ? 1 : 0 });
      const last = h.outcomes.at(-1)!.outcome;
      if (n < 8) {
        expect(last.emailNextAttemptAt!.getTime() - h.at().getTime()).toBe(Math.min(60_000 * 2 ** (n - 1), 3_600_000));
        // Pas avant l'heure : rien n'est pris une milliseconde plus tôt.
        h.setClock(new Date(last.emailNextAttemptAt!.getTime() - 1));
        expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 0 });
        h.setClock(last.emailNextAttemptAt!);
        h.logs.length = 0;
      } else {
        expect(last).toEqual({ emailStatus: "failed", emailClaimedAt: null, emailLastError: "Error: non" });
      }
    }
    expect(delays).toEqual([
      "nouvel essai dans 1 min.",
      "nouvel essai dans 2 min.",
      "nouvel essai dans 4 min.",
      "nouvel essai dans 8 min.",
      "nouvel essai dans 16 min.",
      "nouvel essai dans 32 min.",
      "nouvel essai dans 60 min.",
      "abandon après 8 essai(s).",
    ]);
  });

  it("`expiredAt` faux et essais restants : nouvel essai ; `expiredAt` vrai : abandon tout de suite, l'heure APRÈS l'envoi lui est donnée", async () => {
    const seen: Date[] = [];
    const h = harness(["x1", "x2"], {
      expiredAt: (item, at) => {
        seen.push(at);
        return item.id === "x2";
      },
    });
    const after = new Date("2026-10-25T03:00:00Z");
    const t = transport(() => {
      h.setClock(after);
      return Promise.reject(new Error("non"));
    });
    expect(await createEmailQueue({ ...h.spec, mailer: t.m }).run(h.deps)).toEqual({ sent: 0, failed: 1 });
    expect(seen).toEqual([after, after]);
    expect(h.queue.map((r) => r.status)).toEqual(["pending", "failed"]);
    expect(h.logs[1]).toBe(`error ${LABEL} x2 non envoyé (Error: non)${NBSP}; abandon après 1 essai(s).`);
  });
});

describe("T198 QA — file ou issue qui lèvent", () => {
  it("file illisible au 2e e-mail : passage arrêté, l'e-mail déjà envoyé reste compté", async () => {
    let n = 0;
    const h = harness(["r1", "r2"]);
    const base = h.spec.claimOne;
    const t = transport(() => Promise.resolve());
    const result = await createEmailQueue({
      ...h.spec,
      mailer: t.m,
      claimOne: async (d) => {
        if (++n === 2) throw new Error("connexion perdue");
        return base(d);
      },
    }).run(h.deps);
    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(h.logs).toEqual([`info ${LABEL} r1 envoyé.`, `error ${LABEL}${NBSP}: lecture de la file impossible (Error: connexion perdue).`]);
  });

  it("`settle` qui lève (contrat non tenu) : erreur inattendue notée, `run` ne lève pas, le passage suivant repart", async () => {
    let broken = true;
    const h = harness(["z1", "z2"]);
    const base = h.spec.settle;
    const t = transport(() => Promise.resolve());
    const queue = createEmailQueue({
      ...h.spec,
      mailer: t.m,
      settle: async (d, item, outcome) => {
        if (broken) throw new Error("base indisponible");
        return base(d, item, outcome);
      },
    });
    await expect(queue.run(h.deps)).resolves.toEqual({ sent: 0, failed: 0 });
    expect(h.logs).toEqual([`info ${LABEL} z1 envoyé.`, `error ${LABEL}${NBSP}: erreur inattendue (Error: base indisponible).`]);
    broken = false;
    await expect(queue.run(h.deps)).resolves.toEqual({ sent: 1, failed: 0 });
  });

  it("`prepare` qui lève : erreur inattendue, rien n'est envoyé, `run` ne lève pas", async () => {
    const h = harness(["w1"]);
    const t = transport(() => Promise.resolve());
    const queue = createEmailQueue({
      ...h.spec,
      mailer: t.m,
      prepare: () => {
        throw new TypeError("modèle cassé");
      },
    });
    await expect(queue.run(h.deps)).resolves.toEqual({ sent: 0, failed: 0 });
    expect(t.sent).toEqual([]);
    expect(h.logs).toEqual([`error ${LABEL}${NBSP}: erreur inattendue (TypeError: modèle cassé).`]);
  });

  it("e-mail refusé par la file : `refuse` attendu avant la prise suivante ; ni envoi ni état du serveur", async () => {
    const order: string[] = [];
    const h = harness(["f1", "f2"]);
    const base = h.spec.claimOne;
    const t = transport(() => Promise.resolve());
    const result = await createEmailQueue({
      ...h.spec,
      mailer: t.m,
      claimOne: async (d) => {
        order.push("prise");
        return base(d);
      },
      prepare: () => ({
        refuse: async () => {
          await wait(5);
          order.push("refus");
        },
      }),
    }).run(h.deps);
    expect(result).toEqual({ sent: 0, failed: 2 });
    expect(order).toEqual(["prise", "refus", "prise", "refus", "prise"]);
    expect(t.sent).toEqual([]);
    expect([h.failures, h.successes]).toEqual([[], []]);
  });
});

describe("T198 QA — passages simultanés et arrêt", () => {
  it("deux passages lancés ensemble : la même promesse, chaque e-mail part une seule fois", async () => {
    const t = transport(() => wait(5));
    const h = harness(["d1", "d2"]);
    const queue = createEmailQueue({ ...h.spec, mailer: t.m });
    const a = queue.run(h.deps);
    const b = queue.run(h.deps);
    expect(b).toBe(a);
    expect(await Promise.all([a, b])).toEqual([
      { sent: 2, failed: 0 },
      { sent: 2, failed: 0 },
    ]);
    expect(t.sent.map((m) => m.to[0])).toEqual(["d1@example.com", "d2@example.com"]);
    expect(h.calls.expire).toBe(1);
    // Passage fini : un nouveau peut repartir.
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    expect(h.calls.expire).toBe(2);
  });

  it("arrêt au milieu d'un lot : 1er envoyé, 2e abandonné (essai rendu), 3e jamais pris ; plus rien ensuite", async () => {
    const t = transport((_m, n) => (n === 1 ? Promise.resolve() : never()));
    const h = harness(["m1", "m2", "m3"]);
    const queue = createEmailQueue({ ...h.spec, mailer: t.m });
    const running = queue.run(h.deps);
    await until(() => t.sent.length === 2);
    await queue.drain(h.deps, 20);
    expect(await running).toEqual({ sent: 1, failed: 0 });
    expect(t.signals[1]!.aborted).toBe(true);
    expect(h.outcomes.map((o) => [o.id, o.outcome])).toEqual([
      ["m1", { emailStatus: "sent", emailSentAt: h.at(), emailClaimedAt: null, emailLastError: null }],
      ["m2", { emailStatus: "pending", emailClaimedAt: null, emailAttempts: 0 }],
    ]);
    expect(h.logs).toEqual([
      `info ${LABEL} m1 envoyé.`,
      `warn ${LABEL} m2 non envoyé${NBSP}: arrêt du worker${NBSP}; il repartira au prochain démarrage.`,
    ]);
    expect(h.calls.claim).toBe(2);
    expect(h.failures).toEqual([]);
    const claims = h.calls.claim;
    const expires = h.calls.expire;
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    await queue.drain(h.deps, 20);
    expect([h.calls.claim, h.calls.expire]).toEqual([claims, expires]);
  });

  it("arrêt pendant un envoi qui finit à temps : envoyé (pas abandonné), et le lot s'arrête là", async () => {
    let release: () => void = () => {};
    const t = transport(() => new Promise<void>((r) => (release = r)));
    const h = harness(["g1", "g2"]);
    const queue = createEmailQueue({ ...h.spec, mailer: t.m });
    const running = queue.run(h.deps);
    await until(() => t.sent.length === 1);
    const draining = queue.drain(h.deps, 5_000);
    release();
    await draining;
    expect(await running).toEqual({ sent: 1, failed: 0 });
    expect(h.calls.claim).toBe(1);
    expect(t.signals[0]!.aborted).toBe(false);
  });

  it("arrêt pendant un envoi qui échoue de lui-même avant la fin de l'attente : échec ordinaire (essai compté, nouvel essai)", async () => {
    let fail: (e: Error) => void = () => {};
    const t = transport(() => new Promise<void>((_r, j) => (fail = j)));
    const h = harness(["o1"]);
    const queue = createEmailQueue({ ...h.spec, mailer: t.m });
    const running = queue.run(h.deps);
    await until(() => t.sent.length === 1);
    const draining = queue.drain(h.deps, 5_000);
    fail(new Error("refus du serveur"));
    await draining;
    expect(await running).toEqual({ sent: 0, failed: 0 });
    expect(h.outcomes[0]!.outcome).toMatchObject({ emailStatus: "pending", emailLastError: "Error: refus du serveur" });
    expect(h.outcomes[0]!.outcome).not.toHaveProperty("emailAttempts");
    expect(h.logs).toEqual([`error ${LABEL} o1 non envoyé (Error: refus du serveur)${NBSP}; nouvel essai dans 1 min.`]);
  });

  it("arrêt sans passage en cours puis `run` : rien n'est lu (ni balayage, ni prise)", async () => {
    const t = transport(() => Promise.resolve());
    const h = harness(["n1"]);
    const queue = createEmailQueue({ ...h.spec, mailer: t.m });
    await queue.drain(h.deps, 20);
    expect(await queue.run(h.deps)).toEqual({ sent: 0, failed: 0 });
    expect(h.calls).toEqual({ expire: 0, claim: 0, secrets: 0 });
  });

  it("arrêt pendant le balayage (avant toute prise) : aucune prise", async () => {
    let releaseExpire: () => void = () => {};
    const h = harness(["a1"], {
      expire: () => new Promise<void>((r) => (releaseExpire = r)),
    });
    const t = transport(() => Promise.resolve());
    const queue = createEmailQueue({ ...h.spec, mailer: t.m });
    const running = queue.run(h.deps);
    await wait(5);
    const draining = queue.drain(h.deps, 1_000);
    releaseExpire();
    await draining;
    expect(await running).toEqual({ sent: 0, failed: 0 });
    expect(h.calls.claim).toBe(0);
  });

  it("file vide sans SMTP (réglage coupé ou transport absent) : balayage seul, rien pris", async () => {
    const h = harness([]);
    const t = transport(() => Promise.resolve());
    expect(await createEmailQueue({ ...h.spec, mailer: null }).run(h.deps)).toEqual({ sent: 0, failed: 0 });
    expect(
      await createEmailQueue({ ...h.spec, mailer: t.m, config: { enabled: false, reason: "ALERT_SMTP_URL absente" } as AlertEmailConfig }).run(h.deps),
    ).toEqual({ sent: 0, failed: 0 });
    expect(h.calls).toEqual({ expire: 2, claim: 0, secrets: 0 });
    expect(h.logs).toEqual([]);
  });
});
