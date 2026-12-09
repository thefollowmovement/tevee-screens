// QA T14za : entrées hostiles pour `logTail`, `logNamedError`, `logError` et
// `namedErrorText` (src/worker/log-text.ts). Rien ne lève jamais, une seule
// ligne, bornée, et la coupe de FIN ne casse ni un graphème ni une séquence
// d'échappement.
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { errorMessage } from "./deps";
import { LOG_ERROR_MAX_LENGTH, logError, logNamedError, logTail, logValue, namedErrorText, UNREADABLE_ERROR } from "./log-text";
import { splitGraphemes } from "./text";

const ELLIPSIS = "…";
/** Ce qui casserait une ligne de journal : contrôles, séparateurs, moitiés d'emoji, bidi. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

function expectSafe(out: string, max = LOG_ERROR_MAX_LENGTH) {
  expect(out, JSON.stringify(out.slice(0, 80))).not.toMatch(UNSAFE);
  expect(out.length).toBeLessThanOrEqual(max + 1);
  expect(out.isWellFormed()).toBe(true);
}

/**
 * La fin gardée (sans « … ») est-elle exactement une suite de graphèmes
 * ENTIERS de la fin du texte complet (découpé en entier, sans raccourci) ?
 * Pour des textes sans caractère à échapper.
 */
function expectWholeGraphemeTail(full: string, out: string) {
  const body = out.startsWith(ELLIPSIS) ? out.slice(1) : out;
  const segments = [...splitGraphemes(full)];
  let tail = "";
  for (let i = segments.length - 1; i >= 0 && tail.length < body.length; i--) tail = segments[i]! + tail;
  expect(body, `fin gardée : ${JSON.stringify(body.slice(-24))}`).toBe(tail);
  expect([...splitGraphemes(body)].slice(-8)).toEqual(segments.slice(-8));
}

const foreign = (source: string) => runInNewContext(source) as unknown;

const FAMILY = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}";
const KEYCAP = "1\ufe0f\u20e3";
const SKIN = "\u{1F44B}\u{1F3FF}";
const HANGUL_JAMO = "\u1100\u1161\u11a8";
const DEVANAGARI = "\u0915\u094d\u0937\u093f";
const FLAG_FR = "\u{1F1EB}\u{1F1F7}";
const FLAG_EU = "\u{1F1EA}\u{1F1FA}";

describe("QA T14za — logTail : graphèmes composés à la coupe de fin", () => {
  for (const [name, unit] of [
    ["famille (ZWJ)", FAMILY],
    ["touche 1 (keycap)", KEYCAP],
    ["main + couleur de peau", SKIN],
    ["syllabe hangeul en jamos", HANGUL_JAMO],
    ["conjonction devanagari", DEVANAGARI],
    ["drapeaux différents en alternance", `${FLAG_FR}a`],
  ] as const) {
    it(`${name} répété : la fin gardée est faite de graphèmes entiers, quel que soit l'alignement`, () => {
      for (let pad = 0; pad < 8; pad++) {
        const full = `${"x".repeat(pad)}${unit.repeat(400)}${"y".repeat(pad % 3)}`;
        const out = logTail(full);
        expect(out.startsWith(ELLIPSIS)).toBe(true);
        expectSafe(out);
        expectWholeGraphemeTail(full, out);
      }
    });
  }

  it("drapeaux en série, fin alignée : graphèmes entiers (cas qui passe)", () => {
    const full = FLAG_FR.repeat(200);
    expectWholeGraphemeTail(full, logTail(full));
  });

  // DÉFAUT (non bloquant en pratique, mais contraire au critère 3) : `logTail`
  // ne découpe qu'une partie de la fin du texte (`max` + 64 unités). Dans une
  // longue suite d'indicateurs régionaux (drapeaux), l'appariement des paires
  // dépend de la parité depuis le DÉBUT de la suite : si la partie lue commence
  // au 2e indicateur d'un drapeau, toutes les paires sont décalées.
  // Attendu : « …\u{1F1EB}\u{1F1F7}\u{1F1EB}\u{1F1F7}…\u{1F1EB}\u{1F1F7}ab ». Obtenu : « …\u{1F1F7}\u{1F1EB}\u{1F1F7}\u{1F1EB}…\u{1F1F7}ab » (drapeaux inversés
  // et un indicateur seul à la fin).
  it("suite de drapeaux suivie de 2 lettres : drapeaux décalés (\u{1F1F7}\u{1F1EB}…\u{1F1F7}) au lieu de \u{1F1EB}\u{1F1F7}", () => {
    const full = `${FLAG_FR.repeat(200)}ab`;
    const out = logTail(full);
    expect([...splitGraphemes(out)].slice(-3)).toEqual([FLAG_FR, "a", "b"]);
    expectWholeGraphemeTail(full, out);
  });

  it("drapeaux FR/EU alternés de 2 en 2 : même texte que la découpe complète, alignement pair", () => {
    const full = `${`${FLAG_FR}${FLAG_EU}`.repeat(150)}`;
    expectWholeGraphemeTail(full, logTail(full));
  });

  it("retour chariot + saut de ligne (un seul graphème) à la coupe : `\\r\\n` entier ou absent", () => {
    for (let after = 290; after <= 300; after++) {
      const out = logTail(`${"z".repeat(500)}\r\n${"y".repeat(after)}`);
      expect(out.startsWith(`${ELLIPSIS}\\n`)).toBe(false);
      expect(out.startsWith(`${ELLIPSIS}n`)).toBe(false);
      expectSafe(out);
      const room = LOG_ERROR_MAX_LENGTH - after - 4;
      expect(out).toBe(room >= 0 ? `${ELLIPSIS}${"z".repeat(room)}\\r\\n${"y".repeat(after)}` : `${ELLIPSIS}${"y".repeat(after)}`);
    }
  });
});

