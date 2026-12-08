// QA T14y — `src/worker/log-text.ts` (journal technique du worker), cas limites.
//
// 1. Propriétés sur des entrées générées (générateur pseudo-aléatoire à graine
//    fixe : mêmes entrées à chaque lancement) : pour `logValue`, `logJsonValue`
//    et `logError`, toute sortie est au plus `max` unités suivies de « … »,
//    sans caractère de contrôle / bidirectionnel / moitié d'émoji brut, coupée
//    entre deux séquences d'échappement ENTIÈRES (jamais `\u0…` ni `\`
//    orphelin), au bord d'un graphème du texte d'origine, sans couper plus tôt
//    que nécessaire, et l'échappement est sans perte (on retrouve exactement le
//    texte d'origine en le relisant).
// 2. Limites exactes (99 / 100 / 101 unités ; 299 / 300 / 301 pour les
//    erreurs), séquences d'échappement de 2 et 6 unités à cheval sur la limite.
// 3. Combinaisons : texte déjà JSON contenant `\\`, guillemets ; valeurs non
//    textuelles bizarres.
// 4. Aucun caractère invisible brut dans les fichiers de code du ticket.
//
// Aucun caractère invisible brut dans CE fichier : tout est écrit en `\u…`.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LOG_ERROR_MAX_LENGTH, LOG_VALUE_MAX_LENGTH, logError, logJsonValue, logValue } from "./log-text";

const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const BIG = 1e9;
const graphemes = new Intl.Segmenter("fr", { granularity: "grapheme" });

// --- Outils --------------------------------------------------------------------------

/** Générateur pseudo-aléatoire à graine fixe (mulberry32) : tests reproductibles. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Morceaux piégés : contrôles, C1, DEL, bidi, séparateurs, moitiés d'émoji, émojis composés, accents, barres obliques, faux échappements. */
const ATOMS = [
  "a",
  "b",
  "Z",
  " ",
  "é",
  "e\u0301",
  "\u0301",
  "\\",
  "\\\\",
  '"',
  "u",
  "0",
  "f",
  "\n",
  "\r",
  "\r\n",
  "\t",
  "\u0000",
  "\u0008",
  "\u001b",
  "\u001b[2K",
  "\u007f",
  "\u0085",
  "\u009b",
  "\u2028",
  "\u2029",
  "\u202a",
  "\u202b",
  "\u202c",
  "\u202d",
  "\u202e",
  "\u2066",
  "\u2067",
  "\u2068",
  "\u2069",
  "\u200e",
  "\u200f",
  "\u061c",
  "\u200d",
  "\u200c",
  "\ufeff",
  "\ud83d",
  "\ude00",
  "\u{1F600}",
  "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}",
  "\u{1F1EB}\u{1F1F7}",
  "\u{1F44D}\u{1F3FD}",
  "…",
  "«",
  "\\n",
  "\\u001b",
  "\\u0",
  "\\u202e",
  "aaaaaaaaaa",
];

function randomText(next: () => number): string {
  let s = "";
  // Une fois sur deux : un préfixe qui amène le texte tout près de la limite.
  if (next() < 0.5) s += "a".repeat(80 + Math.floor(next() * 25));
  const n = Math.floor(next() * 60);
  for (let i = 0; i < n; i++) s += ATOMS[Math.floor(next() * ATOMS.length)]!;
  return s;
}

/**
 * Découpe un texte affiché en séquences d'échappement ENTIÈRES et en points de
 * code ; renvoie `null` si le texte contient un échappement incomplet (`\u0`,
 * `\` final orphelin…).
 */
