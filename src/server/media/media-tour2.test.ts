// Médiathèque, tour 2 : MOV (iPhone), images animées, dimensions maximales,
// JPEG coupé, panne de ffprobe, identifiants piégés, état « en cours de
// suppression », et fonctions pures des outils (formats imposés, vidéo déjà
// au bon format, durées, plantage d'un outil).
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { isForeignKeyViolation } from "@/worker/jobs/media";
import { deleteMedia } from "./delete";
import {
  ANIMATED_IMAGE,
  isAnimatedWebp,
  isQuickTimeMovie,
  MOV_NEEDS_CONVERSION,
  SERVER_PROCESSING_ERROR,
  VIDEO_TOO_LARGE_DIMENSIONS,
} from "./formats";
import { importMedia, MediaProcessingError, MediaRejectedError, TOO_MANY_PIXELS, UNREADABLE_FILE, type MediaServiceDeps } from "./import";
import { ascii, bytes, concat, HAS_FFMPEG, MAGIC, makeSamples, TEST_FFMPEG, type Samples } from "./test-samples";
import {
  detectMediaTools,
  durationsMatch,
  inputArgs,
  isAlreadyOptimized,
  isFastStart,
  MediaToolError,
  NO_MEDIA_TOOLS,
  parseProbe,
  probeMedia,
  runToolDetailed,
  type MediaProbe,
  type MediaTools,
} from "./tools";

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;
let realTools: MediaTools;
let samples: Samples | undefined;
let scratch: string;

beforeAll(async () => {
  realTools = await detectMediaTools();
  if (HAS_FFMPEG) samples = await makeSamples();
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t07a-tour2-"));
}, 60_000);
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  deps = { data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
}, 60_000);
afterEach(async () => {
  await b?.close();
}, 60_000);
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
  await closeSharedDatabase();
});

const allMedia = () => b.handle.db.select().from(mediaTable);
const allJobs = () => b.handle.db.select().from(jobs);
const filesIn = (folder: string) => readdir(path.join(b.deps.config.storageDir, folder)).catch(() => [] as string[]);

async function expectRejected(promise: Promise<unknown>, message: string) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaRejectedError);
  expect((error as Error).message).toBe(message);
  expect(await allMedia()).toHaveLength(0);
  expect(await allJobs()).toHaveLength(0);
  expect(await filesIn("media/incoming")).toEqual([]);
}

/** Fichier produit par ffmpeg (arguments fixes, sortie dans le dossier de travail). */
async function generated(name: string, args: string[]): Promise<Uint8Array> {
  const out = path.join(scratch, name);
  const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", ...args, out], { stdio: ["ignore", "ignore", "pipe"] });
  if (r.status !== 0) throw new Error(`ffmpeg : ${r.stderr?.toString()}`);
  return new Uint8Array(await readFile(out));
}

/** En-tête d'un WebP animé (VP8X avec le drapeau d'animation). */
function animatedWebpHeader(): Uint8Array {
  return concat(ascii("RIFF"), bytes([0x40, 0, 0, 0]), ascii("WEBPVP8X"), bytes([10, 0, 0, 0, 0x02, 0, 0, 0]), new Uint8Array(16));
}

describe("import : MOV (iPhone)", () => {
  it("refusé si le serveur a ffmpeg mais sans encodeur H.264", async () => {
    deps.tools = async () => ({ ffmpeg: TEST_FFMPEG, ffprobe: null, canEncodeH264: false });
    await expectRejected(importMedia(b.ctx.a, { fileName: "IMG_0001.MOV", buffer: MAGIC.mov() }, deps), MOV_NEEDS_CONVERSION);
  });

  it.runIf(HAS_FFMPEG)("accepté avec ffmpeg : rangé comme vidéo MP4 (il sera toujours converti)", async () => {
    deps.tools = async () => realTools;
    const mov = await generated("a.mov", [
      "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-f", "mov",
    ]);
    expect(isQuickTimeMovie(mov)).toBe(true);
    const { media } = await importMedia(b.ctx.a, { fileName: "IMG_0001.MOV", buffer: mov }, deps);
    expect(media).toMatchObject({ type: "video", mimeType: "video/mp4" });
    expect(await filesIn("media")).toContain(`${media.id}.mp4`);
  });
});

