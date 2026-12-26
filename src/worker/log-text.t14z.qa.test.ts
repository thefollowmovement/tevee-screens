// QA T14z — cas limites de `logError` / `logNamedError` (src/worker/log-text.ts) :
// jamais d'exception, une seule ligne, aucun caractère de contrôle brut, au plus
// 300 unités (+ « … »), coupe jamais au milieu d'un emoji ni d'un échappement,
// et texte affiché fidèle (une fois les échappements relus, c'est un début du
// texte d'origine).
//
// Aucun caractère invisible brut dans CE fichier : tout est écrit en `\u…`.
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { XiboValidationError } from "@/server/xibo";
import { errorMessage } from "./deps";
import { LOG_ERROR_MAX_LENGTH, logError, logNamedError, UNREADABLE_ERROR } from "./log-text";

/** Ce qui casserait ou retournerait une ligne de journal. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const ELLIPSIS = "\u2026";

function expectSafe(out: string) {
  expect(out, JSON.stringify(out.slice(0, 200))).not.toMatch(UNSAFE);
  expect(out.length).toBeLessThanOrEqual(LOG_ERROR_MAX_LENGTH + 1);
  if (out.length === LOG_ERROR_MAX_LENGTH + 1) expect(out.endsWith(ELLIPSIS)).toBe(true);
}

/**
 * Relit un texte écrit sous forme « brute » par log-text (`\\` → `\`, `\n`,
 * `\r`, `\t`, `\uXXXX`). Lève si une séquence d'échappement est incomplète
 * (`\` orphelin, `\u0` coupé…).
 */
function decodeRaw(out: string): string {
  let result = "";
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!;
    if (ch !== "\\") {
      result += ch;
      continue;
    }
    const next = out[i + 1];
    if (next === "\\") result += "\\";
    else if (next === "n") result += "\n";
    else if (next === "r") result += "\r";
    else if (next === "t") result += "\t";
    else if (next === "u" && /^[0-9a-f]{4}$/.test(out.slice(i + 2, i + 6))) {
      result += String.fromCharCode(parseInt(out.slice(i + 2, i + 6), 16));
      i += 4;
    } else throw new Error(`séquence d'échappement incomplète à ${i} : ${JSON.stringify(out.slice(i, i + 8))}`);
    i += 1;
  }
  return result;
}

/** Le texte affiché, une fois relu, est un début du texte d'origine (ou le texte entier s'il n'est pas coupé). */
function expectFaithful(out: string, original: string) {
  // Texte entier (il peut lui-même finir par « … ») : relu, il est identique.
  if (decodeRaw(out) === original) return;
  // Sinon coupé : « … » final ajouté, et le reste relu est un début strict.
  expect(out.endsWith(ELLIPSIS), JSON.stringify(out.slice(-40))).toBe(true);
  const decoded = decodeRaw(out.slice(0, -1));
  expect(decoded.length).toBeLessThan(original.length);
  expect(original.startsWith(decoded), JSON.stringify(out.slice(-40))).toBe(true);
}

describe("QA T14z — noms et messages démesurés", () => {
  it("logNamedError : nom de 5000 caractères (avec saut de ligne) → borné, une ligne, commence par le nom", () => {
    const error = new Error("court");
    error.name = `${"N".repeat(5000)}\n`;
    const out = logNamedError(error);
    expectSafe(out);
    expect(out).toBe(`${"N".repeat(LOG_ERROR_MAX_LENGTH)}${ELLIPSIS}`);
  });

  it("logNamedError : message de 10 000 caractères → exactement 300 unités + « … », nom gardé en tête", () => {
    const out = logNamedError(new XiboValidationError("m".repeat(10_000)));
    expect(out.startsWith("XiboValidationError: mmm")).toBe(true);
    expect(out).toHaveLength(LOG_ERROR_MAX_LENGTH + 1);
    expectSafe(out);
  });

  it("logError : lettre suivie de 1000 accents combinants → coupée à 300 unités", () => {
    const out = logError(new Error(`a${"\u0301".repeat(1000)}`));
    expect(out).toBe(`a${"\u0301".repeat(LOG_ERROR_MAX_LENGTH - 1)}${ELLIPSIS}`);
  });

  it("logError : 1000 sauts de ligne → `\\n` répétés, jamais un `\\` orphelin à la coupe", () => {
    const out = logError(new Error("\n".repeat(1000)));
    expect(out).toBe(`${"\\n".repeat(LOG_ERROR_MAX_LENGTH / 2)}${ELLIPSIS}`);
    expectFaithful(out, "\n".repeat(1000));
  });
});

