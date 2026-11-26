// Accès d'un compte client à ses restaurants, en clair (T15c3). Module pur,
// partagé par la page du client et les actions de l'équipe Tevee.

/** « Tous les restaurants », « Limité à : Bastille, Montmartre » (par nom), « Limité à : aucun restaurant ». */
export function restaurantAccessLabel(
  limited: boolean,
  restaurantIds: readonly string[],
  names: ReadonlyMap<string, string>,
): string {
  if (!limited) return "Tous les restaurants";
  const known = knownNames(restaurantIds, names);
  return `Limité à : ${known.length === 0 ? "aucun restaurant" : known.join(", ")}`;
}

/** Même chose dans une phrase : « tous les restaurants », « limité à Bastille, Montmartre ». */
export function restaurantAccessSentence(
  limited: boolean,
  restaurantIds: readonly string[],
  names: ReadonlyMap<string, string>,
): string {
  if (!limited) return "tous les restaurants";
  const known = knownNames(restaurantIds, names);
  return `limité à ${known.length === 0 ? "aucun restaurant" : known.join(", ")}`;
}

function knownNames(restaurantIds: readonly string[], names: ReadonlyMap<string, string>): string[] {
  return restaurantIds
    .map((id) => names.get(id))
    .filter((name): name is string => name !== undefined)
    .sort((a, b) => a.localeCompare(b, "fr"));
}
