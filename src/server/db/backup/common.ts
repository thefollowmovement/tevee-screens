// Outils communs à la sauvegarde et à la restauration (T64). Réservé aux
// scripts `npm run backup` et `npm run restore`.
//
// Règles suivies partout ici :
// - le mot de passe de la base ne passe que par l'environnement des programmes
//   de PostgreSQL (PGPASSWORD), jamais dans leurs arguments (visibles dans `ps`) ;
// - le texte de PostgreSQL n'est jamais affiché (il peut citer l'adresse ou
//   l'utilisateur) : il est seulement trié pour choisir une explication.
import "server-only";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readdir, realpath, stat, statfs } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import postgres from "postgres";
import { INCOMING_DIR, mediaFilePath } from "@/server/media/paths";
import { checkPersistentDatabaseUrl, DatabaseConfigError } from "../database-url";
import { describeDatabaseError, readMigrationState, type MigrationState } from "../migration-state";

/** Refus ou échec expliqué en français, sans secret : affichable tel quel. */
export class BackupError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BackupError";
  }
}

export const DUMP_FILE = "base.dump";
export const FILES_FOLDER = "fichiers";
export const MANIFEST_FILE = "controle.json";

// --- Erreurs -----------------------------------------------------------------

function codeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : null;
}

export const isMissing = (error: unknown) => codeOf(error) === "ENOENT";

const NO_SPACE =
  "il n'y a plus assez de place sur le disque. Supprimez de gros fichiers inutiles ou agrandissez le disque, puis recommencez. Supprimer d'anciennes sauvegardes libère souvent peu de place\u00a0: elles partagent leurs fichiers inchangés.";

export const isAbort = (error: unknown) => (error as { name?: unknown } | null)?.name === "AbortError";

/** Explication affichable de n'importe quelle erreur de ces deux commandes. */
export function describeBackupError(error: unknown): string {
  if (error instanceof BackupError || error instanceof DatabaseConfigError) return error.message;
  if (isAbort(error)) return "commande interrompue.";
  const code = codeOf(error);
  if (code === "ENOSPC" || code === "EDQUOT") return NO_SPACE;
  // Seulement les chemins de nos dossiers : aucun secret.
  const file = (error as { path?: unknown } | null)?.path;
  const where = typeof file === "string" ? `\u00a0: ${file}` : "";
  if (code === "EACCES" || code === "EPERM") {
    return `droits insuffisants sur un fichier ou un dossier${where}. Lancez la commande avec l'utilisateur de l'application (« tevee » dans le guide).`;
  }
  if (code === "EROFS") return `le disque est en lecture seule${where}.`;
  if (code === "ENOENT") return `fichier ou dossier introuvable${where}.`;
  return `erreur inattendue${code ? ` (code ${code})` : ""}${where}.`;
}

// --- Base de données -----------------------------------------------------------

/** Adresse PostgreSQL vérifiée ; toute autre base est refusée. */
export function requirePostgresUrl(url: string | undefined, command: "sauvegarde" | "restauration"): string {
  if (url?.trim().startsWith("pglite:")) {
    throw new BackupError(
      `la ${command} est réservée à PostgreSQL. DATABASE_URL désigne une base d'essai embarquée (pglite:).`,
    );
  }
  return checkPersistentDatabaseUrl(url);
}

const SSL_MODES = new Set(["disable", "allow", "prefer", "require", "verify-ca", "verify-full"]);
/** Le reste de l'environnement (secrets de .env.local, réglages PG* étrangers) n'est pas transmis. */
const PASSED_ENV = ["PATH", "HOME", "TMPDIR", "LD_LIBRARY_PATH", "PGPASSFILE", "PGSSLROOTCERT", "PGSSLCERT", "PGSSLKEY"];

/**
 * Environnement de pg_dump et pg_restore. L'adresse est lue par le même pilote
 * que l'application : les deux comprennent toujours la même base.
 */
export function postgresToolEnv(url: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
  let options;
  try {
    options = postgres(url, { max: 1 }).options;
  } catch (error) {
    throw new BackupError(describeDatabaseError(error));
  }
  const result: Record<string, string> = { LC_ALL: "C", PGCONNECT_TIMEOUT: "10" };
  for (const name of PASSED_ENV) if (env[name]) result[name] = env[name];
  result.PGHOST = options.path ? path.dirname(String(options.path)) : options.host.join(",");
  result.PGPORT = options.port.join(",");
  if (typeof options.user === "string") result.PGUSER = options.user;
  if (options.database) result.PGDATABASE = options.database;
  if (typeof options.pass === "string" && options.pass) result.PGPASSWORD = options.pass;
  if (typeof options.ssl === "string" && SSL_MODES.has(options.ssl)) result.PGSSLMODE = options.ssl;
  return result;
}

