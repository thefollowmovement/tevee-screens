// Mode de lancement pour les REFUS de configuration au démarrage (T14zf).
// Pas d'import "server-only" : chargé par l'instrumentation de Next (hors du
// rendu React), comme `auth/config.ts` et `db/database-url.ts`.

/**
 * Vrai si `NODE_ENV` vaut « production », sans tenir compte de la casse ni des
 * espaces autour (« Production », « production  ») : une faute de frappe ne
 * doit pas désactiver les refus de production (base en mémoire, clé de
 * signature absente, adresse sans https). Ne sert qu'à ces refus ; le reste de
 * l'app (cookies, Next) garde la comparaison exacte.
 */
export function isProductionEnv(nodeEnv: string | undefined): boolean {
  return nodeEnv?.trim().toLowerCase() === "production";
}
