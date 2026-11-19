// Médiathèque (moteur) : import, suppression, lecture des fichiers. Côté
// serveur uniquement. L'envoi vers Xibo est fait par le worker
// (src/worker/jobs/media.ts).
import "server-only";

export { deleteMedia, describeUsage, MediaInUseError, UPLOAD_IN_PROGRESS } from "./delete";
export { openMediaFile, type MediaFileStream } from "./files";
export {
  EMPTY_FILE,
  FORMAT_NOT_SUPPORTED,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  TOO_LARGE_IMAGE,
  TOO_LARGE_VIDEO,
} from "./formats";
export {
  defaultMediaDeps,
  importMedia,
  MediaRejectedError,
  TOO_MANY_PIXELS,
  UNREADABLE_FILE,
  type ImportMediaInput,
  type ImportMediaResult,
  type MediaServiceDeps,
} from "./import";
