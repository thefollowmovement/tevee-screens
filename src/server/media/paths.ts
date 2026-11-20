// Chemins des fichiers d'un média, relatifs à STORAGE_DIR. Toujours déduits
// de l'identifiant du média (UUID généré par le serveur) et de son type MIME :
// jamais d'un nom de fichier fourni par l'utilisateur.
import { randomUUID } from "node:crypto";
import { isMediaFilePath } from "@/server/storage";
import { formatForMime } from "./formats";

/** Fichier du média (`media/<id>.<ext>`), ou null si l'id ou le type sont hors format. */
export function mediaFilePath(media: { id: string; mimeType: string }): string | null {
  const format = formatForMime(media.mimeType);
  if (!format) return null;
  const relative = `media/${media.id}.${format.extension}`;
  return isMediaFilePath(relative) ? relative : null;
}

/** Fichier temporaire pendant la réception d'un envoi (hors des formats servis). */
export function newIncomingPath(): string {
  return `media/incoming/${randomUUID()}.part`;
}

/** Nouveau chemin de vignette (`thumbnails/<uuid>.jpg`). */
export function newThumbnailPath(): string {
  return `thumbnails/${randomUUID()}.jpg`;
}

/** Nom stable du média dans Xibo : permet de le retrouver après une réponse perdue. */
export function xiboMediaName(mediaId: string): string {
  return `tevee-media-${mediaId}`;
}
