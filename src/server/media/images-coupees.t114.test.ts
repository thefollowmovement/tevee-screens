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
import { ANIMATED_IMAGE, PNG_MAX_CHUNKS, pngEndOffset, SERVER_PROCESSING_ERROR } from "./formats";
import { importMedia, MAX_IMAGE_PIXELS, MediaProcessingError, MediaRejectedError, UNREADABLE_FILE, type MediaServiceDeps } from "./import";
import { ascii, concat, HAS_FFMPEG, TEST_FFMPEG, TEST_FFPROBE } from "./test-samples";
import { detectMediaTools, NO_MEDIA_TOOLS, probeMedia, withoutWebpExifNotices, type MediaTools } from "./tools";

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
const html = () => ascii("<html><body><script>alert(document.cookie)</script></body></html>");
const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Bloc PNG : longueur annoncée (par défaut, la vraie), type, données, CRC factice. */
function chunk(type: string, data: Uint8Array = new Uint8Array(0), announced = data.length): Uint8Array {
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, announced >>> 0);
  head.set(ascii(type), 4);
  return concat(head, data, new Uint8Array(4));
}

/** PNG dont le bloc qui suit IHDR (8 + 25 octets) annonce `length` octets. */
function withSecondChunkLength(file: Uint8Array, length: number): Uint8Array {
  const out = Uint8Array.from(file);
  new DataView(out.buffer).setUint32(33, length >>> 0);
  return out;
}

/** PNG dont les données de l'image (premier IDAT) sont abîmées au milieu, structure intacte. */
function withCorruptIdat(file: Uint8Array): Uint8Array {
  const out = Uint8Array.from(file);
  const at = Buffer.from(out).indexOf("IDAT");
  const length = new DataView(out.buffer).getUint32(at - 4);
  for (let i = at + 4 + Math.floor(length / 2); i < at + 4 + Math.floor(length / 2) + 64; i++) out[i] = out[i]! ^ 0x55;
  return out;
}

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

