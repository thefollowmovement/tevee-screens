// Coupure du nom d'un client dans le tableau de la vue d'ensemble (T14r).

/** Au moins 16 caractères d'affilée sans espace ordinaire, tabulation, saut de ligne ni trait d'union. */
const LONG_WORD = /[^ \t\n\-\u2010]{16,}/u;

/**
 * Classe de coupure du nom d'un client dans un tableau. Un nom avec un « mot »
 * trop long pour la colonne (16 caractères ou plus) est coupé n'importe où
 * (`wrap-anywhere`) : sinon il élargit le tableau au-delà de la page. Les
 * espaces insécables (U+00A0, U+202F, U+2009) ne comptent pas comme des
 * séparateurs : le navigateur ne coupe pas la ligne à cet endroit. Un nom
 * ordinaire garde `break-words`, qui ne change pas la largeur des colonnes :
 * sa mise en page sur ordinateur reste exactement la même.
 */
export function nameWrap(name: string): "wrap-anywhere" | "break-words" {
  return LONG_WORD.test(name) ? "wrap-anywhere" : "break-words";
}
