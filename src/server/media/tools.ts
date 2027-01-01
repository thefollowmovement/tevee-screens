// ffmpeg / ffprobe : vignettes, métadonnées et recompression des vidéos.
//
// Sécurité : les programmes sont lancés SANS shell (`spawn` avec une liste
// d'arguments fixes), avec un délai maximal au-delà duquel ils sont tués, et
// uniquement sur des fichiers dont le chemin est généré par le serveur.
// Ils peuvent manquer en production : `detectMediaTools` le détecte et
// l'appelant se rabat sur le fichier d'origine (sans vignette).
import { spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { removeLoneSurrogates } from "@/server/text";
import type { MediaFormat, MediaKind } from "./formats";
import { readMediaToolPaths } from "./tool-paths";

/**
 * Ce que l'on sait du fichier à lire : son type (`video`, `image`) ou, mieux,
 * son type MIME reconnu à l'import. Il impose le démultiplexeur (jamais deviné).
 */
export type MediaInputType = MediaKind | MediaFormat["mimeType"];

export interface MediaTools {
  /** Commande ffmpeg utilisable (null = absente). */
  ffmpeg: string | null;
  /** Commande ffprobe utilisable (null = absente). */
  ffprobe: string | null;
  /** ffmpeg sait encoder en H.264 (libx264) et AAC : recompression possible. */
  canEncodeH264: boolean;
}

/** Aucun outil : sert aux tests (« ffmpeg absent ») et de repli. */
export const NO_MEDIA_TOOLS: MediaTools = { ffmpeg: null, ffprobe: null, canEncodeH264: false };

export class MediaToolError extends Error {
  override name = "MediaToolError";
  constructor(
    message: string,
    /** Fin de la sortie d'erreur du programme (journal technique, jamais montrée au client). */
    readonly details = "",
    readonly timedOut = false,
    /**
     * Le programme n'a pas pu tourner ou s'est arrêté brutalement (signal,
     * plantage) : panne du serveur, pas un fichier abîmé.
     */
    readonly crashed = false,
  ) {
    super(message);
  }

  /** ffmpeg n'a pas pu écrire sa sortie, faute de place (T66) : le fichier n'est pas en cause. */
  get diskFull(): boolean {
    return /No space left on device|Disk quota exceeded/i.test(this.details);
  }
}

/**
 * Codes de sortie d'un programme tué par un signal quand il est lancé via un
 * script (convention 128 + numéro du signal) : SIGILL, SIGABRT, SIGBUS,
 * SIGFPE, SIGKILL (manque de mémoire), SIGSEGV. ffmpeg, lui, sort avec 1 ou
 * un code d'erreur (183 = données invalides…) quand le fichier est en cause.
 */
const CRASH_EXIT_CODES = new Set([132, 134, 135, 136, 137, 139]);

interface RunOptions {
  timeoutMs: number;
  /** Taille maximale lue sur la sortie standard (au-delà : arrêt). */
  maxStdoutBytes?: number;
}

/** Lance un programme sans shell ; renvoie sa sortie standard. */
export async function runTool(command: string, args: readonly string[], options: RunOptions): Promise<string> {
  return (await runToolDetailed(command, args, options)).stdout;
}

/**
 * Lance un programme sans shell ; renvoie sa sortie standard et la fin de sa
 * sortie d'erreur (2 000 caractères au plus ; `stderrTruncated` : le début a
 * été perdu). Code de sortie non nul : erreur. La sortie d'erreur est lue en
 * UTF-8 d'un seul tenant (T163) : un caractère coupé entre deux morceaux
 * reste entier (jamais de caractère de remplacement U+FFFD) ; une moitié
 * d'emoji laissée en tête par la coupe est retirée (T213).
 */
export function runToolDetailed(
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<{ stdout: string; stderr: string; stderrTruncated: boolean }> {
  const maxStdout = options.maxStdoutBytes ?? 1024 * 1024;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      reject(new MediaToolError(`Impossible de lancer ${command}.`, String(error), false, true));
      return;
    }
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let stderrTruncated = false;
    let failure: MediaToolError | undefined;
    const timer = setTimeout(() => {
      failure = new MediaToolError(`${command} a dépassé le délai de ${Math.round(options.timeoutMs / 1000)} s.`, "", true);
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdout) {
        failure ??= new MediaToolError(`${command}\u00a0: sortie trop longue.`);
        child.kill("SIGKILL");
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const merged = stderr + chunk;
      if (merged.length > 2000) {
        // La coupe peut tomber au milieu d'un emoji : la moitié restée en tête
        // est retirée ici, une seule fois pour tous les refus (T213).
        stderrTruncated = true;
        stderr = removeLoneSurrogates(merged.slice(-2000));
      } else stderr = merged;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(failure ?? new MediaToolError(`Impossible de lancer ${command}.`, String(error), false, true));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (signal !== null) {
        reject(new MediaToolError(`${command} s'est arrêté brutalement (${signal}).`, stderr.trim(), false, true));
      } else if (code !== 0) {
        const crashed = code !== null && CRASH_EXIT_CODES.has(code);
        reject(new MediaToolError(`${command} a échoué (code ${code}).`, stderr.trim(), false, crashed));
      } else resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: stderr.trim(), stderrTruncated });
    });
  });
}

