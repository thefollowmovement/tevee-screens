// Reconnaître un texte français sans tenir compte de la sorte d'espace (T100a).
// Module pur, sans dépendance : utilisable côté serveur et dans le navigateur.
//
// L'application retrouve certains textes par leur contenu exact (message
// d'une tâche écrit en base par le worker, libellé d'une étape, ancien texte
// gardé comme alias). Le français met une espace insécable avant « ; : ? ! »
// (T100b) : un texte enregistré avant ce changement (espace ordinaire) et le
// même texte écrit après (espace insécable, ou fine insécable) doivent être
// reconnus de la même façon. Seules ces trois espaces sont rendues identiques :
// rien d'autre n'est ignoré (ni les autres espaces, ni la ponctuation, ni la
// casse), pour qu'un texte inconnu reste inconnu.
//
// Chaque remplacement est d'UN caractère par UN caractère : un texte et sa
// forme normalisée ont la même longueur, les positions se correspondent (on
// peut couper le texte d'origine aux positions trouvées sur la forme normalisée).

/** Espace insécable (U+00A0) et espace fine insécable (U+202F). */
const NON_BREAKING_SPACES = /[\u00a0\u202f]/g;

/** Texte où l'espace insécable et l'espace fine insécable deviennent une espace ordinaire (même longueur). */
export function normalizeSpaces(text: string): string {
  return text.replace(NON_BREAKING_SPACES, " ");
}

/**
 * Vrai si les deux textes sont identiques à la sorte d'espace près. Une valeur
 * absente n'est égale qu'à elle-même : `sameText(null, null)` vaut `true`, mais
 * `sameText(null, undefined)` et `sameText("", null)` valent `false`.
 */
export function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return a === b;
  return normalizeSpaces(a) === normalizeSpaces(b);
}

/** Vrai si `text` commence par `prefix`, à la sorte d'espace près. */
export function startsWithText(text: string, prefix: string): boolean {
  return normalizeSpaces(text).startsWith(normalizeSpaces(prefix));
}

/** Vrai si `text` finit par `suffix`, à la sorte d'espace près. */
export function endsWithText(text: string, suffix: string): boolean {
  return normalizeSpaces(text).endsWith(normalizeSpaces(suffix));
}

/**
 * Retire `prefix` du début de `text` (à la sorte d'espace près) ; le reste est
 * rendu tel qu'il était écrit. Sans ce début : `text` inchangé.
 */
export function withoutTextPrefix(text: string, prefix: string): string {
  return startsWithText(text, prefix) ? text.slice(prefix.length) : text;
}

const BEFORE_SIGN = /[ \u00a0\u202f](?=[;:?!])/g;

/**
 * Les trois écritures d'un texte, pour une recherche que l'on ne peut pas
 * normaliser (requête SQL, contenu JSON) : la même sorte d'espace devant
 * chaque « ; : ? ! » — ordinaire, insécable, fine insécable. Sans signe : le
 * texte seul. Un texte qui mélange plusieurs sortes d'espace n'est pas couvert
 * (pour un libellé à un seul signe, ces trois écritures suffisent). Pour
 * comparer en base un texte qui peut être mêlé, utiliser plutôt
 * `differsFromText` (`src/server/db/same-text.ts`), qui compare à la sorte
 * d'espace près partout dans le texte.
 */
export function spaceSpellings(text: string): string[] {
  const spellings = [" ", "\u00a0", "\u202f"].map((space) => text.replace(BEFORE_SIGN, space));
  return [...new Set(spellings)];
}

/**
 * Table « texte français → valeur » qui reconnaît un texte quelle que soit la
 * sorte d'espace (indexée et interrogée par le texte normalisé).
 */
export class TextMap<V> {
  private readonly map = new Map<string, V>();

  constructor(entries: Iterable<readonly [string, V]> = []) {
    for (const [text, value] of entries) this.map.set(normalizeSpaces(text), value);
  }

  get(text: string): V | undefined {
    return this.map.get(normalizeSpaces(text));
  }

  has(text: string): boolean {
    return this.map.has(normalizeSpaces(text));
  }
}
