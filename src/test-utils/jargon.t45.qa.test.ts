// T45 — tests QA du détecteur de jargon : autres variantes refusées, phrases
// normales voisines acceptées (français et anglais), textes très longs et piégés.
import { describe, expect, it } from "vitest";
import { findClientJargon, findProgrammingJargon } from "./jargon";

describe("T45 QA — détecteur de jargon", () => {
  it.each([
    "Your request is no longer valid.",
    "THE REQUESTS ARE NO LONGER VALID",
    "invalid or  missing\nurl",
    "Invalid or empty request",
    "Missing/invalid URL",
    "The image URL is no longer valid",
    "The URL of the image is no longer valid",
    "The URL of the image you sent is invalid",
    "L\u2019URL de l\u2019image est non valide",
    "L'URL de l'image du menu est invalide",
    "L'URL de la photo que vous avez envoyée est invalide",
    "L'URL de cette image ne semble plus valide",
    "URL non\u00a0valide",
    "Échec : URL de l'image non-valide.",
    "URL absente/invalide",
    "La requête n'est plus valide",
  ])("refusé partout : « %s »", (text) => {
    expect(findProgrammingJargon(text)).not.toBeNull();
    expect(findClientJargon(text)).not.toBeNull();
  });

  it.each([
    "This offer is no longer valid",
    "Your invitation is no longer valid.",
    "You requested a photo. It is no longer valid.",
    "Invalid or missing start date",
    "The address of the image is invalid",
    "The URL of the image is valid",
    "Your request for a new screen is no longer pending",
    "The request was sent, and invalid photos were ignored",
    "Votre demande n'est plus valide",
    "Le lien de l'image est invalide",
    "Image invalide ou manquante",
    "Date non-valide",
    "Horaires non valides",
    "Le mot de passe est manquant ou invalide",
    "Copiez l'URL de l'image. Le format est invalide.",
    "L'URL de l'image est valide",
    "L'URL du menu est en ligne, la date est invalide",
    "Enquête de la mairie invalide",
  ])("phrase normale acceptée : « %s »", (text) => {
    expect(findClientJargon(text)).toBeNull();
  });

  it("textes de 100 000 caractères : temps proportionnel à la longueur, et le jargon à la fin est trouvé", () => {
    const n = 100_000;
    const pieces = [
      "url d'a ", "url de l'", "url de la a de la a ", "url of the ", "url for this video you ", "invalid a-", "not valid a ", "no longer valid image ",
      "request is ", "url either missing or ", "url manquante / ", "url non- - ", "pas d'url de ", "url\u00a0de ", "url que vous avez ", "invalid / missing ",
    ];
    for (const piece of pieces) {
      const text = piece.repeat(Math.ceil(n / piece.length));
      const start = performance.now();
      expect(findProgrammingJargon(text), piece).toBeNull();
      expect(findProgrammingJargon(`${text}. Invalid or missing URL`), piece).not.toBeNull();
      expect(performance.now() - start, piece).toBeLessThan(3000);
    }
  });
});
