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
