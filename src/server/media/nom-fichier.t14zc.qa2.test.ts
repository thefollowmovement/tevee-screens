// QA T14zc tour 2 : U+180F (sélecteur de variante mongol 4) et U+1D159 (tête
// de note nulle) ajoutés aux remplissages qui s'affichent vides. Seuls, avec
// liants, espaces ou points → « Sans nom » ; avec extension ou dans un nom
// visible → nom gardé tel quel (jamais retirés). Caractères spéciaux en
// échappements.
import { describe, expect, it } from "vitest";
import { hasForbiddenCharacters } from "@/server/text";
import { cleanDisplayName, MAX_DISPLAY_NAME_LENGTH } from "./formats";

const MONGOL4 = "\u180f";
const NOTE = "\u{1d159}";
const ZWJ = "\u200d";
const ZWNJ = "\u200c";
const NBSP = "\u00a0";
const HANGEUL = "\u3164";

function sain(nom: string) {
  expect(hasForbiddenCharacters(nom), JSON.stringify(nom)).toBe(false);
  expect(nom.isWellFormed()).toBe(true);
  expect(Array.from(nom).length).toBeLessThanOrEqual(MAX_DISPLAY_NAME_LENGTH);
  expect(nom.normalize("NFC")).toBe(nom);
}

describe("QA T14zc tour 2 — U+180F et U+1D159 seuls ou avec du vide → « Sans nom »", () => {
  it.each([
    ["U+180F seul", MONGOL4],
    ["U+1D159 seul", NOTE],
    ["U+180F répété", MONGOL4.repeat(5)],
    ["U+1D159 répété", NOTE.repeat(5)],
    ["les deux mêlés", `${NOTE}${MONGOL4}${NOTE}`],
    ["avec liant U+200D", `${NOTE}${ZWJ}${NOTE}`],
    ["avec anti-liant U+200C", `${MONGOL4}${ZWNJ}${MONGOL4}`],
    ["liants en tête et en fin", `${ZWJ}${NOTE}${ZWNJ}`],
    ["avec espaces", ` ${NOTE} ${MONGOL4} `],
    ["avec espaces insécables", `${NBSP}${NOTE}${NBSP}`],
    ["avec points", `.${NOTE}.${MONGOL4}.`],
    ["avec un autre remplissage (U+3164)", `${HANGEUL}${NOTE}${MONGOL4}`],
    ["avec un invisible retiré (U+200B)", `${NOTE}\u200b${MONGOL4}`],
    ["dans un chemin", `dossier/${NOTE}`],
    ["dans un chemin Windows", `C:\\images\\${MONGOL4}${MONGOL4}`],
  ])("%s → « Sans nom »", (_label, brut) => {
    expect(cleanDisplayName(brut)).toBe("Sans nom");
  });

  it("200 U+1D159 (caractère hors plan de base, 2 unités chacun) : coupe sans moitié isolée, « Sans nom »", () => {
    expect(cleanDisplayName(NOTE.repeat(200))).toBe("Sans nom");
    expect(cleanDisplayName(`${NOTE}${ZWJ}`.repeat(200))).toBe("Sans nom");
  });

  it("remplissages au-delà de 120 caractères puis texte visible : le texte est coupé, « Sans nom » (rien ne se verrait)", () => {
    // Le nom coupé à 120 points de code ne contiendrait que des remplissages.
    expect(cleanDisplayName(`${NOTE.repeat(130)}menu.png`)).toBe("Sans nom");
  });
});

describe("QA T14zc tour 2 — U+180F et U+1D159 dans un nom qui montre quelque chose → gardés", () => {
  it.each([
    ["U+1D159 + extension", `${NOTE}.png`],
    ["U+180F + extension", `${MONGOL4}.mp4`],
    ["U+1D159 au milieu d'un nom", `Menu${NOTE}midi.png`],
    ["U+180F après une lettre mongole (usage normal)", `\u1820${MONGOL4}.jpg`],
    ["U+1D159 entre deux mots", `Promo ${NOTE} soldes.jpg`],
    ["U+1D159 avec liant entre deux lettres", `a${ZWJ}${NOTE}b`],
  ])("%s → inchangé", (_label, brut) => {
    const nom = cleanDisplayName(brut);
    expect(nom).toBe(brut);
    sain(nom);
  });

  it("autres symboles musicaux visibles voisins (U+1D15A, U+1D15D) : jamais « Sans nom »", () => {
    for (const brut of ["\u{1d15a}", "\u{1d15d}", "\u{1d158}"]) {
      expect(cleanDisplayName(brut), JSON.stringify(brut)).toBe(brut);
    }
  });

  it("sélecteurs mongols voisins non listés (U+180E séparateur de voyelle, Cf) : retiré comme invisible", () => {
    // U+180E est de catégorie Cf : retiré, le nom visible reste.
    expect(cleanDisplayName(`a\u180eb.png`)).toBe("ab.png");
    expect(cleanDisplayName("\u180e")).toBe("Sans nom");
  });

  it("nettoyer deux fois ne change plus rien", () => {
    for (const brut of [`${NOTE}.png`, `Menu${NOTE}midi.png`, NOTE, `${MONGOL4}${ZWJ}`, `\u1820${MONGOL4}.jpg`]) {
      const une = cleanDisplayName(brut);
      expect(cleanDisplayName(une), JSON.stringify(brut)).toBe(une);
    }
  });
});
