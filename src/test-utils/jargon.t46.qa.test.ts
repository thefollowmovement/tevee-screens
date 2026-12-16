// QA T46 — détecteur de jargon : variantes des cinq phrases du ticket (casse,
// apostrophes, espaces insécables, retours à la ligne), phrases normales
// voisines, anciennes formes toujours refusées, textes très longs.
import { describe, expect, it } from "vitest";
import { findClientJargon, findProgrammingJargon } from "./jargon";

describe("QA T46 — détecteur de jargon", () => {
  it.each([
    "url NON\u2011VALIDE",
    "URL\u00a0non\u2011valide",
    "Les URL sont non\u2011valides.",
    "(URL de la vidéo non\u2011valide)",
    "THE URL WAS FOUND TO BE INVALID",
    "The URL you entered was found to be invalid.",
    "The URLs were found to be\nno longer valid",
    "The URL is found to be invalid",
    "Error: the image URL was found to be not valid",
    "The URL for this video seems to be invalid",
    "Your request appears to be invalid",
    "The URLs seem to be missing or invalid",
    "The URL seemed invalid",
    "The URL became invalid",
    "L’URL\u00a0est\u00a0devenue\u00a0invalide",
    "L'URL est devenue\u202fnon valide",
    "L'URL que vous avez saisie est devenue invalide",
    "La requête est devenue invalide",
    "L'URL devient invalide",
    "L'URL pour cette image est invalide",
    "L'URL pour les images du menu est invalide",
    "L’URL pour l’image n’est plus valide",
    "URL pour la photo manquante ou invalide",
    // Anciennes formes (T42 à T45), verbes réécrits par T46.
    "The URL looks invalid",
    "The URL seems invalid",
    "The requests are invalid",
    "The URL isn't valid",
    "L'URL était invalide",
    "Les requêtes semblent invalides",
    "L'URL de l'image du menu paraît invalide",
    "URL non - valide",
    "La requête de l'écran est invalide",
  ])("refusé partout : « %s »", (text) => {
    expect(findProgrammingJargon(text)).not.toBeNull();
    expect(findClientJargon(text)).not.toBeNull();
  });

  it.each([
    "Horaires non\u2011valides",
    "Ce code promo est devenu invalide.",
    "L'offre pour l'image est devenue invalide.",
    "Le lien pour l'image est invalide",
    "The date was found to be invalid",
    "The photo you requested seems to be invalid",
    "Your code appears to be invalid",
    "Your request for an invalid date was refused",
    "We found the URL to be helpful. The date is invalid.",
    "The URL was found to be correct",
    "L'URL est devenue publique",
    "L'URL pour l'image est valide",
    "Ouvrez l'URL pour la suite. Code invalide ? Demandez-en un autre.",
    "Enquête pour la mairie invalide",
    "Une URL, pour l'image, suffit ; une date invalide est refusée.",
  ])("phrase normale acceptée : « %s »", (text) => {
    expect(findClientJargon(text)).toBeNull();
  });

  it("temps proportionnel à la longueur (200 000 caractères), y compris sur des débuts presque justes ; le jargon final est trouvé", () => {
    const pieces = [
      "url pour les images pour la ", "url pour pour ", "url pour l’a-", "urls de l'a pour l'a est devenue ",
      "url a été devenue ", "url was found to be either missing or ", "url for the a seems to be no ", "url non-\u2011\u00a0-\u2011 ",
      "requête de la a du b est devenue ", "url\u00a0pour\u202fla ", "url pour la photo que vous avez saisie ne semble ",
      "request you entered have become ",
    ];
    const time = (text: string) => {
      const start = performance.now();
      expect(findProgrammingJargon(text), text.slice(0, 40)).toBeNull();
      return performance.now() - start;
    };
    for (const piece of pieces) {
      const long = piece.repeat(Math.ceil(200_000 / piece.length));
      expect(time(long), piece).toBeLessThan(5_000);
      expect(findProgrammingJargon(`${long}. L'URL pour l'image est invalide`), piece).not.toBeNull();
    }
  });
});
