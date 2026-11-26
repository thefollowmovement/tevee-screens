// Accès d'un compte client à ses restaurants, en clair (T15c3). Module pur,
// partagé par la page du client et les actions de l'équipe Tevee.

/**
 * « Tous les restaurants », « Limité à : Bastille, Montmartre » (par nom),
 * « Limité à : aucun restaurant ». Client à un seul restaurant (`singleRestaurant`) :
 * le mot « restaurant » n'apparaît pas (« Accès limité : aucun écran »).
 */
export function restaurantAccessLabel(
  limited: boolean,
  restaurantIds: readonly string[],
  names: ReadonlyMap<string, string>,
  { singleRestaurant = false }: { singleRestaurant?: boolean } = {},
): string {
  if (!limited) return "Tous les restaurants";
  const known = knownNames(restaurantIds, names);
  if (known.length === 0) return singleRestaurant ? "Accès limité : aucun écran" : "Limité à : aucun restaurant";
  return `Limité à : ${known.join(", ")}`;
}

/** Même chose dans une phrase : « tous les restaurants », « limité à Bastille, Montmartre ». */
export function restaurantAccessSentence(
  limited: boolean,
  restaurantIds: readonly string[],
  names: ReadonlyMap<string, string>,
  { singleRestaurant = false }: { singleRestaurant?: boolean } = {},
): string {
  if (!limited) return "tous les restaurants";
  const known = knownNames(restaurantIds, names);
  if (known.length === 0) return singleRestaurant ? "accès limité : aucun écran" : "limité à aucun restaurant";
  return `limité à ${known.join(", ")}`;
}

function knownNames(restaurantIds: readonly string[], names: ReadonlyMap<string, string>): string[] {
  return restaurantIds
    .map((id) => names.get(id))
    .filter((name): name is string => name !== undefined)
    .sort((a, b) => a.localeCompare(b, "fr"));
}
