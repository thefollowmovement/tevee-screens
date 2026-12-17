// QA T14t : nom d'origine d'un fichier envoyé (`cleanDisplayName`) avec
// chaque caractère limite. Le nom gardé passe toujours le contrôle partagé
// `hasForbiddenCharacters` (sinon la garde refuserait l'envoi entier) et
// garde les emojis simples, drapeaux et accents.
import { describe, expect, it } from "vitest";
import { hasForbiddenCharacters } from "@/server/text";
import { cleanDisplayName } from "./formats";

const LIMITES = ["\u0000", "\u0009", "\u000a", "\u001f", "\u007f", "\u0080", "\u009f", "\ud83d", "\udc4d", "\udc4d\ud83d", "​", "﻿"];

describe("QA T14t — nom d'origine d'un fichier", () => {
  it.each(LIMITES.map((c) => [JSON.stringify(c), c]))("%s : nom gardé sans caractère interdit, jamais vide", (_n, c) => {
    for (const brut of [`${c}`, `${c}.png`, `Pro${c}mo.png`, `Promo.png${c}`, `${c}${c}${c}`]) {
      const nom = cleanDisplayName(brut);
      expect(hasForbiddenCharacters(nom), JSON.stringify(brut)).toBe(false);
      expect(nom.length).toBeGreaterThan(0);
    }
  });

  it("emoji simple, drapeau, teinte de peau et accents : gardés", () => {
    expect(cleanDisplayName("Fête 🇫🇷 👍🏾 crêpe 🍕.png")).toBe("Fête 🇫🇷 👍🏾 crêpe 🍕.png");
  });

  it("coupe à la longueur maximale sur des emojis hors BMP : aucune moitié isolée", () => {
    const nom = cleanDisplayName(`${"🍕".repeat(400)}.png`);
    expect(nom.isWellFormed()).toBe(true);
    expect(hasForbiddenCharacters(nom)).toBe(false);
  });

  // Écart signalé par la QA de T14t (alors en `it.fails`), corrigé par T14u :
  // `cleanDisplayName` retire la catégorie Unicode « Cf » (caractères
  // d'inversion du sens d'écriture…) SAUF les liants U+200C et U+200D entre
  // deux caractères visibles, donc « 👨‍👩‍👧 » reste une famille (et non trois
  // personnes séparées) ; l'espace insécable (U+00A0, après l'emoji) reste
  // insécable. Tests détaillés : nom-fichier.t14u.test.ts.
  it("emoji composé (ZWJ) et espace insécable dans le nom d'un fichier : gardés tels quels", () => {
    expect(cleanDisplayName("Menu 👨‍👩‍👧 famille.png")).toBe("Menu 👨‍👩‍👧 famille.png");
  });
});
