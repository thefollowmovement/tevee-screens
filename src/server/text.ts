// Coupe de textes sans jamais casser un emoji (T14k, T14m, T14n).
// Module partagé par le serveur (client Xibo) et le worker (noms d'écran,
// messages d'alerte et d'écart, journaux) : un seul code de coupe dans le dépôt.

/**
 * Moitié d'emoji isolée (substitut UTF-16 haut ou bas sans sa paire) :
 * PostgreSQL l'écrirait « � ». Avec le drapeau `u`, une paire complète est un
 * seul point de code et n'est pas visée.
 */
const LONE_SURROGATES = /[\ud800-\udfff]/gu;

// Langue explicite : la découpe en graphèmes ne dépend pas de la langue, mais
// on ne laisse pas la langue par défaut de la machine choisir.
const graphemes = new Intl.Segmenter("fr", { granularity: "grapheme" });

/** Retire les moitiés d'emoji isolées : le texte rendu est toujours bien formé. */
export function removeLoneSurrogates(text: string): string {
  return text.replace(LONE_SURROGATES, "");
}

/**
 * Copie d'une valeur JSON (objets simples, tableaux, textes, nombres, booléens,
 * null) dont tous les textes sont bien formés, **clés comprises** (T14s) :
 * PostgreSQL refuse une moitié d'emoji isolée dans un `jsonb` (`\ud800` →
 * erreur, toute la transaction échoue). Deux clés qui ne diffèrent que par une
 * moitié isolée se confondent : la dernière l'emporte, comme dans `JSON.parse`.
 * À appliquer à une valeur déjà passée par `JSON.parse(JSON.stringify(…))`.
 */
export function removeLoneSurrogatesDeep<T>(value: T): T {
  if (typeof value === "string") return removeLoneSurrogates(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => removeLoneSurrogatesDeep(item)) as T;
  if (value !== null && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      // defineProperty : une clé « __proto__ » reste une clé ordinaire.
      Object.defineProperty(clean, removeLoneSurrogates(key), {
        value: removeLoneSurrogatesDeep(item),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return clean as T;
  }
  return value;
}

/**
 * Texte bien formé de `max` unités UTF-16 au plus (comme `String.length`) :
 * moitiés d'emoji isolées retirées, puis coupe sur une frontière de graphème,
 * jamais au milieu d'un emoji (drapeau, emoji composé, paire de substitution).
 * Un emoji qui ne tient pas entier est retiré entier. Seul cas où aucun
 * graphème entier ne tient (le premier dépasse à lui seul la limite, ex. une
 * lettre suivie de centaines d'accents) : coupe sur un point de code.
 */
export function truncateGraphemes(text: string, max: number): string {
  const clean = removeLoneSurrogates(text);
  if (clean.length <= max) return clean;
  let end = 0;
  for (const { index, segment } of graphemes.segment(clean)) {
    if (index + segment.length > max) break;
    end = index + segment.length;
  }
  if (end === 0) {
    end = Math.max(0, max);
    const high = clean.charCodeAt(end - 1);
    if (high >= 0xd800 && high <= 0xdbff) end -= 1;
  }
  return clean.slice(0, end);
}
