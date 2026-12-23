// Sauvegarde de la base PostgreSQL et des fichiers (`npm run backup`, T64),
// pendant que l'application tourne.
//
// Ordre : la base d'abord, les fichiers ensuite. Un fichier ajouté entre les
// deux est en trop, sans gravité ; l'inverse donnerait un média sans fichier.
//
// Tout est écrit dans un dossier provisoire, renommé à la fin : un dossier au
// nom définitif est toujours complet. Un fichier déjà présent dans la
// sauvegarde précédente est lié (lien physique) au lieu d'être recopié :
// supprimer une sauvegarde ne touche jamais les autres.
import "server-only";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, copyFile, link, lstat, mkdir, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { isFresh } from "@/server/health/rules";
import { getStorageDir } from "@/server/storage";
import {
  BackupError,
  describeBackupError,
  describeToolFailure,
  DUMP_FILE,
  FILES_FOLDER,
  flushToDisk,
  formatBytes,
  freeBytes,
  inspectDatabase,
  isInside,
  isMissing,
  isNotSaved,
  listFiles,
  lockFolder,
  MANIFEST_FILE,
  postgresToolEnv,
  readManifest,
  realDirectory,
  refuseRoot,
  requirePostgresUrl,
  runTool,
  sha256File,
  toolMajor,
  tooOldMessage,
  wasInterrupted,
  type Manifest,
  type StoredFile,
} from "./common";

export const DEFAULT_KEEP_DAYS = 14;
const DAY_MS = 24 * 3_600_000;

/** Nom exact d'une sauvegarde terminée (voir `backupName`). */
const BACKUP_NAME = /^sauvegarde-\d{4}-\d{2}-\d{2}-\d{2}h(bis)?\d{2}(-([2-9]|[1-9]\d+))?$/;
/** Nom exact d'un dossier provisoire. */
export const PARTIAL_NAME = /^\.en-cours-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const PARIS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Paris",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