describe("T114 : PNG suivi d'octets en trop, blocs mal formés", () => {
  it("parcours des blocs : fin d'IEND, ou null si coupé, sans IEND, longueur énorme, trop de blocs", () => {
    const ihdr = chunk("IHDR", new Uint8Array(13));
    const iend = chunk("IEND");
    const good = concat(PNG_SIGNATURE, ihdr, chunk("IDAT", new Uint8Array(10)), iend);
    expect(pngEndOffset(good)).toBe(good.length);
    expect(pngEndOffset(concat(good, html()))).toBe(good.length);
    expect(pngEndOffset(good.subarray(0, good.length - 1))).toBeNull();
    expect(pngEndOffset(good.subarray(0, good.length - 12))).toBeNull();
    expect(pngEndOffset(concat(PNG_SIGNATURE, ihdr, chunk("IDAT", new Uint8Array(10), 11), iend))).toBeNull();
    expect(pngEndOffset(concat(PNG_SIGNATURE, ihdr, chunk("IDAT", new Uint8Array(0), 0x7fffffff), iend))).toBeNull();
    expect(pngEndOffset(concat(PNG_SIGNATURE, ihdr, chunk("IDAT", new Uint8Array(0), 0xffffffff), iend))).toBeNull();
    expect(pngEndOffset(concat(ascii("\x89PNG\r\n\x1a\x0b"), ihdr, iend))).toBeNull();
    expect(pngEndOffset(PNG_SIGNATURE)).toBeNull();
    // Garde-fou du nombre de blocs : PNG_MAX_CHUNKS blocs vides avant IEND.
    const many = new Uint8Array(PNG_SIGNATURE.length + PNG_MAX_CHUNKS * 12 + 12);
    many.set(PNG_SIGNATURE);
    for (let i = 0; i < PNG_MAX_CHUNKS; i++) many.set(ascii("tEXt"), PNG_SIGNATURE.length + i * 12 + 4);
    many.set(iend, many.length - 12);
    expect(pngEndOffset(many)).toBeNull();
    expect(pngEndOffset(many.subarray(12))).toBeNull(); // signature coupée
  });

  it.runIf(HAS_FFMPEG)("PNG entier suivi de HTML accepté (vrai ffmpeg), fichier gardé tel quel, copie de travail supprimée", async () => {
    deps.tools = async () => realTools;
    const file = concat(png, html());
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: file }, deps);
    expect(media).toMatchObject({ mimeType: "image/png", sizeBytes: file.length });
    expect(new Uint8Array(await readFile(path.join(b.deps.config.storageDir, "media", `${media.id}.png`)))).toEqual(file);
    expect(await filesIn("media/incoming")).toEqual([]);
  });

  it.runIf(HAS_FFMPEG)("PNG sans IEND refusé « fichier illisible »", async () => {
    deps.tools = async () => realTools;
    expect(Buffer.from(png.subarray(png.length - 8, png.length - 4)).toString("latin1")).toBe("IEND");
    await expectRejected(importMedia(b.ctx.a, { fileName: "sans-fin.png", buffer: png.subarray(0, png.length - 12) }, deps), UNREADABLE_FILE);
  });

  it.runIf(HAS_FFMPEG)("PNG dont un bloc annonce une longueur énorme refusé « fichier illisible »", async () => {
    deps.tools = async () => realTools;
    for (const length of [0x7ffffff0, 0xfffffff0]) {
      await expectRejected(importMedia(b.ctx.a, { fileName: "enorme.png", buffer: withSecondChunkLength(png, length) }, deps), UNREADABLE_FILE);
    }
  });

  it.runIf(HAS_FFMPEG)("PNG abîmé au milieu puis octets en trop : la copie limitée à l'image est décodée, refus, rien ne reste", async () => {
    deps.tools = async () => realTools;
    const file = concat(withCorruptIdat(png), html());
    expect(pngEndOffset(file)).toBe(png.length);
    await expectRejected(importMedia(b.ctx.a, { fileName: "abime.png", buffer: file }, deps), UNREADABLE_FILE);
  });

  it.runIf(HAS_FFMPEG)("ffmpeg qui plante sur un PNG suivi d'octets en trop : erreur de traitement, copie supprimée", async () => {
    const crash = await script("ffmpeg-crash-2", "echo 'Segmentation fault' >&2\nexit 139");
    deps.tools = async () => ({ ...realTools, ffmpeg: crash });
    await expectProcessingError(importMedia(b.ctx.a, { fileName: "a.png", buffer: concat(png, html()) }, deps));
  });

  it.runIf(HAS_FFMPEG)("JPEG entier suivi de HTML accepté (inchangé)", async () => {
    deps.tools = async () => realTools;
    const jpg = await generated("entier.jpg", ["-f", "lavfi", "-i", "testsrc2=size=640x480:rate=1", "-frames:v", "1"]);
    const { media } = await importMedia(b.ctx.a, { fileName: "a.jpg", buffer: concat(jpg, html()) }, deps);
    expect(media.mimeType).toBe("image/jpeg");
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

  it.runIf(HAS_FFMPEG)("WebP entier suivi d'octets en trop accepté", async () => {
    deps.tools = async () => realTools;
    const { media } = await importMedia(b.ctx.a, { fileName: "a.webp", buffer: concat(webp, html()) }, deps);
    expect(media.mimeType).toBe("image/webp");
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

/** WebP « VP8X » (drapeau EXIF) : `before` puis l'image d'un WebP simple, puis `after`. */
function vp8xWebp(image: Uint8Array, before: Uint8Array, after: Uint8Array): Uint8Array {
  const vp8x = new Uint8Array(18);
  vp8x.set(ascii("VP8X"));
  new DataView(vp8x.buffer).setUint32(4, 10, true);
  vp8x[8] = 0x08;
  vp8x.set([639 & 0xff, 639 >> 8, 0, 479 & 0xff, 479 >> 8, 0], 12);
  const body = concat(ascii("WEBP"), vp8x, before, image.subarray(12), after);
  const head = new Uint8Array(8);
  head.set(ascii("RIFF"));
  new DataView(head.buffer).setUint32(4, body.length, true);
  return concat(head, body);
}

/** Bloc EXIF d'un WebP (longueur petit-boutiste, complété à un nombre pair). */
function exifChunk(body: Uint8Array): Uint8Array {
  const head = new Uint8Array(8);
  head.set(ascii("EXIF"));
  new DataView(head.buffer).setUint32(4, body.length, true);
  return concat(head, body, new Uint8Array(body.length % 2));
}

/** EXIF qui commence par « Exif\0\0 » avant le TIFF (écart courant, image affichable). */
const prefixedExif = () =>
  exifChunk(concat(ascii("Exif\0\0"), Uint8Array.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0])));
/** EXIF au répertoire TIFF illisible (« error decoding Exif data »). */
const badIfdExif = () => exifChunk(Uint8Array.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 50, 0xff, 0xff, 0xff, 0xff]));

