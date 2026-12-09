// QA T14zb : cas limites des reprises du journal technique du worker.
// - `logValue` / `logJsonValue` / `logTail` : limites non finies (NaN,
//   ±Infinity) \u2192 valeur par défaut ; limites finies (0, négatives, très
//   grandes) inchangées.
// - `safeMessage` (détail des lignes « E-mail d'alerte … ») : le secret SMTP
//   ne réapparaît jamais (encodé URL, espaces multiples, coupé à 500, collé à
//   un ESC / bidi / moitié d'emoji, erreur qui n'est pas une `Error`) ;
//   drapeaux et emojis composés jamais coupés à la limite ; une seule ligne,
//   rien d'invisible.
// - Lignes réelles du worker : vrai nodemailer contre un faux serveur SMTP
//   LOCAL (127.0.0.1) qui refuse l'authentification avec une réponse piégée ;
//   ce qui est écrit en base (alerte) ne change pas.
// Aucun envoi réel, adresses example.com uniquement.
import { createServer, type Server, type Socket } from "node:net";
import { runInNewContext } from "node:vm";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import type { Database } from "@/server/db";
import { alerts } from "@/server/db/schema";
import type { Logger } from "./deps";
import { LOG_ERROR_MAX_LENGTH, LOG_VALUE_MAX_LENGTH, logJsonValue, logTail, logValue } from "./log-text";
import { createSmtpMailer } from "./mailer";
import { createAlertNotifier, type AlertMailer } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const USER = "alertes-qa@example.com";
const PASSWORD = "Qa9-smtp-t14zb-Wv";
const envWith = (password = PASSWORD, user = USER, host = "smtp.example.com:465", scheme = "smtps") => ({
  ALERT_SMTP_URL: `${scheme}://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}`,
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
const PREFIX = "E-mail d'alerte : lecture des alertes impossible (";
const SUFFIX = ").";
const HEAD = "Error: ".length;
const MAX = 500;
const mailer: AlertMailer = { send: async () => undefined };
/** Ce qui casserait une ligne de journal : contrôles, séparateurs, moitiés d'emoji, bidi. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** Séquence d'échappement écrite dans le journal (insécable). */
const ESCAPE = /(\\u[0-9a-fA-F]{4}|\\[^])/u;
const segmenter = new Intl.Segmenter("fr", { granularity: "grapheme" });

/** Vérifie les invariants d'un détail journalisé (une ligne, rien d'invisible, ≤ 500, aucun échappement coupé). */
function expectSafeDetail(detail: string) {
  expect(detail).not.toMatch(UNSAFE);
  expect(detail.length).toBeLessThanOrEqual(MAX);
  expect(/\\*$/u.exec(detail)![0].length % 2, "barre oblique orpheline en fin").toBe(0);
  expect(detail).not.toMatch(/(^|[^\\])(\\\\)*\\u[0-9a-fA-F]{0,3}$/u);
}

async function loggedDetail(error: unknown, vars: Record<string, string> = envWith()): Promise<string> {
  const errors: string[] = [];
  const logger: Logger = { info: () => undefined, warn: () => undefined, error: (m) => errors.push(m) };
  const db = {
    transaction: async () => {
      throw error;
    },
  } as unknown as Database;
  await createAlertNotifier({ config: readAlertEmailConfig(vars), mailer }).run({
    db,
    logger,
    now: () => new Date("2026-12-09T09:00:00Z"),
  });
  expect(errors).toHaveLength(1);
  const line = errors[0]!;
  expect(line.startsWith(PREFIX)).toBe(true);
  expect(line.endsWith(SUFFIX)).toBe(true);
  expect(line).not.toMatch(UNSAFE);
  const detail = line.slice(PREFIX.length, -SUFFIX.length);
  expectSafeDetail(detail);
  return detail;
}

/** Aucun morceau de `secret` d'au moins `min` unités dans `out`. */
function expectNoPiece(out: string, secret: string, min = 4) {
  for (let k = min; k <= secret.length; k++) {
    for (let i = 0; i + k <= secret.length; i++) {
      expect(out, `morceau « ${secret.slice(i, i + k)} »`).not.toContain(secret.slice(i, i + k));
    }
  }
}

/** Morceaux insécables d'un texte de journal déjà échappé : séquences `\…` et graphèmes. */
function logPieces(escaped: string): string[] {
  const out: string[] = [];
  for (const [index, part] of escaped.split(ESCAPE).entries()) {
    if (index % 2 === 1) out.push(part);
    else for (const { segment } of segmenter.segment(part)) out.push(segment);
  }
  return out;
}

/** Coupe attendue : les premiers morceaux entiers qui tiennent dans `max`. */
function greedyCut(escaped: string, max = MAX): string {
  let out = "";
  for (const piece of logPieces(escaped)) {
    if (out.length + piece.length > max) break;
    out += piece;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Limites non finies
// ---------------------------------------------------------------------------

describe("QA T14zb \u2014 limites non finies des trois fonctions", () => {
  const LONG = `début ${"x".repeat(5000)} \u001b\u202e fin`;
  const NON_FINITE = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

  it.each(NON_FINITE)("logValue(…, %s) = logValue(…) (limite par défaut, 100)", (max) => {
    for (const value of [LONG, { k: LONG }, ["a", LONG], 42, null, undefined, "", "court"]) {
      expect(logValue(value, max)).toBe(logValue(value));
    }
    expect(logValue(LONG, max)).toHaveLength(LOG_VALUE_MAX_LENGTH + 1);
  });

  it.each(NON_FINITE)("logJsonValue(…, %s) = logJsonValue(…) (limite par défaut, 100)", (max) => {
    for (const value of [LONG, { k: LONG }, ["a", LONG], [2], "2", 2, null, undefined, ""]) {
      expect(logJsonValue(value, max)).toBe(logJsonValue(value));
    }
    expect(logJsonValue(LONG, max)).toHaveLength(LOG_VALUE_MAX_LENGTH + 1);
  });

  it.each(NON_FINITE)("logTail(…, %s) = logTail(…) (limite par défaut, 300), même sur plusieurs Mo", (max) => {
    const huge = `${"y".repeat(3_000_000)}\u001b fin`;
    for (const value of [LONG, { k: LONG }, huge, "", "court"]) {
      expect(logTail(value, max)).toBe(logTail(value));
    }
    expect(logTail(huge, max)).toHaveLength(LOG_ERROR_MAX_LENGTH + 1);
    expect(logTail(huge, max).endsWith("\\u001b fin")).toBe(true);
  });

  it("limites finies inchangées : 0 et négatives \u2192 « … » seul (texte non vide), vide \u2192 vide", () => {
    for (const max of [0, -0, -1, -1000, Number.MIN_SAFE_INTEGER]) {
      expect(logValue("abc", max)).toBe("…");
      expect(logJsonValue("abc", max)).toBe("…");
      expect(logJsonValue(["abc"], max)).toBe("…");
      expect(logTail("abc", max)).toBe("…");
      expect(logValue("", max)).toBe("");
      expect(logTail("", max)).toBe("");
    }
  });

  it("limites finies inchangées : petite limite respectée, sans couper un échappement ni un emoji", () => {
    expect(logValue("ab\u001bcd", 3)).toBe("ab…");
    expect(logValue("ab\u001bcd", 8)).toBe("ab\\u001b…");
    expect(logValue("a\u{1F1EB}\u{1F1F7}b", 4)).toBe("a…");
    expect(logValue("a\u{1F1EB}\u{1F1F7}b", 5)).toBe("a\u{1F1EB}\u{1F1F7}…");
    expect(logTail("ab\u001bcd", 3)).toBe("…cd");
    expect(logTail("ab\u001bcd", 8)).toBe("…\\u001bcd");
    expect(logJsonValue("ab", 3)).toBe('"ab…');
  });

  it("très grande limite finie (Number.MAX_VALUE, MAX_SAFE_INTEGER) : texte entier, comme avant", () => {
    for (const max of [Number.MAX_VALUE, Number.MAX_SAFE_INTEGER, 1e9]) {
      expect(logValue(LONG, max)).toBe(logValue(LONG, 1_000_000));
      expect(logValue(LONG, max).endsWith("\\u001b\\u202e fin")).toBe(true);
      expect(logJsonValue(LONG, max)).toBe(`"${logValue(LONG, 1_000_000)}"`);
      expect(logTail(LONG, max)).toBe(logValue(LONG, 1_000_000));
    }
  });

  it("limite qui n'est pas un nombre (appelant JavaScript non typé) : défaut, ne lève pas", () => {
    for (const max of ["50", null, {}, Symbol("x")] as unknown as number[]) {
      expect(() => logValue(LONG, max)).not.toThrow();
      expect(() => logJsonValue(LONG, max)).not.toThrow();
      expect(() => logTail(LONG, max)).not.toThrow();
      expect(logValue(LONG, max)).toBe(logValue(LONG));
      expect(logJsonValue(LONG, max)).toBe(logJsonValue(LONG));
      expect(logTail(LONG, max)).toBe(logTail(LONG));
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Secret SMTP : jamais en clair dans le journal
// ---------------------------------------------------------------------------

describe("QA T14zb \u2014 safeMessage : le secret SMTP ne réapparaît jamais", () => {
  it("formes encodées URL (utilisateur %40, mot de passe à caractères spéciaux), adresse complète, AUTH PLAIN/LOGIN en base64", async () => {
    const password = "p@ss w/rd:Qa%9+&=";
    const vars = envWith(password);
    const encodedPw = encodeURIComponent(password);
    const encodedUser = encodeURIComponent(USER);
    const plain = Buffer.from(`\u0000${USER}\u0000${password}`).toString("base64");
    const login = Buffer.from(password).toString("base64");
    const message = [
      `url ${vars.ALERT_SMTP_URL}`,
      `user ${USER} ${encodedUser}`,
      `pw ${password} ${encodedPw}`,
      `plain ${plain} login ${login}`,
    ].join("\u001b\u202e\n");
    const detail = await loggedDetail(new Error(message), vars);
    for (const secret of [password, encodedPw, USER, encodedUser, plain, login, vars.ALERT_SMTP_URL]) expectNoPiece(detail, secret, 5);
    expect(detail).toContain("\\u001b\\u202e");
  });

  it("mot de passe à espaces multiples : masqué tel quel ; coupé par des retours à la ligne (espaces simples) : masqué aussi", async () => {
    const multi = "Qa9  smtp   t14zb\tWv";
    expect(await loggedDetail(new Error(`auth ${multi} refusée`), envWith(multi))).toBe("Error: auth *** refusée");
    const single = "Qa9 smtp t14zb Wv";
    const detail = await loggedDetail(new Error(`auth Qa9\r\n  smtp\n\tt14zb\u2028Wv refusée`), envWith(single));
    expect(detail).toBe("Error: auth *** refusée");
  });

  it("secret collé à un ESC, un bidi, une moitié d'emoji, un emoji, une barre oblique, des deux côtés", async () => {
    for (const around of ["\u001b", "\u202e", "\u2066", "\u061c", "\u200f", "\ud83e", "\udc00", "\u{1F950}", "\\", "\u0085", "\u007f"]) {
      const message = `${around}${PASSWORD}${around}${USER}${around}`;
      const detail = await loggedDetail(new Error(message));
      expectNoPiece(detail, PASSWORD);
      expectNoPiece(detail, USER);
      expect(detail.replaceAll("***", "")).not.toMatch(/Qa9|t14zb|alertes-qa/u);
    }
  });

  it("secret à cheval sur la 500e unité (ESC / bidi / moitié d'emoji / emoji devant ou derrière) : aucun morceau en clair", async () => {
    for (const [before, after] of [
      ["", ""],
      ["\u001b", "\u202e"],
      ["\ud83e", "\udc00"],
      ["\u{1F1EB}\u{1F1F7}", "\u{1F950}"],
      ["\\", "\\"],
    ]) {
      for (let pad = MAX - HEAD - PASSWORD.length - 8; pad <= MAX - HEAD + 2; pad++) {
        const detail = await loggedDetail(new Error(`${"a".repeat(pad)}${before}${PASSWORD}${after}${"b".repeat(40)}`));
        expectNoPiece(detail, PASSWORD);
        // Utilisateur juste après (plus loin que la limite) : jamais en partie non plus.
        const detail2 = await loggedDetail(new Error(`${"a".repeat(pad)}${before}${USER}${after}${PASSWORD}`));
        expectNoPiece(detail2, USER);
        expectNoPiece(detail2, PASSWORD);
      }
    }
  });

  it("secret dans le nom de l'erreur, dans un message non textuel, dans un texte levé tel quel, dans une erreur d'un autre contexte", async () => {
    const named = new Error("refus");
    named.name = `Smtp${PASSWORD}\u001b`;
    const objMessage = new Error("x");
    (objMessage as { message: unknown }).message = { toString: () => `objet ${PASSWORD}\u202e` };
    const cases: unknown[] = [
      named,
      objMessage,
      `texte levé ${PASSWORD}\u001b`,
      { toString: () => `objet ${PASSWORD}` },
      runInNewContext(`new TypeError(${JSON.stringify(`autre contexte ${PASSWORD}\u001b\u202e`)})`),
      Object.assign(Object.create(null) as object, { msg: `sans prototype ${PASSWORD}` }),
    ];
    for (const error of cases) {
      const detail = await loggedDetail(error);
      expectNoPiece(detail, PASSWORD);
      expect(detail).toContain("***");
    }
  });

  it("valeurs levées qui ne sont pas des erreurs (nombre, null, undefined, symbole, BigInt, booléen) : lisibles, une ligne", async () => {
    expect(await loggedDetail(42)).toBe("42");
    expect(await loggedDetail(null)).toBe("null");
    expect(await loggedDetail(undefined)).toBe("undefined");
    expect(await loggedDetail(Symbol("panne\u001b"))).toBe("Symbol(panne\\u001b)");
    expect(await loggedDetail(BigInt(12))).toBe("12");
    expect(await loggedDetail(false)).toBe("false");
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(await loggedDetail(revoked.proxy)).toBe("(erreur illisible)");
  });

  // DÉFAUT (non bloquant en pratique, antérieur à T14zb : déjà présent depuis
  // T14za, `namedErrorText`) : une valeur levée qui n'est pas une `Error` et
  // dont `String()` échoue (objet sans prototype) est écrite en JSON AVANT le
  // masquage. Si le mot de passe SMTP contient un guillemet `"`, une barre
  // oblique inverse ou un caractère de contrôle, JSON l'écrit autrement
  // (`\"`, `\\`, `\t`) : le masquage ne le reconnaît plus et ses morceaux
  // apparaissent en clair. Contraire au critère « le secret SMTP ne doit
  // jamais réapparaître, même partiellement ». Attendu : aucun morceau du mot
  // de passe. Obtenu : `{"msg":"auth Qa9\\"smtp-t14zb\\\\Wv-x"}` (morceaux
  // « smtp-t14zb » et « Wv-x » en clair). Piste : masquer aussi les formes
  // JSON des secrets (`JSON.stringify(secret).slice(1, -1)`).
  it.fails("objet sans prototype levé, mot de passe avec guillemet et barre oblique : aucun morceau en clair", async () => {
    const password = 'Qa9"smtp-t14zb\\Wv-x';
    const thrown = Object.assign(Object.create(null) as object, { msg: `auth ${password}` });
    const detail = await loggedDetail(thrown, envWith(password));
    expectNoPiece(detail, password);
  });

  it("brouillage aléatoire (graine fixe) : jamais le mot de passe entier, jamais d'invisible, ≤ 500, aucun échappement coupé", async () => {
    let seed = 0x14b;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const ALPHABET = ["a", "b", "u", "0", "1", "\\", " ", "\n", "\t", "\u001b", "\u202e", "\u2066", "\ud83e", "\udc00", "\u{1F950}", "\u{1F1EB}", "\u0301", "\u200d", "Qa", "9-", "sm"];
    const pick = (len: number) => Array.from({ length: len }, () => ALPHABET[rand(ALPHABET.length)]).join("");
    for (let round = 0; round < 400; round++) {
      // Mot de passe sans « * » ni moitié d'emoji (impossible dans une adresse) et d'au moins 3 unités.
      const password = `${pick(2 + rand(4))}Zq`.replace(/[\ud800-\udfff]/gu, "y");
      const message = Array.from({ length: 1 + rand(6) }, () => `${pick(rand(30))}${rand(2) ? password : ""}`).join(pick(rand(4)));
      const padded = rand(3) === 0 ? `${"p".repeat(430 + rand(80))}${message}` : message;
      const detail = await loggedDetail(new Error(padded), envWith(password));
      expect(detail, JSON.stringify({ password, padded })).not.toContain(password);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Espaces, drapeaux et emojis composés à la limite
// ---------------------------------------------------------------------------

describe("QA T14zb \u2014 safeMessage : espaces et graphèmes composés à la limite", () => {
  it("toutes les espaces (\\r \\n \\t \\v \\f NBSP U+2028/2029 U+3000 U+FEFF) regroupées en une seule ; U+0085 échappé", async () => {
    expect(await loggedDetail(new Error("a\r\n\t\v\f \u00a0\u2028\u2029\u3000\ufeffb\u0085c"))).toBe("Error: a b\\u0085c");
  });

  const COMPOSED: [string, string][] = [
    ["drapeau FR", "\u{1F1EB}\u{1F1F7}"],
    ["famille (ZWJ, 11 unités)", "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}"],
    ["drapeau Angleterre (étiquettes, 14 unités)", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"],
    ["touche 1 (keycap)", "1\ufe0f\u20e3"],
    ["main + couleur de peau", "\u{1F44B}\u{1F3FD}"],
    ["e + accent combinant", "e\u0301"],
  ];

  it.each(COMPOSED)("%s à chaque position autour de la 500e unité : entier ou absent", async (_name, grapheme) => {
    for (let pad = MAX - HEAD - grapheme.length - 3; pad <= MAX - HEAD + 1; pad++) {
      const detail = await loggedDetail(new Error(`${"x".repeat(pad)}${grapheme}${"y".repeat(30)}`));
      const room = MAX - HEAD - pad - grapheme.length;
      const kept = Math.min(pad, MAX - HEAD);
      expect(detail, `${pad}`).toBe(room >= 0 ? `Error: ${"x".repeat(pad)}${grapheme}${"y".repeat(room)}` : `Error: ${"x".repeat(kept)}`);
    }
  });

  it("suite impaire de drapeaux, ESC et bidi mêlés, coupée à la limite : drapeaux bien appariés, coupe maximale", async () => {
    for (let extra = 0; extra < 12; extra++) {
      const message = `${"z".repeat(extra)}${"\u{1F1EB}\u{1F1F7}\u001b".repeat(40)}\u{1F1E9}${"\u202e\u{1F1EA}\u{1F1F8}".repeat(20)}`;
      const detail = await loggedDetail(new Error(message));
      const full = logValue(`Error: ${message}`, 1_000_000);
      expect(detail).toBe(greedyCut(full));
      // Appariement depuis le début : aucun indicateur régional seul devant un drapeau inversé.
      expect(detail).not.toContain("\u{1F1F7}\u{1F1EB}");
    }
  });

  it("graphème démesuré (lettre + 1000 accents) levé seul : coupé entre deux points de code, 500 unités", async () => {
    const giant = `e${"\u0301".repeat(1000)}`;
    expect(await loggedDetail(giant)).toBe(giant.slice(0, MAX));
    // Précédé de « Error: » : retiré entier (ce n'est plus le premier morceau).
    expect(await loggedDetail(new Error(giant))).toBe("Error: ");
  });
});

// ---------------------------------------------------------------------------
// 4. Lignes réelles du worker : vrai nodemailer, faux SMTP local piégé
// ---------------------------------------------------------------------------

const servers: Server[] = [];
let bench: Bench | undefined;
afterEach(async () => {
  for (const s of servers.splice(0)) s.close();
  await bench?.close();
  bench = undefined;
});
afterAll(closeSharedDatabase);

/**
 * Faux SMTP local : annonce AUTH PLAIN LOGIN, puis refuse l'authentification
 * (535) avec `reply` (piégée : ESC, bidi, secret renvoyé tel quel…).
 */
async function hostileSmtp(reply: (auth: string) => string, mechanisms = "PLAIN LOGIN"): Promise<{ port: number; authLines: string[] }> {
  const state = { port: 0, authLines: [] as string[] };
  const server = createServer((socket: Socket) => {
    socket.on("error", () => {});
    socket.write("220 smtp.example.com ESMTP\r\n");
    let buffer = "";
    let loginStep = 0;
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let nl = buffer.indexOf("\r\n"); nl >= 0; nl = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        if (/^(EHLO|HELO)/i.test(line)) socket.write(`250-smtp.example.com\r\n250 AUTH ${mechanisms}\r\n`);
        else if (/^AUTH PLAIN/i.test(line)) {
          state.authLines.push(line);
          socket.write(`535 5.7.8 ${reply(line)}\r\n`);
        } else if (/^AUTH LOGIN/i.test(line)) {
          state.authLines.push(line);
          loginStep = 1;
          socket.write("334 VXNlcm5hbWU6\r\n");
        } else if (loginStep === 1) {
          state.authLines.push(line);
          loginStep = 2;
          socket.write("334 UGFzc3dvcmQ6\r\n");
        } else if (loginStep === 2) {
          state.authLines.push(line);
          loginStep = 0;
          socket.write(`535 5.7.8 ${reply(line)}\r\n`);
        } else if (/^QUIT/i.test(line)) socket.end("221 Bye\r\n");
        else socket.write("502 5.5.2 Error\r\n");
      }
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  state.port = (server.address() as { port: number }).port;
  return state;
}

describe("QA T14zb \u2014 lignes réelles « E-mail d'alerte non envoyé (…) » (nodemailer + faux SMTP local)", () => {
  it("réponse 535 piégée (ESC, bidi, secret, AUTH PLAIN en base64, moitié d'emoji remplacée) : secret masqué, échappé, une ligne ; base inchangée", async () => {
    bench = await createBench();
    const smtp = await hostileSmtp(
      (auth) =>
        `auth refusée\u001b[2K\u001b]0;titre\u0007 pour ${USER} / ${PASSWORD}\u202e ${encodeURIComponent(PASSWORD)} [${auth}]\u2066\u{1F1EB}\u{1F1F7}\u{1F950}`,
    );
    const vars = envWith(PASSWORD, USER, `127.0.0.1:${smtp.port}`, "smtp");
    const config = readAlertEmailConfig(vars);
    if (!config.enabled) throw new Error("configuration attendue");
    const stored = `Écran « Vitrine » hors ligne \u{1F950} \u{1F1EB}\u{1F1F7} ${"m".repeat(200)}`;
    await bench.handle.db.insert(alerts).values({
      clientId: bench.ids.A,
      type: "job_failed",
      message: stored,
      targetType: "job",
      targetId: "job-qa-14zb",
      details: { jobId: "job-qa-14zb", jobType: "publish" },
    });
    const [before] = await bench.handle.db.select().from(alerts).where(eq(alerts.targetId, "job-qa-14zb"));

    const notifier = createAlertNotifier({ config, mailer: createSmtpMailer(config) });
    expect(await notifier.run(bench.deps)).toEqual({ sent: 0 });
    expect(smtp.authLines.length).toBeGreaterThan(0);

    const lines = bench.logs.filter((l) => l.message.startsWith("E-mail d'alerte"));
    expect(lines).toHaveLength(1);
    const line = lines[0]!.message;
    expect(lines[0]!.level).toBe("error");
    expect(line).toMatch(/^E-mail d'alerte non envoyé \(.*\) ; nouvel essai dans \d+ min\.$/u);
    expect(line).not.toMatch(UNSAFE);
    const detail = /^E-mail d'alerte non envoyé \((.*)\) ; nouvel essai/u.exec(line)![1]!;
    expectSafeDetail(detail);
    expectNoPiece(detail, PASSWORD);
    expectNoPiece(detail, USER);
    expectNoPiece(detail, encodeURIComponent(PASSWORD));
    for (const auth of smtp.authLines) {
      for (const word of auth.split(" ")) if (word.length >= 12) expectNoPiece(detail, word, 12);
    }
    // ESC et bidi visibles comme dans le reste du journal.
    expect(detail).toContain("\\u001b[2K");
    expect(detail).toContain("\\u202e");
    expect(detail).toContain("\\u2066");
    expect(detail).toContain("\\u0007");
    expect(detail).toContain("\u{1F1EB}\u{1F1F7}\u{1F950}");

    // Base : la réservation est levée, rien d'autre ne change (message stocké compris).
    const [after] = await bench.handle.db.select().from(alerts).where(eq(alerts.targetId, "job-qa-14zb"));
    expect(after!.notifiedAt).toBeNull();
    expect(after!.notifyClaimedAt).toBeNull();
    // Seule `updated_at` peut bouger (réservation posée puis levée).
    expect({ ...after!, updatedAt: null }).toEqual({ ...before!, updatedAt: null });
    expect(after!.message).toBe(stored);
  }, 30_000);

  it("AUTH LOGIN seul, mot de passe en base64 renvoyé avec ESC et bidi : masqué, échappé, une ligne", async () => {
    bench = await createBench();
    const smtp = await hostileSmtp((auth) => `refus\u001b de ${auth}\u202e (${PASSWORD})`, "LOGIN");
    const config = readAlertEmailConfig(envWith(PASSWORD, USER, `127.0.0.1:${smtp.port}`, "smtp"));
    if (!config.enabled) throw new Error("configuration attendue");
    await bench.handle.db.insert(alerts).values({ clientId: bench.ids.A, type: "job_failed", message: "échec", targetType: "job", targetId: "job-qa-login" });
    await createAlertNotifier({ config, mailer: createSmtpMailer(config) }).run(bench.deps);
    expect(smtp.authLines[0]).toMatch(/^AUTH LOGIN/u);
    expect(smtp.authLines).toContain(Buffer.from(PASSWORD).toString("base64"));
    const line = bench.logs.find((l) => l.message.startsWith("E-mail d'alerte non envoyé ("))!.message;
    expect(line).not.toMatch(UNSAFE);
    const detail = /^E-mail d'alerte non envoyé \((.*)\) ; nouvel essai/u.exec(line)![1]!;
    expectSafeDetail(detail);
    expectNoPiece(detail, PASSWORD);
    expectNoPiece(detail, Buffer.from(PASSWORD).toString("base64"), 8);
    expect(detail).toContain("refus\\u001b de ***\\u202e (***)");
  }, 30_000);

  it("réponse 535 démesurée (secret à cheval sur la 500e unité du détail, ESC autour) : ≤ 500, aucun morceau en clair", async () => {
    bench = await createBench();
    for (let shift = 0; shift < 24; shift += 3) {
      const smtp = await hostileSmtp(() => `${"r".repeat(430 + shift)}\u001b${PASSWORD}\u202e${USER}${"s".repeat(200)}`);
      const config = readAlertEmailConfig(envWith(PASSWORD, USER, `127.0.0.1:${smtp.port}`, "smtp"));
      if (!config.enabled) throw new Error("configuration attendue");
      await bench.handle.db.insert(alerts).values({
        clientId: bench.ids.A,
        type: "job_failed",
        message: `échec ${shift}`,
        targetType: "job",
        targetId: `job-qa-${shift}`,
      });
      bench.logs.length = 0;
      await createAlertNotifier({ config, mailer: createSmtpMailer(config) }).run(bench.deps);
      const line = bench.logs.find((l) => l.message.startsWith("E-mail d'alerte non envoyé ("))!.message;
      expect(line).not.toMatch(UNSAFE);
      const detail = /^E-mail d'alerte non envoyé \((.*)\) ; nouvel essai/u.exec(line)![1]!;
      expectSafeDetail(detail);
      expectNoPiece(detail, PASSWORD);
      expectNoPiece(detail, USER);
      // Aucune alerte notée envoyée ni gardée réservée.
      const rows = await bench.handle.db.select().from(alerts);
      expect(rows.every((r) => r.notifiedAt === null && r.notifyClaimedAt === null)).toBe(true);
    }
  }, 60_000);
});
