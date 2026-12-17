// T14u : nom d'origine d'un fichier envoyé (`cleanDisplayName`). Gardés :
// liants U+200C/U+200D entre deux caractères visibles (emojis composés),
// espaces insécables U+00A0 et U+202F. Retirés : tous les autres caractères
// invisibles ou dangereux. Le nom rendu passe toujours `hasForbiddenCharacters`
// et n'est jamais vide ni invisible. Caractères invisibles écrits en
// échappements (\u…) pour rester lisibles.
import { describe, expect, it } from "vitest";
import { hasForbiddenCharacters, truncateGraphemes } from "@/server/text";
import { cleanDisplayName, MAX_DISPLAY_NAME_LENGTH } from "./formats";

const ZWJ = "\u200d";
const ZWNJ = "\u200c";
const NBSP = "\u00a0";
const FINE = "\u202f";
const FAMILLE = `\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}`; // famille
const ARC_EN_CIEL = `\u{1F3F3}\ufe0f${ZWJ}\u{1F308}`; // drapeau arc-en-ciel

function propre(brut: string): string {
  const nom = cleanDisplayName(brut);
  expect(hasForbiddenCharacters(nom), JSON.stringify(brut)).toBe(false);
  expect(nom.isWellFormed()).toBe(true);
  expect(nom.length).toBeGreaterThan(0);
  return nom;
}

describe("T14u — nom d'origine d'un fichier : caractères gardés", () => {
  it("le contrôle partagé accepte les liants et les espaces insécables", () => {
    for (const c of [ZWNJ, ZWJ, NBSP, FINE]) expect(hasForbiddenCharacters(`a${c}b`)).toBe(false);
  });

  it("emojis composés (U+200D) gardés entiers", () => {
    expect(propre(`Menu ${FAMILLE} ${ARC_EN_CIEL}.png`)).toBe(`Menu ${FAMILLE} ${ARC_EN_CIEL}.png`);
  });

  it("anti-liant U+200C gardé entre deux lettres (écritures persane, indiennes)", () => {
    const persan = `می${ZWNJ}خواهم.jpg`;
    expect(propre(persan)).toBe(persan);
  });

  it("espaces insécables gardées (typographie française)", () => {
    expect(propre(`Prix${FINE}: 10${NBSP}€ !.png`)).toBe(`Prix${FINE}: 10${NBSP}€ !.png`);
  });

  it("suite d'insécables : une seule, la première ; suite mélangée : une espace ordinaire", () => {
    expect(propre(`a${NBSP}${NBSP}${FINE}b`)).toBe(`a${NBSP}b`);
    expect(propre(`a${FINE}${NBSP}b`)).toBe(`a${FINE}b`);
    expect(propre(`a ${NBSP}b`)).toBe("a b");
    expect(propre(`a${NBSP}  ${FINE}b`)).toBe("a b");
  });

  it("autres espaces (cadratin, fine sécable, idéographique) : regroupées en une espace ordinaire", () => {
    expect(propre("a\u2003\u2009\u3000b")).toBe("a b");
  });

  it("insécables en début et en fin : retirées", () => {
    expect(propre(`${NBSP}${FINE}Promo.png${NBSP}`)).toBe("Promo.png");
  });
});