describe("QA T14za — logTail : séquences d'échappement à la coupe", () => {
  const ESCAPED: [string, string][] = [
    ["\u001b", "\\u001b"],
    ["\u007f", "\\u007f"],
    ["\u0085", "\\u0085"],
    ["\u2028", "\\u2028"],
    ["\u2066", "\\u2066"],
    ["\u202e", "\\u202e"],
    ["\u061c", "\\u061c"],
    ["\t", "\\t"],
    ["\r", "\\r"],
    ["\\", "\\\\"],
    ["\ud800", "\\ud800"],
  ];
  it("chaque caractère échappé, à chaque décalage autour de la coupe : entier ou absent, jamais à moitié", () => {
    for (const [raw, escaped] of ESCAPED) {
      for (let after = 290; after <= 300; after++) {
        const out = logTail(`${"q".repeat(400)}${raw}${"y".repeat(after)}`);
        const room = LOG_ERROR_MAX_LENGTH - after - escaped.length;
        expect(out, `${JSON.stringify(raw)} / ${after}`).toBe(
          room >= 0 ? `${ELLIPSIS}${"q".repeat(room)}${escaped}${"y".repeat(after)}` : `${ELLIPSIS}${"y".repeat(after)}`,
        );
        expectSafe(out);
      }
    }
  });

  it("suite de 1000 ESC : « … » puis uniquement des `\\u001b` entiers", () => {
    const out = logTail("\u001b".repeat(1000));
    expect(out).toMatch(/^…(\\u001b)+$/u);
    expect(out.length).toBe(1 + 6 * Math.floor(LOG_ERROR_MAX_LENGTH / 6));
  });

  it("forme JSON (objet) : `\\u001b` et `\\n` à chaque décalage, entiers ou absents", () => {
    // Fin `"}` comprise : 298 « y » au plus pour que la fin tienne entière.
    for (let after = 270; after <= 298; after++) {
      for (const [raw, escaped] of [["\u001b", "\\u001b"], ["\n", "\\n"], ['"', '\\"']] as const) {
        const out = logTail({ d: `${"q".repeat(400)}${raw}${"y".repeat(after)}` });
        expect(out.endsWith(`${"y".repeat(after)}"}`)).toBe(true);
        // Après « … » : des « q », la séquence entière, puis la fin ; jamais `u001b` ni `n` orphelins en tête.
        const body = out.slice(1);
        expect(body.startsWith("q") || body.startsWith(escaped) || body.startsWith("y")).toBe(true);
        expectSafe(out);
      }
    }
  });

  // DÉFAUT (non bloquant : aucun appelant ne passe d'objet à `logTail`, la
  // sortie de ffmpeg est un texte) : même cause que les drapeaux. En forme JSON,
  // une suite de barres obliques inverses (`\\` = une barre échappée) est
  // appariée depuis le début de la partie lue : si celle-ci commence au milieu
  // d'une paire, la coupe garde une barre orpheline et la dernière barre se
  // retrouve collée au `n` qui suit : le journal montre `\n` (saut de ligne
  // échappé) alors que la valeur contient une barre puis la lettre n.
  // Attendu : nombre PAIR de barres avant `n"}`. Obtenu : 297 (impair).
  it("JSON : longue suite de barres obliques inverses puis « n » → paire coupée, `\\n` trompeur", () => {
    const out = logTail({ k: `${"\\".repeat(400)}n` });
    expect(out.endsWith('n"}')).toBe(true);
    const run = /(\\+)n"\}$/.exec(out)![1]!;
    expect(run.length % 2).toBe(0);
  });
});

