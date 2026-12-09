// T14zc : nom d'origine d'un fichier envoyé (`cleanDisplayName`).
// - Nom qui ne montre rien (caractères de remplissage qui s'affichent vides,
//   liants, espaces, points) → « Sans nom » ; ces caractères sont GARDÉS dans
//   un nom qui montre autre chose (U+FE0F d'un emoji, U+2800 voulu…).
// - Nom gardé en NFC même après le retrait d'un invisible entre une lettre et
//   son accent.
// Caractères spéciaux écrits en échappements.
import { describe, expect, it } from "vitest";
import { hasForbiddenCharacters } from "@/server/text";
import { cleanDisplayName, MAX_DISPLAY_NAME_LENGTH } from "./formats";

const HANGEUL = "\u3164";
const BRAILLE = "\u2800";
const VS16 = "\ufe0f";
const CGJ = "\u034f";
const ZWJ = "\u200d";
const NBSP = "\u00a0";

describe("T14zc — nom qui ne montre rien → « Sans nom »", () => {
  it.each([
    ["remplissage hangeul", HANGEUL],
    ["braille vide", `${BRAILLE}${BRAILLE}`],
    ["sélecteur de variante seul", VS16],
    ["liant de graphèmes seul", CGJ],
    ["remplissages hangeul de syllabe", "\u115f\u1160"],
    ["remplissage hangeul demi-chasse", "\uffa0"],
    ["sélecteur de variante supplémentaire", "\u{e0100}"],
    ["sélecteur de variante mongol U+180F (tour 2)", "\u180f\u180f"],
    ["remplissages et espaces", ` ${HANGEUL} ${NBSP}${BRAILLE} `],
    ["remplissages et liants", `${HANGEUL}${ZWJ}${HANGEUL}`],
    ["remplissages et points", `.${HANGEUL}.`],
    ["dossier puis remplissage", `dossier/${HANGEUL}`],
  ])("%s", (_label, brut) => {
    expect(cleanDisplayName(brut)).toBe("Sans nom");
  });
});

describe("T14zc — remplissages gardés dans un nom qui montre quelque chose", () => {
  it("« \u3164.png » (remplissage hangeul puis extension) garde son nom", () => {
    expect(cleanDisplayName(`${HANGEUL}.png`)).toBe(`${HANGEUL}.png`);
  });

  it("emoji avec sélecteur de variante U+FE0F : gardé entier", () => {
    const coeur = `\u2764${VS16}`;
    expect(cleanDisplayName(`Promo ${coeur}.png`)).toBe(`Promo ${coeur}.png`);
    expect(cleanDisplayName(coeur)).toBe(coeur);
    const arcEnCiel = `\u{1F3F3}${VS16}${ZWJ}\u{1F308}`;
    expect(cleanDisplayName(`${arcEnCiel}.jpg`)).toBe(`${arcEnCiel}.jpg`);
  });

  it("braille vide entre deux mots : gardé", () => {
    expect(cleanDisplayName(`Menu${BRAILLE}midi.png`)).toBe(`Menu${BRAILLE}midi.png`);
  });

  it("noms ordinaires inchangés", () => {
    // Points séparés par une espace : gardés comme avant (règle T14u).
    for (const nom of ["Promo.png", ".png", "a", "Café crème.jpg", `10${NBSP}€.png`, ". .", `.${NBSP}.`]) {
      expect(cleanDisplayName(nom)).toBe(nom);
    }
  });
});

describe("T14zc — nom gardé en NFC", () => {
  it("invisible entre une lettre et son accent : lettre accentuée composée", () => {
    expect(cleanDisplayName("Cafe\u200b\u0301.png")).toBe("Café.png");
    expect(cleanDisplayName("e\u202e\u0301\u00a0A\ufeff\u030a")).toBe("é\u00a0Å");
  });

  it("toujours en NFC, coupe à 120 caractères et contrôle partagé respectés", () => {
    const brut = `${"e\u200b\u0301".repeat(200)}.png`;
    const nom = cleanDisplayName(brut);
    expect(nom).toBe("é".repeat(MAX_DISPLAY_NAME_LENGTH));
    expect(nom.normalize("NFC")).toBe(nom);
    expect(hasForbiddenCharacters(nom)).toBe(false);
    // Nettoyer de nouveau ne change plus rien.
    expect(cleanDisplayName(nom)).toBe(nom);
  });
});
