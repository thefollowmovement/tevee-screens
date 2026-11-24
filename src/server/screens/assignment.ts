// Attribution d'un écran à un client (ou libération), appelée par l'interface
// admin (T06b). Réservé à l'équipe Tevee hors de l'espace d'un client
// (vérifié par la garde : un client ou un admin « dans l'espace » d'un client
// est refusé).
//
// Dans UNE transaction (voir `screens.assignWithXiboJob`) : attribution (refus
// si l'écran est encore dans une campagne ou une diffusion de son client
// actuel, liste de l'écran vidée), nom affiché et capture remis à zéro, ligne
// verrouillée, tâche « prepare_screen » créée. Le worker prépare ensuite
// l'écran dans Xibo (src/worker/jobs/prepare-screen.ts) : dossier du client,
// display group, playlist (vidée du contenu de l'ancien client), layout plein
// écran, événement « toujours », puis collectNow.
import "server-only";
import {
  getDataAccess,
  ValidationError,
  type AccessContext,
  type AssignmentExpectation,
  type DataAccess,
  type ScreenAssignment,
} from "@/server/auth";
import { getStorageDir, removeStoredFile } from "@/server/storage";

export interface AssignmentOptions {
  data?: DataAccess;
  /** Dossier des fichiers stockés (défaut : STORAGE_DIR). */
  storageDir?: string;
  /**
   * Interface admin : état de l'écran vu par l'admin (client actuel, dernière
   * tâche de préparation). Écran changé entre-temps : refus ; même demande
   * déjà en cours (double clic) : la tâche existante est renvoyée.
   */
  expected?: AssignmentExpectation;
}

/** Supprime du disque l'ancienne capture (elle montre le contenu de l'ancien client). */
async function removePreviousScreenshot(result: ScreenAssignment, storageDir: string | undefined): Promise<void> {
  const previousPath = result.previous.lastScreenshotPath;
  if (!previousPath || result.screen.lastScreenshotPath === previousPath) return;
  try {
    // Ne supprime que les chemins au format généré par le serveur (vérifié par removeStoredFile).
    await removeStoredFile(storageDir ?? getStorageDir(), previousPath);
  } catch {
    // Fichier déjà absent ou disque indisponible : sans effet sur l'attribution (le chemin n'est plus référencé).
  }
}

/**
 * Attribue l'écran au client `clientId` sous le nom `displayName` et lance sa
 * préparation dans Xibo. Renvoie l'écran à jour et la tâche créée.
 */
export async function assignScreen(
  adminContext: AccessContext,
  screenId: string,
  clientId: string,
  displayName: string,
  options: AssignmentOptions = {},
): Promise<ScreenAssignment> {
  const data = options.data ?? getDataAccess();
  if (typeof clientId !== "string" || clientId === "") throw new ValidationError("Choisissez un client.");
  // Droits (admin global), client existant et actif, nom valide : vérifiés par la garde.
  const result = await data.screens.assignWithXiboJob(adminContext, screenId, clientId, {
    name: displayName,
    expected: options.expected,
  });
  await removePreviousScreenshot(result, options.storageDir);
  return result;
}

/**
 * Libère l'écran (plus aucun client) et lance son nettoyage dans Xibo : la
 * playlist de l'écran est vidée et les événements de l'ancien client retirés.
 */
export async function unassignScreen(
  adminContext: AccessContext,
  screenId: string,
  options: AssignmentOptions = {},
): Promise<ScreenAssignment> {
  const data = options.data ?? getDataAccess();
  const result = await data.screens.assignWithXiboJob(adminContext, screenId, null, { expected: options.expected });
  await removePreviousScreenshot(result, options.storageDir);
  return result;
}
