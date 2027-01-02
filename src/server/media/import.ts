// Import d'un fichier dans la médiathèque (appelé par l'interface, T07b).
//
// 1. Lecture en flux vers un fichier temporaire, taille contrôlée PENDANT la
//    lecture (arrêt dès que la limite est dépassée, rien n'est chargé en
//    mémoire en entier) et format reconnu par le CONTENU (premiers octets).
// 2. Si ffprobe est disponible : le fichier doit être lisible (sinon refusé),
//    image de 100 Mpx au plus, vidéo de 4096 × 2304 au plus ; une image doit
//    se décoder sans erreur (ffmpeg ; PNG et WebP limités à leur structure).
//    WebP animé refusé ; MOV (iPhone) accepté seulement si le serveur sait le
//    convertir en MP4 (il le sera toujours).
// 3. Ligne `media` et sa tâche `upload_media` créées ensemble via la garde
//    (client du contexte, une seule transaction, T83b), fichier rangé sous
//    `media/<id>.<ext>` juste avant la validation. Vignette, recompression et
//    envoi à Xibo : faits par le worker.
import "server-only";
import { translate } from "@/i18n";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  getDataAccess,
  NotFoundError,
  ValidationError,
  type AccessContext,
  type DataAccess,
  type Job,
  type Media,
} from "@/server/auth";
import { getStorageDir, isUuid, resolveInStorage } from "@/server/storage";
import { isDiskFullError, measureFreeSpace, type MeasureFreeSpace } from "@/server/storage/free-space";
import { readStorageLimits } from "@/server/storage/limits";
import {
  ANIMATED_IMAGE,
  cleanDisplayName,
  detectMediaFormat,
  EMPTY_FILE,
  formatForMime,
  FORMAT_NOT_SUPPORTED,
  isAnimatedWebp,
  isQuickTimeMovie,
  MAX_VIDEO_BYTES,
  MAX_VIDEO_LONG_SIDE,
  MAX_VIDEO_SHORT_SIDE,
  maxBytesFor,
  MOV_NEEDS_CONVERSION,
  pngEndOffset,
  SERVER_FULL,
  SERVER_PROCESSING_ERROR,
  SNIFF_BYTES,
  tooLargeMessage,
  VIDEO_TOO_LARGE_DIMENSIONS,
  webpEndOffset,
  type MediaFormat,
} from "./formats";
import { mediaFilePath, newIncomingPath } from "./paths";
import { checkDecodes, getMediaTools, MediaToolError, probeMedia, readHead, type MediaTools } from "./tools";

/** Fichier refusé (format, taille, fichier abîmé) : message clair, à afficher tel quel. */
export class MediaRejectedError extends ValidationError {
  override name = "MediaRejectedError";
}

/**
 * ffmpeg/ffprobe en panne ou trop lent pendant l'import : le fichier n'est
 * pas en cause. Message à afficher tel quel (« réessayez plus tard »).
 */
export class MediaProcessingError extends Error {
  override name = "MediaProcessingError";
  constructor(readonly details = "") {
    super(SERVER_PROCESSING_ERROR);
  }
}

/** Plus assez de place sur le disque du serveur (T66) : le fichier n'est pas en cause, l'envoi n'aboutit pas. */
export class StorageFullError extends Error {
  override name = "StorageFullError";
  constructor(cause?: unknown) {
    super(SERVER_FULL, { cause });
  }
}

/** Identifiant de média au format généré par le serveur, sinon « introuvable » (jamais une erreur SQL). */
export function assertMediaId(mediaId: unknown): asserts mediaId is string {
  if (!isUuid(mediaId)) throw new NotFoundError("média");
}

export const UNREADABLE_FILE = translate("fr", "mediaError.unreadable");
export const TOO_MANY_PIXELS = translate("fr", "mediaError.tooManyPixels");
/** Au-delà, la fabrication de la vignette et l'affichage sur l'écran deviennent risqués. */
export const MAX_IMAGE_PIXELS = 100_000_000;

export interface MediaServiceDeps {
  data: DataAccess;
  /** Dossier de stockage absolu (STORAGE_DIR). */
  storageDir: string;
  tools: () => Promise<MediaTools>;
  /** Place toujours gardée libre sur le disque (T66). Absente : pas de contrôle avant l'écriture. */
  diskReserve?: { bytes: number; measure: MeasureFreeSpace };
}

