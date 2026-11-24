// Bornes des dates d'une période d'affichage (fonctions et constantes pures,
// partagées par la garde d'accès et la lecture de la saisie, T08c).
//
// Heure de Paris : le 1er janvier n'est jamais un jour de changement d'heure,
// donc « année de l'heure murale entre 2000 et 2037 » et « instant entre ces
// deux bornes » disent exactement la même chose.

/** Premier instant accepté : 1er janvier 2000 à 00:00, heure de Paris (avant : faute de frappe, ex. 1970). */
export const MIN_ITEM_DATE = new Date("2000-01-01T00:00:00+01:00");

/**
 * Premier instant REFUSÉ : 1er janvier 2038 à 00:00, heure de Paris (dernier
 * accepté : 31 décembre 2037 à 23:59). Xibo stocke les dates des éléments en
 * secondes Unix sur 32 bits (limite 2147483647, 19 janvier 2038) : au-delà,
 * la date ne serait pas enregistrée telle quelle.
 */
export const ITEM_DATE_LIMIT = new Date("2038-01-01T00:00:00+01:00");

/** Années (heure murale de Paris) acceptées. */
export const MIN_ITEM_YEAR = 2000;
export const MAX_ITEM_YEAR = 2037;

export const PERIOD_TOO_EARLY = "Les dates de la période d'affichage doivent être au plus tôt le 1er janvier 2000.";
export const PERIOD_TOO_LATE = "Les dates de la période d'affichage doivent être au plus tard le 31 décembre 2037.";

/** Message de refus d'une date hors bornes, ou null si elle est acceptée. */
export function periodDateRefusal(date: Date): string | null {
  if (date.getTime() < MIN_ITEM_DATE.getTime()) return PERIOD_TOO_EARLY;
  if (date.getTime() >= ITEM_DATE_LIMIT.getTime()) return PERIOD_TOO_LATE;
  return null;
}
