// Vérification de DATABASE_URL (T14c). Pas d'import "server-only" : ce module
// est aussi chargé au démarrage du serveur par l'instrumentation de Next (hors
// du rendu React). Il ne contient aucun secret et n'en affiche jamais : le
// message d'erreur ne recopie pas l'adresse reçue (elle contient le mot de
// passe de la base).
import { isProductionEnv } from "../node-env";

/** Débuts d'adresse acceptés (`pglite:` = Postgres embarqué, dev et tests). */
export const ACCEPTED_DATABASE_PREFIXES = ["postgres://", "postgresql://", "pglite:"] as const;

export class DatabaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigError";
  }
}

const PGLITE_PREFIX = "pglite:";

/** Stockages de NAVIGATEUR de PGlite 0.5.17 (absents sous Node). */
const PGLITE_BROWSER_PREFIXES = ["idb://", "opfs-ahp://", "memfs2opfs://"] as const;

type PgliteStorage =
  | { kind: "memory" }
  | { kind: "disk"; dataDir: string; path: string }
  | { kind: "browser"; dataDir: string }
  | { kind: "file-without-dir"; dataDir: string };

/**
 * Règle UNIQUE (T14zf) : ce que PGlite 0.5.17 ferait du reste d'une valeur
 * `pglite:…` (déjà nettoyée). Recopie le choix du système de fichiers de PGlite
 * (`dist/chunk-*.js`, sensible à la casse, dans cet ordre) :
 * - `file://<dossier>` → dossier sur disque ; `file://` seul → PGlite échoue
 *   (« Invalid dataDir ») ;
 * - `idb://`, `opfs-ahp://`, `memfs2opfs://` + nom → stockage de navigateur
 *   (échoue sous Node) ; SANS nom → PGlite ouvre une base en mémoire ;
 * - vide ou `memory://…` → en mémoire ; sinon → dossier sur disque.
 * En plus, `memory` seul est notre alias d'une base en mémoire.
 */
function pgliteStorage(value: string): PgliteStorage {
  const rest = value.slice(PGLITE_PREFIX.length).trim();
  if (rest === "memory") return { kind: "memory" };
  if (rest.startsWith("file://")) {
    const path = rest.slice("file://".length);
    return path ? { kind: "disk", dataDir: rest, path } : { kind: "file-without-dir", dataDir: rest };
  }
  const browser = PGLITE_BROWSER_PREFIXES.find((prefix) => rest.startsWith(prefix));
  if (browser) return rest.length > browser.length ? { kind: "browser", dataDir: rest } : { kind: "memory" };
  if (rest === "" || rest.startsWith("memory://")) return { kind: "memory" };
  return { kind: "disk", dataDir: rest, path: rest };
}

/**
 * Dossier transmis à PGlite pour une valeur `pglite:…` (déjà nettoyée), ou
 * `null` pour une base en mémoire : vide, `memory` (notre alias), tout
 * `memory://…`, et `idb://`, `opfs-ahp://`, `memfs2opfs://` sans nom. Même
 * règle que `checkDatabaseUrl` et `resolveDatabaseTarget` (`pgliteStorage`).
 * Les formes que `checkDatabaseUrl` refuse (stockage de navigateur avec un nom,
 * `file://` sans dossier) ne sont jamais transmises à PGlite ; leur reste est
 * renvoyé tel quel (pas en mémoire).
 */
export function pgliteDataDir(value: string): string | null {
  const storage = pgliteStorage(value);
  return storage.kind === "memory" ? null : storage.dataDir;
}

/**
 * Chemin sur le disque où PGlite range la base pour une valeur `pglite:…`
 * (déjà nettoyée), ou `null` si elle n'est pas sur disque : comme PGlite,
 * `file://` est retiré (`pglite:file://./x` → `./x`). Sert à préparer le
 * dossier parent (`ensurePgliteParentDir`). Même règle (`pgliteStorage`).
 */
export function pgliteDiskPath(value: string): string | null {
  const storage = pgliteStorage(value);
  return storage.kind === "disk" ? storage.path : null;
}

/**
 * Vérifie `DATABASE_URL` et renvoie la valeur nettoyée (espaces retirés).
 * - absente ou vide : refusée en production (la base serait en mémoire et
 *   perdue au redémarrage) ; ailleurs, chaîne vide = PGlite en mémoire
 *   (comportement de dev et de test inchangé) ;
 * - sinon, doit commencer (en minuscules) par `postgres://`, `postgresql://`
 *   ou `pglite:` ;
 * - dans tous les modes (T14zf), refusées car PGlite échouerait au démarrage
 *   sous Node : un stockage de navigateur avec un nom (`pglite:idb://<nom>`,
 *   `pglite:opfs-ahp://<nom>`, `pglite:memfs2opfs://<nom>`) et
 *   `pglite:file://` sans dossier ;
 * - en production, une PGlite EN MÉMOIRE (`pglite:`, `pglite:memory`,
 *   `pglite:memory://<nom>`, stockage de navigateur sans nom) est refusée ;
 *   `pglite:<dossier>` reste accepté (tests de bout en bout).
 * « Production » : `NODE_ENV` sans tenir compte de la casse ni des espaces
 * (`isProductionEnv`, T14zf).
 */
