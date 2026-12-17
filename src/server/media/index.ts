// Médiathèque (moteur) : import, suppression, lecture des fichiers. Côté
// serveur uniquement. L'envoi vers Xibo est fait par le worker
// (src/worker/jobs/media.ts).
import "server-only";

export { deleteMedia, describeUsage, describeUsageIn, MediaInUseError, UPLOAD_IN_PROGRESS } from "./delete";
export { openMediaFile, type MediaFileStream } from "./files";
export {
  ANIMATED_IMAGE,
  EMPTY_FILE,
  FORMAT_NOT_SUPPORTED,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  MOV_NEEDS_CONVERSION,
  SERVER_PROCESSING_ERROR,
  TOO_LARGE_IMAGE,
  TOO_LARGE_VIDEO,
  VIDEO_TOO_LARGE_DIMENSIONS,
} from "./formats";
export {
  defaultMediaDeps,
  importMedia,
  MediaProcessingError,
  StorageFullError,
  MediaRejectedError,
  TOO_MANY_PIXELS,
  UNREADABLE_FILE,
  type ImportMediaInput,
  type ImportMediaResult,
  type MediaServiceDeps,
} from "./import";
