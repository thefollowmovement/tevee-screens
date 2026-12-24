// T14zd : la base convient-elle à la recherche de la médiathèque ?
//
// La recherche (`searchableText`, src/server/auth/repositories/media.ts) passe
// les noms par `normalize(..., NFC)` et `lower()`. `normalize` demande
// PostgreSQL 13 ou plus ET une base en UTF8 : sinon TOUTE recherche tombe en
// erreur. `lower()` (et ILIKE) suit le fournisseur de langue de la base :
// `libc` (seul avant PostgreSQL 15) → réglage LC_CTYPE, qui en `C` ou `POSIX`
// ne passe pas « È » en « è » (« CRÈME » ne trouve plus « Crème ») ; `icu`
// → ICU, qui le fait toujours ; `builtin` (PostgreSQL 17) → sa locale, qui en
// `C` ne le fait pas.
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
 * Lecture unique des réglages. LC_CTYPE est lu dans `pg_database` (`datctype`
 * de la base courante) : le paramètre `lc_ctype` n'existe plus depuis
 * PostgreSQL 16 (`current_setting('lc_ctype')` y lève une erreur). Le
 * fournisseur (`datlocprovider`, PostgreSQL 15+) et la locale du fournisseur
 * `builtin` (`datlocale`, PostgreSQL 17+) passent par `to_jsonb` : sur une
 * version où la colonne n'existe pas, la valeur est `null` au lieu d'une erreur.
 */
export const DATABASE_SETTINGS_QUERY =
  "select current_setting('server_version_num') as version, current_setting('server_encoding') as encoding, " +
  "(select datctype from pg_database where datname = current_database()) as ctype, " +
  "(select to_jsonb(d) ->> 'datlocprovider' from pg_database d where d.datname = current_database()) as provider, " +
  "(select to_jsonb(d) ->> 'datlocale' from pg_database d where d.datname = current_database()) as locale";

/** Valeurs telles que lues (texte attendu ; n'importe quoi possible). */
export type DatabaseSettings = {
  version: unknown;
  encoding: unknown;
  ctype: unknown;
  /** `datlocprovider` : `c` (libc), `i` (ICU), `b` (builtin) ; absent avant PostgreSQL 15. */
  provider?: unknown;
  /** `datlocale` (PostgreSQL 17+) : locale du fournisseur `builtin`. */
  locale?: unknown;
};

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
  /** `provider: "builtin"` (T97a) : base au fournisseur builtin, le conseil n'est pas le même ; absent sinon. */
  | { kind: "encoding"; encoding: string | null; provider?: "builtin" }
  /**
   * Majuscules accentuées pas reconnues (LC_CTYPE `C` ou `POSIX`, ou locale
   * `builtin` `C`). `setting` (T97a, ex-`ctype`) : le réglage en cause, LC_CTYPE
   * (`datctype`) en libc, la locale builtin (`datlocale`) si `provider:
   * "builtin"` (T14zg) ; le conseil n'est alors pas le même. `provider` absent
   * pour libc.
   */
  | { kind: "uppercase"; setting: string | null; provider?: "builtin" };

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
 *   vide ou illisible → problème ; marqué `provider: "builtin"` si le
 *   fournisseur est `b` (T97a, pour le conseil) ;
 * - majuscules accentuées, selon le fournisseur (`provider`, casse ignorée) :
 *   - `i` (ICU) → jamais de problème (`lower()` suit ICU, pas LC_CTYPE) ;
 *   - `b` (builtin) → locale `datlocale` égale à `C` → problème ; vide ou
 *     illisible → problème ; `C.UTF-8`, `PG_UNICODE_FAST` acceptés ;
 *   - `c` (libc), absent (PostgreSQL < 15) ou inconnu → LC_CTYPE égal à `C` ou
 *     `POSIX` (casse ignorée, espaces autour retirés) → problème ; vide ou
 *     illisible → problème. Tout le reste est accepté, dont `C.UTF-8`,
 *     `fr_FR.UTF-8`, `en_US.utf8`.
 */
export function databaseProblems(settings: DatabaseSettings): DatabaseProblem[] {
  const problems: DatabaseProblem[] = [];
  const num = versionNum(settings.version);
  if (num === null) problems.push({ kind: "version", version: null });
  else if (num < MIN_SERVER_VERSION_NUM) problems.push({ kind: "version", version: versionLabel(num) });

  const provider = settingText(settings.provider)?.toLowerCase();
  const encoding = settingText(settings.encoding);
  if (encoding === null || encoding.toUpperCase() !== "UTF8") {
    problems.push(provider === "b" ? { kind: "encoding", encoding, provider: "builtin" } : { kind: "encoding", encoding });
  }

  if (provider === "b") {
    const locale = settingText(settings.locale);
    if (locale === null || locale.toUpperCase() === "C") problems.push({ kind: "uppercase", setting: locale, provider: "builtin" });
  } else if (provider !== "i") {
    const ctype = settingText(settings.ctype);
    if (ctype === null || ["C", "POSIX"].includes(ctype.toUpperCase())) problems.push({ kind: "uppercase", setting: ctype });
  }
  return problems;
}

