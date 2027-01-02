// Place libre sur le disque des fichiers (T66) : mesure, et reconnaissance
// d'une écriture refusée faute de place.
import "server-only";
import { statfs } from "node:fs/promises";
import path from "node:path";

export type MeasureFreeSpace = (folder: string) => Promise<number>;

/**
 * Octets libres pour l'application (`bavail`) sur le disque du dossier. Dossier
 * pas encore créé (STORAGE_DIR l'est au premier fichier) : disque du premier
 * dossier parent qui existe.
 */
export const measureFreeSpace: MeasureFreeSpace = async (folder) => {
  for (let current = path.resolve(/*turbopackIgnore: true*/ folder); ; current = path.dirname(current)) {
    try {
      const info = await statfs(current);
      return info.bavail * info.bsize;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || current === path.dirname(current)) throw error;
    }
  }
};

/** Disque plein, quota atteint ; 53100 : PostgreSQL n'a plus de place (souvent le même disque). */
const DISK_FULL_CODES = new Set<unknown>(["ENOSPC", "EDQUOT", "53100"]);

/** L'erreur (ou sa cause) est-elle « plus de place sur le disque » ? */
export function isDiskFullError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (DISK_FULL_CODES.has(code)) return true;
    current = cause;
  }
  return false;
}
