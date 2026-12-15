// QA T42 : le détecteur de jargon, formes voisines de « requête invalide »,
// « URL invalide » et « type MIME » (apostrophes, majuscules, pluriels, espace
// insécable), et textes ordinaires qui ne doivent pas être refusés.
import { describe, expect, it } from "vitest";
import { findClientJargon, findProgrammingJargon } from "./jargon";

describe("QA T42 — détecteur de jargon", () => {
  it.each([
    "L’URL n’est pas valide",
    "URL\u00a0invalide",
    "Les URL ne sont pas valides",
    "URLs invalides",
    "REQUÊTE INVALIDE",
    "requete invalide",
    "Les requêtes ne sont pas valides",
    "Invalid URLs",
    "INVALID REQUEST",
    "The url isn’t valid",
    "The URL is not valid",
    "« {name} » : URL invalide",
    "types MIME acceptés",
    "Fichier refusé (MIME)",
    "mime-type inconnu",
  ])("refusé partout : « %s »", (text) => {
    expect(findProgrammingJargon(text)).not.toBeNull();
    expect(findClientJargon(text)).not.toBeNull();
  });

  it.each([
    "Le mot de passe n'est pas valide : vérifiez-le.",
    "Ces horaires ne sont pas valides.",
    "Votre demande n'est pas valide",
    "Enquête invalide",
    "Prérequis non valides",
    "Invalid password: try again.",
    "Your request is waiting.",
    "Requête du client : changer la musique",
    "Le mime Marceau, pantomime et clowns",
    "Spectacle de mimes",
    "Mimer une scène",
  ])("texte ordinaire accepté : « %s »", (text) => {
    expect(findClientJargon(text)).toBeNull();
  });
});