/** Lit les réglages et rend les problèmes ; ne lève jamais (panne : `ok: false`). */
export async function checkDatabaseCompatibility(query: QueryRows): Promise<CompatibilityCheck> {
  try {
    const [row] = await query(DATABASE_SETTINGS_QUERY);
    const settings = { version: row?.version, encoding: row?.encoding, ctype: row?.ctype, provider: row?.provider, locale: row?.locale };
    return { ok: true, problems: databaseProblems(settings) };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * T96a : début de toute commande qui recrée la base avec une autre locale ou
 * un autre fournisseur de langue. `createdb` refuse de changer de locale ou de
 * fournisseur en partant de `template1` : il faut `template0`, et l'encodage
 * UTF8 est redit pour ne pas reprendre celui du serveur. T97a : sert aussi au
 * conseil d'encodage (base qui n'est pas en UTF8), par `LC_CTYPE_ADVICE` et
 * `BUILTIN_ADVICE`.
 */
const CREATEDB = "createdb --template=template0 --encoding=UTF8";

/**
 * T97a : nom de base à la fin de chaque commande `createdb` conseillée. Sans
 * nom, `createdb` lancé sous l'utilisateur `postgres` essaierait de créer la
 * base `postgres` (qui existe déjà).
 */
const NEW_DB = "<nom_de_la_nouvelle_base>";
const NEW_DB_HINT = `remplacez ${NEW_DB} par le nom de la base à créer`;

/**
 * Locale proposée en second : `C.UTF-8` vient d'abord, car `fr_FR.UTF-8` peut
 * ne pas être installée sur le serveur.
 */
const FR_LOCALE_HINT = "fr_FR.UTF-8 convient aussi à la place de C.UTF-8, si le serveur la connaît";

/** Commande libc (LC_CTYPE et, T97a, encodage), avec ses deux précisions. */
const LC_CTYPE_ADVICE = `« ${CREATEDB} --lc-ctype=C.UTF-8 ${NEW_DB} » (${NEW_DB_HINT}\u00a0; ${FR_LOCALE_HINT})`;

/** Commandes builtin, puis libc en second (T14zg ; T97a : aussi pour l'encodage d'une base builtin). */
const BUILTIN_ADVICE = `« ${CREATEDB} --locale-provider=builtin --builtin-locale=C.UTF-8 ${NEW_DB} » (ou « ${CREATEDB} --locale-provider=libc --locale=C.UTF-8 ${NEW_DB} »\u00a0; ${NEW_DB_HINT}\u00a0; ${FR_LOCALE_HINT})`;

/** Ligne du journal (app et worker), en français, qui dit quoi faire. */
export function databaseProblemMessage(problem: DatabaseProblem): string {
  const restore = "puis restaurez-y une sauvegarde (guide d'installation, « Revenir en arrière »)";
  switch (problem.kind) {
    case "version":
      return problem.version === null
        ? "version de PostgreSQL illisible\u00a0: vérifiez qu'il s'agit de PostgreSQL 13 ou plus (« SHOW server_version; »), sinon la recherche de la médiathèque ne marchera pas."
        : `PostgreSQL ${problem.version}\u00a0: la recherche de la médiathèque ne marchera pas, passez à PostgreSQL 13 ou plus.`;
    // T97a : même commande que le conseil « majuscules accentuées » du même
    // fournisseur (builtin ou libc), sinon la base recréée pourrait appeler ce
    // conseil au démarrage suivant.
    case "encoding":
      return problem.encoding === null
        ? "encodage de la base illisible\u00a0: vérifiez qu'il s'agit d'UTF8 (« SHOW server_encoding; »), sinon la recherche de la médiathèque ne marchera pas."
        : `base en ${problem.encoding} et non en UTF8\u00a0: la recherche de la médiathèque ne marchera pas. Créez une base en UTF8 avec ${problem.provider === "builtin" ? BUILTIN_ADVICE : LC_CTYPE_ADVICE}, ${restore}.`;
    case "uppercase":
      // T14zg : fournisseur builtin (PostgreSQL 17) : `--lc-ctype` n'y change
      // rien, c'est la locale builtin (`datlocale`) qui compte.
      if (problem.provider === "builtin") {
        return problem.setting === null
          ? "locale de la base illisible (fournisseur de langue « builtin »)\u00a0: vérifiez qu'elle ne vaut pas C (« SELECT datlocale FROM pg_database WHERE datname = current_database(); »), sinon la recherche de la médiathèque ne reconnaît pas les majuscules accentuées."
          : `base au fournisseur de langue « builtin » avec la locale « ${problem.setting} »\u00a0: la recherche de la médiathèque ne reconnaît pas les majuscules accentuées (« CRÈME » ne trouve pas « Crème »). Créez une base avec ${BUILTIN_ADVICE}, ${restore}.`;
      }
      return problem.setting === null
        ? "réglage LC_CTYPE de la base illisible\u00a0: vérifiez qu'il ne vaut ni C ni POSIX (« SELECT datctype FROM pg_database WHERE datname = current_database(); »), sinon la recherche de la médiathèque ne reconnaît pas les majuscules accentuées."
        : `base avec LC_CTYPE « ${problem.setting} »\u00a0: la recherche de la médiathèque ne reconnaît pas les majuscules accentuées (« CRÈME » ne trouve pas « Crème »). Créez une base avec ${LC_CTYPE_ADVICE}, ${restore}.`;
  }
}
