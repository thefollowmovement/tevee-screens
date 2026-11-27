// Langues de l'interface (T16a). Module pur : utilisable côté serveur et dans
// les composants du navigateur.

/** Langues proposées. Le français est la langue de référence et le défaut. */
export const LOCALES = ["fr", "en"] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = "fr";

/** Nom de chaque langue écrit dans cette langue (jamais traduit). */
export const LOCALE_NAMES: Readonly<Record<Locale, string>> = { fr: "Français", en: "English" };

/**
 * Cookie de la langue choisie AVANT connexion (page de connexion). Ne contient
 * que « fr » ou « en ». Une fois connecté, c'est la langue enregistrée de
 * l'utilisateur qui compte (voir docs/decisions.md, T16a).
 */
export const LOCALE_COOKIE = "tevee.langue";

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

/** Valeur reçue (formulaire, cookie, base) → langue connue, sinon le français. */
export function parseLocale(value: unknown): Locale {
  return isLocale(value) ? value : DEFAULT_LOCALE;
}

/** Étiquette BCP 47 utilisée par les fonctions de format (`Intl`). */
export const INTL_LOCALE: Readonly<Record<Locale, string>> = { fr: "fr-FR", en: "en-US" };
