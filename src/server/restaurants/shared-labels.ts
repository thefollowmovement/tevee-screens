// Textes des campagnes et diffusions express qui passent aussi dans d'autres
// restaurants, vues par un compte gérant (T15c2). Module pur : les écrans des
// autres restaurants ne sont jamais nommés, seulement comptés.

/** « + 1 écran d'un autre restaurant », « + 3 écrans d'autres restaurants » ; `null` pour 0. */
export function otherScreensLabel(count: number): string | null {
  if (!Number.isInteger(count) || count <= 0) return null;
  return count === 1 ? "+ 1 écran d'un autre restaurant" : `+ ${count} écrans d'autres restaurants`;
}

/** Liste d'écrans d'une ligne : « Vitrine, Comptoir + 2 écrans d'autres restaurants », ou « Aucun écran ». */
export function screensLine(names: readonly string[], otherScreenCount: number): string {
  const others = otherScreensLabel(otherScreenCount);
  if (names.length === 0) return others ? others.replace(/^\+ /, "") : "Aucun écran";
  return others ? `${names.join(", ")} ${others}` : names.join(", ");
}

/** Phrase affichée à la place de « Modifier / Pause / Supprimer » (sans jargon). */
export const CAMPAIGN_SHARED_NOTE =
  "Cette campagne passe aussi sur les écrans d'autres restaurants : seul le responsable du compte peut la modifier. Vous pouvez la dupliquer pour vos écrans.";

/** Phrase affichée à la place de « Arrêter ». */
export const EXPRESS_SHARED_NOTE =
  "Cette diffusion passe aussi sur les écrans d'autres restaurants : seul le responsable du compte peut l'arrêter.";
