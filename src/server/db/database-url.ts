// Vérification de DATABASE_URL (T14c). Pas d'import "server-only" : ce module
// est aussi chargé au démarrage du serveur par l'instrumentation de Next (hors
// du rendu React). Il ne contient aucun secret et n'en affiche jamais : le
// message d'erreur ne recopie pas l'adresse reçue (elle contient le mot de
// passe de la base).

/** Débuts d'adresse acceptés (`pglite:` = Postgres embarqué, dev et tests). */
export const ACCEPTED_DATABASE_PREFIXES = ["postgres://", "postgresql://", "pglite:"] as const;

export class DatabaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigError";
  }
}

const PGLITE_PREFIX = "pglite:";

/**
 * Préfixes de stockage de navigateur reconnus par PGlite 0.5.17 : PGlite les
 * retire, et si le nom qui reste est VIDE, il ouvre une base en mémoire.
 * (Avec un nom, ils sont acceptés ici mais échouent sous Node : limite connue.)
 */
const PGLITE_BROWSER_PREFIXES = ["idb://", "opfs-ahp://", "memfs2opfs://"] as const;

/**
 * Dossier d'une valeur `pglite:…` (déjà nettoyée), ou `null` pour une base en
 * mémoire. Reproduit la règle de PGlite 0.5.17 (choix du système de fichiers,
 * sensible à la casse) : vide, `memory` (notre alias), tout `memory://…`, et
 * `idb://`, `opfs-ahp://`, `memfs2opfs://` sans nom → en mémoire. Règle unique,
 * utilisée par `checkDatabaseUrl` et `resolveDatabaseTarget`.
 */
export function pgliteDataDir(value: string): string | null {
  const rest = value.slice(PGLITE_PREFIX.length).trim();
  if (rest === "" || rest === "memory" || rest.startsWith("memory://")) return null;
  if (PGLITE_BROWSER_PREFIXES.some((prefix) => rest === prefix)) return null;
  return rest;
}

/**
 * Vérifie `DATABASE_URL` et renvoie la valeur nettoyée (espaces retirés).
 * - absente ou vide : refusée en production (la base serait en mémoire et
 *   perdue au redémarrage) ; ailleurs, chaîne vide = PGlite en mémoire
 *   (comportement de dev et de test inchangé) ;
 * - sinon, doit commencer (en minuscules) par `postgres://`, `postgresql://`
 *   ou `pglite:` ;
 * - en production, une PGlite EN MÉMOIRE (`pglite:`, `pglite:memory`,
 *   `pglite:memory://<nom>`) est
 *   refusée ; `pglite:<dossier>` reste accepté (tests de bout en bout).
 */
export function checkDatabaseUrl(
  url: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): string {
  const value = url?.trim() ?? "";
  if (value === "") {
    if (nodeEnv === "production") {
      throw new DatabaseConfigError(
        "DATABASE_URL manquant : en production, indiquez l'adresse de la base PostgreSQL " +
          "(postgres://utilisateur:motdepasse@hote:5432/base). Sans elle, les données seraient " +
          "gardées en mémoire et perdues au redémarrage.",
      );
    }
    return "";
  }
  if (!ACCEPTED_DATABASE_PREFIXES.some((prefix) => value.startsWith(prefix))) {
    throw new DatabaseConfigError(
      `DATABASE_URL n'est pas une adresse de base acceptée${describeScheme(value)} : elle doit commencer par ` +
        "postgres://, postgresql:// ou pglite: (en minuscules ; par exemple pglite:./.pglite/dev en local).",
    );
  }
  if (nodeEnv === "production" && value.startsWith(PGLITE_PREFIX) && pgliteDataDir(value) === null) {
    throw new DatabaseConfigError(
      "DATABASE_URL : base en mémoire refusée en production, les données seraient perdues au redémarrage. " +
        "Indiquez l'adresse de la base PostgreSQL (postgres://utilisateur:motdepasse@hote:5432/base).",
    );
  }
  return value;
}

/**
 * Pour les commandes dont le résultat doit rester (`db:migrate`,
 * `create-admin`, T63) : comme `checkDatabaseUrl`, mais une adresse absente ou
 * une base en mémoire est TOUJOURS refusée, même hors production.
 */
export function checkPersistentDatabaseUrl(
  url: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): string {
  const value = checkDatabaseUrl(url, nodeEnv);
  const help =
    "Dans le fichier .env.local, réglez DATABASE_URL sur l'adresse de la base PostgreSQL " +
    "(postgres://utilisateur:motdepasse@hote:5432/base), ou en local sur un dossier (pglite:./.pglite/dev).";
  if (value === "") throw new DatabaseConfigError(`DATABASE_URL manquant : aucune base n'est indiquée. ${help}`);
  if (value.startsWith(PGLITE_PREFIX) && pgliteDataDir(value) === null) {
    throw new DatabaseConfigError(
      `DATABASE_URL désigne une base en mémoire : tout serait perdu à la fin de la commande. ${help}`,
    );
  }
  return value;
}

/**
 * Indique le type d'adresse reçu (« mysql », « http »…) sans rien recopier
 * d'autre : ni l'utilisateur, ni le mot de passe, ni l'hôte.
 */
function describeScheme(value: string): string {
  const scheme = /^([a-z][a-z0-9+.-]{0,19}):\/\//i.exec(value)?.[1];
  return scheme ? ` (adresse de type « ${scheme.toLowerCase()} »)` : "";
}
