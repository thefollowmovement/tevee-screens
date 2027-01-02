// Lecture des fichiers d'un média pour l'interface (T07b : route qui sert la
// vignette ou le média). Le média est relu VIA LA GARDE (un autre client
// obtient « introuvable »), et le chemin est vérifié (format généré par le
// serveur, à l'intérieur de STORAGE_DIR) avant toute ouverture.
import "server-only";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { NotFoundError, type AccessContext } from "@/server/auth";
import { isMediaFilePath, isThumbnailPath, resolveInStorage } from "@/server/storage";
import { formatForMime } from "./formats";
import { assertMediaId, defaultMediaDeps, type MediaServiceDeps } from "./import";
import { mediaFilePath } from "./paths";

export interface MediaFileStream {
  stream: ReadableStream<Uint8Array>;
  contentType: string;
  sizeBytes: number;
}

/**
 * Flux de la vignette (`thumbnail`, JPEG) ou du fichier (`original`) d'un
 * média. `NotFoundError` si le média n'est pas visible, si la vignette n'existe
 * pas encore ou si le fichier manque.
 */
export async function openMediaFile(
  ctx: AccessContext,
  mediaId: string,
  kind: "thumbnail" | "original",
  deps: Pick<MediaServiceDeps, "data" | "storageDir"> = defaultMediaDeps(),
): Promise<MediaFileStream> {
  assertMediaId(mediaId);
  const media = await deps.data.media.get(ctx, mediaId);
  let relative: string | null;
  let contentType: string;
  if (kind === "thumbnail") {
    relative = isThumbnailPath(media.thumbnailPath) ? media.thumbnailPath : null;
    contentType = "image/jpeg";
  } else {
    relative = mediaFilePath(media);
    if (relative !== null && !isMediaFilePath(relative)) relative = null;
    contentType = formatForMime(media.mimeType)?.mimeType ?? "application/octet-stream";
  }
  if (!relative) throw new NotFoundError("fichier");
  let full: string;
  try {
    full = resolveInStorage(deps.storageDir, relative);
  } catch {
    throw new NotFoundError("fichier");
  }
  // `lstat` : un lien symbolique n'est pas un fichier ordinaire (refusé) ;
  // `realpath` : aucun dossier du chemin ne doit mener hors de STORAGE_DIR.
  const info = await lstat(full).catch(() => null);
  if (!info?.isFile()) throw new NotFoundError("fichier");
  const [realRoot, realFull] = await Promise.all([
    realpath(deps.storageDir).catch(() => null),
    realpath(full).catch(() => null),
  ]);
  if (!realRoot || !realFull || !realFull.startsWith(realRoot + path.sep)) throw new NotFoundError("fichier");
  // Taille lue sur le fichier OUVERT (T14f) : si le fichier est remplacé entre
  // les vérifications et l'ouverture (vidéo recompressée…), l'en-tête
  // Content-Length correspond toujours aux octets envoyés. `O_NOFOLLOW` : un
  // lien symbolique apparu entre-temps n'est pas suivi.
  const handle = await open(realFull, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!handle) throw new NotFoundError("fichier");
  let size: number;
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new NotFoundError("fichier");
    size = opened.size;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error instanceof NotFoundError ? error : new NotFoundError("fichier");
  }
  // Le flux ferme le descripteur à la fin de la lecture ou à son abandon.
  const stream = Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>;
  return { stream, contentType, sizeBytes: size };
}