describe("T14u — nom d'origine d'un fichier : caractères retirés", () => {
  it("liant en début, en fin, à côté d'une espace : retiré (il ne lie rien)", () => {
    expect(propre(`${ZWJ}Promo${ZWJ}.png${ZWJ}`)).toBe(`Promo${ZWJ}.png`);
    expect(propre(`Promo ${ZWJ}${FAMILLE}`)).toBe(`Promo ${FAMILLE}`);
    expect(propre(`Promo${ZWNJ} ${ZWNJ}${ZWJ} x`)).toBe("Promo x");
  });

  it("autres mises en forme invisibles toujours retirées", () => {
    for (const c of ["\u200b", "\ufeff", "\u2060", "\u202e", "\u202d", "\u2066", "\u2069", "\u061c", "\u00ad", "\u180e"]) {
      expect(propre(`Pro${c}mo.png`), JSON.stringify(c)).toBe("Promo.png");
    }
  });

  it("contrôles, séparateurs de ligne et moitiés d'emoji isolées : retirés", () => {
    for (const c of ["\u0000", "\u0009", "\u000a", "\u007f", "\u0085", "\u2028", "\u2029", "\ud83d", "\udc4d"]) {
      expect(propre(`Pro${c}mo.png`), JSON.stringify(c)).toBe("Promo.png");
    }
  });

  it("nom fait uniquement d'insécables, de liants ou d'invisibles → « Sans nom »", () => {
    for (const brut of [
      NBSP,
      `${NBSP}${FINE}${NBSP}`,
      ZWJ,
      `${ZWJ}${ZWJ}${ZWNJ}`,
      `${ZWJ}${NBSP}${ZWJ}`,
      `\u200b\ufeff${ZWJ}`,
      `${NBSP}\u2028${FINE}`,
    ]) {
      expect(propre(brut), JSON.stringify(brut)).toBe("Sans nom");
    }
  });

  it("nom fait uniquement de points, même liés par U+200D → « Sans nom »", () => {
    for (const brut of ["..", `.${ZWJ}.`, `${ZWJ}..${ZWJ}`, `..${ZWNJ}${ZWJ}.`]) {
      expect(propre(brut), JSON.stringify(brut)).toBe("Sans nom");
    }
    // Une espace (même insécable) entre les points : nom gardé, comme « . . » avant T14u.
    expect(propre(`.${NBSP}.`)).toBe(`.${NBSP}.`);
  });
});

describe("T14u — nom d'origine d'un fichier : coupe à la longueur maximale", () => {
  it("coupe en caractères, sans casser un emoji composé (retiré entier s'il ne tient pas)", () => {
    // 118 lettres + famille (5 points de code) : la famille ne tient pas entière.
    const nom = propre(`${"a".repeat(118)}${FAMILLE}.png`);
    expect(nom).toBe("a".repeat(118));
    expect(nom).not.toContain(ZWJ);
  });

  it("emoji composé qui tient entier : gardé ; longueur bornée en caractères", () => {
    const nom = propre(`${"a".repeat(115)}${FAMILLE}${"b".repeat(50)}`);
    expect(nom).toBe(`${"a".repeat(115)}${FAMILLE}`);
    expect(Array.from(nom)).toHaveLength(MAX_DISPLAY_NAME_LENGTH);
  });

  it("aucun liant ni espace en fin après la coupe", () => {
    // « x + liant » forme un seul graphème : la coupe tombe juste après le liant.
    const nom = propre(`${"a".repeat(118)}x${ZWJ}y${"z".repeat(10)}`);
    expect(nom).toBe(`${"a".repeat(118)}x`);
    expect(propre(`${"a".repeat(119)}${NBSP}suite`)).toBe("a".repeat(119));
  });

  it("graphème démesuré (lettre + centaines de liants) : coupé sur un point de code, sans liant en fin", () => {
    expect(propre(`a${ZWJ.repeat(500)}b`)).toBe("a");
  });

  it("emojis simples hors BMP : 120 caractères exactement (comme avant)", () => {
    expect(propre("\u{1F600}".repeat(500))).toBe("\u{1F600}".repeat(MAX_DISPLAY_NAME_LENGTH));
  });
});

describe("T14u — truncateGraphemes en points de code", () => {
  it("compte les points de code, coupe sur une frontière de graphème", () => {
    expect(truncateGraphemes("\u{1F600}".repeat(5), 3, "codePoint")).toBe("\u{1F600}".repeat(3));
    expect(truncateGraphemes(`ab${FAMILLE}`, 6, "codePoint")).toBe("ab");
    expect(truncateGraphemes(`ab${FAMILLE}`, 7, "codePoint")).toBe(`ab${FAMILLE}`);
    expect(truncateGraphemes("abc", 3, "codePoint")).toBe("abc");
  });

  it("premier graphème trop long : coupe sur un point de code, jamais une moitié d'emoji", () => {
    expect(truncateGraphemes(`\u{1F600}${"\u0301".repeat(10)}`, 3, "codePoint")).toBe("\u{1F600}\u0301\u0301");
  });

  it("par défaut, unités UTF-16 (inchangé)", () => {
    expect(truncateGraphemes("\u{1F600}".repeat(5), 3)).toBe("\u{1F600}");
  });
});