describe("QA T14za — logTail : texte énorme traité vite", () => {
  it("50 Mo de texte, 2 Mo de drapeaux, 2 Mo d'accents, objet de 5 Mo : chacun en moins d'une seconde", () => {
    const cases: unknown[] = [
      `${"y".repeat(50_000_000)}FIN`,
      FLAG_FR.repeat(500_000),
      `a${"\u0301".repeat(2_000_000)}`,
      { stderr: `${"\u001b".repeat(1_000_000)}${"x".repeat(4_000_000)}FIN` },
    ];
    for (const value of cases) {
      const t0 = performance.now();
      const out = logTail(value);
      expect(performance.now() - t0).toBeLessThan(1000);
      expectSafe(out);
    }
  });
});

describe("QA T14za — erreurs hostiles : jamais d'exception, jamais `{}`", () => {
  it("objet ordinaire avec `Symbol.toStringTag` « Error » et accesseur `message` qui lève : accesseur jamais exécuté", () => {
    let reads = 0;
    const fake = {
      [Symbol.toStringTag]: "Error",
      get message() {
        reads += 1;
        throw new Error("piège");
      },
    };
    for (const f of [logError, logNamedError, namedErrorText]) {
      let out = "";
      expect(() => (out = f(fake))).not.toThrow();
      expectSafe(out);
    }
    expect(reads).toBe(0);
    // `logTail` (valeur quelconque, pas une erreur) : forme JSON tentée comme
    // `logValue` (T14z), l'accesseur peut s'exécuter, mais rien ne lève.
    expect(() => logTail(fake)).not.toThrow();
    expect(logTail(fake)).toBe(logValue(fake, LOG_ERROR_MAX_LENGTH));
  });

  it("proxy d'une erreur d'un autre contexte dont TOUS les pièges lèvent → texte de repli", () => {
    const target = foreign(`new TypeError("x")`) as object;
    const boom = () => {
      throw new Error("piège");
    };
    const proxy = new Proxy(target, { get: boom, getOwnPropertyDescriptor: boom, getPrototypeOf: boom, has: boom, ownKeys: boom });
    expect(logNamedError(proxy)).toBe(UNREADABLE_ERROR);
    expect(logError(proxy)).toBe(UNREADABLE_ERROR);
    expect(namedErrorText(proxy)).toBe(UNREADABLE_ERROR);
    expect(() => logTail(proxy)).not.toThrow();
  });

  it("proxy à chaîne de prototypes sans fin → texte de repli, rapide, jamais d'exception", () => {
    const loop: object = new Proxy({}, { getPrototypeOf: () => loop });
    const t0 = performance.now();
    for (const f of [logError, logNamedError, namedErrorText, logTail]) {
      let out = "";
      expect(() => (out = f(loop))).not.toThrow();
      expectSafe(out);
    }
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("erreur d'un autre contexte : nom/message symboles, objets → « Error: » sans rien exécuter", () => {
    const cases = [
      `const e = new Error("m"); e.name = Symbol("n"); e.message = Symbol("m"); e`,
      `const e = new Error("m"); e.message = { toString() { throw new Error("piège"); } }; e`,
    ];
    for (const source of cases) {
      const error = foreign(source);
      expect(logNamedError(error)).toBe("Error: ");
      expect(logError(error)).toBe("");
      expect(namedErrorText(error)).toBe("Error: ");
    }
  });

  // T14za tour 2 : un message de données nombre / booléen / BigInt / null est écrit
  // avec `String` (avant : vide) ; un nom non textuel reste « Error ».
  it("erreur d'un autre contexte : message nombre, booléen, BigInt ou null → écrit ; nom non textuel → « Error »", () => {
    const cases: [string, string][] = [
      [`const e = new Error("m"); e.message = 12; e.name = null; e`, "12"],
      [`const e = new Error("m"); e.message = false; e.name = 7; e`, "false"],
      [`const e = new Error("m"); e.message = 10n; e`, "10"],
      [`const e = new Error("m"); e.message = null; e.name = { toString() { throw new Error("piège"); } }; e`, "null"],
    ];
    for (const [source, message] of cases) {
      const error = foreign(source);
      expect(logNamedError(error)).toBe(`Error: ${message}`);
      expect(logError(error)).toBe(message);
      expect(namedErrorText(error)).toBe(`Error: ${message}`);
    }
  });

  it("erreur d'un autre contexte sans prototype, ou AggregateError : nom et message gardés", () => {
    expect(logNamedError(foreign(`const e = new RangeError("m"); Object.setPrototypeOf(e, null); e`))).toBe("Error: m");
    expect(logNamedError(foreign(`new AggregateError([], "plusieurs")`))).toBe("AggregateError: plusieurs");
    expect(logNamedError(foreign(`new SyntaxError("s")`))).toBe("SyntaxError: s");
  });

  it("erreur d'un autre contexte au nom et message piégés et énormes → une ligne échappée, bornée, vite", () => {
    const name = "Nom\n[worker] faux\u001b[2K\u202e";
    const message = `${"\u{1F1EB}\u{1F1F7}".repeat(10)}\r\n${"m".repeat(5_000_000)}`;
    const error = foreign(`const e = new Error(${JSON.stringify(message)}); e.name = ${JSON.stringify(name)}; e`);
    const t0 = performance.now();
    const out = logNamedError(error);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(out.startsWith(String.raw`Nom\n[worker] faux\u001b[2K\u202e: `)).toBe(true);
    expect(out.endsWith(ELLIPSIS)).toBe(true);
    expectSafe(out);
    // Texte brut (e-mail) : non échappé, non borné, comme errorMessage d'une erreur de ce contexte.
    expect(namedErrorText(error)).toBe(`${name}: ${message}`);
  });

  it("erreur de ce contexte : même texte que errorMessage, échappé et borné (sans régression)", () => {
    class XiboValidationErreur extends Error {
      override name = "XiboValidationError";
    }
    const errors: unknown[] = [
      new TypeError("x\ny"),
      new XiboValidationErreur(`champ\u001b${"v".repeat(400)}`),
      new Error(""),
      "texte brut\n",
      42,
      null,
      undefined,
      Symbol("s"),
      BigInt(10),
    ];
    for (const error of errors) {
      expect(logNamedError(error)).toBe(logValue(errorMessage(error), LOG_ERROR_MAX_LENGTH));
      expect(namedErrorText(error)).toBe(errorMessage(error));
    }
  });

  it("erreur de ce contexte dont `name` est un objet au `toString` qui lève → texte de repli", () => {
    const error = new Error("m");
    Object.defineProperty(error, "name", {
      value: {
        toString() {
          throw new Error("piège");
        },
      },
    });
    expect(logNamedError(error)).toBe(UNREADABLE_ERROR);
    expect(namedErrorText(error)).toBe(UNREADABLE_ERROR);
    expect(logError(error)).toBe("m");
  });

  it("fonction dont la conversion en texte lève, valeurs exotiques → jamais d'exception", () => {
    const fn = () => undefined;
    fn.toString = () => {
      throw new Error("piège");
    };
    const exotic: unknown[] = [fn, new Map([[1, 2]]), new Date(Number.NaN), [Symbol("a")], Object.create(null), new WeakRef({})];
    for (const value of exotic) {
      for (const f of [logError, logNamedError, namedErrorText, logTail]) {
        let out = "";
        expect(() => (out = f(value))).not.toThrow();
        expect(typeof out).toBe("string");
        if (f !== namedErrorText) expectSafe(out);
      }
    }
  });
});
