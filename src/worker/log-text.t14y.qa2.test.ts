// QA T14y, tour 2 — arrêt anticipé de la coupe du journal du worker
// (`src/worker/log-text.ts`, générateurs `pieces` / `quoted`, `fit`) et
// générateur partagé `splitGraphemes` (`src/server/text.ts`).
//
// - La découpe en graphèmes n'est lue que jusqu'à la limite : on compte les
//   graphèmes réellement demandés à `splitGraphemes` (module `./text` espionné)
//   et on vérifie que le générateur est refermé.
// - Limites : pile sur une frontière, guillemet final qui ne tient pas, premier
//   graphème démesuré, limite 0 / négative, texte vide.
// - Très grosses valeurs (5 millions de caractères) : résultat borné, borne de
//   temps très large seulement (pas de test de vitesse instable).
//
// Aucun caractère invisible brut dans CE fichier : tout est écrit en `\u…`.
import { beforeEach, describe, expect, it, vi } from "vitest";

const spy = vi.hoisted(() => ({ pulled: 0, closed: 0, calls: 0 }));

vi.mock("./text", async (importOriginal) => {
  const original = await importOriginal<typeof import("./text")>();
  return {
    ...original,
    splitGraphemes: function* counted(text: string) {
      spy.calls += 1;
      try {
        for (const segment of original.splitGraphemes(text)) {
          spy.pulled += 1;
          yield segment;
        }
      } finally {
        spy.closed += 1;
      }
    },
  };
});

import { LOG_ERROR_MAX_LENGTH, LOG_VALUE_MAX_LENGTH, logError, logJsonValue, logValue } from "./log-text";
import { splitGraphemes } from "@/server/text";

const ELLIPSIS = "\u2026";
const DRAPEAU = "\u{1F1EB}\u{1F1F7}";
const FAMILLE = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
const ACCENT = "\u0301";
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const FIVE_MILLION = 5_000_000;
/** Borne de temps très large (2 CPU, suite en parallèle) : détecte un emballement, pas une lenteur. */
const VERY_LARGE_MS = 30_000;

function bodyOf(out: string): string {
  return out.endsWith(ELLIPSIS) ? out.slice(0, -1) : out;
}

beforeEach(() => {
  spy.pulled = 0;
  spy.closed = 0;
  spy.calls = 0;
});

describe("arrêt anticipé : seuls les graphèmes utiles sont lus", () => {
  it("logValue sur 1 million de caractères ne lit qu'environ `max` graphèmes et referme le générateur", () => {
    const out = logValue("a".repeat(1_000_000));
    expect(out).toBe(`${"a".repeat(LOG_VALUE_MAX_LENGTH)}${ELLIPSIS}`);
    expect(spy.calls).toBe(1);
    expect(spy.pulled).toBeLessThanOrEqual(LOG_VALUE_MAX_LENGTH + 1);
    expect(spy.closed).toBe(1);
  });

  it("logJsonValue (texte entre guillemets) s'arrête aussi à la limite", () => {
    const out = logJsonValue(DRAPEAU.repeat(500_000));
    // Guillemet (1) + 24 drapeaux (96) = 97 ; le 25e (4 unités) ne tient pas.
    expect(out).toBe(`"${DRAPEAU.repeat(24)}${ELLIPSIS}`);
    expect(spy.pulled).toBeLessThanOrEqual(26);
    expect(spy.closed).toBe(1);
  });

  it("logError s'arrête à 300 unités, même avec des échappements (2 unités chacun)", () => {
    const out = logError(new Error("\n".repeat(1_000_000)));
    expect(out).toBe(`${"\\n".repeat(LOG_ERROR_MAX_LENGTH / 2)}${ELLIPSIS}`);
    expect(spy.pulled).toBeLessThanOrEqual(LOG_ERROR_MAX_LENGTH / 2 + 1);
    expect(spy.closed).toBe(1);
  });

  it("valeur courte : tout est lu, pas de « … », générateur refermé", () => {
    expect(logValue("abc")).toBe("abc");
    expect(spy.pulled).toBe(3);
    expect(spy.closed).toBe(1);
  });
});

