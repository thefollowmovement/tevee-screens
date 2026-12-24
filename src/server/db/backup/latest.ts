// Ce que le worker regarde dans BACKUP_DIR (T71). Lecture seule : lire le vrai
// dossier prouve que la sauvegarde existe, quelle que soit la raison d'un échec.
import "server-only";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { isBackupName, isFutureBackup, listBackups, PARTIAL_NAME } from "./backup";
import { BackupError, realDirectory } from "./common";

/** Une sauvegarde commencée depuis moins longtemps que cela est peut-être encore en cours. */
const RUNNING_MAX_MS = 6 * 3_600_000;

export interface BackupsSeen {
  /** Début de la dernière sauvegarde complète, sans compter celles datées dans le futur. */
  lastAt: Date | null;
  /** Sauvegardes datées dans le futur (horloge fausse), ignorées. */
  future: number;
  /** Dossiers « sauvegarde-… » sans fichier de contrôle lisible. */
  unreadable: number;
  /** Une autre sauvegarde est peut-être en train de se faire. */
  running: boolean;
}

/** Lève si le dossier est absent ou illisible : jamais « aucune sauvegarde » à la place. */
export async function readBackups(configured: string, now: Date): Promise<BackupsSeen> {
  if (!path.isAbsolute(configured)) throw new BackupError(`BACKUP_DIR doit être un chemin complet, qui commence par « / »\u00a0: ${configured}`);
  const folder = await realDirectory(configured);
  if (!folder) throw new BackupError(`ce dossier n'existe pas\u00a0: ${configured}`);

  const entries = (await readdir(folder, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  const backups = await listBackups(folder);
  const past = backups.filter((item) => !isFutureBackup(item, now));
  const unreadable = entries.filter((entry) => isBackupName(entry.name)).length - backups.length;
  if (backups.length === 0 && unreadable > 0) {
    throw new BackupError(`aucun fichier de contrôle lisible dans les sauvegardes de ${configured} (une sauvegarde lancée avec sudo\u00a0?)`);
  }
  const last = past.at(-1);
  let running = false;
  for (const entry of entries) {
    if (!PARTIAL_NAME.test(entry.name)) continue;
    const info = await lstat(path.join(folder, entry.name)).catch(() => null);
    if (info && Math.abs(now.getTime() - info.mtimeMs) < RUNNING_MAX_MS) running = true;
  }
  return {
    lastAt: last ? new Date(last.manifest.date) : null,
    future: backups.length - past.length,
    unreadable: Math.max(0, unreadable),
    running,
  };
}
