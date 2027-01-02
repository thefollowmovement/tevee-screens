// T14y : texte des valeurs venues de Xibo dans le journal du worker
// (`src/worker/log-text.ts`, partagé par les campagnes, la diffusion express et
// le contenu plein écran).
import { describe, expect, it } from "vitest";
import { LOG_ERROR_MAX_LENGTH, LOG_VALUE_MAX_LENGTH, logError, logJsonValue, logValue } from "./log-text";

/** Ce qui casserait une ligne de journal : contrôles, séparateurs Unicode, moitiés d'émoji, caractères bidirectionnels. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

describe("T14y — coupe à 100 unités : jamais au milieu d'un échappement", () => {
  it("97 « a » + ESC + « b » : l'échappement qui ne tient pas est retiré entier", () => {
    expect(logValue(`${"a".repeat(97)}\u001bb`)).toBe(`${"a".repeat(97)}…`);
  });

  it("150 NUL : 16 échappements entiers puis « … » (jamais « \\u00 » en fin)", () => {
    expect(logValue("\u0000".repeat(150))).toBe(`${"\\u0000".repeat(16)}…`);
  });

  it("barre oblique inverse à cheval sur la limite : jamais orpheline", () => {
    expect(logValue(`${"a".repeat(99)}\\b`)).toBe(`${"a".repeat(99)}…`);
  });

  it("pour toute position d'un échappement autour de la limite : jamais de « \\ » ni de « \\u0… » coupé en fin", () => {
    for (const ch of ["\u001b", "\n", "\\", "\u202e", "\ud83d"]) {
      for (let start = 90; start <= 101; start++) {
        const out = logValue(`${"a".repeat(start)}${ch}${"b".repeat(20)}`);
        const body = out.endsWith("…") ? out.slice(0, -1) : out;
        expect(body.length).toBeLessThanOrEqual(LOG_VALUE_MAX_LENGTH);
        expect(body, JSON.stringify(out)).not.toMatch(/\\u[0-9a-f]{0,3}$/);
        // Nombre pair de barres obliques en fin : aucune n'est orpheline.
        expect((/\\*$/.exec(body)?.[0].length ?? 0) % 2, JSON.stringify(out)).toBe(0);
        expect(out).not.toMatch(UNSAFE);
      }
    }
  });

  it("valeur de 100 unités pile après échappement : entière, sans « … »", () => {
    expect(logValue(`${"a".repeat(94)}\u001b`)).toBe(`${"a".repeat(94)}\\u001b`);
  });

  it("comportements gardés : graphème démesuré coupé à 100, emoji jamais coupé, moitié d'emoji échappée", () => {
    expect(logValue(`a${"\u0301".repeat(300)}`)).toBe(`a${"\u0301".repeat(99)}…`);
    expect(logValue(`${"x".repeat(99)}😀`)).toBe(`${"x".repeat(99)}…`);
    expect(logValue("🇫🇷".repeat(26))).toBe(`${"🇫🇷".repeat(25)}…`);
    expect(logValue("a\ud83db")).toBe("a\\ud83db");
  });

  it("limite choisie (messages d'erreur) : même règle à 300 unités", () => {
    const out = logError(new Error(`${"e".repeat(297)}\u001bfin`));
    expect(out).toBe(`${"e".repeat(297)}…`);
    expect(LOG_ERROR_MAX_LENGTH).toBe(300);
  });
});

describe("T14y — caractères de mise en forme bidirectionnelle échappés", () => {
  it.each([0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f, 0x061c])(
    "U+%s : écrit \\uXXXX",
    (code) => {
      const ch = String.fromCharCode(code);
      expect(logValue(`7${ch}x`)).toBe(`7\\u${code.toString(16).padStart(4, "0")}x`);
    },
  );

  it("U+202E dans un objet (forme JSON) et dans un texte entre guillemets : échappé aussi", () => {
    expect(logValue({ n: "a\u202eb" })).toBe(String.raw`{"n":"a\u202eb"}`);
    expect(logJsonValue("a\u202eb")).toBe(String.raw`"a\u202eb"`);
  });

  it("joints de graphème ordinaires (ZWJ d'une famille, ZWNJ) : jamais échappés", () => {
    expect(logValue("👨\u200d👩\u200d👧")).toBe("👨\u200d👩\u200d👧");
    expect(logValue("a\u200cb")).toBe("a\u200cb");
  });
});

describe("T14y — barre oblique inverse échappée", () => {
  it("un « \\n » littéral venu de Xibo ne ressemble pas à un saut de ligne échappé", () => {
    const literal = logValue("a\\nb"); // barre oblique + n
    const newline = logValue("a\nb"); // vrai saut de ligne
    expect(literal).toBe("a\\\\nb");
    expect(newline).toBe("a\\nb");
    expect(literal).not.toBe(newline);
  });

  it("« \\u001b » littéral ≠ vrai ESC", () => {
    expect(logValue("\\u001b")).toBe("\\\\u001b");
    expect(logValue("\u001b")).toBe("\\u001b");
  });

  it("forme JSON (objet) : les échappements de JSON ne sont pas doublés, la barre de Xibo l'est déjà par JSON", () => {
    expect(logValue({ a: "x\ny" })).toBe(String.raw`{"a":"x\ny"}`);
    expect(logValue({ a: "x\\ny" })).toBe(String.raw`{"a":"x\\ny"}`);
  });

  it("forme JSON coupée : jamais au milieu d'un échappement de JSON", () => {
    const out = logValue({ a: `${"x".repeat(93)}\u001b` }); // {"a":" = 6 unités, + 93 = 99 : \u001b ne tient pas
    expect(out).toBe(`{"a":"${"x".repeat(93)}…`);
  });
});

describe("T14y — forme JSON de la valeur brute (`logJsonValue`, ex. eventTypeId)", () => {
  it.each<[string, unknown, string]>([
    ["tableau d'un texte", ["2"], `["2"]`],
    ["tableau d'un nombre", [2], "[2]"],
    ["tableau vide", [], "[]"],
    ["nombre", 2, "2"],
    ["texte", "2", `"2"`],
    ["texte avec guillemet et barre oblique", 'a"b\\c', String.raw`"a\"b\\c"`],
    ["texte avec saut de ligne", "2\n", String.raw`"2\n"`],
    ["null", null, "null"],
    ["objet", { a: 1 }, `{"a":1}`],
    ["BigInt", BigInt(2), "2"],
  ])("%s", (_t, value, shown) => {
    expect(logJsonValue(value)).toBe(shown);
  });

  it("tableau ≠ nombre ≠ texte", () => {
    expect(new Set([logJsonValue(["2"]), logJsonValue(2), logJsonValue("2")]).size).toBe(3);
  });

  it("tableau circulaire, trop profond ou proxy révoqué : jamais d'exception", () => {
    const a: unknown[] = [];
    a.push(a);
    expect(() => logJsonValue(a)).not.toThrow();
    const deep = JSON.parse(`${"[".repeat(50_000)}${"]".repeat(50_000)}`) as unknown;
    expect(logJsonValue(deep)).toBe("(valeur illisible)");
    const { proxy, revoke } = Proxy.revocable([], {});
    revoke();
    expect(logJsonValue(proxy)).toBe("(valeur illisible)");
    expect(logValue(proxy)).toBe("(valeur illisible)");
  });

  it("tableau démesuré : coupé à 100 unités, ligne sûre", () => {
    const out = logJsonValue(Array.from({ length: 200 }, () => "x\n"));
    expect(out.length).toBeLessThanOrEqual(LOG_VALUE_MAX_LENGTH + 1);
    expect(out.endsWith("…")).toBe(true);
    expect(out).not.toMatch(UNSAFE);
  });
});
