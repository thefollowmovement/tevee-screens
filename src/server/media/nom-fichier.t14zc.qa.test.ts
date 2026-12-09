// QA T14zc : nom gardé d'un fichier envoyé (`cleanDisplayName`), cas limites
// des caractères qui s'affichent vides et de la normalisation NFC refaite après
// le retrait des invisibles. Remplissages + extension, + points, + espaces
// insécables, + liants ; noms décomposés longs (coupe à 120 points de code) ;
// invariants de `nom-fichier.t14u.qa.test.ts` et idempotence stricte sur des
// noms tirés au hasard (suite reproductible). Caractères spéciaux en
// échappements.
import { describe, expect, it } from "vitest";
import { hasForbiddenCharacters } from "@/server/text";
import { cleanDisplayName, MAX_DISPLAY_NAME_LENGTH } from "./formats";

const ZWJ = "\u200d";
const ZWNJ = "\u200c";
const NBSP = "\u00a0";
const FINE = "\u202f";
const FILLERS = [
  "\u034f", "\u115f", "\u1160", "\u17b4", "\u17b5", "\u180b", "\u180c", "\u180d", "\u2800", "\u3164",
  "\ufe00", "\ufe0e", "\ufe0f", "\uffa0", "\u{e0100}", "\u{e01ef}",
];
const BLANK = /[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180d\u2800\u3164\ufe00-\ufe0f\uffa0\u{e0100}-\u{e01ef}\u200c\u200d]/gu;

/** Invariants communs (repris de `nom-fichier.t14u.qa.test.ts`) + T14zc : NFC, jamais fait que de vide. */
function invariants(brut: unknown): string {
  const nom = cleanDisplayName(brut);
  const label = JSON.stringify(brut);
  expect(hasForbiddenCharacters(nom), label).toBe(false);
  expect(nom.isWellFormed(), label).toBe(true);
  expect(nom.length, label).toBeGreaterThan(0);
  expect(Array.from(nom).length, label).toBeLessThanOrEqual(MAX_DISPLAY_NAME_LENGTH);
  expect(/[\p{Cc}\p{Zl}\p{Zp}]/u.test(nom), label).toBe(false);
  expect(/(?![\u200c\u200d])\p{Cf}/u.test(nom), label).toBe(false);
  expect(/^[\s\u200c\u200d]|[\s\u200c\u200d]$/u.test(nom), label).toBe(false);
  expect(/\s\s/u.test(nom), label).toBe(false);
  expect(/\s[\u200c\u200d]|[\u200c\u200d]\s/u.test(nom), label).toBe(false);
  expect(/^[.\u200c\u200d]+$/u.test(nom), label).toBe(false);
  // T14zc : toujours en NFC ; jamais fait uniquement de remplissages, liants, espaces (ou points).
  expect(nom.normalize("NFC"), label).toBe(nom);
  const shown = nom.replace(BLANK, "");
  expect(/^\s*$/u.test(shown) || /^\.*$/.test(shown), label).toBe(false);
  return nom;
}

describe("QA T14zc — remplissages seuls ou avec liants, espaces, points", () => {
  it.each(FILLERS.map((f) => [f.codePointAt(0)!.toString(16).toUpperCase(), f]))("U+%s seul, doublé, avec liants → « Sans nom »", (_cp, f) => {
    for (const brut of [f, f + f, `${f}${ZWJ}${f}`, `${ZWNJ}${f}${ZWJ}`, ` ${f} `, `dossier/${f}`]) {
      expect(invariants(brut), JSON.stringify(brut)).toBe("Sans nom");
    }
  });

  it("remplissages + espaces insécables ou ordinaires → « Sans nom »", () => {
    for (const brut of [`\u3164${NBSP}\u2800`, `${NBSP}\u3164${FINE}`, `\u3164 \u3164 \u3164`, `\u2800\u3000\u2800`, `\u115f\t\u1160`]) {
      expect(invariants(brut), JSON.stringify(brut)).toBe("Sans nom");
    }
  });

  it("remplissages + points (avec ou sans liants) → « Sans nom »", () => {
    for (const brut of [`\u3164.`, `.\u2800..`, `\u3164.\u3164`, `..${ZWJ}\u3164${ZWJ}.`, `\ufe0f...`]) {
      expect(invariants(brut), JSON.stringify(brut)).toBe("Sans nom");
    }
  });

  it("remplissages invisibles nombreux avant la coupe → « Sans nom » (rien ne serait visible)", () => {
    expect(invariants(`${"\u3164".repeat(130)}Promo.png`)).toBe("Sans nom");
  });

  it("remplissages + extension : gardés tels quels (l'extension se voit)", () => {
    for (const brut of [`\u3164.png`, `\u2800\u2800.jpg`, `\u3164${NBSP}\u3164.mp4`, `${ZWJ}\u3164.png`]) {
      const attendu = brut.replace(/^\u200d/u, "");
      expect(invariants(brut), JSON.stringify(brut)).toBe(attendu);
    }
  });

  it("remplissages dans un nom visible : jamais retirés, nom inchangé", () => {
    for (const brut of [`Menu\u3164midi.png`, `A\ufe0f`, `1\ufe0f\u20e3 Promo.png`, `\u2764\ufe0f`, `\u{1F3F3}\ufe0f${ZWJ}\u{1F308}`, `a\u034fb`]) {
      expect(invariants(brut), JSON.stringify(brut)).toBe(brut);
    }
  });

  it("nom ordinaire avec points et espaces sans remplissage : inchangé (règle T14u)", () => {
    for (const brut of [". .", `.${NBSP}.`, "a", ".png", "Café crème.jpg"]) {
      expect(cleanDisplayName(brut)).toBe(brut);
    }
  });

  // NON BLOQUANT (cas d'école, même catégorie que l'ancien défaut T14u) : le
  // symbole musical « tête de note nulle » U+1D159 (catégorie So) s'affiche
  // vide dans la plupart des polices et figure dans les listes usuelles de
  // caractères invisibles, avec U+3164, U+2800, U+115F… Il n'est pas dans
  // `BLANK_FILLERS`. Un fichier SANS extension nommé uniquement ainsi garde un
  // nom qui ne montre rien. Attendu : « Sans nom ». Obtenu : « \u{1D159} ».
  it.fails("U+1D159 seul (tête de note nulle, s'affiche vide) → « Sans nom »", () => {
    expect(cleanDisplayName("\u{1D159}\u{1D159}")).toBe("Sans nom");
  });
});

