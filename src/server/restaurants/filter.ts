// Filtre « par restaurant » des pages « Mes écrans » et « Campagnes » (T15b2).
//
// Le restaurant demandé dans l'adresse (`?restaurant=<id>`) n'est jamais lu
// en base tel quel : il est cherché dans la liste des restaurants du contexte,
// elle-même lue par la garde. Un identifiant inconnu, mal formé ou d'un autre
// client ne correspond à rien → « Tous les restaurants », sans erreur ni fuite.
import "server-only";
import { getDataAccess, type AccessContext, type DataAccess } from "@/server/auth";

export interface RestaurantChoice {
  id: string;
  name: string;
}

export interface RestaurantFilterChoices {
  /** Restaurants du client qui ont au moins un écran, triés par nom. */
  restaurants: RestaurantChoice[];
  /** Nombre total de restaurants du client (avec ou sans écran). */
  restaurantCount: number;
}

/** Restaurants qui ont au moins un écran (parmi `screens`), triés par nom. */
export function restaurantsWithScreens(
  restaurants: readonly RestaurantChoice[],
  screens: readonly { restaurantId: string | null }[],
): RestaurantChoice[] {
  const used = new Set(screens.map((s) => s.restaurantId));
  return restaurants
    .filter((r) => used.has(r.id))
    .map((r) => ({ id: r.id, name: r.name }))
    .sort((a, b) => a.name.localeCompare(b.name, "fr"));
}

/**
 * La rangée de filtres n'a de sens qu'avec au moins deux restaurants qui ont
 * des écrans (un client à un seul restaurant ne voit jamais le mot).
 */
export function showRestaurantFilter(choices: readonly RestaurantChoice[]): boolean {
  return choices.length >= 2;
}

/** Restaurant actif d'après l'adresse, cherché dans `choices` ; sinon null (« Tous »). */
export function pickRestaurant(
  choices: readonly RestaurantChoice[],
  value: string | string[] | undefined,
): RestaurantChoice | null {
  if (typeof value !== "string" || !showRestaurantFilter(choices)) return null;
  return choices.find((r) => r.id === value) ?? null;
}

/** Restaurants et écrans du contexte, lus par la garde. */
export async function loadRestaurantChoices(
  ctx: AccessContext,
  data: DataAccess = getDataAccess(),
): Promise<RestaurantFilterChoices> {
  const [restaurants, screens] = await Promise.all([data.restaurants.list(ctx), data.screens.list(ctx)]);
  return { restaurants: restaurantsWithScreens(restaurants, screens), restaurantCount: restaurants.length };
}

/** « de Bastille », « d'Opéra » (élision devant une voyelle). */
export function ofRestaurant(name: string): string {
  return /^[aeiouyàâäéèêëîïôöùûüœ]/i.test(name) ? `d'${name}` : `de ${name}`;
}