function parisParts(date: Date) {
  const parts = Object.fromEntries(PARIS.formatToParts(date).map((part) => [part.type, part.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: parts.hour!, minute: parts.minute! };
}

/**
 * Nom d'une sauvegarde, à l'heure de Paris : `sauvegarde-2026-12-17-03h30`.
 * La nuit d'octobre où 2 h revient, le second passage s'écrit `02hbis30` :
 * l'ordre alphabétique reste l'ordre du temps.
 */
export function backupName(date: Date): string {
  const { day, hour, minute } = parisParts(date);
  const before = parisParts(new Date(date.getTime() - 3_600_000));
  const repeated = before.day === day && before.hour === hour;
  return `sauvegarde-${day}-${hour}h${repeated ? "bis" : ""}${minute}`;
}

export const isBackupName = (name: string) => BACKUP_NAME.test(name);

export function readKeepDays(value: string | undefined): number {
  const text = value?.trim() ?? "";
  if (text === "") return DEFAULT_KEEP_DAYS;
  const days = /^\d{1,5}$/.test(text) ? Number(text) : 0;
  if (days < 1) {
    throw new BackupError(
      "BACKUP_KEEP_DAYS est invalide\u00a0: indiquez un nombre entier de jours, 1 au moins (14 si la ligne est absente).",
    );
  }
  return days;
}

/** Dossiers réels de la sauvegarde et des fichiers, après tous les contrôles. */
async function readFolders(env: Record<string, string | undefined>) {
  const configured = env.BACKUP_DIR?.trim() ?? "";
  if (configured === "") {
    throw new BackupError(
      "BACKUP_DIR manquant\u00a0: dans .env.local, indiquez le dossier où ranger les sauvegardes (par exemple BACKUP_DIR=/var/backups/tevee).",
    );
  }
  if (!path.isAbsolute(configured)) {
    throw new BackupError("BACKUP_DIR doit être un chemin complet, qui commence par « / » (par exemple /var/backups/tevee).");
  }
  const storageDir = await realDirectory(getStorageDir(env));
  if (!storageDir) {
    throw new BackupError(`le dossier des fichiers (STORAGE_DIR) est introuvable\u00a0: ${getStorageDir(env)}. Rien n'a été sauvegardé.`);
  }
  // Jamais créé ici : un disque de sauvegarde débranché passerait inaperçu.
  const backupDir = await realDirectory(configured);
  if (!backupDir) {
    throw new BackupError(
      `le dossier des sauvegardes (BACKUP_DIR) n'existe pas\u00a0: ${configured}. Créez-le comme dans docs/installation.md, « Sauvegarde automatique ».`,
    );
  }
  if (isInside(backupDir, storageDir) || isInside(storageDir, backupDir)) {
    throw new BackupError("BACKUP_DIR et STORAGE_DIR doivent être deux dossiers séparés, jamais l'un dans l'autre.");
  }
  await refuseRoot(backupDir, "sauvegarde");
  await access(backupDir, constants.R_OK | constants.W_OK | constants.X_OK);
  return { backupDir, storageDir };
}

interface FinishedBackup {
  folder: string;
  manifest: Manifest;
}

/** Sauvegardes terminées, de la plus ancienne à la plus récente. Tout le reste est ignoré. */
export async function listBackups(backupDir: string): Promise<FinishedBackup[]> {
  const found: FinishedBackup[] = [];
  for (const entry of await readdir(backupDir, { withFileTypes: true })) {
    // `withFileTypes` ne suit pas les liens : un lien n'est pas un dossier.
    if (!entry.isDirectory() || !isBackupName(entry.name)) continue;
    const folder = path.join(backupDir, entry.name);
    const manifest = await readManifest(folder);
    if (manifest) found.push({ folder, manifest });
  }
  return found.sort(
    (a, b) => Date.parse(a.manifest.date) - Date.parse(b.manifest.date) || (a.folder < b.folder ? -1 : 1),
  );
}

/**
 * Datée dans le futur : l'horloge était fausse quand elle a été faite, ou elle
 * l'est maintenant. Une telle sauvegarde ne compte pas comme récente et n'est
 * jamais supprimée (T71).
 */
export const isFutureBackup = ({ manifest }: FinishedBackup, now: Date) => !isFresh(new Date(manifest.date), now, Number.POSITIVE_INFINITY);

/** Restes d'une sauvegarde interrompue. À appeler sous le verrou : aucune autre n'est en cours. */
async function removeLeftovers(backupDir: string): Promise<void> {
  for (const entry of await readdir(backupDir, { withFileTypes: true })) {
    if (entry.isDirectory() && PARTIAL_NAME.test(entry.name)) {
      await rm(path.join(backupDir, entry.name), { recursive: true, force: true });
    }
  }
}

const partialFolder = (backupDir: string) => path.join(backupDir, `.en-cours-${randomUUID()}`);

/**
 * Supprime les sauvegardes plus vieilles que `keepDays`, jamais `keep` (celle
 * qui vient d'être faite). Garde toujours les `keepDays` plus récentes, quel
 * que soit leur âge : une horloge en avance les ferait toutes paraître trop
 * vieilles (T71).
 */
async function removeOldBackups(backupDir: string, keep: string, keepDays: number, now: Date): Promise<number> {
  const limit = now.getTime() - keepDays * DAY_MS;
  let removed = 0;
  const past = (await listBackups(backupDir)).filter((item) => !isFutureBackup(item, now));
  for (const { folder, manifest } of past.slice(0, -keepDays)) {
    if (folder === keep || Date.parse(manifest.date) >= limit) continue;
    // Renommée d'abord : une suppression interrompue ne laisse pas une sauvegarde incomplète sous un nom définitif.
    const partial = partialFolder(backupDir);
    await rename(folder, partial);
    await rm(partial, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/** Le même fichier dans la sauvegarde précédente (chemin, taille et date), ou `null`. */
async function findPrevious(previous: string | null, file: StoredFile): Promise<string | null> {
  if (!previous) return null;
  const candidate = path.join(previous, FILES_FOLDER, file.relative);
  try {
    const info = await lstat(candidate);
    return info.isFile() && info.size === file.size && Math.abs(info.mtimeMs - file.mtimeMs) < 1 ? candidate : null;
  } catch {
    return null; // absent ou illisible : il sera recopié
  }
}

/** Lie ou copie un fichier. `null` : supprimé par l'application entre-temps. */
async function saveFile(
  source: string,
  target: string,
  file: StoredFile,
  previous: string | null,
): Promise<{ size: number; copied: boolean } | null> {
  if (previous) {
    try {
      await link(previous, target);
      return { size: file.size, copied: false };
    } catch {
      // Liens impossibles sur ce disque : copie.
    }
  }
  try {
    await copyFile(source, target, constants.COPYFILE_EXCL);
  } catch (error) {
    if (!isMissing(error) || (await lstat(source).catch(() => null))) throw error;
    await rm(target, { force: true });
    return null;
  }
  await chmod(target, 0o600);
  const seconds = file.mtimeMs / 1000;
  await utimes(target, seconds, seconds);
  await flushToDisk(target);
  return { size: (await stat(target)).size, copied: true };
}

export interface BackupResult {
  folder: string;
  manifest: Manifest;
  /** Fichiers réellement copiés (les autres sont liés à la sauvegarde précédente). */
  copied: { count: number; bytes: number };
  /** Liens symboliques et fichiers spéciaux de STORAGE_DIR, non sauvegardés. */
  ignored: number;
  removed: number;
  /** Médias de la base sans fichier dans cette sauvegarde (T71). */
  missingMedia: number;
  /** Autres sauvegardes datées dans le futur : ni comptées, ni supprimées (T71). */
  future: string[];
  /** La sauvegarde est faite, mais le ménage des anciennes a échoué. */
  cleanupError: string | null;
}

export interface BackupOptions {
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
  /** Remplaçables dans les tests. */
  now?: () => Date;
  run?: typeof runTool;
  inspect?: typeof inspectDatabase;
  free?: typeof freeBytes;
  /** Appelé entre la copie de la base et celle des fichiers (tests). */
  afterDump?: () => Promise<void>;
}

export async function backup(options: BackupOptions): Promise<BackupResult> {
  const { env, signal, now = () => new Date(), run = runTool, inspect = inspectDatabase, free = freeBytes } = options;
  const url = requirePostgresUrl(env.DATABASE_URL, "sauvegarde");
  const keepDays = readKeepDays(env.BACKUP_KEEP_DAYS);
  const { backupDir, storageDir } = await readFolders(env);
  const toolEnv = postgresToolEnv(url, env);

  const unlock = await lockFolder(
    backupDir,
    "une autre sauvegarde est déjà en cours dans ce dossier. Attendez qu'elle finisse, puis recommencez si besoin.",
  );
  let partial: string | null = null;
  try {
    await removeLeftovers(backupDir);

    // Tous les contrôles avant d'écrire quoi que ce soit.
    const pgDumpMajor = await toolMajor(run, "pg_dump", toolEnv);
    const info = await inspect(url);
    if (info.lastMigration === null) {
      throw new BackupError(
        "la base indiquée dans DATABASE_URL est vide\u00a0: il n'y a rien à sauvegarder. Vérifiez le nom de la base. Les sauvegardes précédentes sont intactes.",
      );
    }
    if (pgDumpMajor < info.serverMajor) throw new BackupError(tooOldMessage("pg_dump", pgDumpMajor, info.serverMajor));
    const existing = await listBackups(backupDir);
    const checkedAt = now();
    const previous = (existing.filter((item) => !isFutureBackup(item, checkedAt)).at(-1) ?? existing.at(-1))?.folder ?? null;
    const before = await listFiles(storageDir, isNotSaved);
    if (before.files.length === 0 && info.mediaFiles.length > 0) {
      throw new BackupError(
        `le dossier des fichiers (STORAGE_DIR) est vide alors que la base contient des médias\u00a0: ${storageDir}. Mauvais dossier, ou disque débranché\u00a0?`,
      );
    }
    let needed = info.sizeBytes;
    for (const file of before.files) if (!(await findPrevious(previous, file))) needed += file.size;
    const available = await free(backupDir);
    if (available < needed) {
      throw new BackupError(
        `pas assez de place pour la sauvegarde\u00a0: il faut environ ${formatBytes(needed)}, il reste ${formatBytes(available)} dans ${backupDir}. ` +
          "Supprimez de gros fichiers inutiles ou agrandissez le disque (supprimer d'anciennes sauvegardes libère souvent peu de place\u00a0: elles partagent leurs fichiers inchangés). Rien n'a été écrit.",
      );
    }
    signal?.throwIfAborted();

    const startedAt = now();
    partial = partialFolder(backupDir);
    const filesDir = path.join(partial, FILES_FOLDER);
    await mkdir(partial, { mode: 0o700 });
    await mkdir(filesDir, { mode: 0o700 });

    // 1. La base. Fichier créé d'avance pour ses droits : pg_dump les garde.
    const dump = path.join(partial, DUMP_FILE);
    await writeFile(dump, "", { mode: 0o600 });
    const result = await run("pg_dump", ["--format=custom", "--no-password", `--file=${dump}`], { env: toolEnv, signal });
    if (wasInterrupted(result, signal)) throw new BackupError("commande interrompue.");
    if (result.code !== 0) throw new BackupError(describeToolFailure("pg_dump", result));
    await flushToDisk(dump);
    await options.afterDump?.();

    // 2. Les fichiers, listés APRÈS la base : ceux ajoutés entre-temps y sont aussi.
    const source = await listFiles(storageDir, isNotSaved);
    const saved = { nombre: 0, octets: 0 };
    const names = new Set<string>();
    const copied = { count: 0, bytes: 0 };
    const folders = new Set<string>([filesDir]);
    for (const file of source.files) {
      signal?.throwIfAborted();
      const target = path.join(filesDir, file.relative);
      if (!folders.has(path.dirname(target))) {
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        folders.add(path.dirname(target));
      }
      const done = await saveFile(path.join(storageDir, file.relative), target, file, await findPrevious(previous, file));
      if (!done) continue;
      saved.nombre += 1;
      names.add(file.relative);
      saved.octets += done.size;
      if (done.copied) {
        copied.count += 1;
        copied.bytes += done.size;
      }
    }

    // 3. Le fichier de contrôle, en dernier, puis le nom définitif.
    const { day, hour, minute } = parisParts(startedAt);
    const manifest: Manifest = {
      format: 1,
      date: startedAt.toISOString(),
      heureDeParis: `${day} ${hour}:${minute}`,
      derniereMigration: info.lastMigration,
      versionPgDump: pgDumpMajor,
      versionServeur: info.serverMajor,
      base: { octets: (await stat(dump)).size, sha256: await sha256File(dump, signal) },
      fichiers: saved,
    };
    const control = path.join(partial, MANIFEST_FILE);
    await writeFile(control, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await flushToDisk(control);
    for (const folder of [...folders, partial]) await flushToDisk(folder);
    signal?.throwIfAborted();

    const name = backupName(startedAt);
    let folder = path.join(backupDir, name);
    // Sous le verrou, personne d'autre ne prend ce nom entre la vérification et le renommage.
    for (let n = 2; await lstat(folder).catch(() => null); n++) folder = path.join(backupDir, `${name}-${n}`);
    await rename(partial, folder);
    partial = null;
    await flushToDisk(backupDir);

    // 4. Les anciennes, seulement maintenant que celle-ci est complète.
    let removed = 0;
    let cleanupError: string | null = null;
    try {
      removed = await removeOldBackups(backupDir, folder, keepDays, startedAt);
    } catch (error) {
      cleanupError = describeBackupError(error);
    }

    // 5. Médias sans fichier. Supprimé par un commerçant pendant la sauvegarde : il n'est plus dans la base, on ne le compte pas.
    let missing = info.mediaFiles.filter((name) => !names.has(name));
    if (missing.length > 0) {
      const still = await inspect(url).catch(() => null);
      if (still) missing = missing.filter((name) => still.mediaFiles.includes(name));
    }
    const future = existing.filter((item) => isFutureBackup(item, startedAt)).map((item) => item.folder);
    return { folder, manifest, copied, ignored: source.ignored, removed, missingMedia: missing.length, future, cleanupError };
  } finally {
    if (partial) await rm(partial, { recursive: true, force: true }).catch(() => {});
    await unlock();
  }
}
