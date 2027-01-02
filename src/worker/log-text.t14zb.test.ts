// T14zb : limite non finie (`NaN`, `Infinity`, `-Infinity`) passée à
// `logValue`, `logJsonValue` ou `logTail` → valeur par défaut de la fonction ;
// limites finies (0 et négatives comprises) : comportement inchangé. Et
// `logRedactedText` (journal de l'e-mail d'alerte) : échappé comme le reste du
// journal, masqué une fois échappé, coupé sans « … » entre morceaux entiers.
import { describe, expect, it } from "vitest";
import { LOG_ERROR_MAX_LENGTH, LOG_VALUE_MAX_LENGTH, logJsonValue, logRedactedText, logTail, logValue } from "./log-text";

const NON_FINITE = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
const LONG = `${"a".repeat(600)}\u001b${"b".repeat(600)}`;
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

describe("T14zb — limite non finie → valeur par défaut", () => {
  it.each(NON_FINITE)("logValue(x, %s) = logValue(x) (100 unités + « … »)", (max) => {
    expect(logValue(LONG, max)).toBe(logValue(LONG));
    expect(logValue(LONG, max)).toBe(`${"a".repeat(LOG_VALUE_MAX_LENGTH)}…`);
    expect(logValue({ k: LONG }, max)).toBe(logValue({ k: LONG }));
    expect(logValue("court", max)).toBe("court");
    expect(logValue("", max)).toBe("");
  });

  it.each(NON_FINITE)("logJsonValue(x, %s) = logJsonValue(x) : texte, tableau, nombre, objet", (max) => {
    for (const value of [LONG, [LONG, 2], 12, { k: LONG }]) {
      expect(logJsonValue(value, max)).toBe(logJsonValue(value));
    }
    expect(logJsonValue(LONG, max)).toBe(`"${"a".repeat(LOG_VALUE_MAX_LENGTH - 1)}…`);
    expect(logJsonValue("2", max)).toBe('"2"');
  });

  it.each(NON_FINITE)("logTail(x, %s) = logTail(x) (300 dernières unités, « … » en tête)", (max) => {
    expect(logTail(LONG, max)).toBe(logTail(LONG));
    expect(logTail(LONG, max)).toBe(`…${"b".repeat(LOG_ERROR_MAX_LENGTH)}`);
    expect(logTail("\u{1F1EB}\u{1F1F7}".repeat(400), max)).toBe(logTail("\u{1F1EB}\u{1F1F7}".repeat(400)));
    expect(logTail("court", max)).toBe("court");
    expect(logTail("", max)).toBe("");
  });

  it("limites finies inchangées : 0 et négatives → « … » seul (texte non vide), vide → vide ; grande limite → texte entier", () => {
    for (const max of [0, -1, -500]) {
      expect(logValue("abc", max)).toBe("…");
      expect(logJsonValue("abc", max)).toBe("…");
      expect(logJsonValue(["abc"], max)).toBe("…");
      expect(logTail("abc", max)).toBe("…");
      expect(logValue("", max)).toBe("");
      expect(logTail("", max)).toBe("");
    }
    expect(logValue("abcdef", 3)).toBe("abc…");
    expect(logJsonValue("abcdef", 3)).toBe('"ab…');
    expect(logTail("abcdef", 3)).toBe("…def");
    expect(logValue(LONG, 1e9)).toBe(`${"a".repeat(600)}\\u001b${"b".repeat(600)}`);
    expect(logTail(LONG, 1e9)).toBe(`${"a".repeat(600)}\\u001b${"b".repeat(600)}`);
    expect(logJsonValue(LONG, 1e9)).toBe(`"${"a".repeat(600)}\\u001b${"b".repeat(600)}"`);
  });
});

describe("T14zb — logRedactedText", () => {
  const same = (text: string) => text;

  it.each(NON_FINITE)("limite %s → LOG_ERROR_MAX_LENGTH (300 unités, sans « … ») ; limites finies inchangées", (max) => {
    expect(logRedactedText(LONG, max, same)).toBe("a".repeat(LOG_ERROR_MAX_LENGTH));
    expect(logRedactedText(LONG, max, same)).toBe(logRedactedText(LONG, LOG_ERROR_MAX_LENGTH, same));
    expect(logRedactedText("court\u001b", max, same)).toBe("court\\u001b");
    expect(logRedactedText("abc", 0, same)).toBe("");
    expect(logRedactedText("abc", -3, same)).toBe("");
    expect(logRedactedText(LONG, 1e9, same)).toBe(`${"a".repeat(600)}\\u001b${"b".repeat(600)}`);
  });

  it("échappe comme logValue, sans « … » à la coupe", () => {
    const text = `a\u001b[2K\u202eb\u2066c\u061cd\u200ee\u200ff\u007fg\u0085h\ud800i\\j\u{1F950}`;
    expect(logRedactedText(text, 1000, same)).toBe(logValue(text, 1000));
    expect(logRedactedText(text, 1000, same)).toBe(
      String.raw`a\u001b[2K\u202eb\u2066c\u061cd\u200ee\u200ff\u007fg\u0085h\ud800i\\j` + "\u{1F950}",
    );
    expect(logRedactedText("y".repeat(600), 500, same)).toBe("y".repeat(500));
  });

  it("coupe : une séquence d'échappement ou un emoji à cheval sur la limite est retiré entier", () => {
    for (const [raw, escaped] of [
      ["\u001b", "\\u001b"],
      ["\u202e", "\\u202e"],
      ["\udc00", "\\udc00"],
      ["\\", "\\\\"],
      ["\u{1F950}", "\u{1F950}"],
      ["\u{1F1EB}\u{1F1F7}", "\u{1F1EB}\u{1F1F7}"],
    ] as const) {
      for (let pad = 490; pad <= 500; pad++) {
        const out = logRedactedText(`${"x".repeat(pad)}${raw}zzz`, 500, same);
        const expected = pad + escaped.length <= 500 ? `${"x".repeat(pad)}${escaped}${"z".repeat(Math.min(3, 500 - pad - escaped.length))}` : "x".repeat(pad);
        expect(out, `${JSON.stringify(raw)} / ${pad}`).toBe(expected);
        expect(out.length).toBeLessThanOrEqual(500);
        expect(out).not.toMatch(UNSAFE);
      }
    }
  });

  it("le masquage voit le texte ÉCHAPPÉ en entier, avant la coupe ; son remplacement n'est jamais coupé à moitié d'échappement", () => {
    const seen: string[] = [];
    const out = logRedactedText(`début \u001b fin${"w".repeat(600)}`, 20, (escaped) => {
      seen.push(escaped);
      return escaped.replace("u001b", "***");
    });
    expect(seen).toEqual([`début \\u001b fin${"w".repeat(600)}`]);
    // `\*` reste un morceau insécable : jamais de barre orpheline en fin de coupe.
    expect(out).toBe(`début \\*** fin${"w".repeat(6)}`);
    for (let max = 5; max <= 12; max++) {
      const cut = logRedactedText(`début \u001b fin`, max, (escaped) => escaped.replace("u001b", "***"));
      expect(cut.endsWith("\\"), `${max}`).toBe(false);
    }
  });
});
