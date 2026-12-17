// Petites vérifications disque communes aux nettoyages du worker : fichiers
// d'envoi abandonnés (T14g, `incoming-cleanup.ts`) et fichiers orphelins du
// stockage (T35, `orphan-files-cleanup.ts`).
import { lstat } from "node:fs/promises";

/** L'erreur est-elle « fichier ou dossier absent » (`ENOENT`) ? */
export const isNotFound = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

/** Le chemin est-il un vrai dossier (pas un lien symbolique) ? Absent → false. */
export async function isRealDirectory(full: string): Promise<boolean> {
  try {
    return (await lstat(full)).isDirectory();
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}
