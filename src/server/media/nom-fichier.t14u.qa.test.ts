// QA T14u : nom d'origine d'un fichier envoyé (`cleanDisplayName`), cas
// limites. Liants U+200C/U+200D seuls, en tête, en fin, doublés, à côté d'un
// caractère retiré ; espaces insécables mêlées aux liants ; coupe à 120
// caractères sur des emojis composés (drapeaux, teintes, familles, touches),
// sur l'anti-liant persan, sur une insécable ; propriétés vérifiées sur des
// milliers de noms tirés au hasard (suite reproductible). Caractères
// invisibles écrits en échappements.
import { describe, expect, it } from "vitest";
import { hasForbiddenCharacters } from "@/server/text";
import { cleanDisplayName, MAX_DISPLAY_NAME_LENGTH } from "./formats";

const ZWJ = "\u200d";
const ZWNJ = "\u200c";
const NBSP = "\u00a0";
const FINE = "\u202f";
const FAMILLE = `\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}`; // 5 points de code
const CUISINIERE = `\u{1F469}\u{1F3FD}${ZWJ}\u{1F373}`; // femme cuisinière, teinte : 4 points de code
const ARC_EN_CIEL = `\u{1F3F3}\ufe0f${ZWJ}\u{1F308}`; // 4 points de code
const FRANCE = "\u{1F1EB}\u{1F1F7}"; // 2 points de code
const TOUCHE_1 = "1\ufe0f\u20e3"; // 3 points de code
const ECOSSE = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}"; // drapeau à étiquettes

/** Invariants communs à tout nom rendu (critère 1). */
function invariants(brut: unknown): string {
  const nom = cleanDisplayName(brut);
  const label = JSON.stringify(brut);
  expect(hasForbiddenCharacters(nom), label).toBe(false);
  expect(nom.isWellFormed(), label).toBe(true);
  expect(nom.length, label).toBeGreaterThan(0);
  expect(Array.from(nom).length, label).toBeLessThanOrEqual(MAX_DISPLAY_NAME_LENGTH);
  // Rien d'invisible ou de dangereux hors les deux liants.
  expect(/[\p{Cc}\p{Zl}\p{Zp}]/u.test(nom), label).toBe(false);
  expect(/(?![\u200c\u200d])\p{Cf}/u.test(nom), label).toBe(false);
  // Ni espace ni liant au début ou à la fin ; jamais deux espaces à la suite.
  expect(/^[\s\u200c\u200d]|[\s\u200c\u200d]$/u.test(nom), label).toBe(false);
  expect(/\s\s/u.test(nom), label).toBe(false);
  // Liant jamais collé à une espace.
  expect(/\s[\u200c\u200d]|[\u200c\u200d]\s/u.test(nom), label).toBe(false);
  // Jamais un nom fait uniquement de points (même liés).
  expect(/^[.\u200c\u200d]+$/u.test(nom), label).toBe(false);
  return nom;
}