async function works(command: string, args: string[]): Promise<string | null> {
  try {
    return await runTool(command, args, { timeoutMs: 10_000 });
  } catch {
    return null;
  }
}

/**
 * Cherche ffmpeg et ffprobe (variables FFMPEG_PATH / FFPROBE_PATH, sinon dans
 * le PATH : voir `./tool-paths`) et vérifie que ffmpeg sait encoder en H.264/AAC.
 * Variable invalide : `MediaToolPathError` (refusée dès le démarrage du serveur et du worker).
 */
export async function detectMediaTools(env: Record<string, string | undefined> = process.env): Promise<MediaTools> {
  const { ffmpeg: ffmpegCommand, ffprobe: ffprobeCommand } = readMediaToolPaths(env);
  const [ffmpegVersion, ffprobeVersion] = await Promise.all([
    works(ffmpegCommand, ["-hide_banner", "-version"]),
    works(ffprobeCommand, ["-hide_banner", "-version"]),
  ]);
  const ffmpeg = ffmpegVersion === null ? null : ffmpegCommand;
  let canEncodeH264 = false;
  if (ffmpeg) {
    const encoders = await works(ffmpeg, ["-hide_banner", "-encoders"]);
    canEncodeH264 = encoders !== null && /\blibx264\b/.test(encoders) && /\baac\b/.test(encoders);
  }
  return { ffmpeg, ffprobe: ffprobeVersion === null ? null : ffprobeCommand, canEncodeH264 };
}

let cached: Promise<MediaTools> | undefined;

/** Outils détectés une seule fois par processus. */
export function getMediaTools(): Promise<MediaTools> {
  cached ??= detectMediaTools();
  return cached;
}

