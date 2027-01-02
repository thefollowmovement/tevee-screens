// Coupure du nom d'un client dans le tableau de la vue d'ensemble (T14r).

/**
 * Au moins 16 caractères d'affilée sans point de coupure de ligne. Séparateurs
 * (Chrome coupe la ligne à cet endroit, vérifié par la QA de T14r) : espace
 * ordinaire, tabulation, saut de ligne, traits d'union `-` et U+2010, espace
 * fine U+2009, espace ultra-fine U+200A, espace sans chasse U+200B, trait
 * d'union conditionnel U+00AD, tiret demi-cadratin U+2013.
 */
const LONG_WORD = /[^ \t\n\-\u2010\u2009\u200a\u200b\u00ad\u2013]{16,}/u;

/**
 * Classe de coupure du nom d'un client dans un tableau. Un nom avec un « mot »
 * trop long pour la colonne (16 caractères ou plus) est coupé n'importe où
 * (`wrap-anywhere`) : sinon il élargit le tableau au-delà de la page. L'espace
 * insécable U+00A0, l'espace fine insécable U+202F et le trait d'union
 * insécable U+2011 ne sont pas des séparateurs : le navigateur ne coupe pas
 * la ligne à cet endroit. Un nom
 * ordinaire garde `break-words`, qui ne change pas la largeur des colonnes :
 * sa mise en page sur ordinateur reste exactement la même.
 */
export function nameWrap(name: string): "wrap-anywhere" | "break-words" {
  return LONG_WORD.test(name) ? "wrap-anywhere" : "break-words";
}