function tokens(shown: string): string[] | null {
  const re = /\\u[0-9a-fA-F]{4}|\\[\\"bfnrt/]|[^\\]/uy;
  const out: string[] = [];
  re.lastIndex = 0;
  while (re.lastIndex < shown.length) {
    const m = re.exec(shown);
    if (!m) return null;
    out.push(m[0]);
  }
  return out;
}

/** Relit un texte affiché (forme brute ou entre guillemets) : le texte d'origine. */
function unescape(shown: string): string {
  const t = tokens(shown);
  if (t === null) throw new Error(`échappement incomplet : ${JSON.stringify(shown)}`);
  return t
    .map((x) => {
      if (!x.startsWith("\\")) return x;
      if (x.startsWith("\\u")) return String.fromCharCode(parseInt(x.slice(2), 16));
      return ({ "\\\\": "\\", '\\"': '"', "\\n": "\n", "\\r": "\r", "\\t": "\t" } as Record<string, string>)[x] ?? `?${x}`;
    })
    .join("");
}

/** Bornes des graphèmes du texte d'origine (indices en unités UTF-16). */
function boundaries(s: string): number[] {
  const out = [0];
  for (const { index, segment } of graphemes.segment(s)) out.push(index + segment.length);
  return out;
}

/** Une sortie sûre : bornée, sans caractère dangereux, sans échappement incomplet. */
function expectSafe(out: string, max: number, ctx: string) {
  expect(out, ctx).not.toMatch(UNSAFE);
  const body = out.endsWith("…") ? out.slice(0, -1) : out;
  expect(body.length, ctx).toBeLessThanOrEqual(max);
  expect(tokens(body), ctx).not.toBeNull();
}

/**
 * Propriétés d'un texte brut (`logValue`, `logError`) : ligne sûre, coupure
 * franche au bord d'un graphème (sauf premier graphème démesuré, coupé entre
 * deux points de code échappés entiers), aucune coupe plus tôt que nécessaire,
 * échappement sans perte.
 */
function checkRaw(s: string, out: string, full: string, max: number) {
  const ctx = `entrée ${JSON.stringify(s)} → ${JSON.stringify(out)} (max ${max})`;
  expectSafe(out, max, ctx);
  expectSafe(full, BIG, ctx);
  expect(unescape(full), ctx).toBe(s); // sans perte
  if (full.length <= max) {
    expect(out, ctx).toBe(full);
    return;
  }
  expect(out.endsWith("…"), ctx).toBe(true);
  const body = out.slice(0, -1);
  expect(full.startsWith(body), ctx).toBe(true);
  // Coupe entre deux échappements entiers DU TEXTE COMPLET (jamais `\\` coupé en `\`).
  const fullTokens = tokens(full)!;
  const cuts = new Set<number>([0]);
  let n = 0;
  for (const t of fullTokens) cuts.add((n += t.length));
  expect(cuts.has(body.length), ctx).toBe(true);
  const kept = unescape(body);
  expect(s.startsWith(kept), ctx).toBe(true);
  const b = boundaries(s);
  const first = b[1] ?? 0;
  if (kept.length >= first) {
    expect(b, ctx).toContain(kept.length); // jamais un émoji / une lettre accentuée coupés
    const nextEnd = b.find((x) => x > kept.length)!;
    const nextShown = logValue(s.slice(kept.length, nextEnd), BIG);
    expect(body.length + nextShown.length, `${ctx} : coupé trop tôt`).toBeGreaterThan(max);
  } else {
    // Premier graphème démesuré : coupé entre deux points de code (échappés entiers).
    // Point de code suivant (une moitié d'émoji isolée compte pour un point de code).
    const nextShown = logValue(String.fromCodePoint(s.codePointAt(kept.length)!), BIG);
    expect(body.length + nextShown.length, `${ctx} : coupé trop tôt`).toBeGreaterThan(max);
  }
}

// --- 1. Propriétés ---------------------------------------------------------------------

describe("QA T14y — propriétés sur 6 000 entrées générées", () => {
  it("logValue (texte brut, limite 100) : sûr, borné, coupe franche au bord d'un graphème, sans perte", () => {
    const next = rng(14);
    for (let i = 0; i < 2000; i++) {
      const s = randomText(next);
      checkRaw(s, logValue(s), logValue(s, BIG), LOG_VALUE_MAX_LENGTH);
    }
  });

  it("logValue avec des limites quelconques (1 à 120) : mêmes propriétés", () => {
    const next = rng(202);
    for (let i = 0; i < 1500; i++) {
      const s = randomText(next);
      const max = 1 + Math.floor(next() * 120);
      checkRaw(s, logValue(s, max), logValue(s, BIG), max);
    }
  });

  it("logError (message d'erreur, limite 300) : mêmes propriétés", () => {
    const next = rng(300);
    for (let i = 0; i < 500; i++) {
      const s = randomText(next) + randomText(next) + randomText(next) + randomText(next);
      checkRaw(s, logError(new Error(s)), logValue(s, BIG), LOG_ERROR_MAX_LENGTH);
      expect(logError(s)).toBe(logError(new Error(s)));
    }
  });

  it("logJsonValue(texte) : entre guillemets, sûr, borné, coupe franche, relu à l'identique", () => {
    const next = rng(5);
    for (let i = 0; i < 1000; i++) {
      const s = randomText(next);
      const out = logJsonValue(s);
      const full = logJsonValue(s, BIG);
      const ctx = `entrée ${JSON.stringify(s)} → ${JSON.stringify(out)}`;
      expectSafe(out, LOG_VALUE_MAX_LENGTH, ctx);
      expect(full.startsWith('"') && full.endsWith('"'), ctx).toBe(true);
      expect(unescape(full.slice(1, -1)), ctx).toBe(s);
      // Le texte JSON affiché se relit comme du JSON : la même valeur exactement.
      expect(JSON.parse(full), ctx).toBe(s);
      if (full.length <= LOG_VALUE_MAX_LENGTH) {
        expect(out, ctx).toBe(full);
        continue;
      }
      const body = out.slice(0, -1);
      expect(out.endsWith("…"), ctx).toBe(true);
      expect(full.startsWith(body), ctx).toBe(true);
      const kept = unescape(body.slice(1));
      expect(s.startsWith(kept), ctx).toBe(true);
      expect(boundaries(s), ctx).toContain(kept.length);
      const nextEnd = boundaries(s).find((x) => x > kept.length);
      const nextLen = nextEnd === undefined ? 1 : logJsonValue(s.slice(kept.length, nextEnd), BIG).length - 2;
      expect(body.length + nextLen, `${ctx} : coupé trop tôt`).toBeGreaterThan(LOG_VALUE_MAX_LENGTH);
    }
  });

  it("forme JSON (objet, tableau) : sûr, borné, coupé entre deux échappements JSON entiers, relu à l'identique", () => {
    const next = rng(77);
    for (let i = 0; i < 1000; i++) {
      const s = randomText(next);
      const values: [string, unknown, (v: unknown, max?: number) => string][] = [
        ["objet / logValue", { [randomText(next).slice(0, 5)]: s, n: 1 }, logValue],
        ["tableau / logJsonValue", [s, 2, null], logJsonValue],
        ["objet / logJsonValue", { k: [s] }, logJsonValue],
      ];
      for (const [what, v, f] of values) {
        const out = f(v);
        const full = f(v, BIG);
        const ctx = `${what} ${JSON.stringify(v)} → ${JSON.stringify(out)}`;
        expectSafe(out, LOG_VALUE_MAX_LENGTH, ctx);
        expectSafe(full, BIG, ctx);
        // Les échappements ajoutés (bidi, U+2028, DEL, C1) sont du JSON valide : la valeur se relit telle quelle.
        expect(JSON.parse(full), ctx).toEqual(v);
        if (full.length <= LOG_VALUE_MAX_LENGTH) {
          expect(out, ctx).toBe(full);
          continue;
        }
        const body = out.slice(0, -1);
        expect(full.startsWith(body), ctx).toBe(true);
        const cuts = new Set<number>([0]);
        let n = 0;
        for (const t of tokens(full)!) cuts.add((n += t.length));
        expect(cuts.has(body.length), ctx).toBe(true);
      }
    }
  });
});

// --- 2. Limites exactes ----------------------------------------------------------------

describe("QA T14y — limites exactes", () => {
  const a = (n: number) => "a".repeat(n);

  it.each<[string, string, string]>([
    ["99 « a »", a(99), a(99)],
    ["100 « a »", a(100), a(100)],
    ["101 « a »", a(101), `${a(100)}…`],
    ["99 « a » + « é » composé (2 unités) : 101 → la lettre accentuée part entière", `${a(99)}e\u0301`, `${a(99)}…`],
    ["98 « a » + « é » composé : 100 pile", `${a(98)}e\u0301`, `${a(98)}e\u0301`],
  ])("%s", (_t, input, shown) => {
    expect(logValue(input)).toBe(shown);
  });

  // Échappements de 2 unités : `\n`, `\t`, `\r`, `\\`.
  it.each([
    ["\n", "\\n"],
    ["\t", "\\t"],
    ["\r", "\\r"],
    ["\\", "\\\\"],
  ])("échappement de 2 unités %j à cheval sur la limite (98 / 99 / 100 « a » avant)", (ch, esc) => {
    expect(logValue(`${a(98)}${ch}`)).toBe(`${a(98)}${esc}`); // 100 pile
    expect(logValue(`${a(99)}${ch}`)).toBe(`${a(99)}…`); // 101 : retiré entier
    expect(logValue(`${a(100)}${ch}`)).toBe(`${a(100)}…`);
    expect(logValue(`${a(97)}${ch}b`)).toBe(`${a(97)}${esc}b`); // 100 pile
    expect(logValue(`${a(98)}${ch}b`)).toBe(`${a(98)}${esc}…`); // 101 : l'échappement tient, « b » non
    expect(logValue(`${a(99)}${ch}b`)).toBe(`${a(99)}…`);
  });

  // Échappements de 6 unités : `\u001b`, `\u202e`, `\u2028`, moitié d'émoji, C1.
  it.each([
    ["\u001b", "\\u001b"],
    ["\u202e", "\\u202e"],
    ["\u2028", "\\u2028"],
    ["\ud83d", "\\ud83d"],
    ["\u0085", "\\u0085"],
    ["\u007f", "\\u007f"],
  ])("échappement de 6 unités %j à cheval sur la limite (94 à 99 « a » avant)", (ch, esc) => {
    expect(logValue(`${a(94)}${ch}`)).toBe(`${a(94)}${esc}`); // 100 pile
    for (let k = 95; k <= 100; k++) expect(logValue(`${a(k)}${ch}`)).toBe(`${a(k)}…`);
    expect(logValue(`${a(93)}${ch}b`)).toBe(`${a(93)}${esc}b`); // 100 pile
    expect(logValue(`${a(94)}${ch}b`)).toBe(`${a(94)}${esc}…`);
    for (let k = 95; k <= 99; k++) expect(logValue(`${a(k)}${ch}b`)).toBe(`${a(k)}…`);
  });

  it("deux échappements collés à cheval : le premier tient entier, le second part entier", () => {
    expect(logValue(`${a(92)}\n\u001b`)).toBe(`${a(92)}\\n\\u001b`); // 100 pile
    expect(logValue(`${a(93)}\n\u001b`)).toBe(`${a(93)}\\n…`);
    expect(logValue(`${a(97)}\\\\`)).toBe(`${a(97)}\\\\…`); // 97 + 2 + 2 = 101 : une barre affichée (doublée) sur deux
  });

  it("CR LF (un seul graphème) : jamais séparé (« \\r » sans « \\n »)", () => {
    expect(logValue(`${a(96)}\r\n`)).toBe(`${a(96)}\\r\\n`);
    expect(logValue(`${a(97)}\r\n`)).toBe(`${a(97)}…`);
    expect(logValue(`${a(98)}\r\n`)).toBe(`${a(98)}…`);
  });

  it("logJsonValue : guillemets compris dans les 100 unités, `\\\"` jamais coupé", () => {
    expect(logJsonValue(a(98))).toBe(`"${a(98)}"`); // 100 pile
    expect(logJsonValue(a(99))).toBe(`"${a(99)}…`); // guillemet fermant retiré
    expect(logJsonValue(`${a(97)}"`)).toBe(`"${a(97)}\\"…`);
    expect(logJsonValue(`${a(98)}"`)).toBe(`"${a(98)}…`);
    expect(logJsonValue(`${a(96)}"`)).toBe(`"${a(96)}\\""`); // 100 pile
  });

  it("logError : 299 / 300 / 301 unités, échappement de 6 unités à cheval sur 300", () => {
    const e = (n: number) => "e".repeat(n);
    expect(logError(new Error(e(299)))).toBe(e(299));
    expect(logError(new Error(e(300)))).toBe(e(300));
    expect(logError(new Error(e(301)))).toBe(`${e(300)}…`);
    expect(logError(new Error(`${e(294)}\u001b`))).toBe(`${e(294)}\\u001b`);
    expect(logError(new Error(`${e(295)}\u001b`))).toBe(`${e(295)}…`);
    expect(logError(new Error(`${e(299)}\\`))).toBe(`${e(299)}…`);
  });

  it("forme JSON d'un objet : `\\\\` et `\\\"` jamais coupés en deux, quelle que soit la position", () => {
    for (let k = 80; k <= 100; k++) {
      const out = logValue({ a: `${"x".repeat(k)}\\"\\\u001b"` });
      expectSafe(out, LOG_VALUE_MAX_LENGTH, `k=${k} ${JSON.stringify(out)}`);
    }
    // 6 + 92 = 98 ; `\\` (2 unités) tient pile, `\"` non.
    expect(logValue({ a: `${"x".repeat(92)}\\"` })).toBe(`{"a":"${"x".repeat(92)}\\\\…`);
    expect(logValue({ a: `${"x".repeat(93)}\\"` })).toBe(`{"a":"${"x".repeat(93)}…`);
  });
});

// --- 3. Combinaisons et valeurs bizarres -----------------------------------------------

describe("QA T14y — combinaisons et valeurs non textuelles", () => {
  it("texte brut qui ressemble à du JSON (avec `\\n` littéral, `\\\\`, guillemets) : barres doublées, distinct du vrai saut de ligne", () => {
    const literal = '{"a":"x\\ny","b":"\\\\"}'; // barres obliques littérales
    const shown = logValue(literal);
    expect(shown).toBe('{"a":"x\\\\ny","b":"\\\\\\\\"}');
    expect(unescape(shown)).toBe(literal);
    expect(logValue('{"a":"x\ny"}')).toBe('{"a":"x\\ny"}'); // vrai saut de ligne
    expect(shown).not.toBe(logValue('{"a":"x\ny"}'));
  });

  it("la même chaîne en texte brut, entre guillemets et dans un objet : trois formes sûres, aucune ambiguïté", () => {
    const s = 'a\\"b\n\u202e';
    expect(logValue(s)).toBe('a\\\\"b\\n\\u202e');
    expect(logJsonValue(s)).toBe('"a\\\\\\"b\\n\\u202e"');
    expect(logValue({ s })).toBe('{"s":"a\\\\\\"b\\n\\u202e"}');
    expect(JSON.parse(logJsonValue(s))).toBe(s);
  });

  it("caractères bidi et séparateurs dans les CLÉS d'un objet et d'un objet sans prototype : échappés", () => {
    const o = Object.create(null) as Record<string, number>;
    o["k\u202e\u2066\u2028"] = 1;
    expect(logValue(o)).toBe('{"k\\u202e\\u2066\\u2028":1}');
    expect(logJsonValue(o)).toBe('{"k\\u202e\\u2066\\u2028":1}');
  });

  it.each<[string, unknown, string]>([
    ["String objet", new String("a\n\u202e"), '"a\\n\\u202e"'],
    ["Number objet", new Number(2), "2"],
    ["toJSON qui renvoie un texte piégé", { toJSON: () => "x\u202e\n\\" }, '"x\\u202e\\n\\\\"'],
    ["Symbol à description piégée", Symbol("s\n\u202e"), "Symbol(s\\n\\u202e)"],
    ["BigInt dans un objet", { n: BigInt(1) }, "(valeur illisible)"],
    ["date invalide", new Date(Number.NaN), "null"],
    ["date valide", new Date("2026-03-29T01:30:00Z"), '"2026-03-29T01:30:00.000Z"'],
    ["undefined", undefined, "undefined"],
    ["NaN", Number.NaN, "NaN"],
    ["-0", -0, "0"],
    ["Infinity", Number.POSITIVE_INFINITY, "Infinity"],
    ["vrai", true, "true"],
    ["tableau à trous (texte brut)", [1, , "\n"], "1,,\\n"],
  ])("logValue(%s)", (_t, value, shown) => {
    expect(logValue(value)).toBe(shown);
  });

  it.each<[string, unknown, string]>([
    ["texte vide", "", '""'],
    ["tableau avec undefined et trou", [undefined, , "\u202e"], '[null,null,"\\u202e"]'],
    ["tableau de tableaux", [["2"], [2]], '[["2"],[2]]'],
    ["tableau avec moitié d'émoji", ["\ud83d"], '["\\ud83d"]'],
    ["tableau avec DEL et C1", ["\u007f\u0085"], '["\\u007f\\u0085"]'],
    ["Symbol", Symbol("x"), "Symbol(x)"],
    ["undefined", undefined, "undefined"],
  ])("logJsonValue(%s)", (_t, value, shown) => {
    expect(logJsonValue(value)).toBe(shown);
  });

  it("fonction dont le texte source tient sur plusieurs lignes : une seule ligne, bornée", () => {
    const f = function piege(x: number) {
      return x + 1;
    };
    const out = logValue(f);
    expectSafe(out, LOG_VALUE_MAX_LENGTH, JSON.stringify(out));
    expect(out).not.toContain("\n");
  });

  it("getter qui lève, toJSON qui lève, objet circulaire : « (valeur illisible) », jamais d'exception", () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    const getter = Object.defineProperty({}, "x", {
      enumerable: true,
      get() {
        throw new Error("piège");
      },
    });
    for (const v of [loop, getter, { toJSON: () => { throw new Error("piège"); } }]) {
      expect(logValue(v)).toBe("(valeur illisible)");
      expect(logJsonValue(v)).toBe("(valeur illisible)");
      expect(logError(v)).toBe("(valeur illisible)");
    }
  });

  it("logError : objet non-Error avec un message piégé → forme JSON sûre ; Error au message vide → texte vide", () => {
    expect(logError({ message: "m\n\u202e" })).toBe('{"message":"m\\n\\u202e"}');
    expect(logError(new Error(""))).toBe("");
    expect(logError(null)).toBe("null");
    expect(logError(undefined)).toBe("undefined");
  });

  it("logError : texte démesuré (1 000 000 unités, toutes piégées) → 300 unités au plus, sûr", () => {
    const out = logError(new Error("\u202e\n\ud83d\\".repeat(250_000)));
    expectSafe(out, LOG_ERROR_MAX_LENGTH, out.slice(0, 50));
    expect(out.endsWith("…")).toBe(true);
  });

  // NON BLOQUANT (même comportement qu'avant T14y : `error.message` était déjà
  // lu tel quel) : une Error dont `message` est un accesseur qui lève fait
  // lever `logError` lui-même. Dans un `catch` du worker (collectNow, liste
  // illisible), l'avertissement deviendrait alors une erreur de la tâche.
  // Les erreurs de Xibo sont nos propres classes : cas théorique.
  it.fails("logError : Error dont `message` lève → jamais d'exception", () => {
    class Piege extends Error {
      override get message(): string {
        throw new Error("piège");
      }
    }
    expect(() => logError(new Piege())).not.toThrow();
  });

  // NON BLOQUANT (même comportement qu'avant T14y) : `instanceof` sur un
  // proxy révoqué lève ; `logValue(proxy)` est protégé, `logError(proxy)` non.
  it.fails("logError : proxy révoqué → jamais d'exception", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => logError(proxy)).not.toThrow();
  });
});

