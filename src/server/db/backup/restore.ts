// Restauration d'une sauvegarde (`npm run restore`, T64). Ne détruit jamais
// rien : refuse une base ou un dossier de fichiers qui contient déjà quelque
// chose. C'est à la personne de renommer l'ancienne base et l'ancien dossier
// (docs/installation.md, « Revenir en arrière »).
//
// Les fichiers sont d'abord copiés dans un sous-dossier provisoire de
// STORAGE_DIR, puis la base est restaurée en une seule transaction, puis les
// fichiers prennent leur place (simple renommage). Un échec avant la fin de la
// transaction laisse donc tout comme avant : on peut recommencer.
import "server-only";
import { setTimeout as pause } from "node:timers/promises";
import { chmod, copyFile, lstat, mkdir, readdir, rename, rm, rmdir, utimes } from "node:fs/promises";
import path from "node:path";
import { getStorageDir } from "@/server/storage";
import type { MigrationState } from "../migration-state";
import {
  BackupError,
  describeToolFailure,
  DUMP_FILE,
  FILES_FOLDER,
  flushToDisk,
  formatBytes,
  freeBytes,
  inspectDatabase,
  isAbort,
  isInside,
  isSystemFolder,
  listFiles,
  lockFolder,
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
} from "./common";

const STAGING = ".restauration-en-cours";
const GUIDE = "Suivez docs/installation.md, « Revenir en arrière »";

const INCOMPLETE =
  "la base est restaurée, mais les fichiers remis en place ne correspondent pas à la sauvegarde (l'application tournait-elle\u00a0?). " +
  "Ne démarrez pas l'application\u00a0: arrêtez tout, puis recommencez avec une base et un dossier vides.";

const NOTHING_DONE = "commande interrompue\u00a0: la base est restée vide et les fichiers copiés ont été retirés. Vous pouvez recommencer.";
const UNKNOWN_STATE =
  "commande interrompue à la fin, et la base ne répond plus\u00a0: on ne sait pas si elle est restaurée. Les fichiers n'ont pas été mis en place. " +
  `Ne démarrez pas l'application\u00a0: créez une nouvelle base vide, puis recommencez. ${GUIDE}.`;
const OTHER_CONTENT =
  "commande interrompue. La base n'est plus vide, mais ne correspond pas à la sauvegarde\u00a0: un autre programme y a écrit. Les fichiers n'ont pas été mis en place. " +
  `Arrêtez l'application, créez une nouvelle base vide, puis recommencez. ${GUIDE}.`;
const IN_PLACE_UNCHECKED =
  "la base est restaurée et les fichiers sont en place, mais la base ne répond plus\u00a0: la dernière vérification n'a pas pu se faire. " +
  "Ne recommencez pas. Vérifiez que PostgreSQL est démarré, puis lancez « npm run db:migrate » avant de démarrer l'application.";

export interface RestoreResult {
  files: { count: number; bytes: number };
  /** Fichiers dont la base a besoin, mais absents de la sauvegarde. */
  missingMedia: number;
  missingOther: number;
  migrations: MigrationState;
  /** Arrêt demandé une fois la base restaurée : tout a quand même été mené au bout (T71). */
  stoppedTooLate?: true;
}

export interface RestoreOptions {
  env: Record<string, string | undefined>;
  folder: string | undefined;
  forcePostgres: boolean;
  signal?: AbortSignal;
  /** Remplaçables dans les tests. */
  run?: typeof runTool;
  inspect?: typeof inspectDatabase;
  free?: typeof freeBytes;
}