describe("limites exactes de l'arrêt anticipé", () => {
  it("limite atteinte pile sur une frontière de graphème : pas de « … » si tout tient, sinon coupe à la frontière", () => {
    const text = `${"a".repeat(96)}${DRAPEAU}`; // 100 unités exactement
    expect(logValue(text)).toBe(text);
    expect(logValue(`${text}b`)).toBe(`${text}${ELLIPSIS}`);
    expect(logValue(`${"a".repeat(97)}${DRAPEAU}`)).toBe(`${"a".repeat(97)}${ELLIPSIS}`);
    expect(logValue(`${"a".repeat(94)}${FAMILLE}`)).toBe(`${"a".repeat(94)}${ELLIPSIS}`); // famille = 8 unités
    expect(logValue(`${"a".repeat(92)}${FAMILLE}`)).toBe(`${"a".repeat(92)}${FAMILLE}`);
  });

  it("guillemet final qui ne tient pas : la valeur est marquée coupée", () => {
    expect(logJsonValue("abcd", 6)).toBe('"abcd"');
    expect(logJsonValue("abcd", 5)).toBe(`"abcd${ELLIPSIS}`);
    expect(logJsonValue("a".repeat(98))).toBe(`"${"a".repeat(98)}"`);
    expect(logJsonValue("a".repeat(99))).toBe(`"${"a".repeat(99)}${ELLIPSIS}`);
    // Guillemet intérieur échappé (2 unités) à cheval sur la limite : jamais coupé.
    expect(logJsonValue(`${"a".repeat(98)}"`)).toBe(`"${"a".repeat(98)}${ELLIPSIS}`);
  });

  it("texte entre guillemets vide : rendu entier si 2 unités tiennent", () => {
    expect(logJsonValue("")).toBe('""');
    expect(logJsonValue("", 2)).toBe('""');
    expect(logJsonValue("", 1)).toBe(`"${ELLIPSIS}`);
  });

  it("premier graphème démesuré : coupé entre deux points de code, au plus `max` unités", () => {
    const giant = `e${ACCENT.repeat(500)}`;
    expect(logValue(giant)).toBe(`e${ACCENT.repeat(LOG_VALUE_MAX_LENGTH - 1)}${ELLIPSIS}`);
    // Premier graphème « \r\n » échappé en 4 unités, limite 3 : « \r » entier, jamais « \ » orphelin.
    expect(logValue("\r\nab", 3)).toBe(`\\r${ELLIPSIS}`);
    expect(logValue("\r\nab", 1)).toBe(ELLIPSIS);
    // Emoji en tête plus long que la limite : jamais une moitié d'emoji.
    const out = logValue(FAMILLE, 3);
    expect(UNSAFE.test(out)).toBe(false);
    expect(bodyOf(out).length).toBeLessThanOrEqual(3);
    expect(FAMILLE.startsWith(bodyOf(out).replace(/\\u200d/g, "\u200d"))).toBe(true);
  });

  it("graphème démesuré après le guillemet : sortie sûre et bornée (rien de plus que le guillemet)", () => {
    const out = logJsonValue(`e${ACCENT.repeat(500)}`);
    expect(out).toBe(`"${ELLIPSIS}`);
  });

  it("limite 0 ou négative : « … » seul, ou rien pour un texte vide", () => {
    for (const max of [0, -1, -1000]) {
      expect(logValue("abc", max)).toBe(ELLIPSIS);
      expect(logValue("", max)).toBe("");
      expect(logJsonValue("abc", max)).toBe(ELLIPSIS);
      expect(logJsonValue(["x"], max)).toBe(ELLIPSIS);
      expect(logValue({ a: 1 }, max)).toBe(ELLIPSIS);
    }
  });

  it("texte vide : rendu vide, sans « … »", () => {
    expect(logValue("")).toBe("");
    expect(logError("")).toBe("");
    expect(logError(new Error(""))).toBe("");
  });
});