describe("import : images animées, dimensions, JPEG abîmé", () => {
  it("WebP animé refusé avec un message juste (même sans ffmpeg)", async () => {
    expect(isAnimatedWebp(animatedWebpHeader())).toBe(true);
    expect(isAnimatedWebp(MAGIC.webp())).toBe(false);
    await expectRejected(importMedia(b.ctx.a, { fileName: "anim.webp", buffer: animatedWebpHeader() }, deps), ANIMATED_IMAGE);
  });

  it.runIf(HAS_FFMPEG)("vrai WebP animé (ffmpeg) refusé « images animées »", async () => {
    deps.tools = async () => realTools;
    let anim: Uint8Array;
    try {
      anim = await generated("anim.webp", ["-f", "lavfi", "-i", "testsrc=size=64x48:rate=5", "-t", "1", "-loop", "0", "-c:v", "libwebp_anim"]);
    } catch {
      return; // encodeur WebP animé absent
    }
    await expectRejected(importMedia(b.ctx.a, { fileName: "anim.webp", buffer: anim }, deps), ANIMATED_IMAGE);
  });

  it.runIf(HAS_FFMPEG)("PNG uni de 12 000 × 9 000 px (108 Mpx) refusé « trop grande »", async () => {
    deps.tools = async () => realTools;
    const png = await generated("grand.png", ["-f", "lavfi", "-i", "color=c=gray:s=12000x9000", "-frames:v", "1", "-pix_fmt", "gray"]);
    expect(png.length).toBeLessThan(20 * 1024 * 1024);
    await expectRejected(importMedia(b.ctx.a, { fileName: "grand.png", buffer: png }, deps), TOO_MANY_PIXELS);
  }, 60_000);

  it.runIf(HAS_FFMPEG)("vidéo de plus de 4096 × 2304 px refusée", async () => {
    deps.tools = async () => realTools;
    const video = await generated("grande.mp4", [
      "-f", "lavfi", "-i", "color=c=blue:s=4112x2304:rate=1", "-frames:v", "1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    ]);
    await expectRejected(importMedia(b.ctx.a, { fileName: "8k.mp4", buffer: video }, deps), VIDEO_TOO_LARGE_DIMENSIONS);
  }, 60_000);

  it.runIf(HAS_FFMPEG)("JPEG coupé au milieu refusé (erreur de décodage) ; JPEG entier accepté", async () => {
    deps.tools = async () => realTools;
    const half = samples!.jpg.subarray(0, Math.floor(samples!.jpg.length / 2));
    await expectRejected(importMedia(b.ctx.a, { fileName: "coupé.jpg", buffer: half }, deps), UNREADABLE_FILE);
    const { media } = await importMedia(b.ctx.a, { fileName: "entier.jpg", buffer: samples!.jpg }, deps);
    expect(media.mimeType).toBe("image/jpeg");
  });

  it.runIf(HAS_FFMPEG)("ffprobe qui plante : « erreur de traitement sur le serveur », rien ne reste", async () => {
    const crash = path.join(scratch, "ffprobe-crash");
    await writeFile(crash, "#!/bin/sh\necho 'Segmentation fault' >&2\nexit 139\n");
    await chmod(crash, 0o755);
    deps.tools = async () => ({ ...realTools, ffprobe: crash });
    const error = await importMedia(b.ctx.a, { fileName: "a.png", buffer: samples!.png }, deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaProcessingError);
    expect((error as Error).message).toBe(SERVER_PROCESSING_ERROR);
    expect(await allMedia()).toHaveLength(0);
    expect(await allJobs()).toHaveLength(0);
    expect(await filesIn("media/incoming")).toEqual([]);
  });
});

describe("demande de suppression : état « en cours de suppression »", () => {
  async function imported() {
    const { media, job } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    await b.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.id, job.id));
    return media;
  }

  it("la demande marque le média ; un autre client ne peut pas le marquer", async () => {
    const media = await imported();
    await expect(deleteMedia(b.ctx.b, media.id, deps)).rejects.toThrow(NotFoundError);
    expect((await allMedia())[0]!.deletingAt).toBeNull();
    await deleteMedia(b.ctx.a, media.id, deps);
    expect((await allMedia())[0]!.deletingAt).not.toBeNull();
  });

  it("tâche impossible à créer : le média n'est pas laissé « en cours de suppression »", async () => {
    const media = await imported();
    // Tour 3 : la tâche est créée dans la même transaction que l'état (un
    // client n'a plus le droit de lever l'état) ; la panne est donc simulée
    // dans la base, à l'insertion de la tâche.
    await b.handle.db.execute(sql`
      CREATE FUNCTION qa_refuse_job() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'base indisponible'; END $$`);
    await b.handle.db.execute(sql`CREATE TRIGGER qa_refuse_job BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION qa_refuse_job()`);
    try {
      const error = await deleteMedia(b.ctx.a, media.id, deps).then(() => null, (e: unknown) => e);
      const messages = [error, (error as { cause?: unknown })?.cause].map((e) => (e instanceof Error ? e.message : ""));
      expect(messages.join(" ")).toMatch(/base indisponible/);
      expect((await allMedia())[0]!.deletingAt).toBeNull();
    } finally {
      await b.handle.db.execute(sql`DROP TRIGGER qa_refuse_job ON jobs`);
      await b.handle.db.execute(sql`DROP FUNCTION qa_refuse_job()`);
    }
  });

  it("identifiant hors format : « introuvable », jamais une erreur SQL", async () => {
    for (const id of ["a\u0000b", "../x", ""]) {
      await expect(deleteMedia(b.ctx.a, id, deps)).rejects.toThrow(NotFoundError);
    }
  });
});

