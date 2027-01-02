// T38 : lancer les tests « dans le futur », pour trouver les tests à date fixe
// avant qu'ils ne deviennent rouges tout seuls :
//   TEST_AVANCE_JOURS=366 npx vitest run
// Lu par vitest.config.mts. Sans la variable, rien n'est changé.
export const AVANCE_ENV = "TEST_AVANCE_JOURS";
const MAX_JOURS = 36_500;

/**
 * Nombre de jours demandé ; `0` si la variable est absente ou vide.
 * @param {string | undefined} valeur
 * @returns {number}
 */
export function joursAvance(valeur) {
  const texte = valeur?.trim() ?? "";
  if (texte === "") return 0;
  const jours = /^\d+$/.test(texte) ? Number(texte) : NaN;
  if (!(jours <= MAX_JOURS)) {
    throw new Error(
      `${AVANCE_ENV}=${JSON.stringify(valeur)} : nombre entier de jours attendu, entre 0 et ${MAX_JOURS} (exemple : ${AVANCE_ENV}=366).`,
    );
  }
  return jours;
}