export interface DatabaseInfo {
  serverMajor: number;
  sizeBytes: number;
  /** Tables, vues, types et schémas qui ne viennent pas de PostgreSQL : 0 = base vide. */
  objects: number;
  /** Date (`when`) de la dernière migration ; `null` : pas une base de l'application. */
  lastMigration: number | null;
  migrations: MigrationState;
  /** Fichiers (relatifs à STORAGE_DIR) dont la base a besoin. */
  mediaFiles: string[];
  otherFiles: string[];
}

const OWN_SCHEMA = "n.nspname <> 'information_schema' and n.nspname !~ '^pg_'";

/** Lecture seule, sur une connexion fermée aussitôt. */
export async function inspectDatabase(url: string): Promise<DatabaseInfo> {
  let client: ReturnType<typeof postgres> | undefined;
  try {
    client = postgres(url, { max: 1, connect_timeout: 10, onnotice: () => {} });
    const rows = async (text: string) => [...(await client!.unsafe(text))] as Record<string, unknown>[];
    const [base] = await rows(
      `select current_setting('server_version_num')::int / 10000 as major,
              pg_database_size(current_database())::float8 as size,
              ((select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where ${OWN_SCHEMA})
             + (select count(*) from pg_type t join pg_namespace n on n.oid = t.typnamespace where ${OWN_SCHEMA})
             + (select count(*) from pg_namespace n where ${OWN_SCHEMA} and n.nspname <> 'public'))::int as objects,
              to_regclass('drizzle.__drizzle_migrations') is not null as migrated,
              to_regclass('public.media') is not null as media,
              to_regclass('public.screens') is not null as screens`,
    );
    const migrations = await readMigrationState(rows);
    const [last] = base!.migrated ? await rows("select max(created_at)::float8 as last from drizzle.__drizzle_migrations") : [];
    // Lues en « to_jsonb » : une base plus ancienne peut ne pas avoir toutes les colonnes.
    const media = base!.media
      ? await rows("select id, to_jsonb(m)->>'mime_type' as mime, to_jsonb(m)->>'thumbnail_path' as thumbnail from public.media m")
      : [];
    const screens = base!.screens
      ? await rows("select to_jsonb(s)->>'last_screenshot_path' as screenshot from public.screens s")
      : [];
    const texts = (values: unknown[]) => values.filter((value): value is string => typeof value === "string" && value !== "");
    return {
      serverMajor: Number(base!.major),
      sizeBytes: Number(base!.size),
      objects: Number(base!.objects),
      lastMigration: typeof last?.last === "number" ? last.last : null,
      migrations,
      mediaFiles: texts(media.map((row) => mediaFilePath({ id: String(row.id), mimeType: String(row.mime) }))),
      otherFiles: texts([...media.map((row) => row.thumbnail), ...screens.map((row) => row.screenshot)]),
    };
  } catch (error) {
    throw new BackupError(describeDatabaseError(error));
  } finally {
    await client?.end({ timeout: 5 }).catch(() => {});
  }
}

// --- Programmes de PostgreSQL ----------------------------------------------------

export interface ToolResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type RunTool = (
  command: "pg_dump" | "pg_restore",
  args: string[],
  options: { env: Record<string, string>; signal?: AbortSignal },
) => Promise<ToolResult>;

const MAX_OUTPUT = 64 * 1024;

/**
 * Le programme a-t-il été arrêté, et non en échec (T71) ? Ctrl+C dans un
 * terminal le touche aussi : sa fin peut être vue avant notre propre arrêt.
 * « terminated by user » : réponse de pg_dump et pg_restore à Ctrl+C (code 1).
 */
export const wasInterrupted = (result: ToolResult, signal?: AbortSignal) =>
  result.code !== 0 && (signal?.aborted === true || result.code === null || /terminated by user/i.test(result.stderr));

export const runTool: RunTool = (command, args, { env, signal }) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      // Juste nos variables, pas le type de Next qui impose NODE_ENV.
      env: env as NodeJS.ProcessEnv,
      signal,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const) {
      child[name].setEncoding("utf8").on("data", (text: string) => {
        if (output[name].length < MAX_OUTPUT) output[name] += text;
      });
    }
    child.on("error", (error) => {
      // Interruption : attendre la vraie fin du programme (« close ») avant le ménage.
      if (!isAbort(error)) reject(error);
    });
    child.on("close", (code) => {
      // Fini normalement malgré l'arrêt demandé : c'est une réussite, l'appelant doit le savoir (T71).
      if (signal?.aborted && code !== 0) reject(Object.assign(new Error("Interrompu."), { name: "AbortError" }));
      else resolve({ code, ...output });
    });
  });

