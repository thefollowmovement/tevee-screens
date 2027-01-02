// QA T14r tour 3 — cas limites de nameWrap après l'ajout des séparateurs
// U+2009, U+200A, U+200B, U+00AD, U+2013 (points de coupure de Chrome, vérifiés
// au tour 2). Les caractères sont écrits en échappements \u pour être visibles.
import { describe, expect, it } from "vitest";
import { nameWrap } from "./name-wrap";

const A15 = "A".repeat(15);
const B15 = "B".repeat(15);
const A16 = "A".repeat(16);

// Nouveaux séparateurs du tour 3 (le navigateur coupe la ligne ici).
const NEW_SEPARATORS: ReadonlyArray<[string, string]> = [
  ["U+2009 espace fine", " "],
  ["U+200A espace ultra-fine", " "],
  ["U+200B espace sans chasse", "​"],
  ["U+00AD trait d'union conditionnel", "­"],
  ["U+2013 tiret demi-cadratin", "–"],
];

// Pas des séparateurs (le navigateur ne coupe PAS la ligne ici).
const NON_SEPARATORS: ReadonlyArray<[string, string]> = [
  ["U+00A0 espace insécable", " "],
  ["U+202F espace fine insécable", " "],
  ["U+2011 trait d'union insécable", "‑"],
  ["U+200D liant sans chasse (ZWJ)", "‍"],
  ["U+2060 gluon de mots", "⁠"],
];

describe("QA T14r tour 3 : nouveaux séparateurs", () => {
  for (const [label, sep] of NEW_SEPARATORS) {
    it(`${label} seul entre deux moitiés de 15 → break-words`, () => {
      expect(nameWrap(A15 + sep + B15)).toBe("break-words");
    });

    it(`${label} : une moitié de 16 reste wrap-anywhere (des deux côtés)`, () => {
      expect(nameWrap(A16 + sep + B15)).toBe("wrap-anywhere");
      expect(nameWrap(A15 + sep + "B".repeat(16))).toBe("wrap-anywhere");
    });

    it(`${label} en début ou en fin de nom ne coupe pas un mot de 16`, () => {
      expect(nameWrap(sep + A16)).toBe("wrap-anywhere");
      expect(nameWrap(A16 + sep)).toBe("wrap-anywhere");
      expect(nameWrap(sep + A15)).toBe("break-words");
      expect(nameWrap(A15 + sep)).toBe("break-words");
    });

    it(`${label} : séparateurs consécutifs → break-words`, () => {
      expect(nameWrap(A15 + sep + sep + sep + B15)).toBe("break-words");
    });
  }

  it("mélange de tous les séparateurs consécutifs entre deux moitiés de 15", () => {
    const all = NEW_SEPARATORS.map(([, s]) => s).join("");
    expect(nameWrap(A15 + all + B15)).toBe("break-words");
    expect(nameWrap(A15 + " -‐" + all + B15)).toBe("break-words");
  });

  it("nom fait uniquement de séparateurs → break-words", () => {
    const all = NEW_SEPARATORS.map(([, s]) => s).join("");
    expect(nameWrap(all.repeat(10))).toBe("break-words");
  });

  it("chaque séparateur coupe un nom réaliste en mots courts", () => {
    for (const [, sep] of NEW_SEPARATORS) {
      expect(nameWrap(`Boulangerie${sep}Pâtisserie${sep}Dupont`)).toBe("break-words");
    }
  });
});

describe("QA T14r tour 3 : caractères qui ne sont PAS des séparateurs", () => {
  for (const [label, glue] of NON_SEPARATORS) {
    it(`${label} : 8 + 1 + 7 = 16 caractères soudés → wrap-anywhere`, () => {
      expect(nameWrap("A".repeat(8) + glue + "B".repeat(7))).toBe("wrap-anywhere");
    });

    it(`${label} entre deux moitiés de 15 → wrap-anywhere`, () => {
      expect(nameWrap(A15 + glue + B15)).toBe("wrap-anywhere");
    });

    it(`${label} : 7 + 1 + 7 = 15 caractères → break-words`, () => {
      expect(nameWrap("A".repeat(7) + glue + "B".repeat(7))).toBe("break-words");
    });
  }

  it("U+2011 et U+00A0 dans un nom réaliste de 16+ → wrap-anywhere", () => {
    expect(nameWrap("Saint‑Germain‑des‑Prés")).toBe("wrap-anywhere");
    expect(nameWrap("Le Comptoir Bastille")).toBe("wrap-anywhere");
  });
});

describe("QA T14r tour 3 : emoji composés", () => {
  // Famille : homme ZWJ femme ZWJ fille ZWJ garçon = 7 points de code, 1 graphème.
  const FAMILY = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}";

  it("la famille contient des U+200D (ZWJ), pas des U+200B", () => {
    expect([...FAMILY]).toHaveLength(7);
    expect(FAMILY).toContain("‍");
    expect(FAMILY).not.toContain("​");
  });

  it("le ZWJ d'une famille n'est pas pris pour un point de coupure", () => {
    // 15 + famille (7 points de code soudés) → 22 sans coupure.
    expect(nameWrap(A15 + FAMILY)).toBe("wrap-anywhere");
    // 3 familles collées = 21 points de code : réglage prudent (wrap-anywhere),
    // sans danger, puisque wrap-anywhere coupe toujours.
    expect(nameWrap(FAMILY.repeat(3))).toBe("wrap-anywhere");
  });

  it("deux familles (14 points de code) restent break-words", () => {
    expect(nameWrap(FAMILY.repeat(2))).toBe("break-words");
    expect(nameWrap(`Chez ${FAMILY} Dupont`)).toBe("break-words");
  });

  it("une famille séparée par des séparateurs reste break-words", () => {
    for (const [, sep] of NEW_SEPARATORS) {
      expect(nameWrap(FAMILY + sep + FAMILY + sep + FAMILY)).toBe("break-words");
    }
  });

  it("drapeau et teinte de peau : comptés en points de code", () => {
    const FR = "\u{1F1EB}\u{1F1F7}"; // 2 points de code
    const THUMB = "\u{1F44D}\u{1F3FD}"; // 2 points de code
    expect(nameWrap(FR.repeat(7) + "AB")).toBe("wrap-anywhere"); // 16
    expect(nameWrap(THUMB.repeat(7) + "A")).toBe("break-words"); // 15
  });
});