describe("QA T14zc — NFC après retrait des invisibles, noms décomposés longs", () => {
  it("accent séparé de sa lettre par divers invisibles retirés : recomposé", () => {
    for (const inv of ["\u200b", "\ufeff", "\u2060", "\u00ad", "\u202e", "\u0000", "\n", "\u2028", "\ud800"]) {
      expect(invariants(`Cafe${inv}\u0301.png`), JSON.stringify(inv)).toBe("Café.png");
    }
  });

  it("accent séparé par un liant U+200D gardé (entre deux caractères) : nom NFC, liant intact", () => {
    const nom = invariants(`Cafe${ZWJ}\u0301.png`);
    expect(nom).toBe(`Cafe${ZWJ}\u0301.png`);
  });

  it("hangeul décomposé (consonne + voyelle) séparé par un invisible : syllabe recomposée", () => {
    expect(invariants("\u1100\u200b\u1161.png")).toBe("\uac00.png");
  });

  it("200 « A + rond en chef » séparés d'invisibles : 120 points de code au plus, NFC", () => {
    const nom = invariants(`${"A\u200b\u030a".repeat(200)}.png`);
    expect(nom).toBe("\u00c5".repeat(MAX_DISPLAY_NAME_LENGTH));
  });

  it("caractères que NFC décompose (U+0958) : la coupe se fait après NFC, 120 points de code au plus", () => {
    const nom = invariants("\u0958".repeat(100));
    expect(Array.from(nom).length).toBeLessThanOrEqual(MAX_DISPLAY_NAME_LENGTH);
    expect(nom).toBe("\u0915\u093c".repeat(60));
  });

  it("nom déjà NFC et long, accent final juste à la limite : jamais coupé entre la lettre et l'accent", () => {
    const nom = invariants(`${"a".repeat(119)}e\u200b\u0301 fin.png`);
    expect(nom).toBe(`${"a".repeat(119)}é`);
  });
});

describe("QA T14zc — propriétés sur des noms tirés au hasard (avec remplissages)", () => {
  function prng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const PIECES = [
    ...FILLERS, ...FILLERS,
    "a", "e", "A", "\u1100", "\u1161", "\u0301", "\u030a", "\u0958", ".", ".", " ", NBSP, FINE, "\t", "\u3000",
    ZWJ, ZWJ, ZWNJ, "\u200b", "\ufeff", "\u202e", "\u0000", "\ud800", "\udfff", "\u{1F600}", "\u2764", "/",
    "\u{E0067}", "\u20e3",
  ];
  const tirer = (random: () => number, i: number) => {
    const longueur = Math.floor(random() * (i % 10 === 0 ? 260 : 12));
    let brut = "";
    for (let j = 0; j < longueur; j += 1) brut += PIECES[Math.floor(random() * PIECES.length)]!;
    return brut;
  };

  it("4 000 noms : invariants T14u + NFC + jamais fait que de vide", () => {
    const random = prng(20261209);
    for (let i = 0; i < 4000; i += 1) invariants(tirer(random, i));
  });

  it("2 000 noms : nettoyer un nom déjà nettoyé ne le change plus (sans normalisation dans le test)", () => {
    const random = prng(1209);
    for (let i = 0; i < 2000; i += 1) {
      const brut = tirer(random, i);
      const une = cleanDisplayName(brut);
      expect(cleanDisplayName(une), JSON.stringify(brut)).toBe(une);
    }
  });

  it("un nom qui montre quelque chose de visible ne devient jamais « Sans nom »", () => {
    const random = prng(91209);
    for (let i = 0; i < 2000; i += 1) {
      const brut = `${tirer(random, i)}x${tirer(random, i + 1)}`;
      // « x » visible dans le dernier segment (après le dernier « / ») et assez tôt pour
      // ne jamais être coupé (NFC peut au plus doubler U+0958 : marge large).
      const segment = brut.split("/").pop()!;
      const at = segment.indexOf("x");
      if (at === -1 || Array.from(segment.slice(0, at)).length * 2 >= MAX_DISPLAY_NAME_LENGTH - 2) continue;
      expect(cleanDisplayName(brut), JSON.stringify(brut)).not.toBe("Sans nom");
    }
  });
});
