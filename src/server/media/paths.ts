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

/** Dossier des fichiers temporaires d'envoi, relatif à STORAGE_DIR. */
export const INCOMING_DIR = "media/incoming";

/**
 * Nom exact d'un fichier d'envoi (`<uuid>.part`, UUID en minuscules tel que
 * généré par `newIncomingPath`). Seuls ces noms sont nettoyés par le worker (T14g).
 */
const INCOMING_PART_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.part$/;

/** Le nom (sans dossier) est-il celui d'un fichier d'envoi généré par le serveur ? */
export function isIncomingPartName(name: string): boolean {
  return INCOMING_PART_NAME.test(name);
}

/** Fichier temporaire pendant la réception d'un envoi (hors des formats servis). */
export function newIncomingPath(): string {
  return `${INCOMING_DIR}/${randomUUID()}.part`;
}

/** Nouveau chemin de vignette (`thumbnails/<uuid>.jpg`). */
export function newThumbnailPath(): string {
  return `thumbnails/${randomUUID()}.jpg`;
}

/** Nom stable du média dans Xibo : permet de le retrouver après une réponse perdue. */
export function xiboMediaName(mediaId: string): string {
  return `tevee-media-${mediaId}`;
}

/**
 * T19a : nom stable, dans Xibo, de la version longue d'une vidéo (la vidéo
 * répétée, envoyée quand elle est seule dans la liste d'un écran). Dérivé de
 * l'identifiant du média : retrouvée après une réponse perdue, jamais partagée
 * entre clients (l'identifiant est propre au média, donc au client).
 */
export function xiboLoopMediaName(mediaId: string): string {
  return `${xiboMediaName(mediaId)}-boucle`;
}