describe("QA T14u — liants : seuls, en tête, en fin, doublés", () => {
  it.each([
    ["liant sans chasse seul", ZWJ],
    ["anti-liant seul", ZWNJ],
    ["liants alternés", `${ZWJ}${ZWNJ}${ZWJ}${ZWNJ}`],
    ["liants et espaces", ` ${ZWJ} ${ZWNJ} `],
    ["liants et insécables", `${NBSP}${ZWJ}${FINE}${ZWNJ}${NBSP}`],
    ["liants autour d'invisibles retirés", `${ZWJ}\u200b${ZWNJ}\ufeff${ZWJ}\u202e`],
    ["liants et contrôles", `${ZWJ}\u0000${ZWJ}\n${ZWNJ}\t`],
    ["dossier puis liant seul", `dossier/${ZWJ}`],
  ])("%s → « Sans nom »", (_label, brut) => {
    expect(invariants(brut)).toBe("Sans nom");
  });

  it("liants en tête et en fin retirés, emoji composé du milieu intact", () => {
    expect(invariants(`${ZWJ}${ZWNJ}${FAMILLE}${ZWJ}`)).toBe(FAMILLE);
    expect(invariants(`${ZWJ}${ZWJ}Promo${ZWNJ}${ZWNJ}`)).toBe("Promo");
  });

  it("liant doublé entre deux caractères visibles : ne casse ni le nom ni l'emoji, rien d'interdit", () => {
    const nom = invariants(`a${ZWJ}${ZWJ}b ${FAMILLE}`);
    expect(nom.startsWith("a")).toBe(true);
    expect(nom.endsWith(` ${FAMILLE}`)).toBe(true);
    expect(nom.replace(/[\u200c\u200d]/gu, "")).toBe(`ab ${FAMILLE.replace(/\u200d/gu, "")}`);
  });

  it("liant rendu voisin d'une espace par le retrait d'un invisible : retiré (pas de liant collé à une espace)", () => {
    expect(invariants(`Promo \u200b${ZWJ}x`)).toBe("Promo x");
    expect(invariants(`Promo${ZWJ}\u202e x`)).toBe("Promo x");
    expect(invariants(`Promo${ZWJ}\t x`)).toBe("Promo x");
  });

  it("liant rendu voisin de deux caractères visibles par le retrait d'un invisible : gardé (il lie)", () => {
    // Le U+202E entre le liant et la femme disparaît : la famille se recompose.
    expect(invariants(`\u{1F468}${ZWJ}\u202e\u{1F469}${ZWJ}\u{1F467}.png`)).toBe(`${FAMILLE}.png`);
  });

  it("liant collé à une insécable : retiré, l'insécable reste", () => {
    expect(invariants(`10${NBSP}${ZWJ}€`)).toBe(`10${NBSP}€`);
    expect(invariants(`Prix${ZWNJ}${FINE}: 3${NBSP}€`)).toBe(`Prix${FINE}: 3${NBSP}€`);
  });

  it("points liés, espacés de liants ou entourés d'invisibles → « Sans nom » ; extension seule gardée", () => {
    for (const brut of [`.${ZWJ}.${ZWNJ}.`, `${NBSP}..${FINE}`, `\u202e..\u200b`, `C:\\temp\\${ZWJ}..${ZWJ}`]) {
      expect(invariants(brut), JSON.stringify(brut)).toBe("Sans nom");
    }
    expect(invariants(`${ZWJ}.png`)).toBe(".png");
  });

  // Corrigé en T14zc (nom qui ne montre rien → « Sans nom », caractères
  // gardés dans un nom visible). Ancien défaut, antérieur à T14u : des
  // caractères qui ne sont ni Cc ni Cf mais s'affichent vides (remplissage
  // hangeul U+3164, braille vide U+2800, sélecteur de variante U+FE0F seul,
  // liant de graphèmes U+034F) ne sont pas retirés ; un fichier SANS
  // extension nommé uniquement ainsi garde un nom invisible au lieu de
  // « Sans nom ». Cas d'école (un vrai fichier a une extension visible).
  it("[corrigé en T14zc] nom fait uniquement de caractères de remplissage invisibles → « Sans nom »", () => {
    for (const brut of ["\u3164", "\u2800\u2800", "\ufe0f", "\u034f", "\u115f\u1160"]) {
      expect(cleanDisplayName(brut), JSON.stringify(brut)).toBe("Sans nom");
    }
  });

  it("entrées non textuelles → « Sans nom »", () => {
    for (const brut of [undefined, null, 42, {}, ["a"], Symbol.iterator]) {
      expect(cleanDisplayName(brut)).toBe("Sans nom");
    }
  });
});

describe("QA T14u — chemin de dossier et emojis composés", () => {
  it("le chemin est retiré, l'emoji composé du nom de fichier reste entier", () => {
    expect(invariants(`../../${FAMILLE}/menu ${ARC_EN_CIEL}.png`)).toBe(`menu ${ARC_EN_CIEL}.png`);
    expect(invariants(`C:\\Users\\Chef\\${CUISINIERE} plat${NBSP}du${NBSP}jour.jpg`)).toBe(
      `${CUISINIERE} plat${NBSP}du${NBSP}jour.jpg`,
    );
  });

  it("emojis composés sans liant (drapeau pays, teinte, touche) gardés", () => {
    expect(invariants(`${FRANCE} ${TOUCHE_1} ${CUISINIERE}.png`)).toBe(`${FRANCE} ${TOUCHE_1} ${CUISINIERE}.png`);
  });

  // Non bloquant, hors critères (antérieur à T14u) : les drapeaux de régions
  // (Écosse, Pays de Galles…) sont faits d'un drapeau noir suivi de
  // « caractères d'étiquette » (U+E0020 à U+E007F), de catégorie Unicode Cf.
  // La règle T14u retire tout Cf sauf les deux liants : le drapeau écossais
  // devient un drapeau noir. Le nom reste propre et lisible.
  it.fails("drapeau de région (séquence d'étiquettes) : gardé entier", () => {
    expect(cleanDisplayName(`Match ${ECOSSE}.png`)).toBe(`Match ${ECOSSE}.png`);
  });

  it("drapeau de région : à défaut d'être gardé, le nom reste propre", () => {
    expect(invariants(`Match ${ECOSSE}.png`)).toBe("Match \u{1F3F4}.png");
  });
});

