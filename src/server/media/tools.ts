// ffmpeg / ffprobe : vignettes, métadonnées et recompression des vidéos.
//
// Sécurité : les programmes sont lancés SANS shell (`spawn` avec une liste
// d'arguments fixes), avec un délai maximal au-delà duquel ils sont tués, et
// uniquement sur des fichiers dont le chemin est généré par le serveur.
// Ils peuvent manquer en production : `detectMediaTools` le détecte et
// l'appelant se rabat sur le fichier d'origine (sans vignette).
import { spawn } from "node:child_process";
import type { MediaKind } from "./formats";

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
  ) {
    super(message);
  }
}

interface RunOptions {
  timeoutMs: number;
  /** Taille maximale lue sur la sortie standard (au-delà : arrêt). */
  maxStdoutBytes?: number;
}

/** Lance un programme sans shell ; renvoie sa sortie standard. */
export function runTool(command: string, args: readonly string[], options: RunOptions): Promise<string> {
  const maxStdout = options.maxStdoutBytes ?? 1024 * 1024;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      reject(new MediaToolError(`Impossible de lancer ${command}.`, String(error)));
      return;
    }
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let failure: MediaToolError | undefined;
    const timer = setTimeout(() => {
      failure = new MediaToolError(`${command} a dépassé le délai de ${Math.round(options.timeoutMs / 1000)} s.`, "", true);
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdout) {
        failure ??= new MediaToolError(`${command} : sortie trop longue.`);
        child.kill("SIGKILL");
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2000);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(failure ?? new MediaToolError(`Impossible de lancer ${command}.`, String(error)));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code !== 0) reject(new MediaToolError(`${command} a échoué (code ${code}).`, stderr.trim()));
      else resolve(Buffer.concat(stdout).toString("utf8"));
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
 * le PATH) et vérifie que ffmpeg sait encoder en H.264/AAC.
 */
export async function detectMediaTools(env: Record<string, string | undefined> = process.env): Promise<MediaTools> {
  const ffmpegCommand = env.FFMPEG_PATH?.trim() || "ffmpeg";
  const ffprobeCommand = env.FFPROBE_PATH?.trim() || "ffprobe";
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

// ─── ffprobe ───────────────────────────────────────────────────────────────

export interface MediaProbe {
  hasVideo: boolean;
  hasAudio: boolean;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
}

const positiveInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;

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
    hasVideo: video !== undefined,
    hasAudio: audio !== undefined,
    width: positiveInt(video?.width),
    height: positiveInt(video?.height),
    durationMs: Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : null,
    videoCodec: typeof video?.codec_name === "string" ? video.codec_name : null,
    audioCodec: typeof audio?.codec_name === "string" ? audio.codec_name : null,
  };
}

/** Métadonnées d'un fichier (durée, dimensions, codecs). */
export async function probeMedia(ffprobe: string, file: string, timeoutMs = 30_000): Promise<MediaProbe> {
  const out = await runTool(
    ffprobe,
    ["-v", "error", "-protocol_whitelist", "file", "-print_format", "json", "-show_format", "-show_streams", file],
    { timeoutMs },
  );
  return parseProbe(out);
}

// ─── ffmpeg ────────────────────────────────────────────────────────────────

/** Options d'entrée communes : fichier local seulement, démultiplexeur imposé selon le type. */
function inputArgs(kind: MediaKind, file: string, seekSeconds?: number): string[] {
  const seek = seekSeconds !== undefined && seekSeconds > 0 ? ["-ss", seekSeconds.toFixed(3)] : [];
  const format = kind === "video" ? ["-f", "mov"] : ["-f", "image2", "-pattern_type", "none"];
  return ["-protocol_whitelist", "file", ...seek, ...format, "-i", file];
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
  input: { file: string; kind: MediaKind; durationMs?: number | null },
  output: string,
  timeoutMs = 60_000,
): Promise<void> {
  const seek =
    input.kind === "video" ? Math.min(1, input.durationMs ? input.durationMs / 2000 : 0) : undefined;
  const size = THUMBNAIL_SIZE;
  await runTool(
    ffmpeg,
    [
      ...BASE_ARGS,
      ...inputArgs(input.kind, input.file, seek),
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

export async function recompressVideo(
  ffmpeg: string,
  input: string,
  output: string,
  probe: Pick<MediaProbe, "width" | "height">,
  timeoutMs: number,
): Promise<void> {
  await runTool(ffmpeg, recompressArgs(input, output, probe), { timeoutMs });
}
