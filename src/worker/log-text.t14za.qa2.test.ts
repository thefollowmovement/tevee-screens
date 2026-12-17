// QA T14za tour 2 : `logTail` (src/worker/log-text.ts) lit seulement la fin
// d'un texte démesuré puis la découpe ; `alignTailStart` doit placer le début
// de la partie lue pour que la découpe donne EXACTEMENT les mêmes morceaux que
// la découpe du texte entier. Chaque test compare `logTail` à un oracle qui
// découpe le texte complet (graphèmes, séquences d'échappement JSON) sans
// raccourci, avec les mêmes règles d'échappement.
import { describe, expect, it } from "vitest";
import { LOG_ERROR_MAX_LENGTH, logTail } from "./log-text";
import { splitGraphemes } from "./text";

const ELLIPSIS = "\u2026";
const FR = "\u{1F1EB}\u{1F1F7}";
const RI_F = "\u{1F1EB}";
const RI_R = "\u{1F1F7}";

// --- Oracle : découpe du texte ENTIER ---------------------------------------

const UNSAFE = /^[\p{Cc}\u2028\u2029\uD800-\uDFFF\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]$/u;
const SHORT: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };
const JSON_ESCAPE = /(\\u[0-9a-fA-F]{4}|\\[^])/u;

function escapeCp(ch: string, json: boolean): string {
  if (!json && ch === "\\") return "\\\\";
  if (!UNSAFE.test(ch)) return ch;
  return SHORT[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

function fullPieces(text: string, json: boolean): string[][] {
  const out: string[][] = [];
  const parts = json ? text.split(JSON_ESCAPE) : [text];
  parts.forEach((part, index) => {
    if (json && index % 2 === 1) {
      out.push([part]);
      return;
    }
    for (const g of splitGraphemes(part)) out.push(Array.from(g, (ch) => escapeCp(ch, json)));
  });
  return out;
}

/** Fin attendue : les derniers morceaux ENTIERS de la découpe complète. */
function oracle(value: unknown, max = LOG_ERROR_MAX_LENGTH): string {
  const json = typeof value === "object" && value !== null;
  const text = json ? JSON.stringify(value) : String(value);
  const parts = fullPieces(text, json);
  let out = "";
  for (let i = parts.length - 1; i >= 0; i--) {
    const cps = parts[i]!;
    const piece = cps.join("");
    if (out.length + piece.length <= max) {
      out = piece + out;
      continue;
    }
    if (out === "") {
      for (let at = cps.length - 1; at >= 0; at--) {
        if (out.length + cps[at]!.length > max) break;
        out = cps[at]! + out;
      }
    }
    return ELLIPSIS + out;
  }
  return out;
}

function expectSameAsFull(value: unknown, max = LOG_ERROR_MAX_LENGTH, label = "") {
  const got = logTail(value, max);
  const want = oracle(value, max);
  if (got !== want) {
    expect(JSON.stringify(got.slice(0, 40)), `${label} début`).toBe(JSON.stringify(want.slice(0, 40)));
  }
  expect(got, label).toBe(want);
}

/** Générateur pseudo-aléatoire déterministe (mulberry32). */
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

// --- Drapeaux ----------------------------------------------------------------

describe("QA T14za tour 2 — logTail : drapeaux (indicateurs régionaux)", () => {
  it("le cas du tour 1 (drapeaux × 200 + « ab ») est corrigé : même découpe que le texte entier", () => {
    const full = `${FR.repeat(200)}ab`;
    expectSameAsFull(full);
    expect([...splitGraphemes(logTail(full))].slice(-3)).toEqual([FR, "a", "b"]);
  });

  it("suites de drapeaux de toutes longueurs, tous décalages, suivies de 0 à 3 lettres", () => {
    for (let count = 140; count <= 240; count++) {
      for (const end of ["", "a", "ab", "abc"]) {
        for (const before of ["", "x", "xy", RI_F, `x${RI_R}`]) {
          expectSameAsFull(`${before}${FR.repeat(count)}${end}`, LOG_ERROR_MAX_LENGTH, `${count}/${end}/${before.length}`);
        }
      }
    }
  });

  it("nombre impair d'indicateurs (indicateur isolé en tête de suite, au milieu, en fin)", () => {
    for (let count = 150; count <= 200; count++) {
      expectSameAsFull(`${RI_F}${FR.repeat(count)}z`);
      expectSameAsFull(`${FR.repeat(count)}${RI_F}`);
      expectSameAsFull(`${FR.repeat(count)}${RI_F}z`);
      expectSameAsFull(`${RI_R.repeat(2 * count + 1)}`);
      expectSameAsFull(`${RI_R.repeat(2 * count + 1)}k`);
    }
  });

  it("suite qui commence au tout début du texte, longueur juste au-dessus / en dessous de max + marge", () => {
    for (const max of [0, 1, 2, 3, 4, 5, 10, 299, 300, 301]) {
      for (let units = max + 54; units <= max + 80; units++) {
        const flags = FR.repeat(Math.ceil(units / 4) + 1).slice(0, units - (units % 2));
        expectSameAsFull(flags, max, `max ${max} / ${flags.length}`);
        expectSameAsFull(`${flags}q`, max, `max ${max} / ${flags.length}+q`);
        expectSameAsFull(`${RI_F}${flags}`, max, `max ${max} / F+${flags.length}`);
      }
    }
  });

  it("drapeaux en forme JSON, séparés par des séquences d'échappement (l'appariement repart après chaque séquence)", () => {
    for (let count = 100; count <= 200; count += 3) {
      for (const sep of ["\n", "\\", '"', "\u001b"]) {
        expectSameAsFull({ k: `${FR.repeat(count)}${RI_F}${sep}${RI_R}${FR.repeat(count % 7)}` });
        expectSameAsFull({ k: `${RI_F}${sep}${FR.repeat(count)}${RI_F}` });
      }
    }
  });

  it("2 Mo de drapeaux (et 2 Mo d'indicateurs isolés + 1) : même résultat, < 1 s", () => {
    const huge = FR.repeat(500_000);
    const t0 = performance.now();
    const a = logTail(`${huge}ab`);
    const b = logTail(`${RI_F}${huge}`);
    const c = logTail({ k: `${huge}${RI_F}` });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(a).toBe(`${ELLIPSIS}${FR.repeat(74)}ab`);
    // Oracle sur un texte court équivalent (même fin, même parité) : la découpe complète de 2 Mo est lente.
    expect(b).toBe(oracle(`${RI_F}${FR.repeat(500)}`));
    expect(c).toBe(oracle({ k: `${FR.repeat(500)}${RI_F}` }));
  });
});

// --- Barres obliques et séquences d'échappement en forme JSON ----------------

describe("QA T14za tour 2 — logTail : séquences d'échappement JSON à la coupe", () => {
  it("barres obliques de toutes parités suivies de n, u001b, guillemet, \\uXXXX, lettre", () => {
    for (let count = 140; count <= 230; count++) {
      for (const after of ["n", "u001b", '"', "\u001b", "\u0007x", "x", "\n", "\\"]) {
        expectSameAsFull({ k: `${"\\".repeat(count)}${after}` }, LOG_ERROR_MAX_LENGTH, `${count}/${JSON.stringify(after)}`);
        expectSameAsFull({ k: `${after}${"\\".repeat(count)}` }, LOG_ERROR_MAX_LENGTH, `${JSON.stringify(after)}/${count}`);
      }
    }
  });

  it("\\uXXXX coupé à chaque position (contrôles, moitiés d'emoji isolées), y compris précédé de barres", () => {
    for (const ch of ["\u001b", "\u0000", "\u007f", "\uD83D", "\uDC00"]) {
      for (let pad = 0; pad < 14; pad++) {
        for (const prefix of ["", "\\", "\\\\", "u"]) {
          const value = { k: `${prefix}${ch.repeat(70)}${"y".repeat(pad)}` };
          expectSameAsFull(value, LOG_ERROR_MAX_LENGTH, `${ch.charCodeAt(0)}/${pad}/${prefix}`);
          // Petites limites : la tête lue tombe sur chaque position d'une séquence.
          for (const max of [0, 1, 5, 6, 7, 11, 12, 13]) expectSameAsFull(value, max, `max ${max}`);
        }
      }
    }
  });

  it("littéral « \\u0041 » dans la valeur (barre + u + chiffres, pas une séquence) répété", () => {
    for (let pad = 0; pad < 10; pad++) {
      expectSameAsFull({ k: `${"\\u0041".repeat(60)}${"z".repeat(pad)}` });
      expectSameAsFull({ k: `${"\\\\u0041\u0001".repeat(40)}${"z".repeat(pad)}` });
    }
  });

  it("2 Mo de barres obliques en forme JSON puis « n » : paire jamais coupée, < 1 s", () => {
    for (const extra of ["", "\\"]) {
      const value = { k: `${"\\".repeat(1_000_000)}${extra}n` };
      const t0 = performance.now();
      const out = logTail(value);
      expect(performance.now() - t0).toBeLessThan(1000);
      expect(out).toBe(oracle({ k: `${"\\".repeat(1000)}${extra}n` }));
      expect(/(\\+)n"\}$/.exec(out)![1]!.length % 2).toBe(0);
    }
  });

  it("2 Mo de séquences \\u001b en forme JSON : < 1 s, séquences entières", () => {
    const value = { k: `${"\u001b".repeat(330_000)}fin` };
    const t0 = performance.now();
    const out = logTail(value);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(out).toBe(oracle({ k: `${"\u001b".repeat(1000)}fin` }));
  });
});

// --- Moitiés d'emoji, graphèmes composés, texte brut -------------------------

describe("QA T14za tour 2 — logTail : moitiés d'emoji et graphèmes en tête de la partie lue", () => {
  it("emoji de 2 unités avec décalage pair / impair : jamais une moitié basse en tête", () => {
    for (let pad = 0; pad < 6; pad++) {
      for (const emoji of ["\u{1F600}", "\u{1F44B}\u{1F3FF}", "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}", "1\ufe0f\u20e3"]) {
        expectSameAsFull(`${"x".repeat(pad)}${emoji.repeat(150)}`);
        expectSameAsFull({ k: `${"x".repeat(pad)}${emoji.repeat(150)}` });
        expectSameAsFull(`${emoji.repeat(150)}${"y".repeat(pad)}`, 7);
      }
    }
  });

  it("texte brut avec barres obliques et contrôles (doublés / échappés) : même découpe", () => {
    for (let count = 300; count <= 380; count += 7) {
      expectSameAsFull(`${"\\".repeat(count)}n`);
      expectSameAsFull(`${"\n".repeat(count)}${FR}`);
      expectSameAsFull(`${"\\\n".repeat(count)}`);
    }
  });

  it("longueur juste au-dessus / en dessous de la limite (ASCII, drapeaux, JSON)", () => {
    for (let len = LOG_ERROR_MAX_LENGTH - 3; len <= LOG_ERROR_MAX_LENGTH + 70; len++) {
      expectSameAsFull("a".repeat(len));
      expectSameAsFull(`${FR}${"a".repeat(len)}`);
      expectSameAsFull({ k: "\\".repeat(len) });
    }
    expect(logTail("a".repeat(LOG_ERROR_MAX_LENGTH))).toBe("a".repeat(LOG_ERROR_MAX_LENGTH));
    expect(logTail("a".repeat(LOG_ERROR_MAX_LENGTH + 1))).toBe(`${ELLIPSIS}${"a".repeat(LOG_ERROR_MAX_LENGTH)}`);
  });
});

// --- Comparaison aléatoire à grande échelle ----------------------------------

describe("QA T14za tour 2 — logTail : comparaison aléatoire à la découpe complète", () => {
  const ALPHABET = [
    RI_F, RI_R, RI_F, RI_R, "a", "n", "u", "0", "1", "b", "\\", "\\", "\\", '"', "\n", "\u001b",
    "\u0301", "\u200d", "\u{1F468}", "\u{1F3FF}", "\ufe0f", "\uD83D", "\uDC00", "\u1100", "\u1161", "\u11a8",
    "\u0915", "\u094d", "\u0600", "\u202e", "\u2028", "e",
  ];

  it("4000 textes aléatoires (brut et JSON, limites 0 à 300) : même résultat que la découpe complète", () => {
    const random = rng(14_26);
    for (let round = 0; round < 4000; round++) {
      const max = [0, 1, 2, 5, 9, 40, 300][Math.floor(random() * 7)]!;
      const len = max + 40 + Math.floor(random() * 80);
      let text = "";
      // Suites longues d'un même symbole pour forcer la coupe dans une suite.
      while (text.length < len) {
        const sym = ALPHABET[Math.floor(random() * ALPHABET.length)]!;
        const run = random() < 0.3 ? 1 + Math.floor(random() * 60) : 1;
        text += sym.repeat(run);
      }
      expectSameAsFull(text, max, `brut #${round}`);
      expectSameAsFull({ k: text }, max, `json #${round}`);
    }
  });
});
