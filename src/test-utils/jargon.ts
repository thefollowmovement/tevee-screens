// T39 : mots interdits dans les textes montrés aux personnes (tests seulement).
//
// Deux listes : les termes de programmation (interdits partout, y compris dans
// les pages de l'équipe Tevee) et le vocabulaire de Xibo (interdit côté
// commerçant, permis pour l'équipe Tevee). Règles d'écriture d'un message :
// docs/decisions.md, section T39.

import { fr } from "@/i18n/fr";
import { adminFr } from "@/i18n/admin/fr";

/** Codes de réponse d'un site web les plus courants (« erreur 404 », « 500 »…). */
const WEB_CODES =
  "20[0146]|30[1-478]|40[0-9]|41[0-8]|42[1-9]|431|451|50[0-8]|511|52[0-6]";
/** Un nombre suivi d'une de ces unités est une vraie quantité (« 500 Mo », « 200 caractères »). */
const UNITS =
  "%|×|x|[kmg][ob]|px|pixels?|millions?|caract[èe]res?|characters?|lignes?|entries|[ée]crans?|screens?|m[ée]dias?|files?|jours?|days?|ans?|years?|heures?|hours?|minutes?|min|secondes?|seconds?|sec|s|h|€" +
  "|campagnes?|campaigns?|images?|pictures?|photos?|vid[ée]os?|restaurants?|[ée]l[ée]ments?|items?|utilisateurs?|users?|comptes?|accounts?" +
  "|clients?|designs?|visuels?|diffusions?|broadcasts?|alertes?|alerts?|t[âa]ches|tasks?|[ée]carts?|differences?|fichiers?|fois|times";
const NOT_A_QUANTITY = `(?!\\s*(?:${UNITS})(?![\\p{L}\\p{N}]))`;

/** Clés des dictionnaires : une clé brute (« error.generic ») ne doit jamais être affichée. */
const KEY_ROOTS = [...new Set([...Object.keys(fr), ...Object.keys(adminFr)].map((key) => key.split(".")[0]))].join("|");

const PROGRAMMING_WORDS = [
  "apis?", "tokens?", "jsonb?", "sql", "postgres(?:ql)?", "workers?", "jobs?", "time[- ]?outs?", "timed[- ]out", "stack(?: ?trace)?s?",
  "null", "undefined", "nan", "exceptions?", "payloads?", "backend", "front-?end", "endpoints?", "webhooks?", "callbacks?",
  "uuid", "xhr", "ajax", "fetch", "localhost", "smtp", "ffmpeg", "ffprobe", "runtime", "debug", "boolean", "booléen",
  "gateway", "internal server error", "bad request", "forbidden", "unauthori[sz]ed", "oauth\\d?", "dayparts?", "jetons?",
  "bugs?", "crash\\w*", "cron", "cookies?", "servlet", "node\\.?js", "typescript", "javascript", "html", "css", "env",
  "parse", "parsing", "syntax", "syntaxe", "regex", "bases? de données", "databases?",
  "codes? d'erreur", "codes? erreur", "error codes?", "status codes?",
].join("|");

