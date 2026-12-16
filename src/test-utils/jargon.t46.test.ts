// T46 : « URL non-valide » avec un tiret insécable (U+2011), « was found to be
// invalid », « seems to be invalid », « est devenue invalide », « l'URL pour
// l'image » ; phrases normales voisines ; temps de calcul borné.
import { describe, expect, it } from "vitest";
import { findClientJargon, findProgrammingJargon } from "./jargon";

describe("T46 — détecteur de jargon", () => {
  it.each([
    "URL non\u2011valide",
    "L'URL de l'image est non\u2011valide.",
    "Requête non\u2011valide",
    "The URL was found to be invalid",
    "The request was found to be invalid",
    "The URL of the image was found to be missing or invalid",
    "The URL seems to be invalid",
    "The URL appears to be no longer valid",
    "The URL has become invalid",
    "L'URL est devenue invalide",
    "L’URL de l’image est devenue invalide",
    "Les URL sont devenues invalides",
    "L'URL semble être invalide",
    "L'URL pour l'image est invalide",
    "L’URL pour l’image n’est pas valide",
    "L'URL pour la vidéo du menu est devenue invalide",
    "L'URL pour votre image est invalide",
  ])("refusé partout : « %s »", (text) => {
    expect(findProgrammingJargon(text)).not.toBeNull();
    expect(findClientJargon(text)).not.toBeNull();
  });

  it.each([
    "Date non\u2011valide",
    "The image was found to be invalid: choose another one.",
    "This date seems to be invalid.",
    "Your code has become invalid: ask for a new one.",
    "The URL was found. Invalid photos were skipped.",
    "The URL seems to be fine",
    "Your request for a photo was found to be a duplicate.",
    "L'image est devenue invalide : choisissez-en une autre.",
    "L'adresse pour l'image est invalide",
    "L'URL est devenue plus courte",
    "Copiez l'URL pour l'image, puis choisissez une date valide.",
    "L'URL pour l'image est enregistrée. Date invalide : choisissez-en une autre.",
    "Votre demande pour l'image n'est plus valide.",
  ])("texte ordinaire accepté : « %s »", (text) => {
    expect(findClientJargon(text)).toBeNull();
  });

  it("textes très longs et piégés : réponse rapide, et le jargon à la fin est trouvé", () => {
    const n = 100_000;
    const pieces = [
      "url pour ", "url pour l'", "url pour la a pour la a ", "url pour la de la ", "url est devenue ", "url semble être ",
      "url non\u2011 \u2011 ", "url was found to be ", "url seems to be ", "url has become ", "request was found to be missing or ",
    ];
    const texts = [
      ...pieces.map((piece) => piece.repeat(Math.ceil(n / piece.length))),
      `url pour${" ".repeat(n)}la${" ".repeat(n)}x`,
      `url est${" ".repeat(n)}devenue${" ".repeat(n)}x`,
      `url was${" ".repeat(n)}found${" ".repeat(n)}to be x`,
      `url non${"\u2011".repeat(n)}x`,
    ];
    for (const text of texts) {
      const label = text.slice(0, 30);
      const start = performance.now();
      expect(findProgrammingJargon(text), label).toBeNull();
      expect(findProgrammingJargon(`${text}. L'URL est devenue invalide`), label).not.toBeNull();
      expect(performance.now() - start, label).toBeLessThan(3000);
    }
  });
});
