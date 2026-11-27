// Réglages d'un restaurant (T15a2) : nom, heure de fermeture et « Ouvert
// 24 h/24 » (T15d), enregistrés ensemble depuis un seul formulaire (page « Mes restaurants » du commerçant,
// page d'un client pour l'équipe Tevee). Tout passe par la garde
// (`data.restaurants`) : un restaurant d'un autre client est « introuvable ».
import "server-only";
import {
  cleanClosingTime,
  cleanRestaurantName,
  getDataAccess,
  type AccessContext,
  type DataAccess,
  type Restaurant,
  ValidationError,
} from "@/server/auth";
import { COMMERCIAL_DAY_START } from "./closing";

export interface RestaurantSettingsInput {
  /** Nouveau nom ; `undefined` : nom inchangé (commerçant à un seul restaurant). */
  name?: unknown;
  /**
   * « HH:MM » ; chaîne vide ou `null` : heure effacée (pas indiquée). Ignorée
   * (ni vérifiée ni modifiée) quand `openAllDay` est vrai : l'heure enregistrée
   * est gardée et revient si la case est décochée (T15d).
   */
  closingTime: unknown;
  /** Ouvert 24 h/24 (T15d) ; `undefined` : inchangé. */
  openAllDay?: unknown;
}


/**
 * Enregistre le nom (s'il est donné), « Ouvert 24 h/24 » (s'il est donné) puis
 * l'heure de fermeture (sauf si ouvert 24 h/24). Toutes les valeurs sont
 * vérifiées AVANT toute écriture : une saisie invalide ne laisse jamais un
 * enregistrement à moitié fait.
 */
export async function saveRestaurantSettings(
  ctx: AccessContext,
  restaurantId: string,
  input: RestaurantSettingsInput,
  options: { data?: DataAccess } = {},
): Promise<Restaurant> {
  const data = options.data ?? getDataAccess();
  if (input.openAllDay !== undefined && typeof input.openAllDay !== "boolean") {
    throw new ValidationError({ key: "error.restaurant.openAllDayInvalid" });
  }
  const openAllDay = input.openAllDay;
  const closingTime =
    openAllDay === true || input.closingTime === "" || input.closingTime === null
      ? null
      : cleanClosingTime(input.closingTime);
  if (input.name !== undefined) {
    cleanRestaurantName(input.name);
    await data.restaurants.rename(ctx, restaurantId, input.name);
  }
  if (openAllDay !== undefined) {
    const saved = await data.restaurants.setOpenAllDay(ctx, restaurantId, openAllDay);
    if (openAllDay) return saved;
  }
  return data.restaurants.setClosingTime(ctx, restaurantId, closingTime);
}

/** Fermeture avant 06:00 : dans la nuit qui suit (journée commerciale, voir closing.ts). */
export function closesAfterMidnight(closingTime: string | null): boolean {
  return closingTime !== null && closingTime < COMMERCIAL_DAY_START;
}

/** Précision à donner après l'heure (T16a : le texte vient du dictionnaire de la langue). */
export function closingTimeNoteKind(closingTime: string | null): "afterMidnight" | "nextMorning" | null {
  if (closesAfterMidnight(closingTime)) return "afterMidnight";
  return closingTime === COMMERCIAL_DAY_START ? "nextMorning" : null;
}

/** Précision affichée après l'heure : « (dans la nuit, après minuit) », « (le lendemain matin) » pour 06:00 (T15d), sinon rien. */
export function closingTimeNote(closingTime: string | null): string {
  const kind = closingTimeNoteKind(closingTime);
  if (kind === "afterMidnight") return " (dans la nuit, après minuit)";
  return kind === "nextMorning" ? " (le lendemain matin)" : "";
}
