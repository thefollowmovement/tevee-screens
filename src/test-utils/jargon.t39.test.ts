// T39 : la détection des mots interdits refuse bien chaque sorte de jargon
// (sinon le test des dictionnaires ne prouverait rien), sans refuser les
// nombres et les mots ordinaires.
import { describe, expect, it } from "vitest";
import { findClientJargon, findProgrammingJargon } from "./jargon";

const PROGRAMMING: [string, string][] = [
  ["Erreur 404 : page introuvable.", "404"],
  ["Le serveur a répondu 500.", "500"],
  ["Server error (503), try again.", "503"],
  ["Réponse 401", "401"],
  ["Échec, code 1234.", "code 1234"],
  ["HTTP error", "HTTP"],
  ["Voir https://example.com", "https"],
  ["Échec de POST /api/medias.", "/api"],
  ["Refusé par /library", "/library"],
  ["L'API ne répond pas.", "API"],
  ["Le token a expiré.", "token"],
  ["Token expired", "Token"],
  ["Réponse JSON illisible.", "JSON"],
  ["Erreur SQL", "SQL"],
  ["Voir le journal du worker.", "worker"],
  ["See the worker log.", "worker"],
  ["Timeout", "Timeout"],
  ["Request time-out", "time-out"],
  ["stack trace", "stack trace"],
  ["Valeur null", "null"],
  ["undefined n'est pas prêt", "undefined"],
  ["NaN secondes", "NaN"],
  ["job failed", "job"],
  ["TypeError: x", "TypeError"],
  ["Champ xibo_media_id vide", "xibo_media_id"],
  ["Le displayId manque", "displayId"],
  ["connect ECONNREFUSED", "ECONNREFUSED"],
  ["[object Object]", "[object"],
  ["Base de données indisponible", "Base de données"],
  ["The database is down", "database"],
  ["The request timed out", "timed out"],
  ["Request time out", "time out"],
  ["Bad Gateway", "Gateway"],
  ["Internal Server Error", "Internal Server Error"],
  ["Bad request", "Bad request"],
  ["Forbidden", "Forbidden"],
  ["Unauthorized", "Unauthorized"],
  ["OAuth2 refusé", "OAuth2"],
  ["Daypart introuvable", "Daypart"],
  ["Jeton expiré", "Jeton"],
  ["read ETIMEDOUT", "ETIMEDOUT"],
  ["EACCES: permission denied", "EACCES"],
  ["Erreurs 404/500", "404"],
  ["Réponse 502-504", "502-504"],
  ["Page erreur-404", "erreur-404"],
  ["Erreur : 12", "Erreur : 12"],
  ["Réponse 5xx", "5xx"],
  ["error.generic", "error.generic"],
  ["Échec : admin.check.failed", "admin.check"],
  ["Requête invalide : réessayez.", "Requête invalide"],
  ["La requête n'est pas valide.", "requête n'est pas valide"],
  ["Deux requêtes non valides", "requêtes non valides"],
  ["Invalid request", "Invalid request"],
  ["The request isn't valid.", "request isn't valid"],
  ["URL invalide", "URL invalide"],
  ["L'URL est invalide.", "URL est invalide"],
  ["Invalid URL.", "Invalid URL"],
  ["Type MIME non accepté", "MIME"],
  ["Unknown mime type", "mime type"],
  ["Depuis 2026-12-15T09:00:00Z", "2026-12-15T09"],
];

describe("détection des mots interdits (T39)", () => {
  it.each(PROGRAMMING)("terme de programmation refusé partout : « %s »", (text, found) => {
    expect(findProgrammingJargon(text)?.toLowerCase()).toContain(found.toLowerCase());
    expect(findClientJargon(text)).not.toBeNull();
  });

  it.each([
    "Écart avec Xibo",
    "The display group is gone",
    "Le groupe d'écrans a disparu",
    "La playlist est vide",
    "Layout introuvable",
    "Widget manquant",
    "Le CMS ne répond pas",
  ])("vocabulaire de Xibo refusé au commerçant, permis pour l'équipe Tevee : « %s »", (text) => {
    expect(findClientJargon(text)).not.toBeNull();
    expect(findProgrammingJargon(text)).toBeNull();
  });

  it.each([
    "Vidéo trop lourde : 300 Mo au maximum.",
    "File too large: 500 MB maximum.",
    "Vidéo trop grande : 4096 × 2304 pixels au maximum.",
    "Image trop grande (100 millions de pixels au maximum).",
    "Le nom doit faire 200 caractères au plus.",
    "Ouvert 24 h/24",
    "Open 24/7",
    "Choisissez une heure hors de 02:00–02:59.",
    "Au plus tôt le 1er janvier 2000, au plus tard le 31 décembre 2037.",
    "1 500 écrans, 1,500 screens",
    "Les vidéos MOV (iPhone) : exportez en MP4.",
    "{count} écrans {inRestaurants} sélectionnés",
    "L'envoi a été interrompu (connexion perdue ?).",
    "Le serveur des écrans n'a pas répondu correctement.",
    "Snapshot requested — it will appear within a minute.",
    "Annuler la modification ?",
    "200 campagnes",
    "500 images",
    "200 restaurants",
    "200 éléments",
    "500 utilisateurs",
    "Erreurs : 2 écrans",
    "Erreurs : 12 écrans",
    "400 campaigns, 500 pictures, 200 items",
    "Écrivez à nom@media.example ou voyez tevee.fr.",
    "Une erreur : 2 fichiers refusés.",
    "La date de début n'est pas valide : choisissez une autre date.",
    "Cette adresse e-mail n'est pas valide : vérifiez-la, puis réessayez.",
    "The end date isn't valid: choose another date.",
    "Votre demande est enregistrée.",
    "Your request was sent.",
    "Spectacle de mime ce soir à 20:00",
  ])("texte ordinaire accepté : « %s »", (text) => {
    expect(findClientJargon(text)).toBeNull();
  });
});
