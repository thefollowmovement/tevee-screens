// Traductions des pages de l'équipe Tevee (T16c1). Même mécanique que
// `src/i18n/index.ts` (dictionnaires typés, `{nom}` remplacés), sur un
// dictionnaire à part qui peut parler de Xibo. Module pur : utilisable par le
// serveur et par les formulaires de l'équipe Tevee dans le navigateur.
//
// - `translateAdmin(langue, clé, paramètres)`, `adminTranslator(langue)` ;
// - `translateAdminPlural(langue, base, nombre)` : nombre brut en français
//   (textes identiques à ceux d'avant T16c1), formaté en anglais (« 1,234 ») ;
// - `AdminMessageRef` : refus de la garde réservé à l'équipe Tevee, rendu par
//   CODE et traduit au moment de répondre (`localizedErrorMessage`) ;
// - `srName(langue, nom)` : « : nom » / « : nom » des textes lus par les
//   lecteurs d'écran (espace avant les deux-points en français seulement).
import { formatNumber } from "../format";
import { interpolate, translateRef, type MessageRef, type ParamValue } from "../index";
import type { Locale } from "../locales";
import { adminEn, type AdminDictionary } from "./en";
import { adminFr } from "./fr";

export type { AdminDictionary } from "./en";

export const ADMIN_DICTIONARIES: Readonly<Record<Locale, AdminDictionary>> = {
  fr: adminFr,
  en: adminEn,
};

export type AdminKey = keyof typeof adminFr;

type Placeholders<S extends string> = S extends `${string}{${infer P}}${infer Rest}` ? P | Placeholders<Rest> : never;
export type AdminParams<K extends AdminKey> = Placeholders<(typeof adminFr)[K]>;

/** Arguments après la clé : rien si le texte n'a pas de paramètre, sinon tous ses paramètres. */
export type AdminParamsArg<K extends AdminKey> = [AdminParams<K>] extends [never]
  ? []
  : [params: Record<AdminParams<K>, ParamValue>];

/** Message rendu par code, pris dans le dictionnaire de l'équipe Tevee. */
export interface AdminMessageRef {
  key: AdminKey;
  params?: Readonly<Record<string, ParamValue>>;
}

function dictionary(locale: Locale): AdminDictionary {
  return ADMIN_DICTIONARIES[locale] ?? adminFr;
}

export function translateAdmin<K extends AdminKey>(locale: Locale, key: K, ...args: AdminParamsArg<K>): string {
  return interpolate(dictionary(locale)[key], (args[0] ?? {}) as Record<string, ParamValue>);
}

/** Texte brut d'une clé, `{nom}` laissés tels quels (pour `interpolateParts`). */
export function adminTemplate(locale: Locale, key: AdminKey): string {
  return dictionary(locale)[key];
}

export function isAdminKey(key: string): key is AdminKey {
  return Object.hasOwn(adminFr, key);
}

/** Traduit un message rendu par code, du dictionnaire du commerçant ou de celui de l'équipe Tevee. */
export function translateAnyRef(locale: Locale, ref: MessageRef | AdminMessageRef): string {
  if (isAdminKey(ref.key)) return interpolate(dictionary(locale)[ref.key], ref.params);
  return translateRef(locale, ref as MessageRef);
}

/** Bases `x` telles que `x.one` et `x.other` existent toutes deux. */
export type AdminPluralBase = {
  [K in AdminKey]: K extends `${infer B}.one` ? (`${B}.other` extends AdminKey ? B : never) : never;
}[AdminKey];

const pluralRules = new Map<Locale, Intl.PluralRules>();

/**
 * « 1 écran », « 3 écrans » / « 1 screen », « 3 screens ». Nombre brut en
 * français (comme avant T16c1 : « 1234 lignes »), formaté en anglais
 * (« 1,234 entries »).
 */
export function translateAdminPlural(locale: Locale, base: AdminPluralBase, count: number): string {
  const lang: Locale = ADMIN_DICTIONARIES[locale] ? locale : "fr";
  let rules = pluralRules.get(lang);
  if (!rules) {
    rules = new Intl.PluralRules(lang === "fr" ? "fr-FR" : "en-US");
    pluralRules.set(lang, rules);
  }
  const key = `${base}.${rules.select(count) === "one" ? "one" : "other"}` as AdminKey;
  return interpolate(dictionary(lang)[key], {
    count: lang === "fr" ? String(count) : formatNumber(lang, count),
  });
}

/** Fonction de traduction liée à une langue (pratique dans un composant). */
export function adminTranslator(locale: Locale) {
  return <K extends AdminKey>(key: K, ...args: AdminParamsArg<K>): string => translateAdmin(locale, key, ...args);
}
export type AdminTranslator = ReturnType<typeof adminTranslator>;

/** Suffixe lu par les lecteurs d'écran après un bouton : « : Vitrine » / « : Vitrine ». */
export function srName(locale: Locale, name: string): string {
  return locale === "en" ? `: ${name}` : ` : ${name}`;
}