describe("T114, tour 2 : métadonnées EXIF mal formées d'un WebP", () => {
  it("seules les deux lignes EXIF exactes du décodeur WebP sont retirées", () => {
    const exif1 = "[webp @ 0x556be8408980] invalid TIFF header in Exif data";
    const exif2 = "[webp @ 0x5568a5440980] error decoding Exif data";
    const decode = "[vist#0:0/webp @ 0x55d9b45a67c0] Decoding error: Invalid data found when processing input";
    expect(withoutWebpExifNotices(`${exif1}\n${exif2}\n${exif1}`)).toBe("");
    expect(withoutWebpExifNotices(`${exif1}\r\n`)).toBe("");
    expect(withoutWebpExifNotices(`${exif1}\n${decode}`)).toBe(decode);
    // Autre décodeur, autre texte, texte prolongé ou ligne coupée par le début : gardés.
    for (const kept of [
      "[mjpeg @ 0x55] invalid TIFF header in Exif data",
      "[webp @ 0x55] invalid TIFF header in Exif data, and more",
      "[webp @ 0x55] Invalid TIFF header",
      "[vist#0:0/webp @ 0x55] invalid TIFF header in Exif data",
      "TIFF header in Exif data",
      "invalid TIFF header in Exif data",
    ]) {
      expect(withoutWebpExifNotices(kept)).toBe(kept);
    }
  });

  it.runIf(HAS_FFMPEG)("WebP entier avec EXIF « Exif\\0\\0 » ou EXIF illisible : accepté avec ffmpeg", async () => {
    deps.tools = async () => realTools;
    for (const [name, file] of [
      ["prefixe-avant.webp", vp8xWebp(webp, prefixedExif(), new Uint8Array(0))],
      ["prefixe-apres.webp", vp8xWebp(webp, new Uint8Array(0), prefixedExif())],
      ["ifd.webp", vp8xWebp(webp, new Uint8Array(0), badIfdExif())],
    ] as const) {
      const { media } = await importMedia(b.ctx.a, { fileName: name, buffer: file }, deps);
      expect(media.mimeType, name).toBe("image/webp");
    }
  });

  it.runIf(HAS_FFMPEG)("WebP avec EXIF « Exif\\0\\0 » puis données coupées : refusé « fichier illisible »", async () => {
    const whole = vp8xWebp(webp, prefixedExif(), new Uint8Array(0));
    const cut = whole.subarray(0, Math.floor(whole.length / 2));
    deps.tools = async () => realTools;
    await expectRejected(importMedia(b.ctx.a, { fileName: "coupe.webp", buffer: cut }, deps), UNREADABLE_FILE);
    // Même si ffprobe en donnait les dimensions : c'est le décodage qui refuse, l'avertissement EXIF n'y change rien.
    const fakeProbe = await script(
      "ffprobe-dimensions-exif",
      `cat <<'JSON'\n{"streams":[{"codec_type":"video","codec_name":"webp","width":640,"height":480}],"format":{}}\nJSON`,
    );
    deps.tools = async () => ({ ...realTools, ffprobe: fakeProbe });
    await expectRejected(importMedia(b.ctx.a, { fileName: "coupe.webp", buffer: cut }, deps), UNREADABLE_FILE);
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