describe("outils : fonctions pures et classement des pannes", () => {
  const probe = (patch: Partial<MediaProbe>): MediaProbe => ({
    hasVideo: true,
    hasAudio: true,
    width: 1920,
    height: 1080,
    durationMs: 10_000,
    videoCodec: "h264",
    audioCodec: "aac",
    pixelFormat: "yuv420p",
    rotation: 0,
    ...patch,
  });

  it("vidéo déjà au bon format : H.264 4:2:0 + AAC (ou muette), 1080p au plus, faststart, sans rotation", () => {
    expect(isAlreadyOptimized(probe({}), true)).toBe(true);
    expect(isAlreadyOptimized(probe({ hasAudio: false, audioCodec: null }), true)).toBe(true);
    expect(isAlreadyOptimized(probe({ width: 1080, height: 1920 }), true)).toBe(true);
    expect(isAlreadyOptimized(probe({}), false)).toBe(false);
    expect(isAlreadyOptimized(probe({ videoCodec: "hevc" }), true)).toBe(false);
    expect(isAlreadyOptimized(probe({ audioCodec: "mp3" }), true)).toBe(false);
    expect(isAlreadyOptimized(probe({ pixelFormat: "yuv444p" }), true)).toBe(false);
    expect(isAlreadyOptimized(probe({ width: 2560, height: 1440 }), true)).toBe(false);
    expect(isAlreadyOptimized(probe({ rotation: 90 }), true)).toBe(false);
  });

  it("durées : plus de 5 % d'écart = vidéo coupée", () => {
    expect(durationsMatch(10_000, 9_600)).toBe(true);
    expect(durationsMatch(10_000, 9_400)).toBe(false);
    expect(durationsMatch(2_000, 766)).toBe(false);
    expect(durationsMatch(null, 766)).toBe(true);
  });

  it("ffprobe : format des pixels et rotation lus", () => {
    const parsed = parseProbe(
      JSON.stringify({
        streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p", side_data_list: [{ rotation: -90 }] }],
        format: { duration: "3" },
      }),
    );
    expect(parsed).toMatchObject({ pixelFormat: "yuv420p", rotation: 270 });
  });

  it("démultiplexeur imposé : MP4/MOV par `mov`, chaque image par le sien, jamais deviné", () => {
    expect(inputArgs("video", "/x/f")).toEqual(["-protocol_whitelist", "file", "-f", "mov", "-i", "/x/f"]);
    expect(inputArgs("image/jpeg", "/x/f")).toContain("jpeg_pipe");
    expect(inputArgs("image/png", "/x/f")).toContain("png_pipe");
    expect(inputArgs("image/webp", "/x/f")).toContain("webp_pipe");
    expect(inputArgs("image", "/x/f")).toEqual(expect.arrayContaining(["image2", "-pattern_type", "none"]));
  });

  it("MOV reconnu à sa marque `qt  `, pas un MP4", () => {
    expect(isQuickTimeMovie(MAGIC.mov())).toBe(true);
    expect(isQuickTimeMovie(MAGIC.mp4())).toBe(false);
  });

  it("plantage (signal, code 128 + signal, programme absent) ≠ fichier abîmé (code d'erreur)", async () => {
    const node = process.execPath;
    const fail = (args: string[]) =>
      runToolDetailed(node, args, { timeoutMs: 10_000 }).then(
        () => new MediaToolError("aucune erreur"),
        (e: unknown) => e as MediaToolError,
      );
    expect((await fail(["-e", "process.exit(139)"])).crashed).toBe(true);
    expect((await fail(["-e", "process.kill(process.pid, 'SIGSEGV')"])).crashed).toBe(true);
    expect((await fail(["-e", "process.exit(1)"])).crashed).toBe(false);
    expect((await fail(["-e", "process.exit(183)"])).crashed).toBe(false);
    const missing = await runToolDetailed(path.join(scratch, "absent"), [], { timeoutMs: 5000 }).then(
      () => new MediaToolError("aucune erreur"),
      (e: unknown) => e as MediaToolError,
    );
    expect(missing).toBeInstanceOf(MediaToolError);
    expect(missing.crashed).toBe(true);
  });

  it("violation de clé étrangère reconnue (23503 ou 23001 de PGlite, enveloppée par Drizzle)", () => {
    expect(isForeignKeyViolation({ cause: { code: "23001" } })).toBe(true);
    expect(isForeignKeyViolation({ code: "23503" })).toBe(true);
    expect(isForeignKeyViolation({ cause: { code: "23505" } })).toBe(false);
  });

  it.runIf(HAS_FFMPEG)("faststart détecté (moov avant mdat), et ffprobe lit une image au format imposé", async () => {
    const plain = path.join(scratch, "plain.mp4");
    await writeFile(plain, samples!.mp4);
    expect(await isFastStart(plain)).toBe(false);
    const fs = await generated("fs.mp4", ["-i", plain, "-c", "copy", "-movflags", "+faststart"]);
    await writeFile(path.join(scratch, "fs2.mp4"), fs);
    expect(await isFastStart(path.join(scratch, "fs2.mp4"))).toBe(true);
    // Fichier au nom sans extension : le format imposé suffit.
    const png = path.join(scratch, "image.part");
    await writeFile(png, samples!.png);
    expect(await probeMedia(realTools.ffprobe!, png, "image/png")).toMatchObject({ width: 64, height: 48 });
  });
});
