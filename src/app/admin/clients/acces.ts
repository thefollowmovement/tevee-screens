// Accès d'un compte client à ses restaurants, en clair (T15c3). Module pur,
// partagé par la page du client et les actions de l'équipe Tevee. Langue en
// option (T16c1), français par défaut et identique à avant.
import type { Locale } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";

/**
 * « Tous les restaurants », « Limité à : Bastille, Montmartre » (par nom),
 * « Limité à : aucun restaurant ». Client à un seul restaurant (`singleRestaurant`) :
 * le mot « restaurant » n'apparaît pas (« Accès limité : aucun écran »).
 */
export function restaurantAccessLabel(
  limited: boolean,
  restaurantIds: readonly string[],
  names: ReadonlyMap<string, string>,
  { singleRestaurant = false, locale = "fr" }: { singleRestaurant?: boolean; locale?: Locale } = {},
): string {
  if (!limited) return translateAdmin(locale, "admin.access.all");
  const known = knownNames(restaurantIds, names);
  if (known.length === 0) {
    return translateAdmin(locale, singleRestaurant ? "admin.access.limitedNoScreen" : "admin.access.limitedNone");
  }
  return translateAdmin(locale, "admin.access.limitedTo", { names: known.join(", ") });
}

/** Même chose dans une phrase : « tous les restaurants », « limité à Bastille, Montmartre ». */
export function restaurantAccessSentence(
  limited: boolean,
  restaurantIds: readonly string[],
  names: ReadonlyMap<string, string>,
  { singleRestaurant = false, locale = "fr" }: { singleRestaurant?: boolean; locale?: Locale } = {},
): string {
  if (!limited) return translateAdmin(locale, "admin.access.sentence.all");
  const known = knownNames(restaurantIds, names);
  if (known.length === 0) {
    return translateAdmin(
      locale,
      singleRestaurant ? "admin.access.sentence.limitedNoScreen" : "admin.access.sentence.limitedNone",
    );
  }
  return translateAdmin(locale, "admin.access.sentence.limitedTo", { names: known.join(", ") });
}

function knownNames(restaurantIds: readonly string[], names: ReadonlyMap<string, string>): string[] {
  return restaurantIds
    .map((id) => names.get(id))
    .filter((name): name is string => name !== undefined)
    .sort((a, b) => a.localeCompare(b, "fr"));
}
