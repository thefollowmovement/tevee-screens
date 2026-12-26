// T44 — tests QA : détecteur de jargon, variantes (casse, apostrophes, espaces
// insécables, retours à la ligne, ponctuation) et phrases ordinaires proches.
import { describe, expect, it } from "vitest";
import { findClientJargon, findProgrammingJargon } from "./jargon";

describe("T44 QA — formes refusées", () => {
  it.each([
    "the request was invalid.",
    "Erreur : The request was invalid (try again)",
    "The request\u00a0was\u202finvalid",
    "The request was\ninvalid",
    "« Not a valid URL »",
    "NOT A VALID URL!",
    "Image: not a valid URL",
    "The URL you've entered is not valid",
    "The URL you’ve provided isn’t valid",
    "L’URL saisie est invalide.",
    "L'URL saisie\u00a0est invalide",
    "L'URL FOURNIE EST INVALIDE",
    "L'url reçue n'est pas valide",
    "Requête reçue invalide",
    "Requetes envoyees ou requetes invalides",
    "Ce n’est plus une requête valide",
    "Type\u00a0Mime",
    "types mime acceptés",
    "Type-mime inconnu",
    "MimeType",
    "mimeTypes",
    "MIME Types",
  ])("%j", (text) => {
    expect(findProgrammingJargon(text)).not.toBeNull();
    expect(findClientJargon(text)).not.toBeNull();
  });
});

describe("T44 QA — phrases ordinaires acceptées", () => {
  it.each([
    "Votre demande a bien été envoyée.",
    "L'heure saisie est invalide : écrivez par exemple 18:30.",
    "Cette période n'est plus valide.",
    "Le code postal saisi n'est pas valide.",
    "Ce lien n'est plus valide : demandez-en un nouveau.",
    "Ce n'est pas un fichier valide.",
    "La conquête était invalide",
    "This link is no longer valid.",
    "This isn't a valid date.",
    "Not valid on Sundays.",
    "We received your request. Invalid photos were skipped.",
    "You requested a valid offer.",
    "Your request is waiting.",
    "Spectacle de mime : types de places",
    "Le pantomime typique",
    "Choose the type of campaign.",
    "La mime joue ce soir",
  ])("%j", (text) => {
    expect(findClientJargon(text)).toBeNull();
  });
});