// --- 4. Aucun caractère invisible brut dans les fichiers du ticket --------------------

describe("QA T14y — aucun caractère invisible brut dans le code du ticket", () => {
  const root = path.resolve(__dirname, "../..");
  /** Contrôles (hors tabulation et fin de ligne), bidi, séparateurs, espaces de largeur nulle, BOM, ZWNJ / ZWJ isolés. */
  const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\u2028\u2029\ufeff\u00ad]/u;

  it.each([
    "src/worker/log-text.ts",
    "src/worker/jobs/campaign.ts",
    "src/worker/jobs/express.ts",
    "src/worker/jobs/fullscreen-content.ts",
    "src/worker/log-text.t14y.qa.test.ts",
    "src/worker/journal-xibo.t14y.qa.test.ts",
  ])("%s", (file) => {
    const lines = readFileSync(path.join(root, file), "utf8").split("\n");
    const bad = lines.flatMap((l, i) => (INVISIBLE.test(l.replace(/\r$/, "")) ? [`${file}:${i + 1}`] : []));
    expect(bad).toEqual([]);
  });

  it.each(["src/worker/log-text.t14y.test.ts", "src/worker/express-journal.t14y.test.ts", "src/worker/jobs/fullscreen-content.t14y.test.ts"])(
    "%s (tests du développeur) : pas de contrôle ni de bidi brut",
    (file) => {
      // Le ZWJ brut dans un émoji famille visible est toléré ici (seul cas trouvé).
      const BIDI_OR_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029\ufeff]/u;
      const lines = readFileSync(path.join(root, file), "utf8").split("\n");
      expect(lines.flatMap((l, i) => (BIDI_OR_CONTROL.test(l) ? [`${file}:${i + 1}`] : []))).toEqual([]);
    },
  );
});