export function defaultMediaDeps(): MediaServiceDeps {
  return {
    data: getDataAccess(),
    storageDir: getStorageDir(),
    tools: getMediaTools,
    diskReserve: { bytes: readStorageLimits().reserveBytes, measure: measureFreeSpace },
  };
}

export interface ImportMediaInput {
  /** Nom d'origine : affichage seulement (nettoyé), jamais utilisé comme chemin. */
  fileName: string;
  stream?: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;
  buffer?: Uint8Array;
  /** Type annoncé par le navigateur : NON fiable, ignoré (le contenu décide). */
  declaredType?: string | null;
  /** Taille annoncée (octets) : refuse d'avance un fichier qui ne tiendrait pas (T66). */
  announcedBytes?: number;
}

export interface ImportMediaResult {
  media: Media;
  job: Job;
}

async function* chunksOf(input: ImportMediaInput): AsyncGenerator<Uint8Array> {
  if (input.buffer !== undefined) {
    if (!(input.buffer instanceof Uint8Array)) throw new ValidationError({ key: "mediaError.invalidFile" });
    yield input.buffer;
    return;
  }
  if (!input.stream) throw new ValidationError({ key: "mediaError.noFile" });
  for await (const chunk of input.stream as AsyncIterable<unknown>) {
    if (!(chunk instanceof Uint8Array)) throw new ValidationError({ key: "mediaError.invalidFile" });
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

/** Pendant la réception, la place libre est revérifiée à chaque fois que ceci a été écrit. */
const SPACE_CHECK_EVERY_BYTES = 32 * 1024 * 1024;

/** Refuse si écrire `bytes` de plus entamerait la réserve du disque. Mesure impossible : pas de refus. */
async function assertEnoughSpace(deps: MediaServiceDeps, bytes: number): Promise<void> {
  const reserve = deps.diskReserve;
  if (!reserve || reserve.bytes === 0) return;
  const free = await reserve.measure(deps.storageDir).catch(() => null);
  if (free !== null && free - bytes < reserve.bytes) throw new StorageFullError();
}

/**
 * Reçoit le fichier dans `incoming` en contrôlant format et taille au fil de
 * la lecture. Renvoie le format reconnu et la taille. En cas de refus, le
 * fichier temporaire est supprimé et la lecture du flux arrêtée.
 */
async function receive(
  input: ImportMediaInput,
  file: string,
  canConvertQuickTime: boolean,
  checkSpace: () => Promise<void>,
): Promise<{ format: MediaFormat; size: number }> {
  /** Format reconnu ; un MOV est rangé comme MP4 (le worker le convertira toujours). */
  const sniff = (head: Uint8Array): MediaFormat => {
    const format = detectMediaFormat(head);
    if (format) return format;
    if (isQuickTimeMovie(head)) {
      if (!canConvertQuickTime) throw new MediaRejectedError(MOV_NEEDS_CONVERSION);
      return formatForMime("video/mp4")!;
    }
    throw new MediaRejectedError(FORMAT_NOT_SUPPORTED);
  };
  await mkdir(path.dirname(file), { recursive: true });
  const handle = await open(file, "wx");
  try {
    let head = new Uint8Array(0);
    let pending: Uint8Array[] = [];
    let format: MediaFormat | null = null;
    let limit = MAX_VIDEO_BYTES;
    let size = 0;
    let nextSpaceCheck = SPACE_CHECK_EVERY_BYTES;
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
        format = sniff(head);
        limit = maxBytesFor(format.kind);
        if (size > limit) throw new MediaRejectedError(tooLargeMessage(format.kind));
        for (const part of pending) await handle.writeFile(part);
        pending = [];
        continue;
      }
      if (size > limit) throw new MediaRejectedError(tooLargeMessage(format.kind));
      // Taille non annoncée, ou plusieurs envois en même temps : la réserve reste gardée.
      if (size >= nextSpaceCheck) {
        nextSpaceCheck = size + SPACE_CHECK_EVERY_BYTES;
        await checkSpace();
      }
      // `writeFile` écrit tout le morceau ; `write` peut s'arrêter au milieu sur un disque presque plein.
      await handle.writeFile(chunk);
    }
    if (size === 0) throw new MediaRejectedError(EMPTY_FILE);
    if (!format) {
      // Fichier plus court que la zone d'identification.
      format = sniff(head);
      for (const part of pending) await handle.writeFile(part);
    }
    return { format, size };
  } finally {
    await handle.close();
  }
}