describe("très grosses valeurs (5 millions de caractères)", () => {
  const cases: [string, () => string, number][] = [
    ["texte brut", () => logValue("a".repeat(FIVE_MILLION)), LOG_VALUE_MAX_LENGTH],
    ["sauts de ligne", () => logValue("\n".repeat(FIVE_MILLION)), LOG_VALUE_MAX_LENGTH],
    ["drapeaux entre guillemets", () => logJsonValue(DRAPEAU.repeat(FIVE_MILLION / 2)), LOG_VALUE_MAX_LENGTH],
    ["objet JSON plein d'échappements", () => logValue({ a: "\n".repeat(FIVE_MILLION) }), LOG_VALUE_MAX_LENGTH],
    ["tableau JSON", () => logJsonValue(["x".repeat(FIVE_MILLION)]), LOG_VALUE_MAX_LENGTH],
    ["erreur d'un seul graphème démesuré", () => logError(new Error(`e${ACCENT.repeat(FIVE_MILLION)}`)), LOG_ERROR_MAX_LENGTH],
    ["moitiés d'emoji isolées", () => logValue("\ud800".repeat(FIVE_MILLION)), LOG_VALUE_MAX_LENGTH],
  ];

  it.each(cases)("%s : sortie bornée et sûre", (_name, run, max) => {
    const start = performance.now();
    const out = run();
    expect(performance.now() - start).toBeLessThan(VERY_LARGE_MS);
    expect(out.endsWith(ELLIPSIS)).toBe(true);
    expect(bodyOf(out).length).toBeLessThanOrEqual(max);
    expect(bodyOf(out).length).toBeGreaterThan(max - 8);
    expect(UNSAFE.test(out)).toBe(false);
    // Jamais un échappement coupé en fin de valeur.
    expect(/\\u[0-9a-fA-F]{0,3}$/.test(bodyOf(out))).toBe(false);
    expect(/(^|[^\\])(\\\\)*\\$/.test(bodyOf(out))).toBe(false);
  });
});

describe("splitGraphemes (générateur partagé)", () => {
  it("graphèmes entiers, dans l'ordre, sans perte", () => {
    const text = `x${DRAPEAU}${FAMILLE}e${ACCENT}${ACCENT}\r\n\u{10000}\udc00 fin`;
    const parts = [...splitGraphemes(text)];
    expect(parts.join("")).toBe(text);
    expect(parts).toEqual(["x", DRAPEAU, FAMILLE, `e${ACCENT}${ACCENT}`, "\r\n", "\u{10000}", "\udc00", " ", "f", "i", "n"]);
  });

  it("deux lectures du même texte sont indépendantes (aucun état partagé entre générateurs)", () => {
    const a = splitGraphemes("abc");
    const b = splitGraphemes("xyz");
    expect(a.next().value).toBe("a");
    expect(b.next().value).toBe("x");
    expect(a.next().value).toBe("b");
    expect([...b]).toEqual(["y", "z"]);
    expect([...a]).toEqual(["c"]);
  });

  it("arrêt par `break` : le reste n'est jamais lu, puis le générateur est terminé", () => {
    const iterator = splitGraphemes(`${DRAPEAU}${"a".repeat(FIVE_MILLION)}`);
    const seen: string[] = [];
    for (const g of iterator) {
      seen.push(g);
      if (seen.length === 2) break;
    }
    expect(seen).toEqual([DRAPEAU, "a"]);
    expect(iterator.next()).toEqual({ value: undefined, done: true });
  });

  it("un graphème démesuré est rendu d'un seul tenant", () => {
    const giant = `e${ACCENT.repeat(10_000)}`;
    expect([...splitGraphemes(`${giant}z`)]).toEqual([giant, "z"]);
  });
});