describe("QA T14u — coupe à 120 caractères", () => {
  const a = (n: number) => "a".repeat(n);

  it.each([
    ["famille (5)", FAMILLE, 5],
    ["cuisinière avec teinte (4)", CUISINIERE, 4],
    ["drapeau arc-en-ciel (4)", ARC_EN_CIEL, 4],
    ["drapeau de pays (2)", FRANCE, 2],
    ["touche 1 (3)", TOUCHE_1, 3],
  ])("%s à cheval sur la limite : retiré entier ; tenant juste : gardé entier", (_label, emoji, taille) => {
    // Il manque un caractère : l'emoji est retiré entier, aucune moitié ni liant.
    const coupe = invariants(`${a(MAX_DISPLAY_NAME_LENGTH - taille + 1)}${emoji}.png`);
    expect(coupe).toBe(a(MAX_DISPLAY_NAME_LENGTH - taille + 1));
    // Il tient tout juste : gardé entier, 120 caractères exactement.
    const juste = invariants(`${a(MAX_DISPLAY_NAME_LENGTH - taille)}${emoji}.png`);
    expect(juste).toBe(`${a(MAX_DISPLAY_NAME_LENGTH - taille)}${emoji}`);
    expect(Array.from(juste)).toHaveLength(MAX_DISPLAY_NAME_LENGTH);
  });

  it("suite d'emojis composés : coupe entre deux emojis, jamais au milieu", () => {
    const nom = invariants(`${FAMILLE} `.repeat(60));
    // « famille + espace » = 6 caractères : 20 familles (la 20e sans son espace de fin).
    expect(nom).toBe(Array(20).fill(FAMILLE).join(" "));
  });

  it("anti-liant persan à la limite : jamais laissé en fin", () => {
    const nom = invariants(`${a(118)}ی${ZWNJ}خواهم`);
    expect(nom).toBe(`${a(118)}ی`);
  });

  it("insécable à la limite : retirée de la fin", () => {
    expect(invariants(`${a(119)}${NBSP}${NBSP}suite`)).toBe(a(119));
    expect(invariants(`${a(119)}${FINE}:`)).toBe(a(119));
  });

  it("espaces nombreuses avant la limite : regroupées AVANT la coupe (pas de perte de texte)", () => {
    const brut = `debut${" ".repeat(300)}${NBSP.repeat(300)}fin.png`;
    expect(invariants(brut)).toBe("debut fin.png");
  });

  it("invisibles nombreux avant la limite : retirés AVANT la coupe", () => {
    const brut = `${"\u200b".repeat(500)}${ZWJ.repeat(10)}Promo.png`;
    expect(invariants(brut)).toBe("Promo.png");
  });

  it("nom coupé fait de points puis d'un emoji qui ne tient pas → « Sans nom »", () => {
    expect(invariants(`${".".repeat(118)}${FAMILLE}`)).toBe("Sans nom");
  });
});

describe("QA T14u — propriétés sur des noms tirés au hasard", () => {
  // Générateur pseudo-aléatoire à graine fixe : suite reproductible.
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
    "a", "é", "Z", "0", ".", ".", "-", "_", " ", " ", "\t", "\n", "\r", "\u0000", "\u001f", "\u007f", "\u0085", "\u009f",
    NBSP, FINE, "\u2003", "\u3000", ZWJ, ZWJ, ZWNJ, "\u200b", "\ufeff", "\u2060", "\u00ad", "\u061c", "\u180e",
    "\u202a", "\u202e", "\u2066", "\u2069", "\u2028", "\u2029", "\ud83d", "\udc4d", "\ud800", "\udfff",
    "\u{1F468}", "\u{1F469}", "\u{1F3FD}", "\ufe0f", "\u20e3", "\u{1F1EB}", "\u{1F1F7}", "\u0301", "/", "\\",
    FAMILLE, ARC_EN_CIEL, "ی", "خ", "\u{E0067}", "\u{E007F}",
  ];

  it("4 000 noms : toujours propres, bornés, sans liant ni espace mal placés", () => {
    const random = prng(20261202);
    for (let i = 0; i < 4000; i += 1) {
      const longueur = Math.floor(random() * (i % 10 === 0 ? 260 : 30));
      let brut = "";
      for (let j = 0; j < longueur; j += 1) brut += PIECES[Math.floor(random() * PIECES.length)]!;
      invariants(brut);
    }
  });

  it("nettoyer un nom déjà nettoyé ne le change plus (hors normalisation NFC, voir plus bas)", () => {
    const random = prng(1202);
    for (let i = 0; i < 2000; i += 1) {
      const longueur = Math.floor(random() * (i % 10 === 0 ? 260 : 30));
      let brut = "";
      for (let j = 0; j < longueur; j += 1) brut += PIECES[Math.floor(random() * PIECES.length)]!;
      const une = cleanDisplayName(brut);
      expect(cleanDisplayName(une).normalize("NFC"), JSON.stringify(brut)).toBe(une.normalize("NFC"));
    }
  });

  // Corrigé en T14zc (NFC refaite après le retrait des invisibles). Ancien
  // défaut, antérieur à T14u : la
  // normalisation NFC était faite AVANT le retrait des invisibles. Un invisible
  // entre une lettre et son accent (« e », U+200B, accent aigu) bloque la
  // composition, puis disparaît : le nom gardé contient « e + accent » (deux
  // points de code) et non « é ». Affichage identique ; un second nettoyage
  // donnerait « é ». Sans effet sur la recherche depuis T14v (le nom est
  // recomposé en NFC au moment de la comparaison, voir docs/decisions.md).
  it("[corrigé en T14zc] nom gardé en forme NFC même après retrait d'un invisible entre une lettre et son accent", () => {
    const nom = cleanDisplayName("Cafe\u200b\u0301.png");
    expect(nom).toBe("Café.png");
  });
});
