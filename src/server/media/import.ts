// Import d'un fichier dans la médiathèque (appelé par l'interface, T07b).
//
// 1. Lecture en flux vers un fichier temporaire, taille contrôlée PENDANT la
//    lecture (arrêt dès que la limite est dépassée, rien n'est chargé en
//    mémoire en entier) et format reconnu par le CONTENU (premiers octets).
// 2. Si ffprobe est disponible : le fichier doit être lisible (sinon refusé).
// 3. Ligne `media` créée via la garde (client du contexte), fichier rangé sous
//    `media/<id>.<ext>`, puis job `upload_media` (vignette, recompression,
//    envoi à Xibo : faits par le worker).
import "server-only";
import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  getDataAccess,
  ValidationError,
  type AccessContext,
  type DataAccess,
  type Job,
  type Media,
} from "@/server/auth";
import { getStorageDir, resolveInStorage } from "@/server/storage";
import {
  cleanDisplayName,
  detectMediaFormat,
  EMPTY_FILE,
  FORMAT_NOT_SUPPORTED,
  MAX_VIDEO_BYTES,
  maxBytesFor,
  SNIFF_BYTES,
  tooLargeMessage,
  type MediaFormat,
} from "./formats";
import { mediaFilePath, newIncomingPath } from "./paths";
import { getMediaTools, MediaToolError, probeMedia, type MediaTools } from "./tools";

/** Fichier refusé (format, taille, fichier abîmé) : message clair, à afficher tel quel. */
export class MediaRejectedError extends ValidationError {
  override name = "MediaRejectedError";
}

export const UNREADABLE_FILE =
  "Fichier illisible : il semble abîmé ou incomplet. Réessayez avec un autre fichier.";
export const TOO_MANY_PIXELS = "Image trop grande : 100 millions de pixels au maximum.";
/** Au-delà, la fabrication de la vignette et l'affichage sur l'écran deviennent risqués. */
export const MAX_IMAGE_PIXELS = 100_000_000;

export interface MediaServiceDeps {
  data: DataAccess;
  /** Dossier de stockage absolu (STORAGE_DIR). */
  storageDir: string;
  tools: () => Promise<MediaTools>;
}

export function defaultMediaDeps(): MediaServiceDeps {
  return { data: getDataAccess(), storageDir: getStorageDir(), tools: getMediaTools };
}

export interface ImportMediaInput {
  /** Nom d'origine : affichage seulement (nettoyé), jamais utilisé comme chemin. */
  fileName: string;
  stream?: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;
  buffer?: Uint8Array;
  /** Type annoncé par le navigateur : NON fiable, ignoré (le contenu décide). */
  declaredType?: string | null;
}

export interface ImportMediaResult {
  media: Media;
  job: Job;
}

async function* chunksOf(input: ImportMediaInput): AsyncGenerator<Uint8Array> {
  if (input.buffer !== undefined) {
    if (!(input.buffer instanceof Uint8Array)) throw new ValidationError("Fichier invalide.");
    yield input.buffer;
    return;
  }
  if (!input.stream) throw new ValidationError("Aucun fichier reçu.");
  for await (const chunk of input.stream as AsyncIterable<unknown>) {
    if (!(chunk instanceof Uint8Array)) throw new ValidationError("Fichier invalide.");
    yield chunk;
  }
}

/** Contexte qui désigne un client (le média lui sera rattaché). */
function assertClientSpace(ctx: AccessContext): void {
  const clientId = ctx?.role === "client" ? ctx.clientId : ctx?.actingAsClientId;
  if (!clientId) {
    throw new ValidationError("Ouvrez l'espace d'un client pour importer un média.");
  }
}

/**
 * Reçoit le fichier dans `incoming` en contrôlant format et taille au fil de
 * la lecture. Renvoie le format reconnu et la taille. En cas de refus, le
 * fichier temporaire est supprimé et la lecture du flux arrêtée.
 */
