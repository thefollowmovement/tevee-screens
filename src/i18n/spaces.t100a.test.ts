// T100a : aide commune pour reconnaître un texte français quelle que soit la
// sorte d'espace (ordinaire U+0020, insécable U+00A0, fine insécable U+202F).
// Seules ces trois espaces sont rendues identiques : un texte inconnu reste
// inconnu (pas d'espace ni de ponctuation ignorée, pas de casse ignorée).
import { describe, expect, it } from "vitest";
import { endsWithText, normalizeSpaces, sameText, spaceSpellings, startsWithText, TextMap, withoutTextPrefix } from "@/i18n";

const NBSP = "\u00a0";
const NNBSP = "\u202f";
const ORDINARY = "Image trop lourde : 20 Mo au maximum.";
const WITH_NBSP = `Image trop lourde${NBSP}: 20 Mo au maximum.`;
const WITH_NNBSP = `Image trop lourde${NNBSP}: 20 Mo au maximum.`;

describe("normalizeSpaces", () => {
  it("espace insécable et fine insécable → espace ordinaire, même longueur", () => {
    for (const text of [WITH_NBSP, WITH_NNBSP, ORDINARY]) {
      expect(normalizeSpaces(text)).toBe(ORDINARY);
      expect(normalizeSpaces(text)).toHaveLength(text.length);
    }
    expect(normalizeSpaces(`a${NBSP}${NNBSP}b${NBSP}?`)).toBe("a  b ?");
  });

  it("rien d'autre ne change : tabulation, saut de ligne, espace sans chasse, autres espaces Unicode", () => {
    const others = ["\t", "\n", "\u200b", "\u2009", "\u2007", "\u3000", "\ufeff"];
    for (const other of others) {
      const text = `Image trop lourde${other}: 20 Mo`;
      expect(normalizeSpaces(text)).toBe(text);
    }
  });
});

describe("sameText", () => {
  it("ancien texte (espace ordinaire) et nouveau (insécable ou fine insécable) : identiques", () => {
    for (const a of [ORDINARY, WITH_NBSP, WITH_NNBSP]) {
      for (const b of [ORDINARY, WITH_NBSP, WITH_NNBSP]) expect(sameText(a, b)).toBe(true);
    }
  });

  it("pas de faux positif : espace en moins ou en plus, ponctuation, casse, autre espace", () => {
    for (const other of [
      "Image trop lourde: 20 Mo au maximum.",
      "Image trop lourde  : 20 Mo au maximum.",
      "Image trop lourde ; 20 Mo au maximum.",
      "Image trop lourde : 20 Mo au maximum",
      "image trop lourde : 20 Mo au maximum.",
      "Image trop lourde\t: 20 Mo au maximum.",
      "Image trop lourde\u2009: 20 Mo au maximum.",
      "Image trop lourde\u200b: 20 Mo au maximum.",
      " Image trop lourde : 20 Mo au maximum.",
      "",
    ]) {
      expect(sameText(other, ORDINARY), JSON.stringify(other)).toBe(false);
      expect(sameText(other, WITH_NBSP), JSON.stringify(other)).toBe(false);
    }
  });

  it("valeur absente : égale seulement à une valeur absente", () => {
    expect(sameText(null, ORDINARY)).toBe(false);
    expect(sameText(ORDINARY, undefined)).toBe(false);
    expect(sameText(null, null)).toBe(true);
    expect(sameText(undefined, undefined)).toBe(true);
    expect(sameText("", null)).toBe(false);
    expect(sameText(null, undefined)).toBe(false);
  });
});

describe("startsWithText / endsWithText / withoutTextPrefix", () => {
  it("début et fin reconnus quelle que soit l'espace, des deux côtés", () => {
    for (const text of [ORDINARY, WITH_NBSP, WITH_NNBSP]) {
      for (const prefix of ["Image trop lourde : ", `Image trop lourde${NBSP}: `, `Image trop lourde${NNBSP}: `]) {
        expect(startsWithText(text, prefix)).toBe(true);
      }
      expect(endsWithText(text, `lourde${NBSP}: 20 Mo au maximum.`)).toBe(true);
      expect(endsWithText(text, "lourde : 20 Mo au maximum.")).toBe(true);
    }
    expect(startsWithText(ORDINARY, "Image trop lourde: ")).toBe(false);
    expect(startsWithText(ORDINARY, "image trop")).toBe(false);
    expect(endsWithText(ORDINARY, "lourde: 20 Mo au maximum.")).toBe(false);
  });

  it("retire le début reconnu ; le reste est rendu tel qu'il était écrit (espaces insécables gardées)", () => {
    const rest = `Xibo n'a pas répondu${NBSP}; réessayez.`;
    for (const prefix of ["Vérification impossible : ", `Vérification impossible${NBSP}: `, `Vérification impossible${NNBSP}: `]) {
      expect(withoutTextPrefix(`${prefix}${rest}`, "Vérification impossible : ")).toBe(rest);
      expect(withoutTextPrefix(`${prefix}${rest}`, `Vérification impossible${NBSP}: `)).toBe(rest);
    }
    // Sans ce début (ou avec un début voisin) : inchangé.
    for (const text of [rest, `Vérification impossible: ${rest}`, `vérification impossible : ${rest}`, `Note. Vérification impossible : ${rest}`]) {
      expect(withoutTextPrefix(text, "Vérification impossible : ")).toBe(text);
    }
  });
});

describe("spaceSpellings (recherches SQL / JSON)", () => {
  it("les trois écritures, quelle que soit celle donnée ; sans signe : le texte seul", () => {
    for (const text of [ORDINARY, WITH_NBSP, WITH_NNBSP]) expect(spaceSpellings(text)).toEqual([ORDINARY, WITH_NBSP, WITH_NNBSP]);
    expect(spaceSpellings("Vignette")).toEqual(["Vignette"]);
    expect(spaceSpellings("A ; b ? c !")).toEqual(["A ; b ? c !", `A${NBSP}; b${NBSP}? c${NBSP}!`, `A${NNBSP}; b${NNBSP}? c${NNBSP}!`]);
    // Pas d'espace avant le signe : rien n'est ajouté.
    expect(spaceSpellings("Image trop lourde: 20 Mo")).toEqual(["Image trop lourde: 20 Mo"]);
  });
});

describe("TextMap", () => {
  it("indexée et interrogée par le texte normalisé ; inconnu → undefined", () => {
    const map = new TextMap<string>([
      [ORDINARY, "imageTooLarge"],
      [`Erreur de traitement sur le serveur${NBSP}; réessayez plus tard.`, "processing"],
    ]);
    for (const text of [ORDINARY, WITH_NBSP, WITH_NNBSP]) {
      expect(map.get(text)).toBe("imageTooLarge");
      expect(map.has(text)).toBe(true);
    }
    expect(map.get("Erreur de traitement sur le serveur ; réessayez plus tard.")).toBe("processing");
    expect(map.get(`Erreur de traitement sur le serveur${NNBSP}; réessayez plus tard.`)).toBe("processing");
    for (const unknown of ["Image trop lourde: 20 Mo au maximum.", "Erreur de traitement sur le serveur ; réessayez.", ""]) {
      expect(map.get(unknown)).toBeUndefined();
      expect(map.has(unknown)).toBe(false);
    }
  });

  it("deux textes identiques à l'espace près : le dernier l'emporte (comme une Map)", () => {
    const map = new TextMap<number>([
      [ORDINARY, 1],
      [WITH_NBSP, 2],
    ]);
    expect(map.get(ORDINARY)).toBe(2);
  });
});
