// Textes des campagnes et diffusions express qui passent aussi dans d'autres
// restaurants, vues par un compte gérant (T15c2). Module pur : les écrans des
// autres restaurants ne sont jamais nommés, seulement comptés.
// T16b2 : langue en option (français par défaut, texte inchangé).
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";

/** « + 1 écran d'un autre restaurant », « + 3 écrans d'autres restaurants » ; `null` pour 0. */
export function otherScreensLabel(count: number, locale: Locale = DEFAULT_LOCALE): string | null {
  if (!Number.isInteger(count) || count <= 0) return null;
  // Toujours au moins 1 : « 1 » au singulier, le reste au pluriel, dans les deux langues.
  return translate(locale, count === 1 ? "sharedScreens.others.one" : "sharedScreens.others.other", { count });
}

/** Liste d'écrans d'une ligne : « Vitrine, Comptoir + 2 écrans d'autres restaurants », ou « Aucun écran ». */
export function screensLine(names: readonly string[], otherScreenCount: number, locale: Locale = DEFAULT_LOCALE): string {
  const others = otherScreensLabel(otherScreenCount, locale);
  if (names.length === 0) return others ? others.replace(/^\+ /, "") : translate(locale, "sharedScreens.none");
  return others ? `${names.join(", ")} ${others}` : names.join(", ");
}

/** Phrase affichée à la place de « Modifier / Pause / Supprimer » (sans jargon). */
export const CAMPAIGN_SHARED_NOTE = translate("fr", "campaigns.sharedNote");

/** Phrase affichée à la place de « Arrêter ». */
export const EXPRESS_SHARED_NOTE =
  "Cette diffusion passe aussi sur les écrans d'autres restaurants : seul le responsable du compte peut l'arrêter.";