/** Premiers octets d'un fichier. */
export async function readHead(file: string, length: number): Promise<Uint8Array> {
  const handle = await open(file, "r");
  try {
    const buffer = new Uint8Array(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

// ─── ffprobe ───────────────────────────────────────────────────────────────

export interface MediaProbe {
  hasVideo: boolean;
  hasAudio: boolean;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  /** Format des pixels de la piste vidéo (ex. `yuv420p`). */
  pixelFormat: string | null;
  /** Rotation demandée à l'affichage, en degrés (0 si aucune). */
  rotation: number;
}

const positiveInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;

/** Rotation d'une piste vidéo (matrice d'affichage, ou ancienne étiquette `rotate`). */
function rotationOf(video: Record<string, unknown> | undefined): number {
  const sideData = Array.isArray(video?.side_data_list) ? (video.side_data_list as Record<string, unknown>[]) : [];
  const fromMatrix = sideData.map((d) => Number(d.rotation)).find((r) => Number.isFinite(r) && r !== 0);
  const fromTag = Number((video?.tags as Record<string, unknown> | undefined)?.rotate);
  const rotation = fromMatrix ?? (Number.isFinite(fromTag) ? fromTag : 0);
  return ((Math.round(rotation) % 360) + 360) % 360;
}

/** Lit la sortie JSON de ffprobe (fonction pure, testée à part). */
export function parseProbe(json: string): MediaProbe {
  let data: { streams?: unknown; format?: { duration?: unknown } };
  try {
    data = JSON.parse(json) as typeof data;
  } catch {
    throw new MediaToolError("Réponse de ffprobe illisible.");
  }
  const streams = Array.isArray(data.streams) ? (data.streams as Record<string, unknown>[]) : [];
  // Une pochette (« attached_pic ») n'est pas une vraie piste vidéo.
  const video = streams.find(
    (s) => s.codec_type === "video" && !(s.disposition as { attached_pic?: number } | undefined)?.attached_pic,
  );
  const audio = streams.find((s) => s.codec_type === "audio");
  const seconds = Number(data.format?.duration);
  return {
    pixelFormat: typeof video?.pix_fmt === "string" ? video.pix_fmt : null,
    rotation: rotationOf(video),
    hasVideo: video !== undefined,
    hasAudio: audio !== undefined,
    width: positiveInt(video?.width),
    height: positiveInt(video?.height),
    durationMs: Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : null,
    videoCodec: typeof video?.codec_name === "string" ? video.codec_name : null,
    audioCodec: typeof audio?.codec_name === "string" ? audio.codec_name : null,
  };
}

/**
 * Métadonnées d'un fichier (durée, dimensions, codecs). Le démultiplexeur est
 * imposé selon le type (`inputArgs`) : ffprobe ne devine jamais le format
 * (pas de playlist, pas d'URL suivie).
 */
export async function probeMedia(
  ffprobe: string,
  file: string,
  kind: MediaInputType,
  timeoutMs = 30_000,
): Promise<MediaProbe> {
  const out = await runTool(
    ffprobe,
    ["-v", "error", ...inputArgs(kind, file), "-print_format", "json", "-show_format", "-show_streams"],
    { timeoutMs },
  );
  return parseProbe(out);
}

// ─── ffmpeg ────────────────────────────────────────────────────────────────

/** Démultiplexeur (et donc décodeur) imposé pour chaque format d'image accepté. */
const IMAGE_DEMUXERS: Record<Exclude<MediaInputType, MediaKind | "video/mp4">, string> = {
  "image/jpeg": "jpeg_pipe",
  "image/png": "png_pipe",
  "image/webp": "webp_pipe",
};

/**
 * Options d'entrée communes : fichier local seulement, démultiplexeur imposé
 * selon le type (MP4/MOV : `mov` ; image de format connu : son démultiplexeur
 * propre, qui ne dépend pas de l'extension du fichier ; image sans précision :
 * `image2` sans motif de nom).
 */
export function inputArgs(type: MediaInputType, file: string, seekSeconds?: number): string[] {
  const seek = seekSeconds !== undefined && seekSeconds > 0 ? ["-ss", seekSeconds.toFixed(3)] : [];
  let format: string[];
  if (type === "video" || type === "video/mp4") format = ["-f", "mov"];
  else if (type === "image") format = ["-f", "image2", "-pattern_type", "none"];
  else format = ["-f", IMAGE_DEMUXERS[type]];
  return ["-protocol_whitelist", "file", ...seek, ...format, "-i", file];
}

/** Type d'entrée d'un média enregistré (type MIME accepté, sinon son type). */
export function inputTypeOf(media: { type: MediaKind; mimeType: string }): MediaInputType {
  return Object.hasOwn(IMAGE_DEMUXERS, media.mimeType) || media.mimeType === "video/mp4"
    ? (media.mimeType as MediaInputType)
    : media.type;
}

const BASE_ARGS = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y"];

/** Côté le plus long d'une vignette, en pixels. */
export const THUMBNAIL_SIZE = 480;

/**
 * Vignette JPEG : image réduite (jamais agrandie) ; pour une vidéo, image prise
 * à 1 s (ou au milieu d'une vidéo plus courte).
 */
export async function makeThumbnail(
  ffmpeg: string,
  input: { file: string; kind: MediaKind; mimeType?: string; durationMs?: number | null },
  output: string,
  timeoutMs = 60_000,
): Promise<void> {
  const seek =
    input.kind === "video" ? Math.min(1, input.durationMs ? input.durationMs / 2000 : 0) : undefined;
  const type = input.mimeType ? inputTypeOf({ type: input.kind, mimeType: input.mimeType }) : input.kind;
  const size = THUMBNAIL_SIZE;
  await runTool(
    ffmpeg,
    [
      ...BASE_ARGS,
      ...inputArgs(type, input.file, seek),
      "-map_metadata",
      "-1",
      "-frames:v",
      "1",
      "-vf",
      `scale=w='min(${size},iw)':h='min(${size},ih)':force_original_aspect_ratio=decrease`,
      "-q:v",
      "4",
      "-f",
      "image2",
      "-c:v",
      "mjpeg",
      output,
    ],
    { timeoutMs },
  );
}

/**
 * Recompression : H.264 + AAC dans un MP4 « faststart », 1080p au plus
 * (1920×1080 en paysage, 1080×1920 en portrait), jamais agrandie.
 */
export function recompressArgs(input: string, output: string, probe: Pick<MediaProbe, "width" | "height">): string[] {
  const portrait = probe.width !== null && probe.height !== null && probe.height > probe.width;
  const [maxW, maxH] = portrait ? [1080, 1920] : [1920, 1080];
  return [
    ...BASE_ARGS,
    // Arrêt à la première erreur de lecture : un fichier coupé n'est jamais converti « à moitié ».
    "-xerror",
    ...inputArgs("video", input),
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-map_metadata",
    "-1",
    "-sn",
    "-dn",
    "-vf",
    `scale=w='min(${maxW},iw)':h='min(${maxH},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ac",
    "2",
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    output,
  ];
}

/**
 * Une sortie d'erreur non vide (niveau « error ») signale un fichier abîmé,
 * même si ffmpeg a fini. Sortie coupée (`truncated`) : toujours un refus,
 * même si la fin gardée est vide (T163) ; son début, perdu, pouvait contenir
 * une vraie erreur. La moitié d'emoji laissée par la coupe est déjà retirée
 * par `runToolDetailed` (T213).
 */
function assertNoDecodeError(command: string, stderr: string, truncated: boolean): void {
  if (stderr !== "" || truncated) {
    const details = truncated ? `[sortie d'erreur coupée] ${stderr}`.trim() : stderr;
    throw new MediaToolError(`${command} a signalé des erreurs de lecture.`, details);
  }
}

export async function recompressVideo(
  ffmpeg: string,
  input: string,
  output: string,
  probe: Pick<MediaProbe, "width" | "height">,
  timeoutMs: number,
): Promise<void> {
  const { stderr, stderrTruncated } = await runToolDetailed(ffmpeg, recompressArgs(input, output, probe), { timeoutMs });
  assertNoDecodeError(ffmpeg, stderr, stderrTruncated);
}

/**
 * T19a : version longue d'une vidéo, la même répétée `repeats` fois, SANS
 * réencodage (`-stream_loop`, copie des pistes) : rapide et sans perte.
 * `-stream_loop` compte les répétitions EN PLUS de la première lecture.
 */
export function videoLoopArgs(input: string, output: string, repeats: number): string[] {
  if (!Number.isInteger(repeats) || repeats < 2) throw new MediaToolError("Nombre de répétitions invalide.");
  return [
    ...BASE_ARGS,
    "-stream_loop",
    String(repeats - 1),
    ...inputArgs("video", input),
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-map_metadata",
    "-1",
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    output,
  ];
}

export async function makeVideoLoop(
  ffmpeg: string,
  input: string,
  output: string,
  repeats: number,
  timeoutMs: number,
): Promise<void> {
  const { stderr, stderrTruncated } = await runToolDetailed(ffmpeg, videoLoopArgs(input, output, repeats), { timeoutMs });
  assertNoDecodeError(ffmpeg, stderr, stderrTruncated);
}

/**
 * T114 : messages que le décodeur WebP de ffmpeg écrit au niveau « error »
 * pour des métadonnées EXIF mal formées, alors que l'image se décode bien
 * (par exemple un bloc EXIF qui commence par « Exif\0\0 », cas courant).
 * Liste courte et exacte (textes de ffmpeg 6.1, `libavcodec/webp.c`). Le
 * décodeur WebP n'a aucune option propre (`ffmpeg -h decoder=webp`) : rien ne
 * permet de sauter cette lecture.
 */
const WEBP_EXIF_NOTICES: ReadonlySet<string> = new Set(["invalid TIFF header in Exif data", "error decoding Exif data"]);
const WEBP_DECODER_PREFIX = /^\[webp @ 0x[0-9a-f]+\] /;

/**
 * Sortie d'erreur d'un décodage WebP sans les lignes de métadonnées EXIF
 * ci-dessus. Toute autre ligne, même du décodeur WebP, est gardée (et refuse).
 */
export function withoutWebpExifNotices(stderr: string): string {
  return stderr
    .split("\n")
    .filter((line) => {
      const prefix = WEBP_DECODER_PREFIX.exec(line);
      return !(prefix && WEBP_EXIF_NOTICES.has(line.slice(prefix[0].length).trimEnd()));
    })
    .join("\n")
    .trim();
}

/**
 * Décode tout le fichier sans rien écrire (`-f null`) : erreur si ffmpeg
 * signale la moindre erreur de lecture (fichier coupé, données abîmées).
 * WebP : les seuls messages sur des métadonnées EXIF mal formées sont ignorés.
 * Sortie d'erreur coupée (son début, perdu, pouvait contenir une vraie
 * erreur) : refus, pour tous les formats (T114, tour 3 ; T163).
 */
export async function checkDecodes(
  ffmpeg: string,
  file: string,
  kind: MediaInputType,
  timeoutMs: number,
): Promise<void> {
  const { stderr, stderrTruncated } = await runToolDetailed(
    ffmpeg,
    [...BASE_ARGS, ...inputArgs(kind, file), "-f", "null", "-"],
    { timeoutMs },
  );
  assertNoDecodeError(
    ffmpeg,
    kind === "image/webp" && !stderrTruncated ? withoutWebpExifNotices(stderr) : stderr,
    stderrTruncated,
  );
}

/** Écart maximal toléré entre la durée de la vidéo d'origine et celle de la vidéo convertie. */
export const MAX_DURATION_GAP = 0.05;

/** Durées comparables (écart ≤ 5 %) ; vrai si l'une des deux est inconnue. */
export function durationsMatch(inputMs: number | null, outputMs: number | null): boolean {
  if (inputMs === null || outputMs === null || inputMs === 0) return true;
  return Math.abs(outputMs - inputMs) <= inputMs * MAX_DURATION_GAP;
}

/**
 * MP4 « faststart » : la boîte `moov` (index) est avant les données (`mdat`),
 * l'écran peut lire la vidéo sans l'avoir téléchargée en entier. Lit
 * seulement les en-têtes des boîtes de premier niveau.
 */
export async function isFastStart(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const header = Buffer.alloc(16);
    let offset = 0;
    for (let i = 0; i < 1000 && offset + 8 <= size; i++) {
      const { bytesRead } = await handle.read(header, 0, 16, offset);
      if (bytesRead < 8) return false;
      const type = header.toString("latin1", 4, 8);
      if (type === "moov") return true;
      if (type === "mdat") return false;
      let boxSize = header.readUInt32BE(0);
      if (boxSize === 1) {
        if (bytesRead < 16) return false;
        const big = header.readBigUInt64BE(8);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return false;
        boxSize = Number(big);
      }
      // 0 = « jusqu'à la fin du fichier » ; < 8 = boîte invalide.
      if (boxSize < 8) return false;
      offset += boxSize;
    }
    return false;
  } finally {
    await handle.close();
  }
}

/**
 * Vidéo déjà au bon format pour les écrans : H.264 en 4:2:0, son AAC (ou
 * pas de son), 1080p au plus selon l'orientation, sans rotation à appliquer,
 * MP4 « faststart ». Sinon il faut la recompresser.
 */
export function isAlreadyOptimized(probe: MediaProbe, fastStart: boolean): boolean {
  if (!fastStart || !probe.hasVideo || probe.width === null || probe.height === null) return false;
  const [maxW, maxH] = probe.height > probe.width ? [1080, 1920] : [1920, 1080];
  return (
    probe.videoCodec === "h264" &&
    probe.pixelFormat === "yuv420p" &&
    (!probe.hasAudio || probe.audioCodec === "aac") &&
    probe.width <= maxW &&
    probe.height <= maxH &&
    probe.rotation === 0
  );
}
