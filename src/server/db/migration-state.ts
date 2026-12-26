// La base a-t-elle toutes les mises à jour (migrations) attendues par ce code ? (T63)
//
// Lecture seule. Utilisé au démarrage de l'app (instrumentation de Next), par
// le worker, `npm run db:migrate` et `npm run create-admin`. Pas d'import
// "server-only" : ce module est chargé par l'instrumentation, hors du rendu
// React (comme ./database-url.ts). Il n'exporte aucun accès à la base :
// seulement l'état des migrations et des messages sans adresse ni mot de passe.
//
// Le journal des migrations est IMPORTÉ dans le code (et non lu sur le
// disque) : il est donc connu de l'app construite, où que soient ses fichiers.
import postgres from "postgres";
import { checkDatabaseCompatibility, databaseProblemMessage, type CompatibilityCheck } from "./compatibility";
import { DatabaseConfigError } from "./database-url";
import journal from "../../../drizzle/meta/_journal.json";

export type MigrationState =
  /** Il manque `missing` migrations (toutes si la base est vide). */
  | { status: "late"; missing: number }
  | { status: "current" }
  /** La base vient d'une version plus récente du code (retour en arrière). */
  | { status: "newer" };

/** Dates (`when`) des migrations connues de ce code. */
export const EXPECTED_MIGRATIONS: readonly number[] = journal.entries.map((entry) => entry.when);

/**
 * Même règle que Drizzle : seule compte la date de la dernière migration
 * enregistrée ; toute migration plus récente qu'elle reste à appliquer.
 */
export function compareMigrations(
  last: number | null,
  expected: readonly number[] = EXPECTED_MIGRATIONS,
): MigrationState {
  const missing = last === null ? expected.length : expected.filter((when) => last < when).length;
  if (missing > 0) return { status: "late", missing };
  return last !== null && last > Math.max(0, ...expected) ? { status: "newer" } : { status: "current" };
}

/** Exécute une requête fixe et renvoie ses lignes (PostgreSQL ou PGlite). */
export type QueryRows = (text: string) => Promise<readonly Record<string, unknown>[]>;

/** État des migrations d'une base déjà ouverte. N'écrit rien. */
export async function readMigrationState(query: QueryRows): Promise<MigrationState> {
  const [table] = await query("select to_regclass('drizzle.__drizzle_migrations') is not null as present");
  if (table?.present !== true) return compareMigrations(null);
  const [row] = await query("select created_at from drizzle.__drizzle_migrations order by created_at desc limit 1");
  return compareMigrations(row ? Number(row.created_at) : null);
}

/**
 * État des migrations et, sur la même connexion, compatibilité de la base avec
 * la recherche de la médiathèque (T14zd ; absente des états simulés par les
 * tests : rien à signaler).
 */
export type PostgresDatabaseState = MigrationState & { compatibility?: CompatibilityCheck };

/**
 * Délai d'UN essai de lecture de la base au démarrage de l'app (T63, dont la
 * compatibilité T14zd), repris pour la lecture de compatibilité de /admin (T96a).
 */
export const DATABASE_ATTEMPT_MS = 3_000;

/** `work`, ou l'erreur ETIMEDOUT s'il n'a pas répondu après `ms` (≤ 0 : tout de suite). */
export async function withinMs<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("Délai dépassé."), { code: "ETIMEDOUT" })), Math.max(0, ms));
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * État des migrations d'une base PostgreSQL, sur une connexion à part fermée
 * aussitôt. Jamais plus long que `timeoutMs` ; lève l'erreur de connexion.
 *
 * T14zd : lit aussi la compatibilité, sauf si la base est en retard (on
 * s'arrête de toute façon). Seule la lecture des migrations peut faire lever ;
 * celle des réglages a le temps qui RESTE du même budget (le pire cas ne
 * s'allonge pas) et sa panne ou son délai dépassé donnent `ok: false`.
 */
export async function readPostgresMigrationState(url: string, timeoutMs = 10_000): Promise<PostgresDatabaseState> {
  const deadline = Date.now() + timeoutMs;
  const client = postgres(url, {
    max: 1,
    connect_timeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
    fetch_types: false,
    prepare: false,
    onnotice: () => {},
  });
  try {
    const query: QueryRows = async (text) => [...(await client.unsafe(text))];
    const state = await withinMs(readMigrationState(query), timeoutMs);
    if (state.status === "late") return state;
    const compatibility = await withinMs(checkDatabaseCompatibility(query), deadline - Date.now()).catch(
      (error: unknown): CompatibilityCheck => ({ ok: false, error }),
    );
    return { ...state, compatibility };
  } finally {
    await client.end({ timeout: 0 }).catch(() => {});
  }
}

/**
 * T14zd : lignes du journal pour la compatibilité lue au démarrage, une par
 * problème (sans « Attention : » devant). Panne de lecture : une seule ligne,
 * sans le message d'origine. Rien si tout va bien ou si rien n'a été lu.
 */
export function compatibilityLogLines(check: CompatibilityCheck | undefined): string[] {
  if (!check) return [];
  if (!check.ok) {
    return [`impossible de vérifier que la base convient à la recherche de la médiathèque\u00a0: ${describeDatabaseError(check.error)}`];
  }
  return check.problems.map(databaseProblemMessage);
}

const MIGRATE_HINT = "Dans le dossier de l'application, lancez « npm run db:migrate », puis recommencez.";

export function lateDatabaseMessage(missing: number): string {
  const count = missing > 1 ? `${missing} mises à jour n'ont pas été appliquées` : "1 mise à jour n'a pas été appliquée";
  return `La base de données est en retard sur cette version de l'application (${count}). ${MIGRATE_HINT}`;
}

export const NEWER_DATABASE_MESSAGE =
  "La base de données est plus récente que cette version de l'application (retour à une ancienne version\u00a0?). " +
  "Certaines pages peuvent mal fonctionner\u00a0: réinstallez la version récente, ou restaurez la sauvegarde faite avant la mise à jour.";

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "57P01", // arrêt du serveur
  "57P03", // le serveur démarre
  "53300", // trop de connexions
]);