const XIBO_WORDS = /xibo|display ?group|groupes? d['’]écrans|layout|mise en page|playlist|widget|dataset|\bcms\b/i;

/** Complément après « URL » (ou « requête ») : « de l'image », « du fichier », « d'une vidéo du menu » (deux au plus). */
const frComplement = (links: string) =>
  `(?:\\s+(?:${links})(?:(?:une?|votre|vos|notre|nos|cette|cet|ce|ces)\\s+)?[\\p{L}\\p{N}-]+){0,2}`;
const FR_OF = "d['’]|de\\s+l['’]|(?:de\\s+la|du|des|de)\\s+";
const FR_COMPLEMENT = frComplement(FR_OF);
/** T46 : « pour l'image » aussi, après « URL » seulement (comme « for » en anglais). */
const FR_URL_COMPLEMENT = frComplement(`${FR_OF}|pour\\s+(?:l['’]|(?:la|les?)\\s+)?`);
/** Précision entre « URL » (ou « requête ») et « invalide » : « saisie », « que vous avez envoyée », « you entered »… */
const FR_DETAIL =
  "(?:\\s+(?:que\\s+vous\\s+avez\\s+)?(?:saisi|entré|indiqué|fourni|donné|envoyé|reçu|transmis|demandé|choisi)e?s?)?";
const EN_DETAIL = "(?:\\s+(?:you(?:['’]ve)?\\s+)?(?:entered|typed|provided|given|gave|supplied|submitted|sent|received))?";
/** « of the image », « for this video » : après « URL » seulement (« your request for a photo » est une phrase normale). */
const EN_COMPLEMENT =
  "(?:\\s+(?:of|for)\\s+(?:(?:the|this|that|your|an?|these|those)\\s+)?[\\p{L}\\p{N}-]+(?:\\s+(?!(?:that|which|who)\\s)[\\p{L}\\p{N}-]+)?)?";
/** « est », « est devenue », « semble être »… (T46) */
const FR_VERB =
  "(?:(?:est|sont|était|étaient)(?:\\s+devenue?s?)?|devient|deviennent|(?:semble|semblent|paraît|paraissent)(?:\\s+être)?)";
/** « is », « was found to be », « seems to be », « has become »… (T46) */
const EN_VERB =
  "(?:(?:is|are|was|were)(?:\\s+found\\s+to\\s+be)?|(?:seem|appear)(?:s|ed)?(?:\\s+to\\s+be)?|looks?|(?:ha(?:s|ve)\\s+)?become|becomes|became)";
/** « manquante ou » dans « URL manquante ou invalide », « missing or » dans « URL is missing or invalid ». */
const FR_OTHER = "(?:(?:manquante|absente|vide|incomplète|inconnue|incorrecte|expirée)s?(?:\\s+(?:ou|et)\\s+|\\s*/\\s*))?";
const EN_OTHER_WORDS = "(?:missing|empty|blank|incomplete|unknown|incorrect|malformed|unsupported|expired)";
const EN_OTHER = `(?:(?:either\\s+)?${EN_OTHER_WORDS}(?:\\s+(?:or|and)\\s+|\\s*/\\s*)|either\\s+)?`;

/** Termes de programmation, tous sans ambiguïté avec le français ou l'anglais courant. */
const PROGRAMMING: readonly RegExp[] = [
  /https?/i,
  // Code de réponse nu : ni morceau d'un nombre plus grand, d'une heure ou d'une date, ni quantité avec son unité.
  new RegExp(
    `(?<![\\p{L}\\p{N}_:.,/×-])(?<!\\d\\s)(?:${WEB_CODES})(?![\\p{L}\\p{N}_:/-])${NOT_A_QUANTITY}(?!\\s\\d)`,
    "iu",
  ),
  // « code 1234 », « erreur 12 », « status 7 », « erreur-404 » (pas « Erreurs : 2 écrans »).
  new RegExp(
    `(?<!\\p{L})(?:codes?|erreurs?|errors?|status|statut)[\\s-]*(?:n°|no\\.?|#|:)?\\s*\\d+(?!\\d)${NOT_A_QUANTITY}`,
    "iu",
  ),
  // « 404/500 », « 502-504 », « 5xx ».
  /(?<![\p{L}\p{N}/-])[45]\d\d\s*[/-]\s*[45]\d\d(?![\p{L}\p{N}/-])/u,
  /(?<![\p{L}\p{N}])[1-5]xx(?![\p{L}\p{N}])/iu,
  // Chemin : « /api/medias », « GET /library » (« 24 h/24 » et « 24/7 » restent permis).
  /(?<![\p{L}\p{N}])\/[a-z][\w{}-]*/iu,
  // Sans distinguer majuscules et minuscules, mot entier.
  new RegExp(`(?<![\\p{L}\\p{N}_])(?:${PROGRAMMING_WORDS})(?![\\p{L}\\p{N}_])`, "iu"),
  // Noms de code : `xibo_media_id`, `displayGroupId` (pas « iPhone » / « iPad »), `[object Object]`, `E_CONN`.
  /(?<![\p{L}\p{N}])[\p{L}\p{N}]+_[\p{L}\p{N}_]+/u,
  /(?<![\p{L}\p{N}])(?!iP(?:hone|ad)s?(?!\p{L}))\p{Ll}+\p{Lu}\p{L}*/u,
  /(?<![\p{L}\p{N}])[A-Z]\w*(?:Error|Exception)(?!\p{L})|\[object /u,
  // Codes du système : « ETIMEDOUT », « EACCES »…
  /\bE(?:CONN[A-Z]+|TIMEDOUT|ACCES|PERM|NOENT|PIPE|EXIST|MFILE|NOSPC|ISDIR|NOTDIR|NOTFOUND|AI_[A-Z]+|HOSTUNREACH|NETUNREACH|ADDRINUSE|BUSY|INVAL|ROFS)\b/,
  new RegExp(`(?<![\\p{L}\\p{N}.@/])(?:${KEY_ROOTS})\\.\\p{Ll}[\\p{L}\\p{N}_]*`, "u"),
  // T42, T44, T45, T46 : « requête invalide », « URL non-valide », « l'URL de l'image est invalide », « pas une URL valide ».
  new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:requ[êe]tes?${FR_COMPLEMENT}|urls?${FR_URL_COMPLEMENT})${FR_DETAIL}\\s+(?:(?:${FR_VERB}\\s+)?${FR_OTHER}(?:invalides?|non[\\s\\u2011-]+valides?)` +
      "|(?:n['’](?:est|était|étaient)|ne\\s+(?:sont|semble|semblent|paraît|paraissent))\\s+(?:pas|plus)\\s+valides?)(?![\\p{L}\\p{N}_])",
    "iu",
  ),
  new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:pas|plus)\\s+(?:une\\s+|des\\s+|d['’])(?:requ[êe]tes?|urls?)${FR_COMPLEMENT}\\s+valides?(?![\\p{L}\\p{N}_])`,
    "iu",
  ),
  // Mêmes formes en anglais : « invalid or missing URL », « the request is no longer valid », « the URL of the image
  // isn't valid », « not a valid image URL ».
  new RegExp(
    `(?<![\\p{L}\\p{N}_])invalid(?:(?:\\s+(?:or|and)\\s+|\\s*/\\s*)${EN_OTHER_WORDS})?\\s+(?:requests?|(?:[\\p{L}\\p{N}-]+\\s+)?urls?)(?![\\p{L}\\p{N}_])`,
    "iu",
  ),
  new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:requests?|urls?${EN_COMPLEMENT})${EN_DETAIL}\\s+(?:(?:${EN_VERB}\\s+)?(?:${EN_OTHER}invalid|(?:not|no\\s+longer)\\s+valid)` +
      "|(?:is|are|was|were)n['’]t\\s+valid)(?![\\p{L}\\p{N}_])",
    "iu",
  ),
  /(?:(?<![\p{L}\p{N}_])(?:not|no\s+longer)|n['’]t)\s+(?:an?\s+|the\s+)?valid\s+(?:requests?|(?:[\p{L}\p{N}-]+\s+)?urls?)(?![\p{L}\p{N}_])/iu,
  // « MIME » seul en majuscules, « type MIME » / « MIME type » quelle que soit la casse (pas le mime, l'artiste).
  /(?<![\p{L}\p{N}_])MIME(?![\p{L}\p{N}_])/u,
  /(?<![\p{L}\p{N}_])(?:types?[\s-]+mime|mime[\s-]*types?)(?![\p{L}\p{N}_])/iu,
  // Date brute : « 2026-12-15T09:00 ».
  /\d{4}-\d{2}-\d{2}T\d{2}/,
];

/** Les paramètres `{nom}` sont remplacés avant l'affichage : leur nom n'est jamais montré. */
const withoutPlaceholders = (text: string) => text.replace(/\{\w+\}/g, "…");

/** Premier terme de programmation trouvé dans un texte (équipe Tevee comprise), ou null. */
export function findProgrammingJargon(text: string): string | null {
  const shown = withoutPlaceholders(text);
  for (const pattern of PROGRAMMING) {
    const found = pattern.exec(shown);
    if (found) return found[0].trim();
  }
  return null;
}

/** Premier mot interdit pour un commerçant : terme de programmation ou vocabulaire de Xibo ; null si aucun. */
export function findClientJargon(text: string): string | null {
  return XIBO_WORDS.exec(withoutPlaceholders(text))?.[0] ?? findProgrammingJargon(text);
}
