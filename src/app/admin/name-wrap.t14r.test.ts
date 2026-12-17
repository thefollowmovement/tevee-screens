import { describe, expect, it } from "vitest";
import { nameWrap } from "./name-wrap";

describe("nameWrap (T14r) : coupure du nom d'un client dans le tableau", () => {
  it("noms ordinaires : break-words (mise en page inchangée)", () => {
    for (const name of ["Le Comptoir", "Boulangerie Martin", "Boulangerie-Pâtisserie Dupont", ""]) {
      expect(nameWrap(name), name).toBe("break-words");
    }
  });

  it("seuil : 15 caractères sans séparateur → break-words, 16 → wrap-anywhere", () => {
    expect(nameWrap("a".repeat(15))).toBe("break-words");
    expect(nameWrap("a".repeat(16))).toBe("wrap-anywhere");
    expect(nameWrap(`Chez ${"é".repeat(16)} Paris`)).toBe("wrap-anywhere");
  });

  it("espaces insécables (U+00A0, U+202F) : pas des séparateurs", () => {
    expect(nameWrap("Boulangerie\u00a0Martin")).toBe("wrap-anywhere");
    expect(nameWrap("Le\u202fComptoir\u202fBastille")).toBe("wrap-anywhere");
  });

  it("tabulation, saut de ligne et traits d'union (-, ‐) séparent les mots", () => {
    expect(nameWrap("Boulangerie\tMartinDupont")).toBe("break-words");
    expect(nameWrap("Boulangerie\nMartinDupont")).toBe("break-words");
    expect(nameWrap("Boulangerie\u2010MartinDupont")).toBe("break-words");
  });

  it("points de coupure de Chrome (preuve navigateur de la QA T14r) : U+2009, U+200A, U+200B, U+00AD, U+2013 → break-words", () => {
    // Attente corrigée : l'espace fine U+2009 avait d'abord été classée comme insécable (faux).
    expect(nameWrap("Le\u2009Comptoir\u2009Bastille")).toBe("break-words");
    expect(nameWrap("Boulangerie\u200aMartinDupont")).toBe("break-words");
    expect(nameWrap("Boulangerie\u200bMartinDupont")).toBe("break-words");
    expect(nameWrap("Boulangerie\u00adMartinDupont")).toBe("break-words");
    expect(nameWrap("Boulangerie\u2013MartinDupont")).toBe("break-words");
  });

  it("nom du client « QA Noms longs » → wrap-anywhere", () => {
    // Même valeur que QA_LONG.client (e2e/qa-noms-longs.ts) : src/ n'importe pas depuis e2e/ (frontières d'import).
    const client = ("QANomslongs" + "Brasseriedugrandcafedelagarepartdieu".repeat(10)).slice(0, 100);
    expect(nameWrap(client)).toBe("wrap-anywhere");
  });
});
