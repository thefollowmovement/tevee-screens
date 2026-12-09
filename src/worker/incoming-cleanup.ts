// Nettoyage des fichiers d'envoi abandonnés (T14g). Un envoi de média écrit
// d'abord `media/incoming/<uuid>.part` puis le renomme (app : réception ;
// worker : recompression). Si le processus est tué en plein envoi, le `.part`
// reste sur le disque pour toujours : le worker les supprime ici, quand ils
// sont assez vieux pour qu'aucun envoi ne puisse encore les écrire.
//
// Le worker et l'app partagent le même stockage disque (même STORAGE_DIR, lu
// par `getStorageDir`, voir `readWorkerConfig`).
//
// Prudence : seuls les fichiers ORDINAIRES directement dans `media/incoming`,
// au nom exact `<uuid>.part` et modifiés il y a plus de
// `INCOMING_PART_MAX_AGE_MS` sont supprimés. Jamais de lien symbolique (ni le
// lien, ni sa cible), jamais de sous-dossier, rien hors de STORAGE_DIR.
import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { INCOMING_DIR, isIncomingPartName } from "@/server/media/paths";
import { resolveInStorage } from "@/server/storage";
import type { WorkerDeps } from "./deps";
import { logNamedError } from "./log-text";

/**
 * Âge minimal (date de modification) d'un `.part` avant suppression : 24 h.
 * Bien au-delà de la durée maximale d'un envoi : un `.part` est réécrit au fil
 * de la réception (300 Mo au plus) ou de la recompression (bornée par le bail
 * d'une tâche, 10 min par défaut) ; seules les vérifications ffprobe (moins
 * d'une minute) le laissent sans écriture. Un fichier modifié depuis moins
 * de 24 h est donc toujours considéré comme un envoi en cours.
 */
export const INCOMING_PART_MAX_AGE_MS = 24 * 3_600_000;

/** Fréquence du nettoyage par la boucle du worker : au démarrage, puis au plus une fois par heure. */
export const INCOMING_CLEANUP_INTERVAL_MS = 3_600_000;

export interface IncomingCleanupResult {
  /** Fichiers `.part` supprimés. */
  removed: number;
  /** Fichiers qu'on n'a pas pu examiner ou supprimer (droits…) ; les autres sont traités. */
  failed: number;
}

/** Opérations disque remplaçables dans les tests (simuler une erreur sur un fichier). */
export interface IncomingCleanupFs {
  unlink: (file: string) => Promise<void>;
}

const isNotFound = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

/** Le chemin est-il un vrai dossier (pas un lien symbolique) ? Absent → false. */
async function isRealDirectory(full: string): Promise<boolean> {
  try {
    return (await lstat(full)).isDirectory();
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/**
 * Supprime les `.part` abandonnés de `<storageDir>/media/incoming`. Dossier
 * absent (ou remplacé par un lien symbolique) : rien. Une erreur sur un
 * fichier n'arrête pas les autres.
 */
export async function removeAbandonedIncomingParts(
  storageDir: string,
  now: Date,
  options: { maxAgeMs?: number; fs?: IncomingCleanupFs } = {},
): Promise<IncomingCleanupResult> {
  const maxAgeMs = options.maxAgeMs ?? INCOMING_PART_MAX_AGE_MS;
  const remove = options.fs?.unlink ?? unlink;
  const result: IncomingCleanupResult = { removed: 0, failed: 0 };

  // `media` et `media/incoming` doivent être de vrais dossiers : un lien
  // symbolique pourrait mener hors du stockage.
  const mediaDir = resolveInStorage(storageDir, path.dirname(INCOMING_DIR));
  const dir = resolveInStorage(storageDir, INCOMING_DIR);
  if (!(await isRealDirectory(mediaDir)) || !(await isRealDirectory(dir))) return result;
  const [realRoot, realDir] = await Promise.all([realpath(storageDir), realpath(dir)]);
  if (!realDir.startsWith(realRoot + path.sep)) return result;

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return result;
    throw error;
  }
  const limit = now.getTime() - maxAgeMs;
  for (const entry of entries) {
    // `withFileTypes` ne suit pas les liens : un lien ou un dossier n'est pas « fichier ».
    if (!entry.isFile() || !isIncomingPartName(entry.name)) continue;
    const file = path.join(dir, entry.name);
    try {
      // Relu juste avant : le fichier a pu changer (envoi repris, remplacé par un lien).
      const info = await lstat(file);
      if (!info.isFile() || info.mtimeMs >= limit) continue;
      // `unlink` sur un lien ne supprimerait que le lien, jamais sa cible.
      await remove(file);
      result.removed += 1;
    } catch (error) {
      if (isNotFound(error)) continue; // disparu entre-temps (envoi terminé)
      result.failed += 1;
    }
  }
  return result;
}

/** Étape de la boucle du worker : nettoie et journalise (rien de visible pour le commerçant). */
export async function cleanIncomingParts(
  deps: Pick<WorkerDeps, "config" | "logger" | "now">,
): Promise<IncomingCleanupResult> {
  try {
    const result = await removeAbandonedIncomingParts(deps.config.storageDir, deps.now());
    if (result.removed > 0) {
      deps.logger.info(`${result.removed} fichier(s) d'envoi abandonné(s) supprimé(s).`);
    }
    if (result.failed > 0) {
      deps.logger.warn(`${result.failed} fichier(s) d'envoi abandonné(s) n'ont pas pu être supprimés.`);
    }
    return result;
  } catch (error) {
    deps.logger.error(`Nettoyage des fichiers d'envoi impossible : ${logNamedError(error)}`);
    return { removed: 0, failed: 0 };
  }
}