describe("QA T14z — coupe à la limite de 300 unités", () => {
  const family = "\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67"; // 8 unités
  const thumbs = "\ud83d\udc4d\ud83c\udffd"; // pouce + teint : 4 unités
  const flag = "\ud83c\uddeb\ud83c\uddf7"; // drapeau : 4 unités

  it("famille (ZWJ) qui tient tout juste → gardée entière, sans « … »", () => {
    const message = `${"x".repeat(LOG_ERROR_MAX_LENGTH - 8)}${family}`;
    expect(logError(new Error(message))).toBe(message);
  });

  it("famille (ZWJ) à cheval sur la limite → retirée entière, jamais une moitié", () => {
    for (const before of [293, 295, 299]) {
      const out = logError(new Error(`${"x".repeat(before)}${family}suite`));
      expect(out).toBe(`${"x".repeat(before)}${ELLIPSIS}`);
    }
  });

  it("emoji avec modificateur de teint et drapeau à cheval sur la limite → jamais coupés", () => {
    expect(logError(new Error(`${"x".repeat(298)}${thumbs}`))).toBe(`${"x".repeat(298)}${ELLIPSIS}`);
    expect(logError(new Error(`${"x".repeat(297)}${flag}`))).toBe(`${"x".repeat(297)}${ELLIPSIS}`);
    expect(logError(new Error(`${"x".repeat(296)}${flag}`))).toBe(`${"x".repeat(296)}${flag}`);
  });

  it("barre oblique inverse à la limite → jamais un `\\` seul juste avant « … »", () => {
    expect(logError(new Error(`${"x".repeat(299)}\\`))).toBe(`${"x".repeat(299)}${ELLIPSIS}`);
    expect(logError(new Error(`${"x".repeat(298)}\\`))).toBe(`${"x".repeat(298)}\\\\`);
  });

  it("caractère de contrôle à la limite → `\\u001b` entier ou rien", () => {
    expect(logError(new Error(`${"x".repeat(295)}\u001b`))).toBe(`${"x".repeat(295)}${ELLIPSIS}`);
    expect(logError(new Error(`${"x".repeat(294)}\u001b`))).toBe(`${"x".repeat(294)}\\u001b`);
  });

  it("moitié d'emoji isolée à la limite → `\\ud83d` entier ou rien", () => {
    expect(logError(new Error(`${"x".repeat(296)}\ud83d`))).toBe(`${"x".repeat(296)}${ELLIPSIS}`);
    expect(logError(new Error(`${"x".repeat(294)}\ud83d`))).toBe(`${"x".repeat(294)}\\ud83d`);
  });
});

describe("QA T14z — caractères piégés", () => {
  it("caractères bidirectionnels dans le NOM de l'erreur → échappés", () => {
    const error = new Error("message");
    error.name = "Erreur\u202e\u2066\u200fXibo";
    expect(logNamedError(error)).toBe("Erreur\\u202e\\u2066\\u200fXibo: message");
  });

  it("`\\n` littéral de Xibo et vrai saut de ligne restent distincts", () => {
    const out = logError(new Error("C:\\new\nligne \\u001b \u001b"));
    expect(out).toBe("C:\\\\new\\nligne \\\\u001b \\u001b");
    expectFaithful(out, "C:\\new\nligne \\u001b \u001b");
  });

  it("séparateurs Unicode, NEL (C1), DEL, NUL → échappés", () => {
    expect(logError(new Error("a\u2028b\u2029c\u0085d\u007fe\u0000f"))).toBe("a\\u2028b\\u2029c\\u0085d\\u007fe\\u0000f");
  });

  it("joints de graphème ordinaires et accents → jamais échappés", () => {
    expect(logError(new Error("caf\u00e9 e\u0301 a\u200cb"))).toBe("caf\u00e9 e\u0301 a\u200cb");
  });
});

describe("QA T14z — valeurs jetées qui ne sont pas des Error", () => {
  it("null, undefined, nombre, booléen, BigInt", () => {
    expect(logError(null)).toBe("null");
    expect(logError(undefined)).toBe("undefined");
    expect(logError(42)).toBe("42");
    expect(logNamedError(false)).toBe("false");
    expect(logNamedError(BigInt(10))).toBe("10");
  });

  it("symbole dont la description contient un saut de ligne → échappé, jamais d'exception", () => {
    expect(logError(Symbol("a\nb"))).toBe("Symbol(a\\nb)");
    expect(logNamedError(Symbol("a\u001bb"))).toBe("Symbol(a\\u001bb)");
  });

  it("objet simple { message } piégé → forme JSON, une ligne", () => {
    const out = logError({ message: "a\nb\u001b", name: "Faux" });
    expect(out).toBe('{"message":"a\\nb\\u001b","name":"Faux"}');
  });

  it("objet circulaire, objet sans prototype, chaîne-objet, fonction → jamais d'exception, sûr et borné", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const values: unknown[] = [
      circular,
      Object.create(null),
      new String("a\nb"),
      function piege() {
        return "\n".repeat(500);
      },
      ["\n", "\u001b"],
      new Date(Number.NaN),
    ];
    for (const value of values) {
      for (const f of [logError, logNamedError]) {
        let out = "";
        expect(() => (out = f(value))).not.toThrow();
        expectSafe(out);
      }
    }
  });

  it("objet dont toJSON ET toString lèvent → texte de repli, jamais d'exception", () => {
    const piege = {
      toJSON() {
        throw new Error("piège");
      },
      toString() {
        throw new Error("piège");
      },
    };
    expect(() => logError(piege)).not.toThrow();
    expectSafe(logError(piege));
    expectSafe(logNamedError(piege));
  });

  it("erreur d'un autre contexte JS (`instanceof Error` faux) → jamais d'exception, sûr et borné", () => {
    const foreign = runInNewContext(`new TypeError("a\\n" + "z".repeat(1000))`) as unknown;
    expect(foreign instanceof Error).toBe(false);
    for (const f of [logError, logNamedError]) {
      let out = "";
      expect(() => (out = f(foreign))).not.toThrow();
      expectSafe(out);
    }
  });
});

