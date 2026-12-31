// QA T191 : `prepareSmtpRedaction` / `redactSmtpSecrets` / `safeEmailError`
// donnent EXACTEMENT le résultat d'avant le ticket. Comparaison différentielle
// avec une copie de l'ancien code (`develop` avant T191, recopié ci-dessous
// sans ses commentaires : expression globale partagée `SEARCH_RUNS` remise à
// zéro, formes recalculées à chaque appel) sur de nombreux textes et mots de
// passe tirés au hasard (graine fixe), plus la réutilisation de la fonction
// préparée sur des textes successifs et des réglages alternés.
// Faux réglages seulement (example.com), aucune connexion.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as emailConfig from "@/server/alerts/email-config";
import { prepareSmtpRedaction, redactSmtpSecrets, type AlertEmailConfig } from "@/server/alerts/email-config";
import { NBSP, NNBSP } from "@/test-utils/espaces";
import { safeEmailError } from "./notify";

// ---------------------------------------------------------------------------
// Ancien code (develop avant T191, `src/server/alerts/email-config.ts`), recopié.
// ---------------------------------------------------------------------------

const SMTP_SECRET_JSON_LEVELS = 3;

function jsonForms(secret: string): string[] {
  const forms: string[] = [];
  let current = secret;
  for (let level = 0; level < SMTP_SECRET_JSON_LEVELS; level++) {
    const next = JSON.stringify(current).slice(1, -1);
    if (next === current) break;
    forms.push(next);
    current = next;
  }
  return forms;
}

const MIN_SECRET_LENGTH = 3;

function smtpSecretForms(smtpUrl: string): string[] {
  const secrets = new Set<string>();
  secrets.add(smtpUrl);
  try {
    const url = new URL(smtpUrl);
    for (const value of [url.username, url.password]) {
      if (!value) continue;
      secrets.add(value);
      try {
        secrets.add(decodeURIComponent(value));
      } catch {
        // comme l'ancien code
      }
    }
  } catch {
    // comme l'ancien code
  }
  for (const secret of [...secrets]) for (const form of jsonForms(secret)) secrets.add(form);
  try {
    const url = new URL(smtpUrl);
    const user = decodeURIComponent(url.username);
    if (user.length >= MIN_SECRET_LENGTH) secrets.add(Buffer.from(user).toString("base64"));
    if (url.password) {
      const password = decodeURIComponent(url.password);
      secrets.add(Buffer.from(`\u0000${user}\u0000${password}`).toString("base64"));
      secrets.add(Buffer.from(password).toString("base64"));
    }
  } catch {
    // comme l'ancien code
  }
  return [...secrets].filter((s) => s.length >= MIN_SECRET_LENGTH);
}

const SEARCH_RUNS = /\\\\|(?:\s|\\[nrt])+/g;

interface SearchView {
  view: string;
  runAt: number[];
  runStart: number[];
  runEnd: number[];
}

function searchView(text: string): SearchView {
  const runAt: number[] = [];
  const runStart: number[] = [];
  const runEnd: number[] = [];
  const parts: string[] = [];
  let length = 0;
  let cursor = 0;
  SEARCH_RUNS.lastIndex = 0;
  for (let match = SEARCH_RUNS.exec(text); match !== null; match = SEARCH_RUNS.exec(text)) {
    if (match[0] === "\\\\") continue;
    parts.push(text.slice(cursor, match.index), " ");
    length += match.index - cursor + 1;
    cursor = match.index + match[0].length;
    runAt.push(length - 1);
    runStart.push(match.index);
    runEnd.push(cursor);
  }
  parts.push(text.slice(cursor));
  return { view: parts.join(""), runAt, runStart, runEnd };
}

