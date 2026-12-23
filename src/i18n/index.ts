// Traductions de l'interface (T16a) : dictionnaires typés, sans dépendance.
// Module pur, utilisable côté serveur et dans les composants du navigateur.
//
// - `translate(locale, clé, paramètres)` : texte d'une clé, `{nom}` remplacés.
// - `translatePlural(locale, base, nombre)` : choisit `base.one` / `base.other`
//   selon les règles de la langue (`Intl.PluralRules` : 0 et 1 au singulier en
//   français, seulement 1 en anglais).
// - `MessageRef` : message du serveur rendu par CODE (clé + paramètres), traduit
//   au moment d'être montré, dans la langue de la personne.
import { en, type Dictionary } from "./en";
import { formatNumber } from "./format";
import { fr } from "./fr";
import { INTL_LOCALE, type Locale } from "./locales";

export * from "./locales";
export * from "./spaces";
export type { Dictionary } from "./en";

export const DICTIONARIES: Readonly<Record<Locale, Dictionary>> = { fr, en };

export type MessageKey = keyof typeof fr;

/** Noms des paramètres `{nom}` d'un texte (calculés sur le texte français). */
type Placeholders<S extends string> = S extends `${string}{${infer P}}${infer Rest}` ? P | Placeholders<Rest> : never;
export type MessageParams<K extends MessageKey> = Placeholders<(typeof fr)[K]>;
export type ParamValue = string | number;

/** Arguments après la clé : rien si le texte n'a pas de paramètre, sinon tous ses paramètres. */
export type ParamsArg<K extends MessageKey> = [MessageParams<K>] extends [never]
  ? []
  : [params: Record<MessageParams<K>, ParamValue>];

/** Message rendu par code (erreur du serveur, confirmation) : traduit à l'affichage. */
export interface MessageRef {
  key: MessageKey;
  params?: Readonly<Record<string, ParamValue>>;
}

/** Remplace chaque `{nom}` par sa valeur ; un paramètre absent reste tel quel. */
export function interpolate(template: string, params: Readonly<Record<string, ParamValue>> = {}): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole,
  );
}

/**
 * Découpe un texte autour de ses paramètres pour y insérer autre chose que du
 * texte (ex. un nom en gras) : « Vous êtes dans l'espace de {client} » →
 * ["Vous êtes dans l'espace de ", valeur de client].
 */
export function interpolateParts<T>(template: string, values: Readonly<Record<string, T>>): (string | T)[] {
  const parts: (string | T)[] = [];
  let last = 0;
  for (const match of template.matchAll(/\{(\w+)\}/g)) {
    const name = match[1]!;
    if (!Object.hasOwn(values, name)) continue;
    if (match.index > last) parts.push(template.slice(last, match.index));
    parts.push(values[name]!);
    last = match.index + match[0].length;
  }
  if (last < template.length) parts.push(template.slice(last));
  return parts;
}

export function translate<K extends MessageKey>(locale: Locale, key: K, ...args: ParamsArg<K>): string {
  const dictionary = DICTIONARIES[locale] ?? fr;
  return interpolate(dictionary[key], (args[0] ?? {}) as Record<string, ParamValue>);
}

/** Texte brut d'une clé, `{nom}` laissés tels quels (pour `interpolateParts`). */
export function template(locale: Locale, key: MessageKey): string {
  return (DICTIONARIES[locale] ?? fr)[key];
}

/** Traduit un message rendu par code (paramètres non vérifiés à la compilation). */
export function translateRef(locale: Locale, ref: MessageRef): string {
  const dictionary = DICTIONARIES[locale] ?? fr;
  return interpolate(dictionary[ref.key], ref.params);
}

/** Bases `x` telles que `x.one` et `x.other` existent toutes deux. */
export type PluralBase = {
  [K in MessageKey]: K extends `${infer B}.one` ? (`${B}.other` extends MessageKey ? B : never) : never;
}[MessageKey];

const pluralRules = new Map<Locale, Intl.PluralRules>();

/** « 1 écran », « 3 écrans » : `{count}` est remplacé par le nombre. */
export function translatePlural(locale: Locale, base: PluralBase, count: number): string {
  let rules = pluralRules.get(locale);
  if (!rules) {
    rules = new Intl.PluralRules(INTL_LOCALE[locale] ?? INTL_LOCALE.fr);
    pluralRules.set(locale, rules);
  }
  const key = `${base}.${rules.select(count) === "one" ? "one" : "other"}` as MessageKey;
  // Repli sur le français si la clé manque (comme `translate`) ; nombre formaté
  // selon la langue (« 1 234 écrans » / « 1,234 screens »).
  const text = DICTIONARIES[locale]?.[key] ?? fr[key];
  return interpolate(text, { count: formatNumber(DICTIONARIES[locale] ? locale : "fr", count) });
}

/** Fonction de traduction liée à une langue (pratique dans un composant). */
export function translator(locale: Locale) {
  return <K extends MessageKey>(key: K, ...args: ParamsArg<K>): string => translate(locale, key, ...args);
}
export type Translator = ReturnType<typeof translator>;

/**
 * Suffixe lu par les lecteurs d'écran après un libellé (« Enregistrer : Bastille »),
 * avec la typographie de la langue : espace insécable avant les deux-points en
 * français seulement (« ␣: Bastille » / « : Bastille »). T16c2, T100b.
 */
export function nameSuffix(locale: Locale, name: string): string {
  return locale === "en" ? `: ${name}` : `\u00a0: ${name}`;
}
