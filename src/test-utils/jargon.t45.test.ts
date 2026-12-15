// T45 : « no longer valid », « invalid or missing URL », « l'URL de l'image est
// invalide », « URL non-valide » et leurs variantes ; phrases proches qui
// doivent rester acceptées ; temps de calcul borné sur un texte très long.
import { describe, expect, it } from "vitest";
import { findClientJargon, findProgrammingJargon } from "./jargon";

describe("T45 — détecteur de jargon", () => {
  it.each([
    "The request is no longer valid",
    "This request was no longer valid.",
    "The URL is no longer valid",
    "The URL you entered is no longer valid",
    "Request no longer valid",
    "This is no longer a valid URL",
    "Invalid or missing URL",
    "Invalid or missing request",
    "Invalid or missing image URL",
    "Invalid image URL",
    "Invalid/missing URL",
    "Missing or invalid URL",
    "URL missing or invalid",
    "The URL is missing or invalid",
    "The URL is either invalid or missing",
    "The URL of the image is invalid",
    "The URL of the background image isn’t valid",
    "The URL for this video is not valid",
    "Not a valid image URL",
    "L'URL de l'image est invalide",
    "L’URL de l’image n’est pas valide",
    "L'URL de l'image n'est plus valide",
    "L'URL de la vidéo semble invalide",
    "L'URL du fichier fourni est invalide",
    "L'URL de votre image est invalide",
    "Les URL des images sont invalides",
    "L'URL d'une image du menu est invalide",
    "URL d'image invalide",
    "URL manquante ou invalide",
    "L'URL est vide ou invalide",
    "URL invalide ou manquante",
    "La requête de l'application est invalide",
    "Ce n'est pas une URL d'image valide",
    "URL non-valide",
    "L'URL de l'image est non-valide",
    "Requête non-valide",
    "URL NON-VALIDES",
  ])("refusé partout : « %s »", (text) => {
    expect(findProgrammingJargon(text)).not.toBeNull();
    expect(findClientJargon(text)).not.toBeNull();
  });

  it.each([
    "This link is no longer valid.",
    "Your code is no longer valid: ask for a new one.",
    "Invalid or missing date",
    "Missing or invalid email address",
    "Your request for a snapshot was received.",
    "Your request for photos that are not valid was skipped.",
    "Your request to skip invalid photos was sent.",
    "We received your request. No longer valid offers were removed.",
    "The image is invalid: choose another one.",
    "No longer a valid offer",
    "L'image est invalide : choisissez-en une autre.",
    "L'adresse de l'image n'est pas valide.",
    "Le format de l'image est non-valide",
    "Date manquante ou invalide",
    "Votre demande de capture n'est plus valide.",
    "L'URL de l'image a bien été enregistrée.",
    "Collez l'URL de l'image, puis choisissez une date valide.",
    "L'URL de la page est enregistrée. Date non valide : choisissez-en une autre.",
    "Une conquête de l'image invalide",
  ])("texte ordinaire accepté : « %s »", (text) => {
    expect(findClientJargon(text)).toBeNull();
  });

  it("texte très long et piégé : réponse rapide (pas de calcul qui explose)", () => {
    const n = 20_000;
    const texts = [
      `url${" ".repeat(n)}x`,
      `invalid${" ".repeat(n)}x`,
      `url de${" ".repeat(n)}la${" ".repeat(n)}x`,
      `url de ${"a".repeat(n)}`,
      `url of the ${"a".repeat(n)} ${"b".repeat(n)}!`,
      "url de l'image ".repeat(n / 10),
      "url de la ".repeat(n / 10),
      "url of the url of the image ".repeat(n / 10),
      "invalid or missing ".repeat(n / 10),
      "request is either missing or ".repeat(n / 10),
      "pas une url de la page ".repeat(n / 10),
    ];
    for (const text of texts) {
      const start = performance.now();
      expect(findProgrammingJargon(text), text.slice(0, 30)).toBeNull();
      expect(performance.now() - start, text.slice(0, 30)).toBeLessThan(2000);
    }
  });
});
