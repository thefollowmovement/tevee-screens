// Compteurs d'écrans partagés (T16b3, reprise T16b2) : UNE fonction pour le
// sélecteur d'écrans (campagnes, diffusion express) et le récapitulatif de la
// diffusion express, dans chaque langue. Module pur (serveur et navigateur).
//
// Le morceau « dans N restaurant(s) » / « in N restaurant(s) » est écrit ici
// pour chaque langue, pas dans le dictionnaire : le mot « restaurant »,
// identique en anglais, y serait pris pour un reste de français par les tests
// « aucun texte identique dans les deux langues ».
import { formatNumber } from "./format";
import { translatePlural } from "./index";
import { DEFAULT_LOCALE, type Locale } from "./locales";

/**
 * « dans 2 restaurants » / « in 2 restaurants ». Pluriel : 0 et 1 au singulier
 * en français, seulement 1 en anglais (comme `translatePlural`) ; nombre
 * formaté selon la langue (« 1 000 » / « 1,000 »).
 */
export function inRestaurantsText(restaurants: number, locale: Locale = DEFAULT_LOCALE): string {
  const count = formatNumber(locale === "en" ? "en" : "fr", restaurants);
  if (locale === "en") return `in ${count} ${restaurants === 1 ? "restaurant" : "restaurants"}`;
  return `dans ${count} ${restaurants <= 1 ? "restaurant" : "restaurants"}`;
}

/**
 * « 3 écrans », « 3 écrans dans 2 restaurants » (client à plusieurs
 * restaurants, au moins un écran) ; « 3 screens in 2 restaurants ».
 */
export function screensCountText(
  screens: number,
  restaurants: number,
  multiRestaurant: boolean,
  locale: Locale = DEFAULT_LOCALE,
): string {
  const base = translatePlural(locale, "count.screens", screens);
  if (!multiRestaurant || screens <= 0) return base;
  return `${base} ${inRestaurantsText(restaurants, locale)}`;
}
