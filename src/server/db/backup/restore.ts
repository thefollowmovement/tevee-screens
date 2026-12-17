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
} from "./common";

const STAGING = ".restauration-en-cours";
const GUIDE = "Suivez docs/installation.md, « Revenir en arrière »";

const INCOMPLETE =
  "la base est restaurée, mais les fichiers remis en place ne correspondent pas à la sauvegarde (l'application tournait-elle ?). " +
  "Ne démarrez pas l'application : arrêtez tout, puis recommencez avec une base et un dossier vides.";

export interface RestoreResult {
  files: { count: number; bytes: number };
  /** Fichiers dont la base a besoin, mais absents de la sauvegarde. */
  missingMedia: number;
  missingOther: number;
  migrations: MigrationState;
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
    throw new BackupError("indiquez le dossier de la sauvegarde : npm run restore -- /chemin/de/la/sauvegarde --force-postgres");
  }
  const source = await realDirectory(path.resolve(folder));
  if (!source) throw new BackupError(`le dossier de sauvegarde est introuvable : ${path.resolve(folder)}.`);
  const manifest = await readManifest(source);
  if (!manifest) {
    throw new BackupError(`ce dossier n'est pas une sauvegarde complète (fichier de contrôle absent ou illisible) : ${source}.`);
  }
  const damaged = (what: string) =>
    new BackupError(`cette sauvegarde est abîmée (${what}) : rien n'a été restauré. Prenez une autre sauvegarde.`);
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
    throw new BackupError(`le dossier des fichiers (STORAGE_DIR) n'existe pas et ne peut pas être créé : ${configured}. ${GUIDE}.`);
  }
  await refuseRoot(parent, "restauration");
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
          `le dossier des fichiers (STORAGE_DIR) n'est pas vide : ${storageDir}. Rien n'a été modifié. ` +
            `Renommez-le et créez-en un vide, puis recommencez. ${GUIDE}.`,
        );
      }
    };
    await checkStorageEmpty();
    const toolVersion = await toolMajor(run, "pg_restore", toolEnv);
    if (toolVersion < manifest.versionPgDump) {
      throw new BackupError(tooOldMessage("pg_restore", toolVersion, manifest.versionPgDump));
    }
    if ((await inspect(url)).objects > 0) {
      throw new BackupError(
        `la base indiquée dans DATABASE_URL n'est pas vide. Rien n'a été modifié. Renommez-la et créez-en une vide, puis recommencez. ${GUIDE}.`,
      );
    }
    const available = await free(existed ? storageDir : parent);
    if (available < bytes) {
      throw new BackupError(
        `pas assez de place pour les fichiers : il faut ${formatBytes(bytes)}, il reste ${formatBytes(available)}. Rien n'a été modifié.`,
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
    );
    if (result.code !== 0) {
      const after = await inspect(url).catch(() => null);
      const state =
        after?.objects === 0
          ? "La base est restée vide : vous pouvez recommencer."
          : "Avant de recommencer, vérifiez que la base est vide (ou créez-en une nouvelle).";
      throw new BackupError(`${describeToolFailure("pg_restore", result)} ${state}`);
    }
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
    const info = await inspect(url);
    const names = new Set(present.files.map((file) => file.relative));
    const missing = (wanted: string[]) => wanted.filter((name) => !names.has(name)).length;
    return {
      files: { count: present.files.length, bytes: present.bytes },
      missingMedia: missing(info.mediaFiles),
      missingOther: missing(info.otherFiles),
      migrations: info.migrations,
    };
  } finally {
    // Échec avant la fin : on retire seulement ce que cette commande a créé.
    if (started && !restored) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      if (!existed) await rmdir(storageDir).catch(() => {});
    }
    await unlock();
  }
}