/** Panne de l'outil (plantage, délai) → erreur serveur ; sinon le fichier est en cause. */
function toolFailure(error: unknown): Error {
  if (error instanceof MediaToolError) {
    if (error.crashed || error.timedOut) return new MediaProcessingError(`${error.message} ${error.details}`.trim());
    return new MediaRejectedError(UNREADABLE_FILE);
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Contrôle du contenu : WebP animé refusé (octets d'en-tête, avant tout
 * décodage) ; avec ffprobe, fichier lisible et dimensions bornées ; avec
 * ffmpeg, une image (JPEG, PNG, WebP fixe) doit se décoder entièrement sans
 * erreur (image coupée en route : ffprobe lit encore l'en-tête et les
 * dimensions, seul le décodage voit qu'il manque la fin). PNG : blocs
 * parcourus jusqu'à IEND ; WebP : taille de l'en-tête RIFF (T163) ; octets en
 * trop après l'image permis (voir `checkBoundedDecodes`). Sans ffmpeg, ce
 * dernier contrôle n'a pas lieu.
 */
async function checkContent(tools: MediaTools, file: string, format: MediaFormat): Promise<void> {
  if (format.mimeType === "image/webp") {
    const head = await readHead(file, 32);
    if (isAnimatedWebp(head)) throw new MediaRejectedError(ANIMATED_IMAGE);
  }
  if (!tools.ffprobe) return;
  let probe;
  try {
    probe = await probeMedia(tools.ffprobe, file, format.mimeType);
  } catch (error) {
    throw toolFailure(error);
  }
  if (!probe.hasVideo || probe.width === null || probe.height === null) {
    throw new MediaRejectedError(UNREADABLE_FILE);
  }
  if (format.kind === "image" && probe.width * probe.height > MAX_IMAGE_PIXELS) {
    throw new MediaRejectedError(TOO_MANY_PIXELS);
  }
  if (
    format.kind === "video" &&
    (Math.max(probe.width, probe.height) > MAX_VIDEO_LONG_SIDE ||
      Math.min(probe.width, probe.height) > MAX_VIDEO_SHORT_SIDE)
  ) {
    throw new MediaRejectedError(VIDEO_TOO_LARGE_DIMENSIONS);
  }
  if (format.kind === "image" && tools.ffmpeg) {
    if (format.mimeType === "image/png" || format.mimeType === "image/webp") {
      await checkBoundedDecodes(tools.ffmpeg, file, format.mimeType);
    } else await decodesOrRefuse(tools.ffmpeg, file, format.mimeType);
  }
}

async function decodesOrRefuse(ffmpeg: string, file: string, mimeType: MediaFormat["mimeType"]): Promise<void> {
  try {
    await checkDecodes(ffmpeg, file, mimeType, 30_000);
  } catch (error) {
    throw toolFailure(error);
  }
}

/**
 * PNG (T114) et WebP (T163) : la fin de l'image est lue dans sa structure
 * (PNG : blocs parcourus jusqu'à IEND ; WebP : taille de l'en-tête RIFF) ;
 * fichier coupé ou mal formé : refus. Des octets en trop après l'image sont
 * permis (l'image s'affiche partout), mais ffmpeg les lirait (PNG : il les
 * signale ; WebP : il les décode comme une image de plus) : il ne décode alors
 * qu'une copie limitée à l'image, rangée à côté (`media/incoming/<uuid>.part`,
 * nettoyée par T14g si le serveur s'arrête avant le `finally`). Image de
 * 20 Mo au plus : lue en entier.
 */
async function checkBoundedDecodes(ffmpeg: string, file: string, mimeType: "image/png" | "image/webp"): Promise<void> {
  const bytes = new Uint8Array(await readFile(file));
  const end = mimeType === "image/png" ? pngEndOffset(bytes) : webpEndOffset(bytes);
  if (end === null) throw new MediaRejectedError(UNREADABLE_FILE);
  if (end === bytes.length) return decodesOrRefuse(ffmpeg, file, mimeType);
  const copy = path.join(path.dirname(file), path.basename(newIncomingPath()));
  // Création exclusive (`wx`) : le fichier est à nous, sauf s'il existait déjà (EEXIST).
  // Une écriture ratée en cours de route (disque plein) laisse un début de copie, à nous aussi.
  let ours = true;
  try {
    await writeFile(copy, bytes.subarray(0, end), { flag: "wx" }).catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === "EEXIST") ours = false;
      throw error;
    });
    await decodesOrRefuse(ffmpeg, copy, mimeType);
  } finally {
    // Une suppression ratée ne change pas le résultat : la copie restante est nettoyée par T14g.
    if (ours) await rm(copy, { force: true }).catch(() => undefined);
  }
}

