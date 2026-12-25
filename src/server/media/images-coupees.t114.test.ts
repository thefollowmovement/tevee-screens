// T114 : images PNG et WebP fixes coupées en route. Avec ffmpeg, une image
// doit se décoder entièrement sans erreur (comme le JPEG depuis T07a), sinon
// refus « fichier illisible ». Sans ffmpeg, rien ne change. Le WebP animé est
// refusé avant tout décodage. Une panne de ffmpeg reste une erreur de
// traitement (pas un refus). Échantillons fabriqués ici avec ffmpeg (lavfi).
import { spawnSync } from "node:child_process";
import { access, chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { ANIMATED_IMAGE, SERVER_PROCESSING_ERROR } from "./formats";
import { importMedia, MAX_IMAGE_PIXELS, MediaProcessingError, MediaRejectedError, UNREADABLE_FILE, type MediaServiceDeps } from "./import";
import { HAS_FFMPEG, TEST_FFMPEG, TEST_FFPROBE } from "./test-samples";
import { detectMediaTools, NO_MEDIA_TOOLS, probeMedia, type MediaTools } from "./tools";

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;
let realTools: MediaTools;
let scratch: string;
let png: Uint8Array;
let webp: Uint8Array;

beforeAll(async () => {
  realTools = await detectMediaTools();
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t114-"));
  if (HAS_FFMPEG) {
    // Mire détaillée de 640 × 480 : assez lourde pour qu'un PNG coupé à moitié garde son en-tête lisible.
    png = await generated("entier.png", ["-f", "lavfi", "-i", "testsrc2=size=640x480:rate=1", "-frames:v", "1"]);
    webp = await generated("entier.webp", ["-f", "lavfi", "-i", "testsrc2=size=640x480:rate=1", "-frames:v", "1"]);
  }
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
const half = (file: Uint8Array) => file.subarray(0, Math.floor(file.length / 2));

/** Fichier produit par ffmpeg (arguments fixes, sortie dans le dossier de travail). */
async function generated(name: string, args: string[]): Promise<Uint8Array> {
  const out = path.join(scratch, name);
  const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", ...args, out], { stdio: ["ignore", "ignore", "pipe"] });
  if (r.status !== 0) throw new Error(`ffmpeg : ${r.stderr?.toString()}`);
  return new Uint8Array(await readFile(out));
}

/** Petit script shell exécutable dans le dossier de travail. */
async function script(name: string, body: string): Promise<string> {
  const file = path.join(scratch, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
  return file;
}

async function expectRejected(promise: Promise<unknown>, message: string) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaRejectedError);
  expect((error as Error).message).toBe(message);
  await expectNothingLeft();
}

async function expectProcessingError(promise: Promise<unknown>) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaProcessingError);
  expect(error).not.toBeInstanceOf(MediaRejectedError);
  expect((error as Error).message).toBe(SERVER_PROCESSING_ERROR);
  await expectNothingLeft();
}

async function expectNothingLeft() {
  expect(await allMedia()).toHaveLength(0);
  expect(await allJobs()).toHaveLength(0);
  expect(await filesIn("media/incoming")).toEqual([]);
}

/** Écrit l'échantillon et renvoie ce qu'en lit le vrai ffprobe. */
async function probe(name: string, file: Uint8Array, mime: "image/png" | "image/webp") {
  const target = path.join(scratch, name);
  await writeFile(target, file);
  return probeMedia(TEST_FFPROBE, target, mime);
}

describe("T114 : PNG coupé", () => {
  it.runIf(HAS_FFMPEG)("PNG coupé à moitié refusé « fichier illisible » (ffprobe en lit pourtant les dimensions)", async () => {
    // Garde-fou : sans le décodage complet, ce fichier passerait (ffprobe lit l'en-tête).
    expect(await probe("coupe.png", half(png), "image/png")).toMatchObject({ hasVideo: true, width: 640, height: 480 });
    deps.tools = async () => realTools;
    await expectRejected(importMedia(b.ctx.a, { fileName: "coupé.png", buffer: half(png) }, deps), UNREADABLE_FILE);
  });

  it.runIf(HAS_FFMPEG)("PNG entier accepté", async () => {
    deps.tools = async () => realTools;
    const { media } = await importMedia(b.ctx.a, { fileName: "entier.png", buffer: png }, deps);
    expect(media).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(await filesIn("media")).toContain(`${media.id}.png`);
  });

  it.runIf(HAS_FFMPEG)("PNG entier aux dimensions limites (10 000 × 10 000 px) accepté", async () => {
    deps.tools = async () => realTools;
    expect(10_000 * 10_000).toBe(MAX_IMAGE_PIXELS);
    const big = await generated("limite.png", ["-f", "lavfi", "-i", "color=c=gray:s=10000x10000", "-frames:v", "1", "-pix_fmt", "gray"]);
    const { media } = await importMedia(b.ctx.a, { fileName: "limite.png", buffer: big }, deps);
    expect(media.mimeType).toBe("image/png");
  }, 60_000);

  it.runIf(HAS_FFMPEG)("sans ffmpeg (ffprobe seul) : le PNG coupé suit l'ancien chemin et reste accepté", async () => {
    // Comportement voulu inchangé : sans ffmpeg, seul ffprobe contrôle, et il lit l'en-tête de ce fichier.
    deps.tools = async () => ({ ffmpeg: null, ffprobe: realTools.ffprobe, canEncodeH264: false });
    const { media } = await importMedia(b.ctx.a, { fileName: "coupé.png", buffer: half(png) }, deps);
    expect(media.mimeType).toBe("image/png");
  });

  it.runIf(HAS_FFMPEG)("ffmpeg qui plante sur un PNG : erreur de traitement, pas un refus", async () => {
    const crash = await script("ffmpeg-crash", "echo 'Segmentation fault' >&2\nexit 139");
    deps.tools = async () => ({ ...realTools, ffmpeg: crash });
    await expectProcessingError(importMedia(b.ctx.a, { fileName: "a.png", buffer: png }, deps));
  });

  it.runIf(HAS_FFMPEG)("ffmpeg tué par un signal sur un PNG : erreur de traitement, pas un refus", async () => {
    const killed = await script("ffmpeg-tue", "kill -9 $$");
    deps.tools = async () => ({ ...realTools, ffmpeg: killed });
    await expectProcessingError(importMedia(b.ctx.a, { fileName: "a.png", buffer: png }, deps));
  });
});

