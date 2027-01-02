// Fichiers stockés par le serveur (captures d'écran, médias, vignettes) dans `STORAGE_DIR`
// (par défaut `./.storage`, ignoré par git). Les chemins enregistrés en base
// sont RELATIFS à ce dossier et toujours générés par le serveur ; à la
// lecture, `resolveInStorage` refuse tout chemin qui sortirait du dossier.
import "server-only";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_STORAGE_DIR = "./.storage";

/** Dossier de stockage (absolu). */
export function getStorageDir(env: Record<string, string | undefined> = process.env): string {
  // Dossier choisi à l'exécution : Turbopack ne doit pas tracer tout le projet.
  return path.resolve(/*turbopackIgnore: true*/ env.STORAGE_DIR?.trim() || DEFAULT_STORAGE_DIR);
}

/** Chemin absolu d'un fichier stocké ; refuse un chemin absolu ou qui sort du dossier. */
export function resolveInStorage(storageDir: string, relativePath: string): string {
  const root = path.resolve(storageDir);
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.includes("\0")) {
    throw new Error("Chemin de fichier stocké invalide.");
  }
  const full = path.resolve(root, relativePath);
  if (full === root || !full.startsWith(root + path.sep)) {
    throw new Error("Chemin de fichier stocké invalide.");
  }
  return full;
}

/** Taille maximale d'une capture d'écran acceptée (10 Mo). */
export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SCREENSHOT_PATH = new RegExp(`^screenshots/${UUID}\\.(png|jpg)$`);
const MEDIA_FILE_PATH = new RegExp(`^media/${UUID}\\.(jpg|png|webp|mp4)$`);
const THUMBNAIL_PATH = new RegExp(`^thumbnails/${UUID}\\.jpg$`);
const UUID_ONLY = new RegExp(`^${UUID}$`);

/** Identifiant au format UUID (minuscules), tel que généré par le serveur. */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_ONLY.test(value);
}

/** Fichier d'un média (`media/<uuid>.jpg|png|webp|mp4`), chemin généré par le serveur. */
export function isMediaFilePath(value: unknown): value is string {
  return typeof value === "string" && MEDIA_FILE_PATH.test(value);
}

/** Vignette d'un média (`thumbnails/<uuid>.jpg`), chemin généré par le serveur. */
export function isThumbnailPath(value: unknown): value is string {
  return typeof value === "string" && THUMBNAIL_PATH.test(value);
}

/**
 * Chemin de capture au format généré par le serveur
 * (`screenshots/<uuid>.png|jpg`). À vérifier avant de lire (T05b) ou de
 * supprimer un fichier : un chemin hors format n'est jamais utilisé.
 */
export function isScreenshotPath(value: unknown): value is string {
  return typeof value === "string" && SCREENSHOT_PATH.test(value);
}

/** Type d'image reconnu à ses premiers octets (on ne croit pas l'en-tête HTTP). */
export function detectImageType(data: Uint8Array): { extension: "png" | "jpg"; contentType: string } | null {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return { extension: "png", contentType: "image/png" };
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { extension: "jpg", contentType: "image/jpeg" };
  }
  return null;
}

/**
 * Écrit un fichier sous un nom généré par le serveur (`<dossier>/<uuid>.<ext>`)
 * de façon atomique (fichier temporaire puis renommage). Renvoie le chemin
 * relatif à enregistrer en base.
 */
export async function storeFile(
  storageDir: string,
  folder: "screenshots" | "thumbnails",
  extension: string,
  data: Uint8Array,
): Promise<string> {
  const relative = `${folder}/${randomUUID()}.${extension}`;
  const full = resolveInStorage(storageDir, relative);
  await mkdir(path.dirname(full), { recursive: true });
  const temporary = `${full}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, data);
    await rename(temporary, full);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return relative;
}

/**
 * Supprime un fichier stocké (sans erreur s'il n'existe plus). Seuls les
 * chemins au format généré par le serveur sont supprimés (captures, fichiers
 * et vignettes des médias : voir `isScreenshotPath`, `isMediaFilePath`,
 * `isThumbnailPath`) ; tout autre chemin est ignoré.
 */
export async function removeStoredFile(storageDir: string, relativePath: string | null): Promise<void> {
  if (!isScreenshotPath(relativePath) && !isMediaFilePath(relativePath) && !isThumbnailPath(relativePath)) return;
  let full: string;
  try {
    full = resolveInStorage(storageDir, relativePath);
  } catch {
    return;
  }
  await rm(full, { force: true });
}
