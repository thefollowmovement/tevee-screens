// T14za : erreur venue d'un autre contexte JavaScript (« TypeError: x » au lieu
// de `{}`), fin d'une sortie d'erreur de ffmpeg gardée (`logTail`) et texte brut
// d'une erreur pour le journal de l'e-mail (`namedErrorText`). Jamais
// d'exception, une seule ligne, échappée, bornée.
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { errorMessage } from "./deps";
import { LOG_ERROR_MAX_LENGTH, logError, logNamedError, logTail, logValue, namedErrorText, UNREADABLE_ERROR } from "./log-text";

const ELLIPSIS = "…";
/** Ce qui casserait une ligne de journal : contrôles, séparateurs, moitiés d'emoji, bidi. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

function expectSafe(out: string, max = LOG_ERROR_MAX_LENGTH) {
  expect(out).not.toMatch(UNSAFE);
  expect(out.length).toBeLessThanOrEqual(max + 1);
}

const foreign = (source: string) => runInNewContext(source) as unknown;

describe("T14za — erreur d'un autre contexte JavaScript", () => {
  it("TypeError d'un autre contexte → « TypeError: x » (logNamedError), « x » (logError)", () => {
    const error = foreign(`new TypeError("x")`);
    expect(error instanceof Error).toBe(false);
    expect(logNamedError(error)).toBe("TypeError: x");
    expect(logError(error)).toBe("x");
    expect(namedErrorText(error)).toBe("TypeError: x");
  });

  it("même texte qu'une erreur de ce contexte, échappé et borné de la même façon", () => {
    const message = `a\nb\u001b\u202e\\${"z".repeat(1000)}`;
    const here = new RangeError(message);
    const there = foreign(`new RangeError(${JSON.stringify(message)})`);
    expect(logNamedError(there)).toBe(logNamedError(here));
    expect(logError(there)).toBe(logError(here));
    expect(logNamedError(there).startsWith(String.raw`RangeError: a\nb\u001b\u202e\\zzz`)).toBe(true);
    expect(logNamedError(there).endsWith(ELLIPSIS)).toBe(true);
    expectSafe(logNamedError(there));
  });

  it("classe d'erreur d'un autre contexte (nom hérité ou propre) → nom gardé", () => {
    const custom = foreign(`class XiboFaux extends Error { constructor(m) { super(m); this.name = "XiboFaux"; } }; new XiboFaux("refus")`);
    expect(logNamedError(custom)).toBe("XiboFaux: refus");
    const inherited = foreign(`class Autre extends Error {}; Autre.prototype.name = "Autre"; new Autre("m")`);
    expect(logNamedError(inherited)).toBe("Autre: m");
  });

  it("erreur sans message → « Error: » ; nom non textuel → « Error » par défaut", () => {
    expect(logNamedError(foreign(`new Error()`))).toBe("Error: ");
    expect(logError(foreign(`new Error()`))).toBe("");
    expect(logNamedError(foreign(`const e = new Error("m"); e.name = 42; e`))).toBe("Error: m");
  });

  it("accesseurs `name` / `message` qui lèvent → jamais lus, jamais d'exception", () => {
    let reads = 0;
    const error = foreign(`new Error("m")`) as object;
    Object.defineProperty(error, "message", {
      get: () => {
        reads += 1;
        throw new Error("piège");
      },
    });
    Object.defineProperty(error, "name", {
      get: () => {
        reads += 1;
        throw new Error("piège");
      },
    });
    for (const f of [logError, logNamedError, namedErrorText]) {
      let out = "";
      expect(() => (out = f(error))).not.toThrow();
      expectSafe(out);
    }
    expect(logNamedError(error)).toBe("Error: ");
    expect(reads).toBe(0);
  });

  it("prototype piégé par un accesseur hérité → non lu", () => {
    const error = foreign(`
      const proto = Object.create(Error.prototype, { name: { get() { throw new Error("piège"); } } });
      const e = new Error("m"); Object.setPrototypeOf(e, proto); e`);
    expect(logNamedError(error)).toBe("Error: m");
  });

  it("étiquette `Symbol.toStringTag` qui lève → texte de repli, jamais d'exception", () => {
    const error = foreign(`new Error("m")`) as object;
    Object.defineProperty(error, Symbol.toStringTag, {
      get: () => {
        throw new Error("piège");
      },
    });
    expect(logNamedError(error)).toBe(UNREADABLE_ERROR);
    expect(logError(error)).toBe(UNREADABLE_ERROR);
    expect(namedErrorText(error)).toBe(UNREADABLE_ERROR);
  });

  it("proxy révoqué et objet simple : comportement de T14z inchangé", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(logNamedError(proxy)).toBe(UNREADABLE_ERROR);
    expect(namedErrorText(proxy)).toBe(UNREADABLE_ERROR);
    // Objet simple de forme erreur (pas une vraie erreur) : toujours en JSON.
    expect(logError({ message: "a", name: "Faux" })).toBe('{"message":"a","name":"Faux"}');
  });
});

describe("T14za — namedErrorText (texte brut, journal de l'e-mail)", () => {
  it("erreur ordinaire : même texte que errorMessage", () => {
    for (const error of [new TypeError("x\ny"), "texte", 42, null, undefined]) {
      expect(namedErrorText(error)).toBe(errorMessage(error));
    }
  });

  it("objet sans prototype (String lève) → forme JSON, jamais d'exception", () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare.a = 1;
    expect(namedErrorText(bare)).toBe('{"a":1}');
  });
});

describe("T14za — logTail : fin d'une sortie d'erreur de ffmpeg", () => {
  it("texte court → tel quel (échappé) ; texte vide → vide", () => {
    expect(logTail("ligne 1\nligne 2")).toBe("ligne 1\\nligne 2");
    expect(logTail("")).toBe("");
    expect(logTail("", -5)).toBe("");
    expect(logTail("abc", 0)).toBe(ELLIPSIS);
  });

  it("texte long → « … » puis les 300 dernières unités (la fin utile de ffmpeg)", () => {
    const stderr = `${"début inutile ".repeat(200)}\nErreur utile : Invalid data found when processing input`;
    const out = logTail(stderr);
    expect(out.startsWith(ELLIPSIS)).toBe(true);
    expect(out.endsWith("Erreur utile : Invalid data found when processing input")).toBe(true);
    expect(out.length).toBe(LOG_ERROR_MAX_LENGTH + 1);
    expectSafe(out);
  });

  it("limite exacte : 300 unités → sans « … » ; 301 → « … » + 300 dernières", () => {
    expect(logTail("x".repeat(300))).toBe("x".repeat(300));
    expect(logTail(`a${"x".repeat(300)}`)).toBe(`${ELLIPSIS}${"x".repeat(300)}`);
  });

  it("emoji, drapeau ou famille à cheval sur le début de la fin gardée → retiré entier, jamais une moitié", () => {
    const thumbs = "\u{1F44D}\u{1F3FD}";
    const flag = "\u{1F1EB}\u{1F1F7}";
    const family = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
    for (const emoji of [thumbs, flag, family]) {
      for (let after = 290; after <= 300; after++) {
        const out = logTail(`${"y".repeat(50)}${emoji}${"x".repeat(after)}`);
        const room = LOG_ERROR_MAX_LENGTH - after - emoji.length;
        expect(out).toBe(
          room >= 0 ? `${ELLIPSIS}${"y".repeat(room)}${emoji}${"x".repeat(after)}` : `${ELLIPSIS}${"x".repeat(after)}`,
        );
        expect(out.isWellFormed()).toBe(true);
      }
    }
  });

  it("séquence d'échappement à la coupe → entière ou absente, jamais `u001b` sans sa barre", () => {
    for (let after = 290; after <= 300; after++) {
      const out = logTail(`${"y".repeat(50)}\u001b${"x".repeat(after)}`);
      const room = LOG_ERROR_MAX_LENGTH - after - "\\u001b".length;
      expect(out).toBe(
        room >= 0 ? `${ELLIPSIS}${"y".repeat(room)}\\u001b${"x".repeat(after)}` : `${ELLIPSIS}${"x".repeat(after)}`,
      );
    }
    // Barre oblique inverse doublée : jamais une moitié en tête.
    const out = logTail(`\\${"x".repeat(299)}`);
    expect(out).toBe(`${ELLIPSIS}${"x".repeat(299)}`);
    expect(logTail(`\\${"x".repeat(298)}`)).toBe(`\\\\${"x".repeat(298)}`);
  });

  it("moitié d'emoji isolée ou saut de ligne à la coupe → échappé entier ou absent", () => {
    expect(logTail(`\ud83d${"x".repeat(294)}`)).toBe(`\\ud83d${"x".repeat(294)}`);
    expect(logTail(`\ud83d${"x".repeat(295)}`)).toBe(`${ELLIPSIS}${"x".repeat(295)}`);
    expect(logTail(`\n${"x".repeat(298)}`)).toBe(`\\n${"x".repeat(298)}`);
    expect(logTail(`\n${"x".repeat(299)}`)).toBe(`${ELLIPSIS}${"x".repeat(299)}`);
  });

  it("dernier graphème démesuré (lettre + 1000 accents) → coupé entre points de code, borné", () => {
    const out = logTail(`début a${"\u0301".repeat(1000)}`);
    expect(out).toBe(`${ELLIPSIS}${"\u0301".repeat(LOG_ERROR_MAX_LENGTH)}`);
  });

  it("très long texte (2 Mo) avec une paire d'emoji coupée par la lecture partielle → borné, bien formé", () => {
    for (let pad = 0; pad < 4; pad++) {
      const out = logTail(`${"\u{1F600}".repeat(1_000_000)}${"y".repeat(pad)}`);
      expect(out.isWellFormed()).toBe(true);
      expect(out.length).toBeLessThanOrEqual(LOG_ERROR_MAX_LENGTH + 1);
      expect(out.endsWith(`\u{1F600}${"y".repeat(pad)}`)).toBe(true);
      expectSafe(out);
    }
  });

  it("valeurs non textuelles → comme logValue (sans jamais lever) ; même texte que logValue quand rien n'est coupé", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const value of [undefined, null, 42, { a: "b\nc" }, ["\n"], circular, Object.create(null), proxy, Symbol("s\n")]) {
      let out = "";
      expect(() => (out = logTail(value))).not.toThrow();
      expectSafe(out);
      expect(out).toBe(logValue(value, LOG_ERROR_MAX_LENGTH));
    }
  });

  it("tour 2 — drapeaux : même découpe que le texte entier, quelle que soit la parité de la suite avant la coupe", () => {
    const fr = "\u{1F1EB}\u{1F1F7}";
    for (let count = 150; count <= 260; count++) {
      for (const end of ["", "a", "ab", "abc"]) {
        const out = logTail(`${fr.repeat(count)}${end}`);
        expect(out.endsWith(`${fr}${end}`)).toBe(true);
        const kept = out.startsWith(ELLIPSIS) ? out.slice(1) : out;
        expect(kept.slice(0, kept.length - end.length)).toBe(fr.repeat((kept.length - end.length) / fr.length));
      }
    }
  });

  it("tour 2 — JSON : suite de barres obliques de longueur quelconque → jamais une paire coupée", () => {
    for (let count = 300; count <= 420; count++) {
      for (const after of ["n", "u001b", "x"]) {
        const out = logTail({ k: `${"\\".repeat(count)}${after}` });
        const run = /(\\*)[^\\]*"\}$/.exec(out)![1]!;
        // Chaque barre de la valeur devient deux barres en JSON : toujours un nombre pair en fin.
        expect(run.length % 2).toBe(0);
        expect(out.endsWith(`${after}"}`)).toBe(true);
      }
    }
  });

  it("tour 2 — JSON : coupe dans les chiffres d'un `\\u001b` ou juste après sa barre → séquence entière ou absente", () => {
    for (let pad = 0; pad < 12; pad++) {
      const out = logTail({ k: `${"\u001b".repeat(200)}${"y".repeat(pad)}` });
      const kept = out.slice(1);
      expect(kept).toMatch(/^(\\u001b)+y*"\}$/);
    }
  });

  it("forme JSON coupée → jamais une séquence `\\uXXXX` coupée en tête", () => {
    const value = { details: `${"\u001b".repeat(200)}fin` };
    const out = logTail(value);
    expect(out.endsWith('fin"}')).toBe(true);
    expect(out.slice(1)).toMatch(/^(\\u001b)+fin"\}$/);
  });
});
