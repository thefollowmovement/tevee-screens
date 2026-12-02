// T14t : contrôle partagé des caractères interdits dans un texte saisi
// (`hasForbiddenCharacters`) et nettoyage des détails `jsonb` du journal
// d'audit (`cleanJsonbDeep` : moitiés d'emoji isolées et caractère nul).
import { describe, expect, it } from "vitest";
import { cleanJsonbDeep, hasForbiddenCharacters } from "./text";

const DRAPEAU = "🇫🇷";
const FAMILLE = "👨‍👩‍👧";

describe("hasForbiddenCharacters (T14t)", () => {
  it.each([
    ["caractère nul", "Menu\u0000midi"],
    ["tabulation", "Menu\tmidi"],
    ["retour à la ligne", "Menu\nmidi"],
    ["retour chariot", "Menu\rmidi"],
    ["échappement U+001B", "Menu\u001bmidi"],
    ["U+001F", "a\u001f"],
    ["DEL U+007F", "a\u007f"],
    ["contrôle C1 U+0080", "a\u0080"],
    ["contrôle C1 U+0085 (passage à la ligne)", "a\u0085b"],
    ["contrôle C1 U+009F", "a\u009f"],
    ["moitié haute isolée", "Menu\ud800 midi"],
    ["moitié basse isolée", "Menu\udc00"],
    ["moitiés inversées", "\udc00\ud83d"],
    ["moitié haute en fin de texte", `Pizza 🍕\ud83d`],
  ])("refusé : %s", (_nom, texte) => {
    expect(hasForbiddenCharacters(texte)).toBe(true);
  });

  it.each([
    ["texte simple", "Menu du midi"],
    ["accents et ligatures", "Crêpes, œufs & café à emporter — Noël"],
    ["emoji simple", "Pizza 🍕"],
    ["drapeau", `Fête ${DRAPEAU}`],
    ["emoji composé (ZWJ)", `Menu ${FAMILLE}`],
    ["emoji avec sélecteur de variante", "❤️ Saint-Valentin"],
    ["espaces multiples", "Menu   du    midi"],
    ["espace insécable et fine insécable", "Prix : 3 € !"],
    ["caractère juste après les contrôles C1 (U+00A0, U+00A1)", " ¡Hola!"],
    ["écritures non latines", "مطعم 東京 Москва"],
    ["texte vide", ""],
  ])("accepté : %s", (_nom, texte) => {
    expect(hasForbiddenCharacters(texte)).toBe(false);
  });
});

describe("cleanJsonbDeep (T14t)", () => {
  it("retire le caractère nul et les moitiés isolées, dans les valeurs et les clés, récursivement", () => {
    expect(
      cleanJsonbDeep({
        "nom\u0000": "Menu\u0000midi",
        "a\ud800": ["b\udc00\u0000", 1, false, null, { "c\u0000": `\u0000🍕\ud83d${DRAPEAU}` }],
      }),
    ).toEqual({ nom: "Menumidi", a: ["b", 1, false, null, { c: `🍕${DRAPEAU}` }] });
  });

  it("ne touche pas aux autres caractères de contrôle ni aux emojis (le jsonb les accepte)", () => {
    expect(cleanJsonbDeep({ t: `a\tb\nc\u001f ${FAMILLE}` })).toEqual({ t: `a\tb\nc\u001f ${FAMILLE}` });
  });

  it("valeurs non textuelles inchangées ; l'objet de l'appelant n'est pas modifié", () => {
    const details = { n: 3, b: true, z: null, s: "x\u0000" };
    expect(cleanJsonbDeep(details)).toEqual({ n: 3, b: true, z: null, s: "x" });
    expect(details.s).toBe("x\u0000");
    expect(cleanJsonbDeep(42)).toBe(42);
    expect(cleanJsonbDeep("\u0000")).toBe("");
  });

  it("une clé « __proto__ » (venue de JSON.parse) reste une clé ordinaire", () => {
    const parsed = JSON.parse('{"__proto__\\u0000": {"x": "\\u0000oui"}}') as Record<string, unknown>;
    const clean = cleanJsonbDeep(parsed);
    expect(Object.getPrototypeOf(clean)).toBe(Object.prototype);
    expect(JSON.stringify(clean)).toBe('{"__proto__":{"x":"oui"}}');
  });
});