describe("T114 : WebP coupé, entier, animé", () => {
  it.runIf(HAS_FFMPEG)("WebP coupé à moitié refusé « fichier illisible »", async () => {
    deps.tools = async () => realTools;
    await expectRejected(importMedia(b.ctx.a, { fileName: "coupé.webp", buffer: half(webp) }, deps), UNREADABLE_FILE);
  });

  it.runIf(HAS_FFMPEG)("WebP coupé refusé par le décodage même si ffprobe en donne les dimensions", async () => {
    // Le ffprobe de cette machine ne lit déjà aucune dimension d'un WebP coupé ; un autre ffprobe
    // pourrait en lire l'en-tête. Simulé ici : c'est alors le décodage par ffmpeg qui refuse.
    const fakeProbe = await script(
      "ffprobe-dimensions",
      `cat <<'JSON'\n{"streams":[{"codec_type":"video","codec_name":"webp","width":640,"height":480}],"format":{}}\nJSON`,
    );
    deps.tools = async () => ({ ...realTools, ffprobe: fakeProbe });
    await expectRejected(importMedia(b.ctx.a, { fileName: "coupé.webp", buffer: half(webp) }, deps), UNREADABLE_FILE);
    // Le même WebP entier passe avec ce ffprobe : c'est bien le décodage qui a refusé.
    const { media } = await importMedia(b.ctx.a, { fileName: "entier.webp", buffer: webp }, deps);
    expect(media.mimeType).toBe("image/webp");
  });

  it.runIf(HAS_FFMPEG)("WebP entier accepté", async () => {
    deps.tools = async () => realTools;
    expect(await probe("entier.webp", webp, "image/webp")).toMatchObject({ width: 640, height: 480 });
    const { media } = await importMedia(b.ctx.a, { fileName: "entier.webp", buffer: webp }, deps);
    expect(media).toMatchObject({ type: "image", mimeType: "image/webp" });
    expect(await filesIn("media")).toContain(`${media.id}.webp`);
  });

  it.runIf(HAS_FFMPEG)("WebP animé refusé « images animées », avant tout décodage", async () => {
    const anim = await generated("anim.webp", [
      "-f", "lavfi", "-i", "testsrc=size=64x48:rate=5", "-t", "1", "-loop", "0", "-c:v", "libwebp_anim",
    ]);
    // ffmpeg et ffprobe qui laissent une trace s'ils sont lancés (et plantent) : ils ne doivent pas l'être.
    const marker = path.join(scratch, "outil-lance");
    const spy = await script("outil-espion", `touch '${marker}'\nexit 139`);
    deps.tools = async () => ({ ffmpeg: spy, ffprobe: spy, canEncodeH264: true });
    await expectRejected(importMedia(b.ctx.a, { fileName: "anim.webp", buffer: anim }, deps), ANIMATED_IMAGE);
    await expect(access(marker)).rejects.toThrow();
  });
});

describe("T114 : isolation entre clients inchangée", () => {
  it.runIf(HAS_FFMPEG)("un PNG accepté pour le client A reste invisible pour le client B", async () => {
    deps.tools = async () => realTools;
    const { media } = await importMedia(b.ctx.a, { fileName: "entier.png", buffer: png }, deps);
    await expect(data.media.get(b.ctx.b, media.id)).rejects.toThrow(NotFoundError);
    expect(await data.media.list(b.ctx.b)).toEqual([]);
    expect((await data.media.list(b.ctx.a)).map((m) => m.id)).toEqual([media.id]);
  });
});