/** Vérifie la sauvegarde elle-même, sans rien écrire. */
async function checkBackup(folder: string | undefined, signal?: AbortSignal) {
  if (!folder) {
    throw new BackupError("indiquez le dossier de la sauvegarde\u00a0: npm run restore -- /chemin/de/la/sauvegarde --force-postgres");
  }
  const source = await realDirectory(path.resolve(folder));
  if (!source) throw new BackupError(`le dossier de sauvegarde est introuvable\u00a0: ${path.resolve(folder)}.`);
  const manifest = await readManifest(source);
  if (!manifest) {
    throw new BackupError(`ce dossier n'est pas une sauvegarde complète (fichier de contrôle absent ou illisible)\u00a0: ${source}.`);
  }
  const damaged = (what: string) =>
    new BackupError(`cette sauvegarde est abîmée (${what})\u00a0: rien n'a été restauré. Prenez une autre sauvegarde.`);
  const dump = path.join(source, DUMP_FILE);
  const info = await lstat(dump).catch(() => null);
  if (!info?.isFile() || info.size !== manifest.base.octets || (await sha256File(dump, signal)) !== manifest.base.sha256) {
    throw damaged("la copie de la base ne correspond pas au fichier de contrôle");
  }
  const filesDir = path.join(source, FILES_FOLDER);
  const isFolder = (await lstat(filesDir).catch(() => null))?.isDirectory() === true;
  const { files, bytes } = isFolder ? await listFiles(filesDir) : { files: [], bytes: -1 };
  if (files.length !== manifest.fichiers.nombre || bytes !== manifest.fichiers.octets) {
    throw damaged("des fichiers manquent ou ont changé");
  }
  return { source, manifest, dump, filesDir, files, bytes };
}

