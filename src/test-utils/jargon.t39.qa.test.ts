// QA T39 : le détecteur de jargon, formes tordues ou voisines d'un texte
// ordinaire (guillemets, majuscules, espace insécable, apostrophes, nombres).
import { describe, expect, it } from "vitest";
import { findClientJargon, findProgrammingJargon } from "./jargon";

describe("QA T39 — jargon reconnu sous d'autres formes", () => {
  it.each([
    "Erreur\u00a0404",
    "Échec (500)",
    "Échec « 503 »",
    "error:502",
    "Erreur n° 500",
    "500 Internal Server Error",
    "l’API ne répond pas",
    "HTTP/1.1 500",
    "voir /api/medias/12.",
    "WORKER arrêté",
    "media_id absent",
    "null",
  ])("refusé partout : « %s »", (text) => {
    expect(findProgrammingJargon(text)).not.toBeNull();
    expect(findClientJargon(text)).not.toBeNull();
  });

  it("jargon caché autour d'un paramètre : vu ; le nom du paramètre seul : ignoré", () => {
    expect(findClientJargon("Erreur {status} : 500")).not.toBeNull();
    expect(findClientJargon("« {displayName} » : widget {id}")).not.toBeNull();
    expect(findClientJargon("« {displayName} » est introuvable")).toBeNull();
  });

  it.each([
    "Ouvert 24 h/24, 7 j/7",
    "Au plus 100 000 000 pixels",
    "Capture du 25/10/2026 à 02:30",
    "Entre 02:00 et 05:00",
    "Photo MP4 et/ou JPG",
    "500\u00a0Mo au maximum",
    "201 écrans en ligne",
    "Une tâche nulle part",
    "404 px de large",
  ])("texte ordinaire accepté : « %s »", (text) => {
    expect(findClientJargon(text)).toBeNull();
  });
});
