// T44 : formes encore manquées de « requête invalide », « URL invalide » et
// « type MIME » (passé, participe entre les deux, ordre inversé, majuscules),
// et textes ordinaires proches qui doivent rester acceptés.
import { describe, expect, it } from "vitest";
import { findClientJargon, findProgrammingJargon } from "./jargon";

describe("T44 — détecteur de jargon", () => {
  it.each([
    "The request was invalid",
    "THE REQUEST WAS INVALID",
    "The requests were not valid",
    "The request wasn't valid",
    "Request not valid",
    "The URL you entered is invalid",
    "The provided URL isn’t valid",
    "The URL provided is not valid",
    "URL seems invalid",
    "Not a valid URL",
    "not a valid url",
    "This isn't a valid URL.",
    "This is not a valid request",
    "Not valid URLs",
    "L'URL saisie est invalide",
    "L’url saisie n’est pas valide",
    "Les URL saisies ne sont pas valides",
    "URL indiquée non valide",
    "L'URL que vous avez saisie est invalide",
    "La requête envoyée est invalide",
    "La requête était invalide",
    "La requête semble invalide",
    "Cette URL n'est plus valide",
    "Ce n'est pas une URL valide",
    "Pas d'URL valide",
    "Type Mime",
    "Type mime refusé",
    "TYPE MIME",
    "Mime Type",
    "Mime-Type inconnu",
    "mimetype inconnu",
  ])("refusé partout : « %s »", (text) => {
    expect(findProgrammingJargon(text)).not.toBeNull();
    expect(findClientJargon(text)).not.toBeNull();
  });

  it.each([
    "La date saisie est invalide : choisissez une autre date.",
    "L'adresse e-mail saisie n'est pas valide.",
    "Ce n'est pas une date valide.",
    "Votre demande n'est plus valide",
    "Une enquête envoyée, non valide",
    "Not a valid date: choose another one.",
    "This isn't a valid email address.",
    "The password you entered is invalid.",
    "Your request was sent.",
    "Your request was received: it will start in a minute.",
    "Invalid password. Request a new one.",
    "Your request was not saved. Try again.",
    "Type : mime et clown",
    "Le Mime Marceau",
    "Un type de mime amusant",
    "Choisissez un type de fichier.",
  ])("texte ordinaire accepté : « %s »", (text) => {
    expect(findClientJargon(text)).toBeNull();
  });
});