export async function restore(options: RestoreOptions): Promise<RestoreResult> {
  const { env, signal, run = runTool, inspect = inspectDatabase, free = freeBytes } = options;
  const url = requirePostgresUrl(env.DATABASE_URL, "restauration");
  if (!options.forcePostgres) {
    throw new BackupError("ajoutez --force-postgres à la fin de la commande pour confirmer que c'est bien la vraie base.");
  }
  const toolEnv = postgresToolEnv(url, env);
  const { source, manifest, dump, filesDir, files, bytes } = await checkBackup(options.folder, signal);

  // Créé seulement s'il manque ; retiré si la restauration échoue.
  const configured = getStorageDir(env);
  const existed = (await lstat(configured).catch(() => null)) !== null;
  const parent = await realDirectory(existed ? configured : path.dirname(configured));
  if (!parent) {
    throw new BackupError(`le dossier des fichiers (STORAGE_DIR) n'existe pas et ne peut pas être créé\u00a0: ${configured}. ${GUIDE}.`);
  }
  await refuseRoot(existed ? parent : configured, "restauration", !existed);
  const storageDir = existed ? parent : path.join(parent, path.basename(configured));
  if (isInside(storageDir, source)) throw new BackupError("STORAGE_DIR ne peut pas être dans le dossier de la sauvegarde.");
  const staging = path.join(storageDir, STAGING);

  const unlock = await lockFolder(storageDir, "une autre restauration est déjà en cours dans ce dossier.");
  let restored = false;
  let started = false;
  try {
    const checkStorageEmpty = async () => {
      const names = existed ? await readdir(storageDir) : [];
      if (names.some((name) => name !== STAGING && !isSystemFolder(name))) {
        throw new BackupError(
          `le dossier des fichiers (STORAGE_DIR) n'est pas vide\u00a0: ${storageDir}. Rien n'a été modifié. ` +
            `Renommez-le et créez-en un vide, puis recommencez. ${GUIDE}.`,
        );
      }
    };
    await checkStorageEmpty();
    const toolVersion = await toolMajor(run, "pg_restore", toolEnv);
    if (toolVersion < manifest.versionPgDump) {
      throw new BackupError(tooOldMessage("pg_restore", toolVersion, manifest.versionPgDump));
    }
    const target = await inspect(url);
    const { versionServeur } = manifest;
    if (versionServeur !== undefined && versionServeur > target.serverMajor) {
      throw new BackupError(
        `cette sauvegarde vient de PostgreSQL ${versionServeur}, plus récent que ce serveur (PostgreSQL ${target.serverMajor}). Rien n'a été modifié. ` +
          `Installez ici PostgreSQL ${versionServeur} ou plus récent, puis recommencez.`,
      );
    }
    if (target.objects > 0) {
      throw new BackupError(
        `la base indiquée dans DATABASE_URL n'est pas vide. Rien n'a été modifié. Renommez-la et créez-en une vide, puis recommencez. ${GUIDE}.`,
      );
    }
    const available = await free(existed ? storageDir : parent);
    if (available < bytes) {
      throw new BackupError(
        `pas assez de place pour les fichiers\u00a0: il faut ${formatBytes(bytes)}, il reste ${formatBytes(available)}. Rien n'a été modifié.`,
      );
    }
    signal?.throwIfAborted();

    // 1. Les fichiers, dans le sous-dossier provisoire.
    started = true;
    if (!existed) await mkdir(storageDir, { mode: 0o750 });
    await rm(staging, { recursive: true, force: true }); // reste d'une restauration interrompue
    await mkdir(staging, { mode: 0o750 });
    for (const file of files) {
      signal?.throwIfAborted();
      const target = path.join(staging, file.relative);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o750 });
      // Copie, jamais un lien : la sauvegarde doit rester indépendante.
      await copyFile(path.join(filesDir, file.relative), target);
      await chmod(target, 0o640);
      await utimes(target, file.mtimeMs / 1000, file.mtimeMs / 1000);
      await flushToDisk(target);
    }

    await checkStorageEmpty(); // rien n'est arrivé pendant la copie

    // 2. La base, en une seule transaction.
    const database = `dbname='${(toolEnv.PGDATABASE ?? "").replace(/[\\']/g, "\\$&")}'`;
    const result = await run(
      "pg_restore",
      ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges", "--no-password", `--dbname=${database}`, dump],
      { env: toolEnv, signal },
    ).catch((error: unknown) => {
      if (isAbort(error)) return null;
      throw error;
    });
    let interrupted = false;
    if (result === null || wasInterrupted(result, signal)) {
      // Arrêté : la transaction était peut-être déjà enregistrée. Seule la base
      // le dit, après un instant laissé au serveur pour finir. Elle était vide et
      // tout passe en une transaction : la dernière migration de la sauvegarde
      // présente, tout y est.
      interrupted = true;
      await pause(1000);
      const after = await inspect(url).catch(() => null);
      if (!after) throw new BackupError(UNKNOWN_STATE);
      if (after.objects === 0) throw new BackupError(NOTHING_DONE);
      if (after.lastMigration !== manifest.derniereMigration) throw new BackupError(OTHER_CONTENT);
    } else if (result.code !== 0) {
      const after = await inspect(url).catch(() => null);
      const state =
        after?.objects === 0
          ? "La base est restée vide\u00a0: vous pouvez recommencer."
          : "Avant de recommencer, vérifiez que la base est vide (ou créez-en une nouvelle).";
      // Sauvegarde d'avant T71 : la version de son serveur n'est pas connue, seulement celle de pg_dump.
      const newest = Math.max(manifest.versionPgDump, toolVersion);
      const version =
        newest > target.serverMajor
          ? ` La sauvegarde ou « pg_restore » vient de PostgreSQL ${newest}, plus récent que ce serveur (${target.serverMajor})\u00a0: c'est peut-être la cause.`
          : "";
      throw new BackupError(`${describeToolFailure("pg_restore", result)}${version} ${state}`);
    }
    // À partir d'ici, plus d'arrêt possible : finir prend un instant, et une
    // base sans ses fichiers serait pire.
    restored = true;

    // 3. Les fichiers prennent leur place.
    try {
      for (const name of await readdir(staging)) await rename(path.join(staging, name), path.join(storageDir, name));
      await rmdir(staging);
    } catch (error) {
      throw new BackupError(INCOMPLETE, { cause: error });
    }

    const present = await listFiles(storageDir, isSystemFolder);
    if (present.files.length !== manifest.fichiers.nombre || present.bytes !== manifest.fichiers.octets) {
      throw new BackupError(INCOMPLETE);
    }
    const info = await inspect(url).catch(() => {
      throw new BackupError(IN_PLACE_UNCHECKED);
    });
    const names = new Set(present.files.map((file) => file.relative));
    const missing = (wanted: string[]) => wanted.filter((name) => !names.has(name)).length;
    return {
      files: { count: present.files.length, bytes: present.bytes },
      missingMedia: missing(info.mediaFiles),
      missingOther: missing(info.otherFiles),
      migrations: info.migrations,
      ...((interrupted || signal?.aborted) && { stoppedTooLate: true as const }),
    };
  } catch (error) {
    throw isAbort(error) && !restored ? new BackupError(NOTHING_DONE) : error;
  } finally {
    // Échec avant la fin : on retire seulement ce que cette commande a créé.
    if (started && !restored) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      if (!existed) await rmdir(storageDir).catch(() => {});
    }
    await unlock();
  }
}