/** Version majeure de pg_dump ou pg_restore ; refus clair s'il manque. */
export async function toolMajor(run: RunTool, command: "pg_dump" | "pg_restore", env: Record<string, string>): Promise<number> {
  const result = await run(command, ["--version"], { env }).catch(() => null);
  const major = result?.code === 0 ? /\(PostgreSQL\) (\d+)/.exec(result.stdout)?.[1] : undefined;
  if (!major) {
    throw new BackupError(
      `le programme « ${command} » est introuvable ou ne marche pas. Installez-le\u00a0: « sudo apt install postgresql-client ».`,
    );
  }
  return Number(major);
}

export function tooOldMessage(command: "pg_dump" | "pg_restore", major: number, needed: number): string {
  return `« ${command} » est trop ancien (version ${major}, il faut la version ${needed} ou plus récente). Installez-la\u00a0: « sudo apt install postgresql-client-${needed} ».`;
}

/** Explication d'un échec de pg_dump ou pg_restore, sans recopier son texte. */
export function describeToolFailure(command: "pg_dump" | "pg_restore", result: ToolResult): string {
  const text = result.stderr;
  if (/No space left on device|Disk quota exceeded/i.test(text)) return NO_SPACE;
  if (/server version mismatch|unsupported version/i.test(text)) {
    return `« ${command} » est trop ancien pour cette base ou cette sauvegarde. Installez une version plus récente de « postgresql-client ».`;
  }
  // Commande inconnue de ce serveur : écrite par un PostgreSQL plus récent que lui.
  if (command === "pg_restore" && /unrecognized configuration parameter/i.test(text)) {
    return "la sauvegarde (ou « pg_restore ») vient d'un PostgreSQL plus récent que ce serveur. Installez sur ce serveur la même version, ou une plus récente.";
  }
  if (/authentication failed|no password supplied|no pg_hba\.conf entry/i.test(text)) {
    return "PostgreSQL refuse la connexion. Vérifiez l'utilisateur et le mot de passe dans DATABASE_URL.";
  }
  if (/permission denied|must be owner/i.test(text)) {
    return "droits insuffisants sur la base. L'utilisateur de DATABASE_URL doit en être propriétaire.";
  }
  if (/connection to server|could not connect|server closed the connection|terminating connection/i.test(text)) {
    return "la base de données ne répond pas ou plus. Vérifiez que PostgreSQL est démarré, puis recommencez.";
  }
  return `« ${command} » a échoué (code ${result.code ?? "inconnu"}).`;
}

// --- Fichiers ------------------------------------------------------------------

export interface StoredFile {
  /** Chemin relatif au dossier parcouru, avec des « / ». */
  relative: string;
  size: number;
  mtimeMs: number;
}

/** Dossier du système à la racine d'un disque, réservé à root : pas à nous, jamais lu ni compté. */
export const isSystemFolder = (relative: string) => relative === "lost+found";

/** Non sauvegardés : fichiers provisoires de l'application (envoi en cours, écriture atomique de `storeFile`), dossier du système. */
export function isNotSaved(relative: string): boolean {
  return isSystemFolder(relative) || relative === INCOMING_DIR || relative.startsWith(`${INCOMING_DIR}/`) || /\.\d+\.tmp$/.test(relative);
}

/**
 * Fichiers ordinaires d'un dossier, triés. Jamais à travers un lien symbolique :
 * liens et fichiers spéciaux sont comptés dans `ignored`. Ce qui disparaît
 * pendant le parcours est simplement absent de la liste.
 */
export async function listFiles(
  root: string,
  skip: (relative: string) => boolean = () => false,
): Promise<{ files: StoredFile[]; bytes: number; ignored: number }> {
  const files: StoredFile[] = [];
  let ignored = 0;
  async function walk(folder: string): Promise<void> {
    const entries = await readdir(path.join(root, folder), { withFileTypes: true }).catch((error: unknown) => {
      if (folder !== "" && isMissing(error)) return [];
      throw error;
    });
    for (const entry of entries) {
      const relative = folder ? `${folder}/${entry.name}` : entry.name;
      if (skip(relative)) continue;
      if (entry.isDirectory()) {
        await walk(relative);
        continue;
      }
      const info = await lstat(path.join(root, relative)).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      if (!info) continue;
      if (info.isFile()) files.push({ relative, size: info.size, mtimeMs: info.mtimeMs });
      else ignored += 1;
    }
  }
  await walk("");
  files.sort((a, b) => (a.relative < b.relative ? -1 : 1));
  return { files, bytes: files.reduce((sum, file) => sum + file.size, 0), ignored };
}

