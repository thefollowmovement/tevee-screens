// T14zd : la base convient-elle à la recherche de la médiathèque ?
//
// La recherche (`searchableText`, src/server/auth/repositories/media.ts) passe
// les noms par `normalize(..., NFC)` et `lower()`. `normalize` demande
// PostgreSQL 13 ou plus ET une base en UTF8 : sinon TOUTE recherche tombe en
// erreur. `lower()` suit le réglage de caractères de la base (LC_CTYPE) : en
// `C` ou `POSIX`, il ne passe pas « È » en « è » (« CRÈME » ne trouve plus
// « Crème »).
//
// On ne bloque jamais le démarrage pour ça (une panne totale serait pire
// qu'une recherche cassée) : une ligne au journal de l'app et du worker, et un
// avertissement sur /admin (docs/decisions.md, « T14zd »).
//
// Pas d'import "server-only" : chargé par l'instrumentation de Next (via
// ./migration-state.ts), hors du rendu React. Module pur, sans accès à la base.

/** Exécute une requête fixe et renvoie ses lignes (PostgreSQL ou PGlite). */
type QueryRows = (text: string) => Promise<readonly Record<string, unknown>[]>;

/**
 * Lecture unique des trois réglages. LC_CTYPE est lu dans `pg_database`
 * (`datctype` de la base courante) : le paramètre `lc_ctype` n'existe plus
 * depuis PostgreSQL 16 (`current_setting('lc_ctype')` y lève une erreur).
 */
export const DATABASE_SETTINGS_QUERY =
  "select current_setting('server_version_num') as version, current_setting('server_encoding') as encoding, " +
  "(select datctype from pg_database where datname = current_database()) as ctype";

/** Valeurs telles que lues (texte attendu ; n'importe quoi possible). */
export interface DatabaseSettings {
  version: unknown;
  encoding: unknown;
  ctype: unknown;
}

/** Version la plus ancienne qui a `normalize` (PostgreSQL 13). */
export const MIN_SERVER_VERSION_NUM = 130_000;

/**
 * Un problème par réglage. Valeur `null` : réglage illisible (vide, absent,
 * version non numérique) ; choix prudent : signalé comme un problème « à
 * vérifier », car on ne peut pas dire que la recherche marchera.
 */
export type DatabaseProblem =
  /** `version` : « 12 », « 9.6 ». */
  | { kind: "version"; version: string | null }
  | { kind: "encoding"; encoding: string | null }
  /** Majuscules accentuées pas reconnues (LC_CTYPE `C` ou `POSIX`). */
  | { kind: "uppercase"; ctype: string | null };

export type CompatibilityCheck = { ok: true; problems: DatabaseProblem[] } | { ok: false; error: unknown };

/** Nom de réglage montrable : court, sans caractère spécial (sinon « illisible »). */
function settingText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return /^[\w .@-]{1,64}$/.test(text) ? text : null;
}

/** `server_version_num` (« 120004 ») → nombre, ou `null` s'il est illisible. */
function versionNum(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== "string" || !/^\d{1,9}$/.test(value.trim())) return null;
  const n = Number(value.trim());
  return n > 0 ? n : null;
}

/** 120004 → « 12 » ; 90624 → « 9.6 » (numérotation d'avant PostgreSQL 10). */
function versionLabel(num: number): string {
  const major = Math.floor(num / 10_000);
  return num >= 100_000 ? String(major) : `${major}.${Math.floor(num / 100) % 100}`;
}

/**
 * Règles exactes (aussi dans docs/decisions.md, T14zd) :
 * - version : `server_version_num` < 130000 → problème ; illisible → problème ;
 * - encodage : `server_encoding` différent de `UTF8` (casse ignorée) → problème ;
 *   vide ou illisible → problème ;
 * - majuscules accentuées : LC_CTYPE égal à `C` ou `POSIX` (casse ignorée,
 *   espaces autour retirés) → problème ; vide ou illisible → problème. Tout le
 *   reste est accepté, dont `C.UTF-8`, `fr_FR.UTF-8`, `en_US.utf8`.
 */
export function databaseProblems(settings: DatabaseSettings): DatabaseProblem[] {
  const problems: DatabaseProblem[] = [];
  const num = versionNum(settings.version);
  if (num === null) problems.push({ kind: "version", version: null });
  else if (num < MIN_SERVER_VERSION_NUM) problems.push({ kind: "version", version: versionLabel(num) });

  const encoding = settingText(settings.encoding);
  if (encoding === null || encoding.toUpperCase() !== "UTF8") problems.push({ kind: "encoding", encoding });

  const ctype = settingText(settings.ctype);
  if (ctype === null || ["C", "POSIX"].includes(ctype.toUpperCase())) problems.push({ kind: "uppercase", ctype });
  return problems;
}

/** Lit les réglages et rend les problèmes ; ne lève jamais (panne : `ok: false`). */
export async function checkDatabaseCompatibility(query: QueryRows): Promise<CompatibilityCheck> {
  try {
    const [row] = await query(DATABASE_SETTINGS_QUERY);
    return { ok: true, problems: databaseProblems({ version: row?.version, encoding: row?.encoding, ctype: row?.ctype }) };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Ligne du journal (app et worker), en français, qui dit quoi faire. */
export function databaseProblemMessage(problem: DatabaseProblem): string {
  const restore = "puis restaurez-y une sauvegarde (guide d'installation, « Revenir en arrière »)";
  switch (problem.kind) {
    case "version":
      return problem.version === null
        ? "version de PostgreSQL illisible : vérifiez qu'il s'agit de PostgreSQL 13 ou plus (« SHOW server_version; »), sinon la recherche de la médiathèque ne marchera pas."
        : `PostgreSQL ${problem.version} : la recherche de la médiathèque ne marchera pas, passez à PostgreSQL 13 ou plus.`;
    case "encoding":
      return problem.encoding === null
        ? "encodage de la base illisible : vérifiez qu'il s'agit d'UTF8 (« SHOW server_encoding; »), sinon la recherche de la médiathèque ne marchera pas."
        : `base en ${problem.encoding} et non en UTF8 : la recherche de la médiathèque ne marchera pas. Créez une base en UTF8 (« createdb --encoding=UTF8 --template=template0 »), ${restore}.`;
    case "uppercase":
      return problem.ctype === null
        ? "réglage LC_CTYPE de la base illisible : vérifiez qu'il ne vaut ni C ni POSIX (« SELECT datctype FROM pg_database WHERE datname = current_database(); »), sinon la recherche de la médiathèque ne reconnaît pas les majuscules accentuées."
        : `base avec LC_CTYPE « ${problem.ctype} » : la recherche de la médiathèque ne reconnaît pas les majuscules accentuées (« CRÈME » ne trouve pas « Crème »). Créez une base avec « --lc-ctype=C.UTF-8 » (ou fr_FR.UTF-8), ${restore}.`;
  }
}
