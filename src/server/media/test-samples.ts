// Petits fichiers d'exemple pour les tests de la médiathèque : générés avec
// ffmpeg s'il est présent, sinon de simples en-têtes (octets magiques)
// construits à la main.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readMediaToolPaths } from "./tool-paths";

/**
 * ffmpeg / ffprobe des tests : même réglage que l'application (FFMPEG_PATH /
 * FFPROBE_PATH, sinon le PATH). Ex. `FFMPEG_PATH=/usr/bin/ffmpeg FFPROBE_PATH=/usr/bin/ffprobe npx vitest …`.
 */
export const { ffmpeg: TEST_FFMPEG, ffprobe: TEST_FFPROBE } = readMediaToolPaths(process.env);

/**
 * Message d'échec des garde-fous « non faststart » (T14ze, T14zg) : l'échantillon
 * a été demandé avec `-movflags -faststart` mais l'index est quand même en tête.
 */
export const NOT_FASTSTART_SAMPLE_WRONG =
  "échantillon « non faststart » généré avec -movflags -faststart mais index en tête : le ffmpeg des tests ignore l'option " +
  "(essayer FFMPEG_PATH=/usr/bin/ffmpeg FFPROBE_PATH=/usr/bin/ffprobe)";

/** Chemin cité pour un petit script shell de test (`exec '…' "$@"`). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export const HAS_FFMPEG =
  spawnSync(TEST_FFMPEG, ["-hide_banner", "-version"], { stdio: "ignore" }).status === 0 &&
  spawnSync(TEST_FFPROBE, ["-hide_banner", "-version"], { stdio: "ignore" }).status === 0;

/** En-têtes seuls (reconnus par leurs octets magiques, illisibles pour ffprobe). */
export const MAGIC = {
  jpg: () => bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01]),
  png: () => bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1]),
  webp: () => concat(ascii("RIFF"), bytes([0x24, 0, 0, 0]), ascii("WEBPVP8 "), bytes([0, 0, 0, 0])),
  mp4: () => concat(bytes([0, 0, 0, 0x20]), ascii("ftypisom"), bytes([0, 0, 2, 0]), ascii("isomiso2avc1mp41")),
  mov: () => concat(bytes([0, 0, 0, 0x14]), ascii("ftypqt  "), bytes([0, 0, 2, 0]), ascii("qt  ")),
  heic: () => concat(bytes([0, 0, 0, 0x18]), ascii("ftypheic"), bytes([0, 0, 0, 0]), ascii("mif1heic")),
  pdf: () => ascii("%PDF-1.7\n%âãÏÓ\n1 0 obj\n"),
  exe: () => concat(ascii("MZ"), bytes(new Array(62).fill(0x90))),
  gif: () => ascii("GIF89a\u0001\u0000\u0001\u0000\u0000\u0000\u0000"),
};

export function bytes(values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

export function ascii(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text, "latin1"));
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  return Uint8Array.from(Buffer.concat(parts));
}

/** Fichier rempli de `size` octets après un en-tête donné. */
export function padded(head: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  out.set(head.subarray(0, size));
  return out;
}

function ffmpeg(args: string[]): void {
  const result = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
  if (result.status !== 0) throw new Error(`ffmpeg (échantillon) : ${result.stderr?.toString()}`);
}

export interface Samples {
  png: Uint8Array;
  jpg: Uint8Array;
  webp: Uint8Array;
  /** Vidéo 2 s, 320×240, avec son, index (« moov ») après les données (non faststart). */
  mp4: Uint8Array;
  /** Vidéo 1 s, 2000×1200 (au-delà de 1080p), en H.264 4:4:4 (à recompresser). */
  bigMp4: Uint8Array;
}

/** Échantillons réels générés par ffmpeg (seulement si HAS_FFMPEG). */
export async function makeSamples(): Promise<Samples> {
  const dir = await mkdtemp(path.join(tmpdir(), "tevee-samples-"));
  try {
    const f = (name: string) => path.join(dir, name);
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=64x48:rate=1", "-frames:v", "1", f("a.png")]);
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=64x48:rate=1", "-frames:v", "1", f("a.jpg")]);
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=64x48:rate=1", "-frames:v", "1", f("a.webp")]);
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25",
      "-f", "lavfi", "-i", "sine=frequency=440",
      "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
      // Index après les données, demandé explicitement (des tests le supposent) : certains ffmpeg
      // (lanceur de /usr/local/bin) mettent +faststart par défaut.
      "-movflags", "-faststart", f("v.mp4"),
    ]);
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc=size=2000x1200:rate=10",
      "-t", "1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", f("big.mp4"),
    ]);
    const read = async (name: string) => new Uint8Array(await readFile(f(name)));
    return {
      png: await read("a.png"),
      jpg: await read("a.jpg"),
      webp: await read("a.webp"),
      mp4: await read("v.mp4"),
      bigMp4: await read("big.mp4"),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Flux découpé en morceaux, qui compte combien de morceaux ont été lus. */
export function chunkedStream(data: Uint8Array, chunkSize: number) {
  const counter = { read: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const start = counter.read * chunkSize;
      if (start >= data.length) {
        controller.close();
        return;
      }
      counter.read += 1;
      controller.enqueue(data.subarray(start, start + chunkSize));
    },
    cancel() {
      counter.cancelled = true;
    },
  });
  return { stream, counter };
}