/** Propriété d'une erreur, ou `undefined` si sa lecture lève (Proxy, accesseur piégé : T84a). */
export function errorField(error: unknown, field: string): unknown {
  try {
    return (error as Record<string, unknown> | null | undefined)?.[field];
  } catch {
    return undefined;
  }
}

/** Code de l'erreur, ou de sa cause (Drizzle enveloppe l'erreur de PostgreSQL). Ne lève jamais (T84a). */
export function errorCode(error: unknown): string | null {
  for (let current = error, depth = 0; typeof current === "object" && current !== null && depth < 5; depth++) {
    const code = errorField(current, "code");
    if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
    current = errorField(current, "cause");
  }
  return null;
}

/** Vrai si PostgreSQL ne répond pas (encore) : réessayer peut suffire. */
export function isDatabaseUnreachable(error: unknown): boolean {
  // ENOENT à la connexion : socket locale absente. Ailleurs, c'est un fichier qui manque.
  if (errorCode(error) === "ENOENT") return (error as { syscall?: unknown }).syscall === "connect";
  return UNREACHABLE_CODES.has(errorCode(error) ?? "");
}

/**
 * Explication en français d'une erreur de la base. Ne recopie JAMAIS le
 * message d'origine : il peut citer l'hôte, l'utilisateur, l'adresse entière
 * ou les valeurs d'une requête.
 */
export function describeDatabaseError(error: unknown): string {
  // T120 : nos propres refus (adresse, dossier des migrations) ne citent jamais l'adresse.
  if (error instanceof DatabaseConfigError) return error.message;
  const code = errorCode(error);
  const suffix = code ? ` (code ${code})` : "";
  if (code === "ENOTFOUND") {
    return `l'hôte indiqué dans DATABASE_URL est introuvable${suffix}. Vérifiez son nom. Si le mot de passe contient des caractères spéciaux (@ : / # % ?), l'adresse est mal lue\u00a0: utilisez seulement des lettres et des chiffres.`;
  }
  if (isDatabaseUnreachable(error)) {
    return `la base de données ne répond pas${suffix}. Vérifiez que PostgreSQL est démarré et que l'hôte et le port de DATABASE_URL sont justes.`;
  }
  if (code === "ENOENT") {
    return `un fichier nécessaire est introuvable${suffix}. Vérifiez que le code de l'application est complet et que MIGRATIONS_DIR est vide.`;
  }
  if (code === "28P01" || code === "28000") {
    return `PostgreSQL refuse la connexion${suffix}. Vérifiez l'utilisateur et le mot de passe dans DATABASE_URL.`;
  }
  if (code === "3D000") {
    return `la base indiquée dans DATABASE_URL n'existe pas${suffix}. Créez-la, ou corrigez son nom.`;
  }
  if (code === "42501" || code === "EACCES" || code === "EPERM") {
    return `droits insuffisants${suffix}. L'utilisateur de DATABASE_URL doit être propriétaire de la base (ou de son dossier).`;
  }
  if (code === "ERR_INVALID_URL" || error instanceof URIError) {
    return "DATABASE_URL est mal écrite. Un mot de passe avec des caractères spéciaux (@ : / # % ?) la rend illisible\u00a0: utilisez seulement des lettres et des chiffres.";
  }
  return `erreur inattendue de la base de données${suffix}.`;
}