export function checkDatabaseUrl(
  url: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): string {
  const value = url?.trim() ?? "";
  const production = isProductionEnv(nodeEnv);
  if (value === "") {
    if (production) {
      throw new DatabaseConfigError(
        "DATABASE_URL manquant\u00a0: en production, indiquez l'adresse de la base PostgreSQL " +
          "(postgres://utilisateur:motdepasse@hote:5432/base). Sans elle, les données seraient " +
          "gardées en mémoire et perdues au redémarrage.",
      );
    }
    return "";
  }
  if (!ACCEPTED_DATABASE_PREFIXES.some((prefix) => value.startsWith(prefix))) {
    throw new DatabaseConfigError(
      `DATABASE_URL n'est pas une adresse de base acceptée${describeScheme(value)}\u00a0: elle doit commencer par ` +
        "postgres://, postgresql:// ou pglite: (en minuscules\u00a0; par exemple pglite:./.pglite/dev en local).",
    );
  }
  if (!value.startsWith(PGLITE_PREFIX)) {
    if (postgresCredentialsMisread(value)) {
      throw new DatabaseConfigError(
        "DATABASE_URL est mal lue\u00a0: l'utilisateur ou le mot de passe contient sans doute un caractère spécial (?, #, / …) " +
          "qui coupe l'adresse (dans .env.local, tout ce qui suit # est ignoré). Utilisez seulement des lettres et des chiffres, " +
          "dans PostgreSQL et dans DATABASE_URL (postgres://utilisateur:motdepasse@hote:5432/base).",
      );
    }
    return value;
  }
  const storage = pgliteStorage(value);
  if (storage.kind === "browser") {
    throw new DatabaseConfigError(
      "DATABASE_URL désigne un stockage de navigateur (idb://, opfs-ahp:// ou memfs2opfs://)\u00a0: " +
        "ce type de stockage ne marche que dans un navigateur, pas sur le serveur. Indiquez un dossier " +
        "en local (pglite:./.pglite/dev) ou l'adresse de la base PostgreSQL " +
        "(postgres://utilisateur:motdepasse@hote:5432/base).",
    );
  }
  if (storage.kind === "file-without-dir") {
    throw new DatabaseConfigError(
      "DATABASE_URL\u00a0: il manque le dossier après pglite:file://. Indiquez le dossier de la base " +
        "(par exemple pglite:./.pglite/dev en local) ou l'adresse de la base PostgreSQL " +
        "(postgres://utilisateur:motdepasse@hote:5432/base).",
    );
  }
  if (production && storage.kind === "memory") {
    throw new DatabaseConfigError(
      "DATABASE_URL\u00a0: base en mémoire refusée en production, les données seraient perdues au redémarrage. " +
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
  if (value === "") throw new DatabaseConfigError(`DATABASE_URL manquant\u00a0: aucune base n'est indiquée. ${help}`);
  if (value.startsWith(PGLITE_PREFIX) && pgliteDataDir(value) === null) {
    throw new DatabaseConfigError(
      `DATABASE_URL désigne une base en mémoire\u00a0: tout serait perdu à la fin de la commande. ${help}`,
    );
  }
  return value;
}

/** Un nom d'hôte (ou une liste `h1:5432,h2`, IPv6 entre crochets, socket encodée en %2F) : rien d'autre. */
const HOST_AFTER_AT = /^[A-Za-z0-9._~%[\]:,-]+(?:[/?]|$)/;

/**
 * Règle EXACTE de T120 : l'adresse PostgreSQL (`postgres://…` ou
 * `postgresql://…`, déjà nettoyée) est-elle toujours mal lue à cause d'un
 * caractère spécial dans l'utilisateur ou le mot de passe ?
 *
 * Le pilote (postgres.js 4.1.1, utilisé par l'app, le worker, `db:migrate`,
 * `create-admin`, `backup` et `restore`) lit ainsi l'adresse : R = le texte
 * après `://` ; A = R jusqu'au premier `/` ou `?` (un `#` ne coupe PAS A) ;
 * identifiants = A jusqu'à son DERNIER `@`, hôtes = la suite de A.
 *
 * - T169, d'abord : R sans `/`, `?` ni `@`, qui se termine par `:`
 *   (`gerant:`) → refusée. C'est ce qui reste de `postgres://gerant:#…@…` quand
 *   .env.local coupe la ligne au `#` placé au DÉBUT du mot de passe (le pilote
 *   chercherait un serveur « gerant »). Règle étroite : toute adresse avec un
 *   `/`, un `?` ou un `@` après `://` passe par les règles suivantes, comme
 *   avant.
 * - A contient un `@` : identifiants bien délimités pour le pilote (un `#` y est
 *   lu correctement, un `@` dans le mot de passe aussi) → jamais refusée.
 * - A sans `@`, refusée si l'une de ces deux formes apparaît :
 *   1. un morceau de A (séparés par des virgules), sans crochet, avec un seul
 *      `:` suivi d'autre chose que des chiffres (`gerant:ab`) : le pilote
 *      chercherait un serveur nommé « gerant:ab ». C'est ce qui reste de
 *      `postgres://gerant:ab#cd@…` quand .env.local coupe la ligne au `#`, ou
 *      de `gerant:ab?cd@…`, `gerant:ab/cd@…` ;
 *   2. plus loin dans R, un `@` suivi d'un hôte (lettres, chiffres, `. _ ~ % [ ]
 *      : , -`, jusqu'à `/`, `?` ou la fin), le premier de ce genre, qui n'est
 *      pas dans la valeur d'un paramètre (aucun `?` suivi d'un `=` avant lui),
 *      et dont le texte avant lui contient un `:` : c'est
 *      `utilisateur:motdepasse@hote` coupé par un `/` ou un `?` de
 *      l'utilisateur ou du mot de passe (`ger/ant:pw@h`, `gerant:12?ab@h`).
 * Restent acceptés comme avant : `#…` ou `?…` après l'hôte, `?options=a@b`,
 * `%23` encodé, plusieurs hôtes, une socket (`postgres:///base?host=/chemin`).
 * Limites : une base sans utilisateur dans l'adresse, avec un `:` et un `@`
 * dans le nom de base (`postgres://h:5432/a@b`) est refusée ; (T169, précisé
 * par T219) une adresse réduite à un ou plusieurs hôtes, sans `/`, `?` ni `@`,
 * qui se termine par `:` est refusée aussi, avec le message des caractères
 * spéciaux, alors que le pilote la lit bien (hôte voulu, port par défaut) :
 * `postgres://localhost:`, `postgres://127.0.0.1:`, `postgres://[::1]:`,
 * `postgres://h1:5432,h2:`, `postgres://:` (localhost),
 * `postgres://%2Fvar%2Frun%2Fpostgresql:`. Ne sont pas vus (acceptés, mal
 * lus, l'ancien message reste) :
 * - un `@` ET un `/` ou `?` dans le même mot de passe ;
 * - un mot de passe dont le début jusqu'au `#` n'a que des chiffres
 *   (`gerant:12#…` coupé en `gerant:12`, qui ressemble à un hôte et son port) ;
 * - un utilisateur avec `?` ou `/` SANS mot de passe (`postgres://ger/ant@h/base`,
 *   `postgres://ger?ant@h/base` : le pilote cherche le serveur « ger ») ;
 * - (T219) un `@` avant un `#` dans le mot de passe, ligne coupée au `#`
 *   (`postgres://gerant:a@b#c@h/base` → `postgres://gerant:a@b`) : un `@` reste
 *   avant le premier `/` ou `?`, donc acceptée, et le pilote cherche le serveur
 *   « b » (utilisateur « gerant », mot de passe « a ») ;
 * - (T219) un `#` au DÉBUT de l'utilisateur, ligne coupée au `#`
 *   (`postgres://#gerant:…` → `postgres://`) : acceptée, le pilote se rabat
 *   sur localhost ;
 * - un `/`, un `?` ou un `:` placé AVANT un `#`, ligne coupée au `#` : dans
 *   l'utilisateur (`ger/ant:ab#…` → `ger/ant:ab`, `ger?ant:ab`), au début du
 *   mot de passe ou après des chiffres seulement (`gerant:/ab`, `gerant:?ab`,
 *   `gerant:12/ab`), ou un `:` dans le mot de passe (`gerant:a:b`). En revanche
 *   `gerant:ab/cd` et `gerant:ab?cd` (lettre avant le `/` ou le `?`) restent
 *   refusés.
 */
function postgresCredentialsMisread(value: string): boolean {
  const rest = value.slice(value.indexOf("://") + 3);
  if (/^[^/?@]*:$/.test(rest)) return true;
  const end = rest.search(/[/?]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  if (authority.includes("@")) return false;
  const hostWithBadPort = authority
    .split(",")
    .some((part) => !part.startsWith("[") && /^[^:]*:[^:]*$/.test(part) && !/:\d*$/.test(part));
  if (hostWithBadPort) return true;
  for (let at = rest.indexOf("@"); at !== -1; at = rest.indexOf("@", at + 1)) {
    const before = rest.slice(0, at);
    if (/\?.*=/.test(before)) return false;
    if (HOST_AFTER_AT.test(rest.slice(at + 1))) return before.includes(":");
  }
  return false;
}

/**
 * Indique le type d'adresse reçu (« mysql », « http »…) sans rien recopier
 * d'autre : ni l'utilisateur, ni le mot de passe, ni l'hôte.
 */
function describeScheme(value: string): string {
  const scheme = /^([a-z][a-z0-9+.-]{0,19}):\/\//i.exec(value)?.[1];
  return scheme ? ` (adresse de type « ${scheme.toLowerCase()} »)` : "";
}