/** Attend que le fichier (ou le dossier) soit vraiment écrit sur le disque. */
export async function flushToDisk(target: string): Promise<void> {
  const handle = await open(target, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function sha256File(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Vrai chemin d'un dossier existant, ou `null` s'il n'existe pas ou n'est pas un dossier. */
export async function realDirectory(folder: string): Promise<string | null> {
  try {
    const real = await realpath(folder);
    return (await lstat(real)).isDirectory() ? real : null;
  } catch (error) {
    if (isMissing(error) || codeOf(error) === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * Lancée avec sudo, la commande laisserait des fichiers que « tevee » ne pourrait plus ni lire ni supprimer.
 * `missing` : dossier à créer (T71). Rien ne dit à qui il doit appartenir : root ne le crée jamais.
 */
export async function refuseRoot(folder: string, command: "sauvegarde" | "restauration", missing = false): Promise<void> {
  if (process.getuid?.() !== 0) return;
  const wrongUser = `ne lancez pas la ${command} avec sudo\u00a0: utilisez l'utilisateur de l'application (« sudo -iu tevee »).`;
  if (missing) {
    throw new BackupError(`${wrongUser} Le dossier des fichiers (STORAGE_DIR) n'existe pas\u00a0: ${folder}. Rien n'a été créé.`);
  }
  if ((await stat(folder)).uid !== 0) throw new BackupError(wrongUser);
}

/** `child` est-il `parent` ou quelque part dedans ? (chemins réels) */
export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export async function freeBytes(folder: string): Promise<number> {
  const info = await statfs(folder);
  return info.bavail * info.bsize;
}

/** 1536000 → « 1,5 Mo ». */
export function formatBytes(bytes: number): string {
  const units = ["o", "Ko", "Mo", "Go", "To"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value.toLocaleString("fr-FR", { maximumFractionDigits: unit === 0 ? 0 : 1 })} ${units[unit]}`;
}

export const plural = (count: number) => (count > 1 ? "s" : "");

// --- Une seule commande à la fois ---------------------------------------------------

/**
 * Verrou « une seule à la fois » sur un dossier : une prise locale Linux au nom
 * abstrait (aucun fichier créé). Le système la libère lui-même à la fin du
 * processus, même tué net : il n'y a jamais de vieux verrou à nettoyer.
 */
export async function lockFolder(realFolder: string, busyMessage: string): Promise<() => Promise<void>> {
  if (process.platform !== "linux") throw new BackupError("cette commande marche seulement sur un serveur Linux.");
  const key = createHash("sha256").update(realFolder).digest("hex").slice(0, 32);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error) => reject(codeOf(error) === "EADDRINUSE" ? new BackupError(busyMessage) : error));
    server.listen(`\0tevee-screens-sauvegarde-${key}`, resolve);
  });
  server.unref();
  return () => new Promise((resolve) => server.close(() => resolve()));
}

// --- Fichier de contrôle ------------------------------------------------------------

export interface Manifest {
  format: 1;
  /** Début de la sauvegarde (UTC). */
  date: string;
  /** Même instant, lisible, heure de Paris. */
  heureDeParis: string;
  derniereMigration: number;
  /** Version de PostgreSQL du programme qui a écrit la base. */
  versionPgDump: number;
  /** Version de PostgreSQL du serveur sauvegardé ; absente des sauvegardes d'avant T71. */
  versionServeur?: number;
  base: { octets: number; sha256: string };
  fichiers: { nombre: number; octets: number };
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Lit un fichier de contrôle ; `null` s'il manque, n'est pas un vrai fichier, ou n'est pas de nous. */
export async function readManifest(folder: string): Promise<Manifest | null> {
  let value: Partial<Manifest> | null;
  try {
    const file = path.join(folder, MANIFEST_FILE);
    const info = await lstat(file);
    if (!info.isFile() || info.size > 100_000) return null;
    const handle = await open(file, "r");
    try {
      value = JSON.parse(await handle.readFile("utf8")) as Partial<Manifest> | null;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof SyntaxError || codeOf(error) !== null) return null;
    throw error;
  }
  const valid =
    typeof value === "object" &&
    value !== null &&
    value.format === 1 &&
    typeof value.date === "string" &&
    Number.isFinite(Date.parse(value.date)) &&
    isCount(value.derniereMigration) &&
    isCount(value.versionPgDump) &&
    (value.versionServeur === undefined || isCount(value.versionServeur)) &&
    isCount(value.base?.octets) &&
    /^[0-9a-f]{64}$/.test(String(value.base?.sha256)) &&
    isCount(value.fichiers?.nombre) &&
    isCount(value.fichiers?.octets);
  return valid ? (value as Manifest) : null;
}
