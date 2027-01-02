// QA T14r tour 2 — cas limites de nameWrap (coupure du nom d'un client dans le
// tableau de la vue d'ensemble). Règle visée : « wrap-anywhere » seulement si
// le nom contient au moins 16 caractères d'affilée que le navigateur ne peut
// PAS couper ; sinon « break-words » (mise en page inchangée sur ordinateur).
// Vérifié dans Chrome (boîte de 60 px, « Comptoir<x>Bastille ») : la ligne est
// coupée à U+0020, U+2009 (espace fine), U+200A, U+200B, U+00AD, U+2013, « - »,
// U+2010 ; elle n'est PAS coupée à U+00A0, U+202F, U+2011 ni « / ».
import { describe, expect, it } from "vitest";
import { nameWrap } from "./name-wrap";

const NBSP = " ";
const NNBSP = " ";
const THIN = " ";
const NB_HYPHEN = "‑";

describe("QA T14r : nameWrap, cas limites", () => {
  it("nom vide → break-words", () => {
    expect(nameWrap("")).toBe("break-words");
  });

  it("emoji : un nom court avec des emoji reste break-words", () => {
    expect(nameWrap("Café☕Croissant\u{1F950}")).toBe("break-words");
    expect(nameWrap("Le Comptoir \u{1F377}\u{1F377}\u{1F377}")).toBe("break-words");
  });

  it("emoji : un emoji compte pour un caractère (points de code, pas unités UTF-16)", () => {
    // 15 emoji de 2 unités UTF-16 = 30 unités mais 15 points de code : sous le seuil.
    expect("\u{1F950}".repeat(15)).toHaveLength(30);
    expect(nameWrap("\u{1F950}".repeat(15))).toBe("break-words");
    expect(nameWrap("\u{1F950}".repeat(16))).toBe("wrap-anywhere");
  });

  it("emoji : une longue suite lettres + emoji sans espace élargirait le tableau → wrap-anywhere", () => {
    expect(nameWrap("Boulangerie\u{1F950}\u{1F956}\u{1F35E}\u{1F96F}\u{1F9C1}")).toBe("wrap-anywhere");
  });

  it("16 caractères avec une espace insécable U+00A0 ou U+202F → wrap-anywhere (le navigateur ne coupe pas)", () => {
    expect(`Comptoir${NBSP}Batavia`).toHaveLength(16);
    expect(nameWrap(`Comptoir${NBSP}Batavia`)).toBe("wrap-anywhere");
    expect(nameWrap(`Comptoir${NNBSP}Batavia`)).toBe("wrap-anywhere");
  });

  it("16 caractères avec une espace fine U+2009 → break-words (le navigateur coupe la ligne à U+2009)", () => {
    // U+2009 THIN SPACE n'est PAS insécable (classe BA d'Unicode : coupure
    // permise après) ; Chrome coupe « Comptoir<U+2009>Bastille » à cet endroit.
    // Le nom n'a donc aucun « mot » de 16 caractères : rien ne justifie
    // wrap-anywhere, qui réduit la largeur minimale de la colonne du tableau
    // sur ordinateur et peut couper « Comptoir » au milieu.
    expect(`Comptoir${THIN}Batavia`).toHaveLength(16);
    expect(nameWrap(`Comptoir${THIN}Batavia`)).toBe("break-words");
  });

  it("15 caractères suivis d'une espace insécable en fin de nom → wrap-anywhere (16 d'affilée)", () => {
    expect(nameWrap(`${"a".repeat(15)}${NBSP}`)).toBe("wrap-anywhere");
  });

  it("trait d'union insécable U+2011 : pas un séparateur", () => {
    expect(nameWrap(`Boulangerie${NB_HYPHEN}Martin`)).toBe("wrap-anywhere");
  });

  it("espaces multiples, en début et en fin : break-words", () => {
    expect(nameWrap("   Le   Comptoir   ")).toBe("break-words");
  });
});