function viewOrigin({ runAt, runStart, runEnd }: SearchView, at: number): [number, number] {
  let low = 0;
  let high = runAt.length - 1;
  let k = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (runAt[mid]! <= at) {
      k = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  if (k === -1) return [at, at + 1];
  if (runAt[k] === at) return [runStart[k]!, runEnd[k]!];
  const start = runEnd[k]! + (at - runAt[k]! - 1);
  return [start, start + 1];
}

function pushOccurrences(
  ranges: [number, number][],
  haystack: string,
  form: string,
  toRange: (at: number) => [number, number],
): void {
  let last: [number, number] | undefined;
  for (let at = haystack.indexOf(form); at !== -1; at = haystack.indexOf(form, at + 1)) {
    const [start, end] = toRange(at);
    if (last !== undefined && start <= last[1]) last[1] = end;
    else ranges.push((last = [start, end]));
  }
}

function oldRedactSmtpSecrets(text: string, smtpUrl: string): string {
  const ranges: [number, number][] = [];
  const forms = smtpSecretForms(smtpUrl);
  for (const form of forms) pushOccurrences(ranges, text, form, (at) => [at, at + form.length]);
  const viewForms = new Set(
    forms.map((form) => searchView(form).view).filter((form) => form.length >= MIN_SECRET_LENGTH && form.includes(" ")),
  );
  if (viewForms.size > 0) {
    const textView = searchView(text);
    for (const form of viewForms) {
      const lead = form.startsWith(" ") ? 1 : 0;
      const trail = form.endsWith(" ") ? 1 : 0;
      pushOccurrences(ranges, textView.view, form, (at) => [
        viewOrigin(textView, at + lead)[0],
        viewOrigin(textView, at + form.length - 1 - trail)[1],
      ]);
    }
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  let [start, end] = ranges[0]!;
  for (const [from, to] of ranges.slice(1)) {
    if (from <= end) {
      end = Math.max(end, to);
      continue;
    }
    out += `${text.slice(cursor, start)}***`;
    cursor = end;
    [start, end] = [from, to];
  }
  return `${out}${text.slice(cursor, start)}***${text.slice(end)}`;
}

// ---------------------------------------------------------------------------
// Jeux de données
// ---------------------------------------------------------------------------

const BS = "\\";

/** Générateur pseudo-aléatoire à graine fixe (mulberry32) : mêmes textes à chaque passage. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Espaces de toutes sortes, échappements JSON, barres obliques, rien. */
const SPACE_RUNS = [
  " ",
  "  ",
  NBSP,
  NNBSP,
  `${NBSP} `,
  "\t",
  "\n",
  "\r\n",
  "\u000b",
  "\u000c",
  "\u2028",
  "\u2029",
  "\u3000",
  "\u2009",
  "\ufeff",
  "\u0085",
  "\u200b",
  `${BS}n`,
  `${BS}t`,
  `${BS}r`,
  `${BS}f`,
  ` ${BS}n `,
  `${BS}${BS}n`,
  `${BS}${BS}${BS}n`,
  `${BS}u00a0`,
  "",
];

/** Mots de passe (valeur décodée) : espaces de toutes sortes, `\`, `"`, courts, longs, bords. */
const PASSWORDS = [
  "Mot de passe-qa191",
  `Mot${NBSP}de${NNBSP}passe-qa191`,
  "Mot  de\tpasse\nqa191",
  "a b",
  "ab",
  "abc",
  " x",
  "x ",
  " bord-qa191 ",
  "   ",
  "  qa ",
  `bk${BS}n qa191`,
  `bk${BS}${BS} qa191`,
  `${BS}${BS}${BS}`,
  'quo"te qa191',
  `"${BS}" qa191`,
  "nl\r\nqa191",
  "\u2028sep qa191",
  "\u3000ideo qa191",
  "\ufeffbom qa191",
  "\u0085nel qa191",
  "\u0000nul qa191",
  "\u{1f600} emoji qa191",
  "100% sûr qa191",
  "p@ss:w/rd ?#& qa191",
  "Mot de ".repeat(60),
  "z".repeat(300),
  "sanspace-qa191",
  "é",
];

const USER = "alertes-qa191@example.com";

const urlFor = (user: string, password: string) =>
  `smtps://${encodeURIComponent(user)}:${encodeURIComponent(password)}@smtp.example.com:465`;

/** Adresses écrites à la main : mal encodées, sans mot de passe, illisibles, vides. */
const RAW_URLS = [
  "smtps://alertes-qa191@example.com:%E0%A4%A@smtp.example.com:465",
  "smtps://%E0%A4%A:Mot%20de%20passe@smtp.example.com:465",
  "smtps://alertes-qa191%40example.com@smtp.example.com:465",
  "smtps://ab:cd@smtp.example.com:465",
  "smtps://jean%20dupont:Mot%C2%A0de%20passe@smtp.example.com:465",
  "smtp://u:Mot de passe brut@smtp.example.com:587",
  "pas une adresse qa191",
  "pas  une\tadresse qa191",
  "",
];

const URLS = [
  ...PASSWORDS.map((password) => urlFor(USER, password)),
  urlFor("ab", "Mot de passe-qa191"),
  urlFor("jean dupont", "x y z"),
  urlFor("", "Mot de passe-qa191"),
  ...RAW_URLS,
];

/** Pièces dont les textes sont faits : formes du secret (variées), mots ordinaires, pièges. */
function piecesFor(smtpUrl: string): string[] {
  const pieces = [smtpUrl, "auth", "refusée", ":", "{", "}", '"', BS, `${BS}${BS}`, `${BS}n`, "\u{1f600}", "\ud800", "Mot", "de", "passe"];
  try {
    const url = new URL(smtpUrl);
    for (const value of [url.username, url.password]) {
      if (!value) continue;
      pieces.push(value);
      let decoded = value;
      try {
        decoded = decodeURIComponent(value);
      } catch {
        // mal encodé : la forme brute suffit
      }
      pieces.push(
        decoded,
        JSON.stringify(decoded).slice(1, -1),
        JSON.stringify(JSON.stringify(decoded)).slice(1, -1),
        JSON.stringify({ password: decoded }),
        Buffer.from(decoded).toString("base64"),
        encodeURIComponent(decoded),
        decoded.slice(0, Math.max(1, decoded.length - 1)),
        decoded.slice(1),
        decoded.trim(),
      );
    }
  } catch {
    // adresse illisible : elle seule
  }
  return pieces;
}

/** Remplace chaque suite d'espaces par une suite tirée au hasard (autre sorte, plusieurs, échappée, aucune). */
function respace(text: string, random: () => number): string {
  return text.replace(/\s+/g, () => SPACE_RUNS[Math.floor(random() * SPACE_RUNS.length)]!);
}

function textsFor(smtpUrl: string, count: number, seed: number): string[] {
  const random = rng(seed);
  const pieces = piecesFor(smtpUrl);
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
  const texts: string[] = ["", " ", "aucun secret ici", `${BS}n`];
  for (let n = 0; n < count; n++) {
    const parts: string[] = [];
    const tokens = 1 + Math.floor(random() * 8);
    for (let k = 0; k < tokens; k++) {
      const piece = pick(pieces);
      parts.push(random() < 0.5 ? respace(piece, random) : piece, random() < 0.3 ? "" : pick(SPACE_RUNS));
    }
    texts.push(parts.join(""));
  }
  return texts;
}

/** Réglage actif construit à la main : accepte aussi les adresses que `readAlertEmailConfig` refuserait. */
const enabledConfig = (smtpUrl: string): AlertEmailConfig => ({
  enabled: true,
  smtpUrl,
  to: ["equipe@example.com"],
  from: "tevee@example.com",
  server: "smtps://smtp.example.com:465",
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("redactSmtpSecrets et prepareSmtpRedaction : résultat identique à l'ancien code", () => {
  it("copie de l'ancien code fidèle (témoin) : masque bien les cas connus", () => {
    const url = urlFor(USER, "Mot de passe-qa191");
    expect(oldRedactSmtpSecrets("auth Mot  de\npasse-qa191 refusée", url)).toBe("auth *** refusée");
    expect(oldRedactSmtpSecrets(`auth Mot${BS}nde${NBSP}passe-qa191`, url)).toBe("auth ***");
    expect(oldRedactSmtpSecrets(`x ${USER} y`, url)).toBe("x *** y");
    expect(oldRedactSmtpSecrets("rien", url)).toBe("rien");
  });

  it.each(URLS.map((url, i) => [i, url]))("réglage n°%i (%j) : textes tirés au hasard, ancien = nouveau = préparé", (i, url) => {
    const prepared = prepareSmtpRedaction(url);
    const texts = textsFor(url, 160, 1000 + i);
    let masked = 0;
    for (const text of texts) {
      const expected = oldRedactSmtpSecrets(text, url);
      if (expected !== text) masked++;
      expect(redactSmtpSecrets(text, url), JSON.stringify(text)).toBe(expected);
      expect(prepared(text), JSON.stringify(text)).toBe(expected);
    }
    // Les textes ne sont pas tous sans secret (sinon la comparaison ne prouverait rien),
    // sauf réglage sans aucune forme masquable.
    if (smtpSecretForms(url).length > 0) expect(masked).toBeGreaterThan(0);
  });

  it("chaque caractère du plan de base (U+0000 à U+FFFF) entre deux mots du secret, puis en bordure : ancien = préparé", () => {
    const url = urlFor(USER, `Mot de${NBSP}passe-qa191`);
    const prepared = prepareSmtpRedaction(url);
    for (let code = 0; code <= 0xffff; code++) {
      const c = String.fromCharCode(code);
      const text = `auth Mot${c}de passe-qa191${c}fin`;
      expect(prepared(text), `U+${code.toString(16).padStart(4, "0")}`).toBe(oldRedactSmtpSecrets(text, url));
    }
  });

  it("fonction préparée réutilisée sur des textes successifs, dans un ordre puis dans l'autre : aucun état qui fuit", () => {
    const url = urlFor(USER, `Mot${NBSP}de passe-qa191`);
    const texts = textsFor(url, 300, 7);
    const expected = texts.map((text) => oldRedactSmtpSecrets(text, url));
    const prepared = prepareSmtpRedaction(url);
    expect(texts.map((text) => prepared(text))).toEqual(expected);
    expect([...texts].reverse().map((text) => prepared(text))).toEqual([...expected].reverse());
    // Un texte très long au milieu (grande table des suites) ne change rien aux suivants.
    const long = `${"Mot de ".repeat(50_000)}Mot de passe-qa191`;
    expect(prepared(long)).toBe(oldRedactSmtpSecrets(long, url));
    expect(texts.map((text) => prepared(text))).toEqual(expected);
  });

  it("fonction préparée : un appel interrompu au milieu de la vue de recherche ne gêne pas les textes suivants", () => {
    // Faux texte (même procédé que `email-config.t144.qa2`) : lu une fois (une
    // suite d'espaces est trouvée, la lecture avance), puis sa conversion en
    // texte lève au milieu de la lecture. Une expression globale partagée
    // garderait sa position pour l'appel suivant.
    const url = `smtps://qa191:Mot${NBSP}${NBSP}de${NBSP}passe-qa191@smtp.example.com:465`;
    const prepared = prepareSmtpRedaction(url);
    let reads = 0;
    const exploding = {
      indexOf: () => -1,
      slice: (a?: number, b?: number) => " ".repeat(60).slice(a, b),
      toString: () => {
        if (++reads > 1) throw new Error("lecture interrompue");
        return `${"y".repeat(50)}   Mot de passe-qa191`;
      },
    };
    const texts = [
      // Premier texte après l'interruption : ses suites sont avant l'endroit où la lecture s'est arrêtée.
      `a Mot${BS}nde  passe-qa191 b`,
      "refusé : smtps://qa191:Mot de passe-qa191@smtp.example.com:465 fin",
      ...textsFor(url, 50, 13),
    ];
    for (let round = 0; round < 2; round++) {
      reads = 0;
      expect(() => prepared(exploding as never)).toThrow("lecture interrompue");
      for (const text of texts) expect(prepared(text), JSON.stringify(text)).toBe(oldRedactSmtpSecrets(text, url));
    }
    expect(prepared(texts[0]!)).toBe("a *** b");
    expect(prepared(texts[1]!)).toBe("refusé : *** fin");
  });

  it("réglages alternés : plusieurs fonctions préparées appelées en alternance, chacune son résultat", () => {
    const urls = [
      urlFor(USER, "Mot de passe-qa191"),
      urlFor("autre-qa191@example.com", `pw${NNBSP}ab`),
      urlFor(USER, "sanspace-qa191"),
      "pas une adresse qa191",
      urlFor(USER, " bord-qa191 "),
    ];
    const prepared = urls.map((url) => prepareSmtpRedaction(url));
    const random = rng(42);
    const pool = urls.flatMap((url, i) => textsFor(url, 40, 500 + i));
    for (let n = 0; n < 2000; n++) {
      const k = Math.floor(random() * urls.length);
      const text = pool[Math.floor(random() * pool.length)]!;
      expect(prepared[k]!(text), `réglage ${k} ${JSON.stringify(text)}`).toBe(oldRedactSmtpSecrets(text, urls[k]!));
    }
  });

  it("préparée deux fois pour la même adresse : deux fonctions indépendantes, même résultat", () => {
    const url = urlFor(USER, "Mot de passe-qa191");
    const a = prepareSmtpRedaction(url);
    const b = prepareSmtpRedaction(url);
    expect(a).not.toBe(b);
    for (const text of textsFor(url, 50, 9)) expect(a(text)).toBe(b(text));
  });

  it("formes calculées une seule fois par fonction préparée, quel que soit le nombre de textes", () => {
    const url = urlFor(USER, "Mot de passe-qa191");
    // Textes tirés avant l'espion (`piecesFor` lit lui-même `decodeURIComponent`).
    const texts = textsFor(url, 100, 11);
    const decode = vi.spyOn(globalThis, "decodeURIComponent");
    const prepared = prepareSmtpRedaction(url);
    const once = decode.mock.calls.length;
    expect(once).toBeGreaterThan(0);
    for (const text of texts) prepared(text);
    expect(decode.mock.calls.length).toBe(once);
  });

  it("textes très longs (plusieurs Mo, base64, JSON, URL encodée, `\\n` échappés) : ancien = préparé", () => {
    const password = `Mot${NBSP}de passe-qa191`;
    const url = urlFor(USER, password);
    const prepared = prepareSmtpRedaction(url);
    const random = rng(3);
    const filler = textsFor(url, 20_000, 3).join(" ");
    const texts = [
      filler,
      `${"x".repeat(2 * 1024 * 1024)}Mot${BS}nde${BS}tpasse-qa191`,
      `${"Mot de ".repeat(200_000)}passe-qa191`,
      `${`${BS}${BS}n `.repeat(200_000)}Mot de passe-qa191`,
      `${Buffer.from(password).toString("base64").repeat(10_000)}`,
      `${encodeURIComponent(password).repeat(10_000)}`,
      respace(filler, random),
    ];
    for (const text of texts) expect(prepared(text)).toBe(oldRedactSmtpSecrets(text, url));
  });
});

describe("safeEmailError : détail identique à l'ancien code (même chaîne, ancien masquage)", () => {
  /** Ancien `safeEmailError` : même chaîne, `redactSmtpSecrets` d'avant appelé à chaque masquage. */
  const withOldRedaction = <T>(run: () => T): T => {
    const spy = vi
      .spyOn(emailConfig, "prepareSmtpRedaction")
      .mockImplementation((smtpUrl) => (text) => oldRedactSmtpSecrets(text, smtpUrl));
    try {
      return run();
    } finally {
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    }
  };

  const errorsFor = (texts: string[]): unknown[] =>
    texts.flatMap((text, i) => [new Error(text), i % 3 === 0 ? text : { response: text, code: 535 }]);

  it.each(URLS.filter((_, i) => i % 3 === 0).map((url, i) => [i, url]))("réglage n°%i (%j) : erreurs tirées au hasard", (i, url) => {
    const config = enabledConfig(url);
    const errors = errorsFor(textsFor(url, 60, 2000 + i));
    const extras = ["lien-qa191", "https://app.example.com/invitation/jeton-qa191"];
    const now = errors.map((error, k) => safeEmailError(error, config, k % 4 === 0 ? extras : []));
    const before = withOldRedaction(() => errors.map((error, k) => safeEmailError(error, config, k % 4 === 0 ? extras : [])));
    expect(now).toEqual(before);
  });

  it("une erreur très longue (coupée à 500) et une erreur avec moitiés d'emoji : même détail", () => {
    const url = urlFor(USER, `Mot${NBSP}de passe-qa191`);
    const config = enabledConfig(url);
    const errors = [
      new Error(`${"bla ".repeat(300)}Mot de\npasse-qa191 ${"x".repeat(1000)}`),
      new Error(`Mot de pa\ud800sse-qa191 refusée \ud83d\ude00 ${BS}ud800`),
      new Error(`Mot de${BS}npasse-qa191 \u001b[31m rouge \u202e`),
    ];
    const now = errors.map((error) => safeEmailError(error, config));
    expect(withOldRedaction(() => errors.map((error) => safeEmailError(error, config)))).toEqual(now);
  });

  it("chaîne entière (pas seulement le masquage) : un mot de passe écrit tel quel dans l'erreur n'est jamais dans le détail", () => {
    // La comparaison ci-dessus ne remplace que le masquage : une erreur dans la
    // chaîne de `safeEmailError` (un masquage sauté…) serait la même des deux côtés.
    for (const password of ["Mot de passe-qa191", "sanspace-qa191", `Mot${NBSP}de passe-qa191`]) {
      const url = urlFor(USER, password);
      const config = enabledConfig(url);
      const random = rng(77);
      const words = ["auth", "refusée", "535", ":", "{", "x", "\u{1f600}", "\ud800"];
      for (let n = 0; n < 300; n++) {
        const parts = Array.from({ length: 1 + Math.floor(random() * 6) }, () => words[Math.floor(random() * words.length)]!);
        parts.splice(Math.floor(random() * (parts.length + 1)), 0, password);
        const text = parts.join(random() < 0.5 ? " " : "\n");
        for (const error of [new Error(text), text]) {
          const detail = safeEmailError(error, config);
          expect(detail, JSON.stringify(text)).not.toContain(password);
          expect(detail, JSON.stringify(text)).toContain("***");
        }
      }
    }
  });

  it("une seule préparation par appel, même pour une erreur longue avec beaucoup de masquages", () => {
    const url = urlFor(USER, `Mot${NBSP}de passe-qa191`);
    const prepare = vi.spyOn(emailConfig, "prepareSmtpRedaction");
    safeEmailError(new Error(`${"Mot de passe-qa191 \ud800 ".repeat(200)}`), enabledConfig(url));
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});
