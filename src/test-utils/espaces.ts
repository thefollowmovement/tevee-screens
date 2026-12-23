// T100a : variantes d'un texte français selon la sorte d'espace avant « ; : ? ! »
// (tests seulement). Un texte « déjà en base » a pu être écrit avec une espace
// ordinaire (avant T100b), puis avec une espace insécable ou fine insécable.

/** Espace insécable (U+00A0). */
export const NBSP = "\u00a0";
/** Espace fine insécable (U+202F). */
export const NNBSP = "\u202f";

const BEFORE_SIGN = /[ \u00a0\u202f](?=[;:?!])/g;

/** Le texte avec la sorte d'espace donnée devant chaque « ; : ? ! ». */
export function withSpaceBeforeSigns(text: string, space: " " | typeof NBSP | typeof NNBSP): string {
  return text.replace(BEFORE_SIGN, space);
}

/**
 * Les trois écritures du texte : espace ordinaire (texte d'avant T100b, déjà
 * en base), insécable, fine insécable. Lève si le texte n'a aucune espace
 * avant « ; : ? ! » (le test ne vérifierait rien).
 */
export function spaceVariants(text: string): { ordinary: string; nbsp: string; nnbsp: string; all: [string, string, string] } {
  const ordinary = withSpaceBeforeSigns(text, " ");
  const nbsp = withSpaceBeforeSigns(text, NBSP);
  const nnbsp = withSpaceBeforeSigns(text, NNBSP);
  if (ordinary === nbsp) throw new Error(`aucune espace avant « ; : ? ! » dans : ${text}`);
  return { ordinary, nbsp, nnbsp, all: [ordinary, nbsp, nnbsp] };
}