/**
 * La base a-t-elle répondu « non » à la validation ? Il faut un code de
 * PostgreSQL (cinq caractères dont un chiffre ; ceux de Node, « EPIPE » ou
 * « E2BIG », commencent par E). Connexion perdue (classe 08), serveur qui
 * s'arrête (57P0x, FATAL, PANIC), résultat inconnu (40003) ou silence : on ne
 * sait pas. Délai dépassé : c'est la cause qui dit si la base a bien annulé (57014).
 */
function isRefusedByDatabase(error: unknown): boolean {
  for (let current = error, depth = 0; typeof current === "object" && current !== null && depth < 5; depth++) {
    const { code, severity, cause } = current as { code?: unknown; severity?: unknown; cause?: unknown };
    if (code === undefined || code === "QUERY_TIMEOUT") {
      current = cause;
      continue;
    }
    return (
      typeof code === "string" &&
      /^(?=.*\d)[0-9A-DF-Z][0-9A-Z]{4}$/.test(code) &&
      !/^(08|57P0|40003)/.test(code) &&
      severity !== "FATAL" &&
      severity !== "PANIC"
    );
  }
  return false;
}

/**
 * Importe un fichier pour le client du contexte. Refus (format, taille,
 * fichier abîmé) : `MediaRejectedError` avec un message clair en français.
 * Panne de ffmpeg/ffprobe : `MediaProcessingError` (« réessayez plus tard »).
 * Disque plein ou réserve entamée : `StorageFullError`. En cas d'échec, ni
 * ligne, ni tâche, ni fichier ne restent, sauf si la base se tait au moment
 * de valider (voir plus bas).
 */
export async function importMedia(
  ctx: AccessContext,
  input: ImportMediaInput,
  deps: MediaServiceDeps = defaultMediaDeps(),
): Promise<ImportMediaResult> {
  assertClientSpace(ctx);
  await assertEnoughSpace(deps, input.announcedBytes ?? input.buffer?.length ?? 0);
  const name = cleanDisplayName(input.fileName);
  const incoming = resolveInStorage(deps.storageDir, newIncomingPath());
  /** Fichier rangé à sa place définitive : il ne reste plus qu'à valider la transaction. */
  let placed: { file: string; result: ImportMediaResult } | undefined;
  try {
    const tools = await deps.tools();
    const { format, size } = await receive(input, incoming, tools.ffmpeg !== null && tools.canEncodeH264, () =>
      assertEnoughSpace(deps, 0),
    );
    await checkContent(tools, incoming, format);

    return await deps.data.media.createWithUpload(
      ctx,
      { name, type: format.kind, sizeBytes: size, mimeType: format.mimeType },
      async (result) => {
        const relative = mediaFilePath(result.media);
        if (!relative) throw new Error("Chemin de média invalide.");
        const file = resolveInStorage(deps.storageDir, relative);
        await mkdir(path.dirname(file), { recursive: true });
        await rename(incoming, file);
        placed = { file, result };
      },
    );
  } catch (error) {
    await rm(incoming, { force: true }).catch(() => undefined);
    if (placed) {
      const { file, result } = placed;
      if (isRefusedByDatabase(error)) {
        await rm(file, { force: true }).catch(() => undefined);
      } else if (await deps.data.media.get(ctx, result.media.id).then(() => true, () => false)) {
        // Validé, seule la réponse s'était perdue.
        return result;
      }
      // Sinon le doute reste : la base peut encore valider plus tard. Le fichier
      // est gardé ; s'il ne sert à rien, le worker l'efface après 7 jours (T35).
    }
    if (isDiskFullError(error)) throw new StorageFullError(error);
    throw error;
  }
}