describe("QA T14z — Error dont le nom ou le message est hostile", () => {
  it("nom symbole → écrit sans exception", () => {
    const error = new Error("m");
    Object.defineProperty(error, "name", { value: Symbol("S\n") });
    expect(logNamedError(error)).toBe("Symbol(S\\n): m");
  });

  it("nom objet dont toString lève → texte de repli ; logError (qui ne lit pas le nom) garde le message", () => {
    const error = new Error("m\n");
    Object.defineProperty(error, "name", {
      value: {
        toString() {
          throw new Error("piège");
        },
      },
    });
    expect(logNamedError(error)).toBe(UNREADABLE_ERROR);
    expect(logError(error)).toBe("m\\n");
  });

  it("message qui renvoie un proxy révoqué → jamais d'exception", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const error = new Error("x");
    Object.defineProperty(error, "message", { get: () => proxy });
    expect(() => logError(error)).not.toThrow();
    expect(() => logNamedError(error)).not.toThrow();
    expectSafe(logError(error));
    expect(logNamedError(error)).toBe(UNREADABLE_ERROR);
  });

  it("message démesuré renvoyé par un accesseur, différent à chaque lecture → borné, une ligne", () => {
    let reads = 0;
    const error = new Error("x");
    Object.defineProperty(error, "message", {
      get: () => {
        reads += 1;
        return `${reads}\n${"z".repeat(5000)}`;
      },
    });
    for (const f of [logError, logNamedError]) expectSafe(f(error));
    expect(reads).toBe(2);
  });

  it("proxy dont `getPrototypeOf` lève (`instanceof` lève) → texte de repli", () => {
    const piege = new Proxy(new Error("x"), {
      getPrototypeOf() {
        throw new Error("piège");
      },
    });
    expect(logError(piege)).toBe(UNREADABLE_ERROR);
    expect(logNamedError(piege)).toBe(UNREADABLE_ERROR);
  });

  it("proxy dont TOUS les pièges lèvent (cible objet simple) → jamais d'exception, sûr", () => {
    const boom = () => {
      throw new Error("piège");
    };
    const piege = new Proxy(
      {},
      { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, getPrototypeOf: boom, apply: boom },
    );
    for (const f of [logError, logNamedError]) {
      let out = "";
      expect(() => (out = f(piege))).not.toThrow();
      expectSafe(out);
    }
  });
});

describe("QA T14z — logNamedError garde le texte de `errorMessage` (même début, échappé)", () => {
  it("message ordinaire : identique à errorMessage", () => {
    for (const error of [new TypeError("x is not a function"), new XiboValidationError("Xibo a refusé les données (POST /displaygroup).")]) {
      expect(logNamedError(error)).toBe(errorMessage(error));
    }
  });

  it("message piégé : relu, c'est un début de errorMessage", () => {
    const error = new XiboValidationError(`Xibo indique : \u00ab a\nb\\c\u001b\u202e${"z".repeat(1000)} \u00bb.`);
    expectFaithful(logNamedError(error), errorMessage(error));
  });
});

describe("QA T14z — messages aléatoires hostiles (graine fixe)", () => {
  /** Générateur pseudo-aléatoire reproductible (mulberry32). */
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
  const ALPHABET = [
    "a", "Z", " ", "\u00e9", "e\u0301", "\\", '"', "\n", "\r", "\t", "\u0000", "\u001b", "\u007f", "\u0085", "\u009b",
    "\u2028", "\u2029", "\u061c", "\u200e", "\u200f", "\u202a", "\u202e", "\u2066", "\u2069", "\u200d", "\u200c",
    "\ud83d", "\ude00", "\ud83d\ude00", "\ud83c\uddeb\ud83c\uddf7", "\ud83d\udc4d\ud83c\udffd",
    "\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67", "\u0301", "\\n", "\\u001b", "\u00ab", "\u2026",
  ];

  it("2000 messages : jamais d'exception, sûrs, bornés, fidèles (relus = début du texte d'origine)", () => {
    const next = rng(20261208);
    for (let n = 0; n < 2000; n++) {
      const length = Math.floor(next() * (n % 2 === 0 ? 400 : 80));
      let message = "";
      for (let i = 0; i < length; i++) message += ALPHABET[Math.floor(next() * ALPHABET.length)];
      const error = new Error(message);
      if (n % 3 === 0) error.name = ALPHABET[Math.floor(next() * ALPHABET.length)]!.repeat(1 + Math.floor(next() * 5));
      const plain = logError(error);
      const named = logNamedError(error);
      for (const out of [plain, named]) expectSafe(out);
      expectFaithful(plain, message);
      expectFaithful(named, `${error.name}: ${message}`);
    }
  });
});