async function receive(
  input: ImportMediaInput,
  file: string,
): Promise<{ format: MediaFormat; size: number }> {
  await mkdir(path.dirname(file), { recursive: true });
  const handle = await open(file, "wx");
  try {
    let head = new Uint8Array(0);
    let pending: Uint8Array[] = [];
    let format: MediaFormat | null = null;
    let limit = MAX_VIDEO_BYTES;
    let size = 0;
    for await (const chunk of chunksOf(input)) {
      if (chunk.length === 0) continue;
      size += chunk.length;
      if (!format) {
        if (head.length < SNIFF_BYTES) {
          const merged = new Uint8Array(Math.min(SNIFF_BYTES, head.length + chunk.length));
          merged.set(head);
          merged.set(chunk.subarray(0, merged.length - head.length), head.length);
          head = merged;
        }
        pending.push(chunk);
        if (head.length < SNIFF_BYTES) continue;
        format = detectMediaFormat(head);
        if (!format) throw new MediaRejectedError(FORMAT_NOT_SUPPORTED);
        limit = maxBytesFor(format.kind);
        if (size > limit) throw new MediaRejectedError(tooLargeMessage(format.kind));
        for (const part of pending) await handle.write(part);
        pending = [];
        continue;
      }
      if (size > limit) throw new MediaRejectedError(tooLargeMessage(format.kind));
      await handle.write(chunk);
    }
    if (size === 0) throw new MediaRejectedError(EMPTY_FILE);
    if (!format) {
      // Fichier plus court que la zone d'identification.
      format = detectMediaFormat(head);
      if (!format) throw new MediaRejectedError(FORMAT_NOT_SUPPORTED);
      for (const part of pending) await handle.write(part);
    }
    return { format, size };
  } finally {
    await handle.close();
  }
}

/** Contrôle du contenu avec ffprobe (si présent) : fichier lisible, image pas démesurée. */
async function checkReadable(tools: MediaTools, file: string, format: MediaFormat): Promise<void> {
  if (!tools.ffprobe) return;
  let probe;
  try {
    probe = await probeMedia(tools.ffprobe, file);
  } catch (error) {
    if (error instanceof MediaToolError && !error.timedOut) throw new MediaRejectedError(UNREADABLE_FILE);
    throw error;
  }
  if (!probe.hasVideo || probe.width === null || probe.height === null) {
    throw new MediaRejectedError(UNREADABLE_FILE);
  }
  if (format.kind === "image" && probe.width * probe.height > MAX_IMAGE_PIXELS) {
    throw new MediaRejectedError(TOO_MANY_PIXELS);
  }
}

/**
 * Importe un fichier pour le client du contexte. Refus (format, taille,
 * fichier abîmé) : `MediaRejectedError` avec un message clair en français.
 */
export async function importMedia(
  ctx: AccessContext,
  input: ImportMediaInput,
  deps: MediaServiceDeps = defaultMediaDeps(),
): Promise<ImportMediaResult> {
  assertClientSpace(ctx);
  const name = cleanDisplayName(input.fileName);
  const incoming = resolveInStorage(deps.storageDir, newIncomingPath());
  let finalFile: string | undefined;
  let created: Media | undefined;
  try {
    const { format, size } = await receive(input, incoming);
    await checkReadable(await deps.tools(), incoming, format);

    created = await deps.data.media.create(ctx, {
      name,
      type: format.kind,
      sizeBytes: size,
      mimeType: format.mimeType,
    });
    const relative = mediaFilePath(created);
    if (!relative) throw new Error("Chemin de média invalide.");
    finalFile = resolveInStorage(deps.storageDir, relative);
    await mkdir(path.dirname(finalFile), { recursive: true });
    await rename(incoming, finalFile);

    const job = await deps.data.jobs.create(ctx, {
      type: "upload_media",
      clientId: created.clientId,
      payload: { mediaId: created.id },
    });
    return { media: created, job };
  } catch (error) {
    await rm(incoming, { force: true }).catch(() => undefined);
    if (finalFile) await rm(finalFile, { force: true }).catch(() => undefined);
    if (created) await deps.data.media.delete(ctx, created.id).catch(() => undefined);
    throw error;
  }
}
