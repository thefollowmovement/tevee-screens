// T14k (reprises T14f) : nom d'écran venu de Xibo coupé à 200 unités UTF-16
// sur une frontière de graphème (jamais un emoji coupé en deux), et
// caractères invisibles retirés (U+061C, U+200B, U+2060, U+FEFF) ; U+200C et
// U+200D gardés (emojis composés, persan).
import { describe, expect, it } from "vitest";
import { cleanXiboScreenName } from "./sync";

const wellFormed = (s: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);
const FAMILY = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}"; // 8 unités
const FLAG = "\u{1F1EB}\u{1F1F7}"; // 4 unités

describe("cleanXiboScreenName — coupure sur une frontière de graphème", () => {
  it("emoji simple à cheval sur la 200e unité : retiré en entier", () => {
    expect(cleanXiboScreenName(`${"x".repeat(199)}\u{1F950}`)).toBe("x".repeat(199));
  });

  it("emoji qui tient pile dans les 200 unités : gardé", () => {
    const name = `${"x".repeat(198)}\u{1F950}`;
    expect(cleanXiboScreenName(name)).toBe(name);
    expect(cleanXiboScreenName(`${name}y`)).toBe(name);
  });

  it.each([
    ["famille (ZWJ)", FAMILY],
    ["drapeau", FLAG],
    ["couleur de peau", "\u{1F44D}\u{1F3FD}"],
    ["sélecteur de variante", "☕\ufe0f"],
    ["lettre + accent combinant", "e\u0301"],
  ])("graphème composé (%s) coupé par la limite : jamais à moitié", (_label, grapheme) => {
    for (let prefix = 190; prefix <= 200; prefix++) {
      const raw = "x".repeat(prefix) + grapheme + "z";
      const cleaned = cleanXiboScreenName(raw);
      expect(cleaned.length, String(prefix)).toBeLessThanOrEqual(200);
      expect(wellFormed(cleaned), String(prefix)).toBe(true);
      const fits = prefix + grapheme.length <= 200;
      expect(cleaned, String(prefix)).toBe(fits ? "x".repeat(prefix) + grapheme + (prefix + grapheme.length < 200 ? "z" : "") : "x".repeat(prefix));
    }
  });

  it("noms faits uniquement d'emojis : bien formés et ≤ 200 unités", () => {
    for (const unit of ["\u{1F950}", FAMILY, FLAG]) {
      const cleaned = cleanXiboScreenName(unit.repeat(120));
      expect(cleaned.length).toBeLessThanOrEqual(200);
      expect(cleaned.length).toBeGreaterThan(200 - unit.length);
      expect(wellFormed(cleaned)).toBe(true);
      expect(cleaned).toBe(unit.repeat(Math.floor(200 / unit.length)));
    }
  });

  it("pas d'espace finale après une coupure avant un emoji", () => {
    expect(cleanXiboScreenName(`${"x".repeat(198)} \u{1F950}`)).toBe("x".repeat(198));
  });

  it("premier graphème plus long que la limite (accents empilés) : coupé sur un point de code, jamais vide", () => {
    const zalgo = "a" + "\u0301".repeat(400);
    expect(cleanXiboScreenName(zalgo)).toBe(zalgo.slice(0, 200));
    // La 200e unité tombe au milieu d'un modificateur de teinte (hors plan de base) : il est retiré en entier.
    const astral = "a" + "\u0301".repeat(198) + "\u{1F3FD}".repeat(10);
    const cut = cleanXiboScreenName(astral);
    expect(wellFormed(cut)).toBe(true);
    expect(cut).toBe("a" + "\u0301".repeat(198));
  });

  it("très long nom : le résultat reste borné (lecture arrêtée à la limite)", () => {
    const cleaned = cleanXiboScreenName("\u{1F950}".repeat(500_000));
    expect(cleaned.length).toBe(200);
  });
});

describe("cleanXiboScreenName — caractères invisibles", () => {
  it.each([
    ["U+061C marque de lettre arabe", "\u061c"],
    ["U+200B espace sans chasse", "\u200b"],
    ["U+2060 word joiner", "\u2060"],
    ["U+FEFF BOM", "\ufeff"],
  ])("%s retiré (sans laisser d'espace)", (_label, char) => {
    expect(cleanXiboScreenName(`Vit${char}rine`)).toBe("Vitrine");
    expect(cleanXiboScreenName(`${char}Salle${char}`)).toBe("Salle");
    expect(cleanXiboScreenName(char.repeat(5))).toBe("");
  });

  it("U+200C (ZWNJ) et U+200D (ZWJ) gardés", () => {
    expect(cleanXiboScreenName("می\u200cخواهم")).toBe("می\u200cخواهم");
    expect(cleanXiboScreenName(`Salle ${FAMILY}`)).toBe(`Salle ${FAMILY}`);
  });

  it("invisibles retirés AVANT la coupure : ils ne comptent pas dans les 200 unités", () => {
    expect(cleanXiboScreenName("\u200b".repeat(100) + "x".repeat(200))).toBe("x".repeat(200));
  });
});
