// QA T114 : PNG et WebP coupés, cas limites. Parcours des blocs PNG (coupé à
// chaque endroit, IEND caché dans un autre bloc, plusieurs IEND, bloc vide,
// CRC faux), WebP coupé (RIFF, VP8, VP8L, VP8X), APNG, variantes légitimes,
// copie de travail `.part` (contenu, nom, création ou suppression en échec,
// délai dépassé, envois simultanés, nettoyage T14g), isolation, route HTTP
// (textes FR et EN) et parcours complet jusqu'au Xibo simulé. Tests uniquement.
import { spawnSync } from "node:child_process";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { createUploadMediaHandler } from "@/worker/jobs/media";
import { runNextJob } from "@/worker/jobs/runner";
import { removeAbandonedIncomingParts } from "@/worker/incoming-cleanup";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { ANIMATED_IMAGE, EMPTY_FILE, FORMAT_NOT_SUPPORTED, PNG_MAX_CHUNKS, pngEndOffset, SERVER_FULL, SERVER_PROCESSING_ERROR } from "./formats";
import { handleUploadRequest, SPACE_HEADER } from "./http";
import {
  importMedia,
  MediaProcessingError,
  MediaRejectedError,
  StorageFullError,
  UNREADABLE_FILE,
  type MediaServiceDeps,
} from "./import";
import { isIncomingPartName } from "./paths";
import { ascii, concat, HAS_FFMPEG, shellQuote, TEST_FFMPEG } from "./test-samples";
import {
  checkDecodes,
  detectMediaTools,
  makeVideoLoop,
  MediaToolError,
  recompressVideo,
  runToolDetailed,
  type MediaInputType,
  type MediaTools,
  withoutWebpExifNotices,
} from "./tools";

/** Pannes injectées sur la copie de travail `.part` (écriture, suppression). */
const hook = vi.hoisted(() => ({
  /** Code d'erreur renvoyé par l'écriture d'un `.part` (après avoir écrit 10 octets). */
  failWrite: undefined as string | undefined,
  /** Code d'erreur renvoyé par la suppression de la copie. */
  failRm: undefined as string | undefined,
  /** Copies `.part` écrites par `writeFile`. */
  copies: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const fail = (code: string) => Object.assign(new Error(`${code}: panne simulée`), { code });
  const writeFile = (async (file: unknown, data: unknown, ...rest: unknown[]) => {
    const name = String(file);
    if (name.endsWith(".part")) {
      hook.copies.push(name);
      if (hook.failWrite) {
        await (actual.writeFile as (...a: unknown[]) => Promise<void>)(file, (data as Uint8Array).subarray(0, 10), ...rest);
        throw fail(hook.failWrite);
      }
    }
    return (actual.writeFile as (...a: unknown[]) => Promise<void>)(file, data, ...rest);
  }) as typeof actual.writeFile;
  const rm = (async (target: unknown, ...rest: unknown[]) => {
    if (hook.failRm && hook.copies.includes(String(target))) throw fail(hook.failRm);
    return (actual.rm as (...a: unknown[]) => Promise<void>)(target, ...rest);
  }) as typeof actual.rm;
  return { ...actual, default: { ...actual, writeFile, rm }, writeFile, rm };
});

const { chmod, mkdtemp, readFile, readdir, rm, utimes, writeFile } = fsPromises;

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;
let realTools: MediaTools;
let scratch: string;
let png: Uint8Array;
let webp: Uint8Array;
let webpLossless: Uint8Array;

/** Fichier produit par le vrai ffmpeg (arguments fixes). */
async function generated(name: string, args: string[]): Promise<Uint8Array> {
  const out = path.join(scratch, name);
  const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", ...args, out], { stdio: ["ignore", "ignore", "pipe"] });
  if (r.status !== 0) throw new Error(`ffmpeg : ${r.stderr?.toString()}`);
  return new Uint8Array(await readFile(out));
}

beforeAll(async () => {
  realTools = await detectMediaTools();
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t114-qa-"));
  if (HAS_FFMPEG) {
    const src = ["-f", "lavfi", "-i", "testsrc2=size=640x480:rate=1", "-frames:v", "1"];
    png = await generated("entier.png", src);
    webp = await generated("entier.webp", src);
    webpLossless = await generated("sans-perte.webp", [...src, "-lossless", "1"]);
  }
}, 60_000);
beforeEach(async () => {
  hook.failWrite = undefined;
  hook.failRm = undefined;
  hook.copies = [];
  b = await createBench();
  data = createDataAccess(b.handle.db);
  deps = { data, storageDir: b.deps.config.storageDir, tools: async () => realTools };
}, 60_000);
afterEach(async () => {
  await b?.close();
}, 60_000);
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
  await closeSharedDatabase();
});

// ─── Outils ────────────────────────────────────────────────────────────────

const SIG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const incomingDir = () => path.join(b.deps.config.storageDir, "media", "incoming");
const filesIn = (dir: string) => readdir(dir).catch(() => [] as string[]);
const allMedia = () => b.handle.db.select().from(mediaTable);
const allJobs = () => b.handle.db.select().from(jobs);
const html = () => ascii("<html><body><script>alert(1)</script></body></html>");

/** Bloc PNG avec un vrai CRC. */
function chunk(type: string, body: Uint8Array = new Uint8Array(0)): Uint8Array {
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, body.length);
  head.set(ascii(type), 4);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(concat(ascii(type), body)) >>> 0);
  return concat(head, body, crc);
}

/** Blocs d'un PNG bien formé : position, longueur des données, type. */
function chunksOf(file: Uint8Array): { at: number; length: number; type: string }[] {
  const out: { at: number; length: number; type: string }[] = [];
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  for (let at = 8; at + 12 <= file.length; ) {
    const length = view.getUint32(at);
    out.push({ at, length, type: Buffer.from(file.subarray(at + 4, at + 8)).toString("latin1") });
    at += 12 + length;
  }
  return out;
}

const endOf = (c: { at: number; length: number }) => c.at + 12 + c.length;

async function importAs(fileName: string, buffer: Uint8Array, ctx = b.ctx.a) {
  return importMedia(ctx, { fileName, buffer }, deps);
}

async function expectNothingLeft() {
  expect(await allMedia()).toHaveLength(0);
  expect(await allJobs()).toHaveLength(0);
  expect(await filesIn(incomingDir())).toEqual([]);
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaRejectedError);
  return (error as Error).message;
}

async function expectRejected(promise: Promise<unknown>, message: string) {
  expect(await rejection(promise)).toBe(message);
  await expectNothingLeft();
}

/** Petit script shell exécutable. */
async function script(name: string, body: string): Promise<string> {
  const file = path.join(scratch, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
  return file;
}

/**
 * ffmpeg espion : note le fichier décodé (`-i`), sa taille et le contenu de son
 * dossier au moment du décodage, puis lance le vrai ffmpeg.
 */
async function spyFfmpeg(name: string): Promise<{ bin: string; calls: () => Promise<{ input: string; size: number; dir: string[] }[]> }> {
  const log = path.join(scratch, `${name}.log`);
  await writeFile(log, "");
  const bin = await script(
    name,
    [
      'in=""; prev=""',
      'for a in "$@"; do if [ "$prev" = "-i" ]; then in="$a"; fi; prev="$a"; done',
      `printf '%s|%s|%s\\n' "$in" "$(wc -c < "$in" | tr -d ' ')" "$(ls "$(dirname "$in")" | tr '\\n' ' ')" >> ${shellQuote(log)}`,
      `exec ${shellQuote(TEST_FFMPEG)} "$@"`,
    ].join("\n"),
  );
  const calls = async () =>
    (await readFile(log, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [input = "", size = "", dir = ""] = line.split("|");
        return { input, size: Number(size), dir: dir.split(" ").filter(Boolean) };
      });
  return { bin, calls };
}

// ─── Parcours des blocs : cas limites, sans ffmpeg ──────────────────────────

describe("QA T114 — pngEndOffset, cas limites", () => {
  const ihdr = () => chunk("IHDR", new Uint8Array(13));
  const idat = () => chunk("IDAT", new Uint8Array(50).fill(7));
  const good = () => concat(SIG, ihdr(), idat(), chunk("IEND"));

  it("coupé dans la signature, dans IHDR, dans IDAT, juste avant IEND, dans IEND, sans CRC d'IEND : null", () => {
    const file = good();
    const cuts = [0, 1, 7, 8, 9, 11, 12, 15, 16, 20, 32, 33, 34, 40, 33 + 30, file.length - 12, file.length - 8, file.length - 5, file.length - 4, file.length - 1];
    for (const cut of cuts) expect(pngEndOffset(file.subarray(0, cut)), `coupé à ${cut}`).toBeNull();
    expect(pngEndOffset(file)).toBe(file.length);
  });

  it("0 octet, signature seule, signature + longueur seule : null", () => {
    expect(pngEndOffset(new Uint8Array(0))).toBeNull();
    expect(pngEndOffset(SIG)).toBeNull();
    expect(pngEndOffset(concat(SIG, Uint8Array.from([0, 0, 0, 0])))).toBeNull();
  });

  it("« IEND » dans les données d'un autre bloc : ignoré, la vraie fin est trouvée", () => {
    const fake = chunk("tEXt", concat(ascii("Comment\0"), chunk("IEND"), ascii("IEND")));
    const file = concat(SIG, ihdr(), fake, idat(), chunk("IEND"));
    expect(pngEndOffset(file)).toBe(file.length);
    expect(pngEndOffset(concat(file, html()))).toBe(file.length);
    // Coupé juste après le faux IEND : toujours coupé.
    expect(pngEndOffset(file.subarray(0, 8 + 25 + fake.length))).toBeNull();
  });

  it("plusieurs IEND : la fin est celle du premier", () => {
    const file = good();
    expect(pngEndOffset(concat(file, chunk("IEND"), chunk("IEND")))).toBe(file.length);
  });

  it("blocs de longueur 0 (hors IEND) acceptés ; IEND qui porte des données : fin après ses données", () => {
    const file = concat(SIG, ihdr(), chunk("tEXt"), chunk("IDAT"), idat(), chunk("IEND"));
    expect(pngEndOffset(file)).toBe(file.length);
    const iendWithData = concat(SIG, ihdr(), idat(), chunk("IEND", new Uint8Array(4)));
    expect(pngEndOffset(iendWithData)).toBe(iendWithData.length);
    expect(pngEndOffset(iendWithData.subarray(0, iendWithData.length - 1))).toBeNull();
  });

  it("CRC faux : le parcours ne le vérifie pas (structure seule)", () => {
    const file = good();
    const bad = Uint8Array.from(file);
    bad[bad.length - 1] = bad[bad.length - 1]! ^ 0xff;
    expect(pngEndOffset(bad)).toBe(file.length);
  });

  it("tableau qui est une vue au milieu d'un plus grand (byteOffset non nul) : bonne fin", () => {
    const file = good();
    const big = concat(new Uint8Array(37).fill(0x89), file, html());
    expect(pngEndOffset(big.subarray(37))).toBe(file.length);
    expect(pngEndOffset(big.subarray(37, 37 + file.length - 1))).toBeNull();
  });

  it("type de bloc proche d'IEND (« iend », « IEN\\0 ») : pas une fin", () => {
    for (const type of ["iend", "IEN\0", "IENd"]) {
      expect(pngEndOffset(concat(SIG, ihdr(), idat(), chunk(type))), type).toBeNull();
    }
  });

  it("borne du garde-fou : PNG_MAX_CHUNKS - 1 blocs vides puis IEND (au total PNG_MAX_CHUNKS) : accepté", () => {
    const file = new Uint8Array(SIG.length + PNG_MAX_CHUNKS * 12);
    file.set(SIG);
    for (let i = 0; i < PNG_MAX_CHUNKS - 1; i++) file.set(ascii("tEXt"), SIG.length + i * 12 + 4);
    file.set(chunk("IEND"), file.length - 12);
    expect(pngEndOffset(file)).toBe(file.length);
  });
});

// ─── PNG à l'envoi, vrai ffmpeg ─────────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T114 — PNG coupé à chaque endroit, vrai ffmpeg", () => {
  it("coupé dans la signature : format refusé ; 0 octet : fichier vide", async () => {
    await expectRejected(importAs("a.png", png.subarray(0, 7)), FORMAT_NOT_SUPPORTED);
    await expectRejected(importAs("a.png", new Uint8Array(0)), EMPTY_FILE);
  });

  it("signature seule, dans IHDR, après IHDR, dans IDAT, avant IEND, IEND sans CRC, dernier octet manquant : « fichier illisible »", async () => {
    const c = chunksOf(png);
    const firstIdat = c.find((x) => x.type === "IDAT")!;
    const iend = c.at(-1)!;
    expect(iend.type).toBe("IEND");
    const cuts = {
      "signature seule": 8,
      "dans la longueur d'IHDR": 10,
      "dans IHDR": 20,
      "juste après IHDR": 33,
      "dans l'en-tête du premier IDAT": firstIdat.at + 6,
      "dans le premier IDAT": firstIdat.at + 8 + 100,
      "au milieu": Math.floor(png.length / 2),
      "juste avant IEND": iend.at,
      "IEND sans CRC": iend.at + 8,
      "dernier octet manquant": png.length - 1,
    };
    for (const [label, cut] of Object.entries(cuts)) {
      expect(await rejection(importAs("coupé.png", png.subarray(0, cut))), label).toBe(UNREADABLE_FILE);
      await expectNothingLeft();
    }
  }, 60_000);

  it("blocs IDAT du milieu perdus, structure intacte jusqu'à IEND : « fichier illisible » (le décodage voit l'image incomplète)", async () => {
    const c = chunksOf(png);
    const idats = c.filter((x) => x.type === "IDAT");
    expect(idats.length).toBeGreaterThan(3);
    const file = concat(png.subarray(0, idats[1]!.at), png.subarray(endOf(idats.at(-2)!)));
    expect(pngEndOffset(file)).toBe(file.length);
    await expectRejected(importAs("trous.png", file), UNREADABLE_FILE);
  });

  it("bloc vide (tEXt de longueur 0, CRC juste) inséré après IHDR : accepté", async () => {
    const file = concat(png.subarray(0, 33), chunk("tEXt"), png.subarray(33));
    const { media } = await importAs("vide.png", file);
    expect(media.mimeType).toBe("image/png");
  });

  it("« IEND » caché dans un bloc tEXt, puis HTML après la vraie fin : accepté, ffmpeg décode jusqu'à la vraie fin", async () => {
    const spy = await spyFfmpeg("ffmpeg-espion-1");
    deps.tools = async () => ({ ...realTools, ffmpeg: spy.bin });
    const image = concat(png.subarray(0, 33), chunk("tEXt", concat(ascii("Comment\0"), chunk("IEND"))), png.subarray(33));
    const { media } = await importAs("cache.png", concat(image, html()));
    expect(media.sizeBytes).toBe(image.length + html().length);
    const calls = await spy.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.size).toBe(image.length);
  });

  it("deux IEND (le second en trop) : accepté ; deux PNG à la suite : accepté", async () => {
    await importAs("deux-fins.png", concat(png, chunk("IEND")));
    await importAs("deux-png.png", concat(png, png));
    expect(await allMedia()).toHaveLength(2);
    expect(await filesIn(incomingDir())).toEqual([]);
  });

  it("variantes légitimes (palette, gris, gris + alpha, 16 bits, RGBA 64 bits, 1 bit) : acceptées", async () => {
    for (const fmt of ["pal8", "gray", "ya8", "gray16be", "rgba64be", "monob"]) {
      const file = await generated(`v-${fmt}.png`, ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=1", "-frames:v", "1", "-pix_fmt", fmt]);
      const { media } = await importAs(`${fmt}.png`, file);
      expect(media.mimeType, fmt).toBe("image/png");
    }
  }, 60_000);

  it("APNG (PNG animé) : accepté comme avant T114 ; APNG coupé : refusé « fichier illisible »", async () => {
    const apng = await generated("anim.png", ["-f", "lavfi", "-i", "testsrc=size=64x48:rate=5", "-t", "1", "-plays", "0", "-f", "apng"]);
    expect(Buffer.from(apng).includes("acTL")).toBe(true);
    // Avant T114 (ffprobe seul) : accepté. Toujours accepté avec le décodage.
    deps.tools = async () => ({ ...realTools, ffmpeg: null });
    await importAs("avant.png", apng);
    deps.tools = async () => realTools;
    const { media } = await importAs("anim.png", apng);
    expect(media.mimeType).toBe("image/png");
    await rm(path.join(b.deps.config.storageDir, "media"), { recursive: true, force: true });
    await b.handle.db.delete(jobs);
    await b.handle.db.delete(mediaTable);
    await expectRejected(importAs("anim-coupé.png", apng.subarray(0, apng.length - 20)), UNREADABLE_FILE);
  });

  it.fails(
    "PNG au CRC faux (IDAT) : le CRC n'est pas vérifié (choix assumé, voir decisions.md)",
    async () => {
      const c = chunksOf(png);
      const idat = c.find((x) => x.type === "IDAT")!;
      const bad = Uint8Array.from(png);
      bad[endOf(idat) - 1] = bad[endOf(idat) - 1]! ^ 0xff;
      await expectRejected(importAs("crc.png", bad), UNREADABLE_FILE);
    },
  );
});

// ─── WebP à l'envoi, vrai ffmpeg ────────────────────────────────────────────

function riff(body: Uint8Array): Uint8Array {
  const head = new Uint8Array(8);
  head.set(ascii("RIFF"));
  new DataView(head.buffer).setUint32(4, 4 + body.length, true);
  return concat(head, ascii("WEBP"), body);
}

function vp8x(flags: number, width: number, height: number): Uint8Array {
  const out = new Uint8Array(18);
  out.set(ascii("VP8X"));
  const view = new DataView(out.buffer);
  view.setUint32(4, 10, true);
  out[8] = flags;
  view.setUint32(12, width - 1, true); // 24 bits utiles, écrasés en partie par la hauteur
  out[15] = (height - 1) & 0xff;
  out[16] = ((height - 1) >> 8) & 0xff;
  out[17] = ((height - 1) >> 16) & 0xff;
  return out;
}

function webpChunk(type: string, body: Uint8Array): Uint8Array {
  const head = new Uint8Array(8);
  head.set(ascii(type));
  new DataView(head.buffer).setUint32(4, body.length, true);
  return concat(head, body, body.length % 2 ? new Uint8Array(1) : new Uint8Array(0));
}

/** TIFF minimal (en-tête big-endian, un répertoire vide). */
const TIFF = Uint8Array.from([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0]);

describe.runIf(HAS_FFMPEG)("QA T114 — WebP coupé, VP8X, vrai ffmpeg", () => {
  it("coupé dans l'en-tête RIFF (12, 15, 20 octets) : refusé", async () => {
    expect(await rejection(importAs("a.webp", webp.subarray(0, 11)))).toBe(FORMAT_NOT_SUPPORTED);
    for (const cut of [12, 15, 20]) {
      expect(await rejection(importAs("a.webp", webp.subarray(0, cut))), String(cut)).toBe(UNREADABLE_FILE);
    }
    await expectNothingLeft();
  });

  it("WebP sans perte (VP8L) coupé dans l'en-tête, au milieu, au dernier octet : « fichier illisible »", async () => {
    expect(Buffer.from(webpLossless.subarray(12, 16)).toString("latin1")).toBe("VP8L");
    for (const cut of [24, 30, Math.floor(webpLossless.length / 2), webpLossless.length - 1]) {
      expect(await rejection(importAs("l.webp", webpLossless.subarray(0, cut))), String(cut)).toBe(UNREADABLE_FILE);
    }
    await expectNothingLeft();
    const { media } = await importAs("l.webp", webpLossless);
    expect(media.mimeType).toBe("image/webp");
  });

  it("WebP avec perte (VP8) au dernier octet manquant : « fichier illisible »", async () => {
    await expectRejected(importAs("a.webp", webp.subarray(0, webp.length - 1)), UNREADABLE_FILE);
  });

  it("VP8X sans animation (VP8 et VP8L, drapeau alpha) : accepté ; coupé : refusé ; drapeau d'animation : « images animées »", async () => {
    const plain = riff(concat(vp8x(0, 640, 480), webp.subarray(12)));
    const lossless = riff(concat(vp8x(0x10, 640, 480), webpLossless.subarray(12)));
    expect((await importAs("x.webp", plain)).media.mimeType).toBe("image/webp");
    expect((await importAs("xl.webp", lossless)).media.mimeType).toBe("image/webp");
    await b.handle.db.delete(jobs);
    await b.handle.db.delete(mediaTable);
    await expectRejected(importAs("x.webp", plain.subarray(0, Math.floor(plain.length / 2))), UNREADABLE_FILE);
    await expectRejected(importAs("x.webp", plain.subarray(0, plain.length - 1)), UNREADABLE_FILE);
    await expectRejected(importAs("x.webp", riff(concat(vp8x(0x02, 640, 480), webp.subarray(12)))), ANIMATED_IMAGE);
  });

  it("VP8X avec bloc EXIF conforme (TIFF direct) : accepté", async () => {
    const file = riff(concat(vp8x(0x08, 640, 480), webp.subarray(12), webpChunk("EXIF", TIFF)));
    expect((await importAs("exif.webp", file)).media.mimeType).toBe("image/webp");
  });

  const exifWithPrefix = () => riff(concat(vp8x(0x08, 640, 480), webp.subarray(12), webpChunk("EXIF", concat(ascii("Exif\0\0"), TIFF))));

  it("VP8X dont le bloc EXIF commence par « Exif\\0\\0 » : accepté sans ffmpeg (comportement d'avant T114)", async () => {
    deps.tools = async () => ({ ...realTools, ffmpeg: null });
    expect((await importAs("avant.webp", exifWithPrefix())).media.mimeType).toBe("image/webp");
  });

  it(
    "VP8X dont le bloc EXIF commence par « Exif\\0\\0 » (écart courant, image affichable) : accepté aussi avec ffmpeg",
    async () => {
      // ffmpeg décode l'image sans erreur de décodage mais écrit « invalid TIFF header in Exif data » : ligne ignorée (T114, tour 2).
      const { media } = await importAs("exif-prefixe.webp", exifWithPrefix());
      expect(media.mimeType).toBe("image/webp");
    },
  );
});

// ─── Copie de travail `.part` ───────────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T114 — copie de travail du PNG suivi d'octets en trop", () => {
  it("la copie est un `<uuid>.part` dans media/incoming, limitée à l'image, à côté du fichier reçu ; supprimée ensuite", async () => {
    const spy = await spyFfmpeg("ffmpeg-espion-2");
    deps.tools = async () => ({ ...realTools, ffmpeg: spy.bin });
    await importAs("a.png", concat(png, html()));
    const [call] = await spy.calls();
    expect(path.dirname(call!.input)).toBe(incomingDir());
    expect(isIncomingPartName(path.basename(call!.input))).toBe(true);
    expect(call!.size).toBe(png.length);
    // Pendant le décodage : le fichier reçu et sa copie, rien d'autre.
    expect(call!.dir).toHaveLength(2);
    expect(call!.dir.every(isIncomingPartName)).toBe(true);
    expect(await filesIn(incomingDir())).toEqual([]);
  });

  it("PNG sans octet en trop : pas de copie (le fichier reçu est décodé directement)", async () => {
    const spy = await spyFfmpeg("ffmpeg-espion-3");
    deps.tools = async () => ({ ...realTools, ffmpeg: spy.bin });
    await importAs("a.png", png);
    const [call] = await spy.calls();
    expect(call!.dir).toEqual([path.basename(call!.input)]);
    expect(call!.size).toBe(png.length);
    expect(hook.copies).toEqual([]);
  });

  it("le nettoyage T14g retire une copie restée après un arrêt brutal (même nom)", async () => {
    const spy = await spyFfmpeg("ffmpeg-espion-4");
    deps.tools = async () => ({ ...realTools, ffmpeg: spy.bin });
    await importAs("a.png", concat(png, html()));
    const [call] = await spy.calls();
    // Simule la copie laissée par un serveur arrêté avant le `finally`.
    await writeFile(call!.input, png.subarray(0, 100));
    const old = new Date(Date.now() - 2 * 24 * 3_600_000);
    await utimes(call!.input, old, old);
    const result = await removeAbandonedIncomingParts(b.deps.config.storageDir, new Date());
    expect(result).toEqual({ removed: 1, failed: 0 });
    expect(await filesIn(incomingDir())).toEqual([]);
  });

  it("écriture de la copie : disque plein → « serveur plein », rien ne reste (ni copie partielle ni fichier reçu)", async () => {
    hook.failWrite = "ENOSPC";
    const error = await importAs("a.png", concat(png, html())).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StorageFullError);
    expect((error as Error).message).toBe(SERVER_FULL);
    expect(hook.copies).toHaveLength(1);
    await expectNothingLeft();
  });

  it("écriture de la copie : droits refusés → échec qui n'est pas un refus du fichier, rien ne reste", async () => {
    hook.failWrite = "EACCES";
    const error = await importAs("a.png", concat(png, html())).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(MediaRejectedError);
    await expectNothingLeft();
  });

  it("tour 2 : copie au nom déjà pris (EEXIST) : ce fichier-là n'est pas supprimé, échec qui n'est pas un refus", async () => {
    hook.failWrite = "EEXIST"; // la panne simulée laisse 10 octets : « le fichier d'un autre »
    const error = await importAs("a.png", concat(png, html())).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(MediaRejectedError);
    expect(hook.copies).toHaveLength(1);
    expect(await filesIn(incomingDir())).toEqual([path.basename(hook.copies[0]!)]);
    expect((await readFile(hook.copies[0]!)).length).toBe(10);
  });

  it(
    "suppression de la copie en échec : le PNG valide est quand même accepté (la copie reste pour T14g)",
    async () => {
      hook.failRm = "EBUSY";
      const { media } = await importAs("a.png", concat(png, html()));
      expect(media.mimeType).toBe("image/png");
    },
  );

  it(
    "suppression de la copie en échec : un PNG abîmé garde son refus « fichier illisible »",
    async () => {
      hook.failRm = "EBUSY";
      const c = chunksOf(png);
      const idat = c.find((x) => x.type === "IDAT")!;
      const bad = Uint8Array.from(png);
      for (let i = idat.at + 8 + 100; i < idat.at + 8 + 200; i++) bad[i] = bad[i]! ^ 0x55;
      expect(await rejection(importAs("abime.png", concat(bad, html())))).toBe(UNREADABLE_FILE);
    },
  );

  it("ffmpeg qui dépasse son délai (30 s) sur la copie : erreur de traitement, pas un refus, copie supprimée", async () => {
    const slow = await script("ffmpeg-lent", "exec sleep 47.114");
    deps.tools = async () => ({ ...realTools, ffmpeg: slow });
    const started = Date.now();
    const error = await importAs("a.png", concat(png, html())).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(45_000);
    expect(error).toBeInstanceOf(MediaProcessingError);
    expect(error).not.toBeInstanceOf(MediaRejectedError);
    expect((error as Error).message).toBe(SERVER_PROCESSING_ERROR);
    expect(hook.copies).toHaveLength(1);
    await expectNothingLeft();
    const left = spawnSync("pgrep", ["-f", "sleep 47.114"], { encoding: "utf8" });
    expect(left.stdout.trim()).toBe("");
  }, 60_000);

  it("envois simultanés (deux PNG + HTML valides, un abîmé + HTML, un coupé) : chacun sa copie, bons résultats, rien ne reste", async () => {
    const spy = await spyFfmpeg("ffmpeg-espion-5");
    deps.tools = async () => ({ ...realTools, ffmpeg: spy.bin });
    const idat = chunksOf(png).find((x) => x.type === "IDAT")!;
    const bad = Uint8Array.from(png);
    for (let i = idat.at + 8 + 100; i < idat.at + 8 + 200; i++) bad[i] = bad[i]! ^ 0x55;
    const results = await Promise.allSettled([
      importAs("1.png", concat(png, html())),
      importAs("2.png", concat(png, ascii("autre fin"))),
      importAs("3.png", concat(bad, html())),
      importAs("4.png", png.subarray(0, png.length - 3)),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected", "rejected"]);
    for (const r of results.slice(2)) expect(((r as PromiseRejectedResult).reason as Error).message).toBe(UNREADABLE_FILE);
    const calls = await spy.calls();
    expect(calls).toHaveLength(3); // le PNG coupé est refusé avant ffmpeg
    expect(new Set(calls.map((c) => c.input)).size).toBe(3);
    expect(new Set(hook.copies).size).toBe(3);
    expect(await allMedia()).toHaveLength(2);
    expect(await filesIn(incomingDir())).toEqual([]);
  }, 60_000);
});

// ─── Isolation ──────────────────────────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T114 — isolation entre clients", () => {
  it("A envoie un PNG coupé, B un PNG + HTML en même temps : A refusé sans trace, B accepté et invisible pour A", async () => {
    const [ra, rb] = await Promise.allSettled([
      importAs("coupé.png", png.subarray(0, png.length / 2), b.ctx.a),
      importAs("b.png", concat(png, html()), b.ctx.b),
    ]);
    expect(ra.status).toBe("rejected");
    expect(rb.status).toBe("fulfilled");
    const id = (rb as PromiseFulfilledResult<Awaited<ReturnType<typeof importAs>>>).value.media.id;
    expect(await data.media.list(b.ctx.a)).toEqual([]);
    await expect(data.media.get(b.ctx.a, id)).rejects.toThrow(NotFoundError);
    expect((await data.media.list(b.ctx.b)).map((m) => m.id)).toEqual([id]);
    expect((await allMedia()).map((m) => m.clientId)).toEqual([b.ids.B]);
  });
});

// ─── Route HTTP : textes FR et EN inchangés ─────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T114 — route d'envoi, textes FR et EN", () => {
  function session(locale: "fr" | "en"): CurrentSession {
    return {
      sessionId: "s",
      user: { id: "u", email: "x@example.com", name: "X", role: "client", locale },
      ctx: b.ctx.a,
      client: { id: b.ids.A, name: "Le Comptoir" },
      actingAs: false,
    } as unknown as CurrentSession;
  }
  function upload(body: Uint8Array, name: string): Request {
    const headers = new Headers({ host: "app.example.com", "content-type": "application/octet-stream", origin: "http://app.example.com" });
    headers.set(SPACE_HEADER, b.ids.A);
    const url = `http://app.example.com/api/medias?nom=${encodeURIComponent(name)}`;
    return new Request(url, { method: "POST", body: body as BodyInit, headers, duplex: "half" } as RequestInit);
  }
  async function send(body: Uint8Array, name: string, locale: "fr" | "en") {
    const response = await handleUploadRequest(upload(body, name), session(locale), deps);
    return { status: response.status, body: (await response.json()) as { ok: boolean; error?: string } };
  }

  it("PNG coupé et WebP coupé : 422, texte « fichier illisible » en français et en anglais (inchangés)", async () => {
    expect(translate("fr", "mediaError.unreadable")).toBe(UNREADABLE_FILE);
    const en = translate("en", "mediaError.unreadable");
    expect(en).toBe("Unreadable file: it seems damaged or incomplete. Try again with another file.");
    expect(UNREADABLE_FILE).toBe("Fichier illisible\u00a0: il semble abîmé ou incomplet. Réessayez avec un autre fichier.");
    for (const [file, name] of [
      [png.subarray(0, png.length - 4), "coupé.png"],
      [webp.subarray(0, webp.length - 1), "coupé.webp"],
    ] as const) {
      expect(await send(file, name, "fr"), name).toEqual({ status: 422, body: { ok: false, error: UNREADABLE_FILE } });
      expect(await send(file, name, "en"), name).toEqual({ status: 422, body: { ok: false, error: en } });
    }
    await expectNothingLeft();
  });

  it("WebP animé : 415, son propre message, en français et en anglais", async () => {
    const anim = riff(concat(vp8x(0x02, 64, 48), webp.subarray(12)));
    expect(await send(anim, "anim.webp", "fr")).toEqual({ status: 415, body: { ok: false, error: ANIMATED_IMAGE } });
    expect(await send(anim, "anim.webp", "en")).toEqual({
      status: 415,
      body: { ok: false, error: translate("en", "mediaError.animatedImage") },
    });
  });

  it("ffmpeg en panne sur un PNG : 503 « réessayez plus tard », pas un refus", async () => {
    const crash = await script("ffmpeg-panne", "echo 'Segmentation fault' >&2\nexit 139");
    deps.tools = async () => ({ ...realTools, ffmpeg: crash });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { status, body } = await send(concat(png, html()), "a.png", "fr");
    expect(status).toBe(503);
    expect(body.error).toBe(SERVER_PROCESSING_ERROR);
    vi.restoreAllMocks();
    await expectNothingLeft();
  });
});

// ─── Parcours complet jusqu'au Xibo simulé ──────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T114 — parcours d'envoi jusqu'au Xibo simulé", () => {
  const runAll = async () => {
    const handlers = { upload_media: createUploadMediaHandler({ tools: async () => realTools }) };
    for (let i = 0; i < 10 && (await runNextJob(b.deps, handlers)); i++) {
      // jusqu'à ce qu'il n'y ait plus rien à faire
    }
  };
  const xiboCopies = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === `tevee-media-${mediaId}`);

  it("PNG + HTML, WebP fixe, VP8X : envoyés tels quels à Xibo ; PNG coupé : jamais envoyé", async () => {
    const files: [string, Uint8Array][] = [
      ["a.png", concat(png, html())],
      ["b.webp", webp],
      ["c.webp", riff(concat(vp8x(0, 640, 480), webp.subarray(12)))],
    ];
    const imported: { id: string; jobId: string }[] = [];
    for (const [name, file] of files) {
      const { media, job } = await importAs(name, file);
      imported.push({ id: media.id, jobId: job.id });
    }
    await expect(importAs("coupé.png", png.subarray(0, png.length - 12))).rejects.toThrow(UNREADABLE_FILE);
    await runAll();
    for (const [i, { id, jobId }] of imported.entries()) {
      const row = (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0]!;
      const job = (await b.handle.db.select().from(jobs).where(eq(jobs.id, jobId)))[0]!;
      expect(job.status, job.error ?? "").toBe("succeeded");
      const copies = xiboCopies(id);
      expect(copies).toHaveLength(1);
      expect(row.xiboMediaId).toBe(copies[0]!.mediaId);
      expect(Buffer.from(copies[0]!.bytes).equals(Buffer.from(files[i]![1]))).toBe(true);
    }
    expect(b.mock.state.media.size).toBe(3);
    expect(await filesIn(incomingDir())).toEqual([]);
  }, 60_000);

  it("Xibo en 500 puis jeton expiré pendant l'envoi d'un PNG + HTML : réessayé, une seule copie dans Xibo", async () => {
    const { media, job: created } = await importAs("a.png", concat(png, html()));
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, times: 1 });
    b.mock.control({ type: "expireTokens" });
    await runAll();
    const job = (await b.handle.db.select().from(jobs).where(eq(jobs.id, created.id)))[0]!;
    expect(job.status, job.error ?? "").toBe("succeeded");
    expect(xiboCopies(media.id)).toHaveLength(1);
  }, 60_000);
});

// ─── Tour 2 : filtre des messages EXIF du décodeur WebP ─────────────────────

/** Messages EXIF exacts du décodeur WebP de ffmpeg 6.1 (adresse de même longueur que les vraies). */
const EXIF_TIFF_LINE = "[webp @ 0x55d0c0ffee00] invalid TIFF header in Exif data";
const EXIF_IFD_LINE = "[webp @ 0x55d0c0ffee00] error decoding Exif data";

/** Faux ffmpeg qui écrit ces lignes sur sa sortie d'erreur et réussit (code 0). */
async function ffmpegPrinting(name: string, lines: string[]): Promise<string> {
  const file = path.join(scratch, `${name}.stderr`);
  await writeFile(file, lines.map((l) => `${l}\n`).join(""));
  return script(name, `cat ${shellQuote(file)} >&2\nexit 0`);
}

describe.runIf(HAS_FFMPEG)("QA T114 tour 2 — WebP à l'EXIF mal formé, vrai ffmpeg", () => {
  const vp8 = () => Uint8Array.from(webp.subarray(12));
  const prefixed = () => webpChunk("EXIF", concat(ascii("Exif\0\0"), TIFF));
  const badIfd = () => webpChunk("EXIF", Uint8Array.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 50, 0xff, 0xff, 0xff, 0xff]));
  const vp8xFile = (...parts: Uint8Array[]) => riff(concat(vp8x(0x08, 640, 480), ...parts));

  it("EXIF mal formé + en-tête VP8 abîmé (code de départ faux), EXIF avant ou après l'image : refusé", async () => {
    const broken = vp8();
    broken[11] = broken[11]! ^ 0xff; // premier octet du code de départ 9d 01 2a
    for (const file of [vp8xFile(prefixed(), broken), vp8xFile(broken, prefixed()), vp8xFile(badIfd(), broken)]) {
      expect(await rejection(importAs("abime.webp", file))).toBe(UNREADABLE_FILE);
    }
    await expectNothingLeft();
  });

  it("EXIF mal formé + octets VP8 abîmés au milieu : même verdict que sans EXIF (le filtre n'ouvre rien)", async () => {
    const broken = vp8();
    const mid = Math.floor(broken.length / 2);
    for (let i = mid; i < mid + 200; i++) broken[i] = broken[i]! ^ 0xff;
    const verdict = (p: Promise<unknown>) =>
      p.then(
        () => "accepté",
        (e: unknown) => (e instanceof MediaRejectedError ? e.message : `erreur ${String(e)}`),
      );
    const without = await verdict(importAs("sans.webp", riff(concat(vp8x(0, 640, 480), broken))));
    const withExif = await verdict(importAs("avec.webp", vp8xFile(broken, prefixed())));
    expect(withExif).toBe(without);
  });

  it("plusieurs blocs EXIF (préfixe, répertoire illisible, préfixe) : entier accepté ; coupé dans l'image ou dans un EXIF : refusé", async () => {
    const whole = vp8xFile(webp.subarray(12), prefixed(), badIfd(), prefixed());
    expect((await importAs("multi.webp", whole)).media.mimeType).toBe("image/webp");
    await b.handle.db.delete(jobs);
    await b.handle.db.delete(mediaTable);
    const before = vp8xFile(prefixed(), badIfd(), webp.subarray(12));
    for (const cut of [before.subarray(0, before.length - 50), whole.subarray(0, whole.length - 3), whole.subarray(0, whole.length - 20)]) {
      expect(await rejection(importAs("multi-coupe.webp", cut)), String(cut.length)).toBe(UNREADABLE_FILE);
    }
    await expectNothingLeft();
  });

  it("EXIF énorme (5 Mo, préfixe « Exif\\0\\0 ») : entier accepté ; image coupée derrière lui ou EXIF coupé : refusé", async () => {
    const huge = webpChunk("EXIF", concat(ascii("Exif\0\0"), new Uint8Array(5_000_000)));
    expect((await importAs("enorme.webp", vp8xFile(webp.subarray(12), huge))).media.mimeType).toBe("image/webp");
    await b.handle.db.delete(jobs);
    await b.handle.db.delete(mediaTable);
    const imageAfter = vp8xFile(huge, webp.subarray(12));
    const exifLast = vp8xFile(webp.subarray(12), huge);
    for (const cut of [imageAfter.subarray(0, imageAfter.length - 50), exifLast.subarray(0, exifLast.length - 1_000_000)]) {
      expect(await rejection(importAs("enorme-coupe.webp", cut))).toBe(UNREADABLE_FILE);
    }
    await expectNothingLeft();
  }, 60_000);

  it("EXIF bien formé en dernier, fichier coupé dans l'EXIF (ou juste après son en-tête) : refusé", async () => {
    const exif = webpChunk("EXIF", concat(TIFF, new Uint8Array(2000)));
    const whole = vp8xFile(webp.subarray(12), exif);
    expect((await importAs("exif-ok.webp", whole)).media.mimeType).toBe("image/webp");
    await b.handle.db.delete(jobs);
    await b.handle.db.delete(mediaTable);
    for (const cut of [whole.length - 1, whole.length - 1000, whole.length - exif.length + 8]) {
      expect(await rejection(importAs("exif-coupe.webp", whole.subarray(0, cut))), String(cut)).toBe(UNREADABLE_FILE);
    }
    await expectNothingLeft();
  });

  it("nom de fichier qui contient une ligne EXIF : ffmpeg ne voit que le chemin interne, WebP abîmé refusé", async () => {
    const spy = await spyFfmpeg("ffmpeg-espion-nom");
    deps.tools = async () => ({ ...realTools, ffmpeg: spy.bin });
    const broken = vp8();
    broken[11] = broken[11]! ^ 0xff;
    const name = `x\n${EXIF_TIFF_LINE}\n.webp`;
    const error = await importAs(name, vp8xFile(broken, prefixed())).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaRejectedError);
    const calls = await spy.calls();
    for (const call of calls) {
      expect(call.input.includes("TIFF"), call.input).toBe(false);
      expect(isIncomingPartName(path.basename(call.input))).toBe(true);
    }
    await expectNothingLeft();
  });
});

describe.runIf(HAS_FFMPEG)("QA T114 tour 2 — portée du filtre EXIF (faux ffmpeg)", () => {
  it("seules les lignes EXIF : WebP accepté, mais PNG (entier ou suivi d'octets) et JPEG refusés « fichier illisible »", async () => {
    const jpeg = await generated("entier.jpg", ["-f", "lavfi", "-i", "testsrc2=size=640x480:rate=1", "-frames:v", "1"]);
    const fake = await ffmpegPrinting("ffmpeg-exif-seul", [EXIF_TIFF_LINE, EXIF_IFD_LINE]);
    deps.tools = async () => ({ ...realTools, ffmpeg: fake });
    expect((await importAs("a.webp", webp)).media.mimeType).toBe("image/webp");
    await b.handle.db.delete(jobs);
    await b.handle.db.delete(mediaTable);
    expect(await rejection(importAs("a.png", png))).toBe(UNREADABLE_FILE);
    expect(await rejection(importAs("b.png", concat(png, html())))).toBe(UNREADABLE_FILE);
    expect(await rejection(importAs("c.jpg", jpeg))).toBe(UNREADABLE_FILE);
    await expectNothingLeft();
  });

  it("une vraie erreur suivie de quelques lignes EXIF : WebP refusé", async () => {
    const fake = await ffmpegPrinting("ffmpeg-erreur-puis-exif", [
      "[webp @ 0x55d0c0ffee00] Invalid start code 0x2a0162",
      EXIF_TIFF_LINE,
      EXIF_IFD_LINE,
      EXIF_TIFF_LINE,
    ]);
    deps.tools = async () => ({ ...realTools, ffmpeg: fake });
    await expectRejected(importAs("a.webp", webp), UNREADABLE_FILE);
  });

  it(
    "une vraie erreur suivie de 2000 caractères de lignes EXIF : WebP refusé (la sortie gardée n'en a que les 2000 derniers)",
    async () => {
      // runToolDetailed ne garde que les 2000 derniers caractères ; sortie coupée : pas de filtre (T114, tour 3).
      // 5 × 57 + 35 × 49 = 2000 : la coupe tombe pile au début d'une ligne EXIF, l'erreur disparaît.
      // Reproduit avec le vrai ffmpeg : un WebP à l'en-tête VP8 abîmé suivi d'une centaine de
      // WebP entiers à l'EXIF mal formé (1 Mo) est accepté environ 2 fois sur 3 (ordre des fils).
      const lines = ["[webp @ 0x55d0c0ffee00] Invalid start code 0x2a0162"];
      for (let i = 0; i < 40; i++) lines.push(i % 8 === 0 ? EXIF_TIFF_LINE : EXIF_IFD_LINE);
      expect(lines.slice(1).reduce((n, l) => n + l.length + 1, 0)).toBe(2000);
      const fake = await ffmpegPrinting("ffmpeg-erreur-noyee", lines);
      deps.tools = async () => ({ ...realTools, ffmpeg: fake });
      expect(await rejection(importAs("a.webp", webp))).toBe(UNREADABLE_FILE);
    },
  );

  it("tour 3 : lignes EXIF seules, moins de 2000 caractères en tout : WebP toujours accepté", async () => {
    const lines: string[] = [];
    while (lines.reduce((n, l) => n + l.length + 1, 0) + EXIF_TIFF_LINE.length + 1 < 2000) {
      lines.push(lines.length % 2 === 0 ? EXIF_TIFF_LINE : EXIF_IFD_LINE);
    }
    expect(lines.reduce((n, l) => n + l.length + 1, 0)).toBeGreaterThan(1900);
    const fake = await ffmpegPrinting("ffmpeg-exif-1999", lines);
    deps.tools = async () => ({ ...realTools, ffmpeg: fake });
    expect((await importAs("a.webp", webp)).media.mimeType).toBe("image/webp");
  });

  it("tour 3 : lignes EXIF seules, plus de 2000 caractères : sortie coupée, refus par prudence (comme avant le tour 2)", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? EXIF_TIFF_LINE : EXIF_IFD_LINE));
    const fake = await ffmpegPrinting("ffmpeg-exif-long", lines);
    deps.tools = async () => ({ ...realTools, ffmpeg: fake });
    await expectRejected(importAs("a.webp", webp), UNREADABLE_FILE);
  });

  it("tour 3 : runToolDetailed signale une sortie d'erreur coupée (au-delà de 2000 caractères), et seulement alors", async () => {
    const run = (n: number) =>
      runToolDetailed(process.execPath, ["-e", `process.stderr.write("e".repeat(${n}))`], { timeoutMs: 20_000 });
    expect(await run(2000)).toMatchObject({ stderrTruncated: false });
    const long = await run(2001);
    expect(long.stderrTruncated).toBe(true);
    expect(long.stderr).toHaveLength(2000);
  });
});

// ─── Tour 3 : sortie d'erreur coupée, tentatives de contournement ───────────

const DROWNED_ERROR = "[webp @ 0x55d0c0ffee00] Invalid start code 0x2a0162";

/** Lignes EXIF seules (avec leurs retours à la ligne), longueur exacte `total` (≥ 98). */
function exifOnly(total: number): string {
  const count = Math.floor(total / 49) - 1;
  const rest = total - 49 * count; // 49 à 97
  const last = rest >= 57 ? EXIF_TIFF_LINE : EXIF_IFD_LINE;
  // Espaces en fin de ligne : le filtre les ignore (trimEnd), la ligne reste un message EXIF.
  return `${EXIF_IFD_LINE}\n`.repeat(count) + last.padEnd(rest - 1, " ") + "\n";
}

/** Vraie erreur en tête, puis lignes EXIF : longueur exacte `total`. */
const drowned = (total: number) => `${DROWNED_ERROR}\n${exifOnly(total - DROWNED_ERROR.length - 1)}`;

/** Découpages de la sortie d'erreur (morceaux d'octets, pause en ms entre deux écritures). */
type Split = { label: string; pieces: (bytes: Buffer) => Buffer[]; pauseMs: number };
const piecesOf = (bytes: Buffer, size: number) =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size));
const SPLITS: Split[] = [
  { label: "un seul morceau", pieces: (b) => [b], pauseMs: 0 },
  { label: "octet par octet, sans pause", pieces: (b) => piecesOf(b, 1), pauseMs: 0 },
  { label: "7 octets, pause 1 ms", pieces: (b) => piecesOf(b, 7), pauseMs: 1 },
  {
    label: "coupé pile là où commencent les 2000 derniers octets",
    pieces: (b) => (b.length > 2000 ? [b.subarray(0, b.length - 2000), b.subarray(b.length - 2000)] : [b]),
    pauseMs: 30,
  },
  { label: "coupé à 2000 octets du début", pieces: (b) => [b.subarray(0, 2000), b.subarray(2000)], pauseMs: 30 },
];

let emitterCount = 0;
/**
 * Faux ffmpeg (code 0) qui écrit `bytes` sur sa sortie d'erreur en plusieurs
 * écritures séparées (une par morceau, pause entre deux), sans lire ses arguments.
 */
async function ffmpegEmitting(bytes: Buffer, split: Split): Promise<string> {
  const n = ++emitterCount;
  const data = path.join(scratch, `emetteur-${n}.json`);
  await writeFile(data, JSON.stringify(split.pieces(bytes).map((p) => p.toString("base64"))));
  const js = path.join(scratch, `emetteur-${n}.cjs`);
  await writeFile(
    js,
    [
      'const fs = require("node:fs");',
      "const wait = new Int32Array(new SharedArrayBuffer(4));",
      `for (const p of JSON.parse(fs.readFileSync(process.argv[2], "utf8"))) {`,
      '  fs.writeSync(2, Buffer.from(p, "base64"));',
      `  if (${split.pauseMs} > 0) Atomics.wait(wait, 0, 0, ${split.pauseMs});`,
      "}",
    ].join("\n"),
  );
  return script(`emetteur-${n}`, `exec ${shellQuote(process.execPath)} ${shellQuote(js)} ${shellQuote(data)}`);
}

const decodes = (ffmpeg: string, kind: MediaInputType) =>
  checkDecodes(ffmpeg, path.join(scratch, "sans-importance"), kind, 20_000).then(
    () => "accepté",
    (e: unknown) => (e instanceof MediaToolError ? "refusé" : `autre erreur ${String(e)}`),
  );

describe.runIf(HAS_FFMPEG)("QA T114 tour 3 — sortie d'erreur coupée, contournements", () => {
  it("les gabarits ont la longueur annoncée", () => {
    for (const total of [1999, 2000, 2001, 2052, 4096]) {
      expect(exifOnly(total)).toHaveLength(total);
      expect(drowned(total)).toHaveLength(total);
      expect(withoutWebpExifNotices(exifOnly(total))).toBe("");
      expect(withoutWebpExifNotices(drowned(total))).toBe(DROWNED_ERROR);
    }
    expect(DROWNED_ERROR.length + 1).toBe(52);
  });

  it("vraie erreur + lignes EXIF, longueur autour de 2000 (coupe dans l'erreur, pile après elle, rien de coupé) : WebP refusé quel que soit le découpage", async () => {
    // 2052 : les 52 premiers caractères perdus sont exactement la ligne d'erreur et son retour à la ligne.
    for (const total of [1999, 2000, 2001, 2051, 2052, 2053, 4096]) {
      for (const split of SPLITS) {
        const fake = await ffmpegEmitting(Buffer.from(drowned(total)), split);
        expect(await decodes(fake, "image/webp"), `${total} — ${split.label}`).toBe("refusé");
      }
    }
  }, 120_000);

  it("lignes EXIF seules : acceptées jusqu'à 2000 caractères pile, refusées au-delà, quel que soit le découpage", async () => {
    for (const total of [1999, 2000, 2001, 2049]) {
      for (const split of SPLITS) {
        const fake = await ffmpegEmitting(Buffer.from(exifOnly(total)), split);
        expect(await decodes(fake, "image/webp"), `${total} — ${split.label}`).toBe(total <= 2000 ? "accepté" : "refusé");
      }
    }
  }, 120_000);

  it("parcours d'envoi complet : erreur perdue pile à la coupe (2052 caractères, un ou mille morceaux) : WebP refusé, rien d'enregistré", async () => {
    for (const split of [SPLITS[0]!, SPLITS[1]!, SPLITS[3]!]) {
      const fake = await ffmpegEmitting(Buffer.from(drowned(2052)), split);
      deps.tools = async () => ({ ...realTools, ffmpeg: fake });
      expect(await rejection(importAs("a.webp", webp)), split.label).toBe(UNREADABLE_FILE);
    }
    await expectNothingLeft();
    const ok = await ffmpegEmitting(Buffer.from(exifOnly(2000)), SPLITS[1]!);
    deps.tools = async () => ({ ...realTools, ffmpeg: ok });
    expect((await importAs("b.webp", webp)).media.mimeType).toBe("image/webp");
  }, 60_000);

  it("UTF-8 sur plusieurs octets coupé entre deux morceaux : l'erreur n'est jamais perdue sans que la coupe soit signalée", async () => {
    // Erreur avec « € » (3 octets) et « é » (2 octets) : 2000 caractères mais plus de 2000 octets.
    const accents = `${DROWNED_ERROR} donnees abimees ${"€é".repeat(20)}`;
    const text = `${accents}\n${exifOnly(2000 - accents.length - 1)}`;
    expect(text).toHaveLength(2000);
    const bytes = Buffer.from(text);
    expect(bytes.length).toBeGreaterThan(2050);
    const euro = bytes.indexOf(Buffer.from("€"));
    const splits: Split[] = [
      ...SPLITS,
      { label: "au milieu du premier €", pieces: (b) => [b.subarray(0, euro + 1), b.subarray(euro + 1)], pauseMs: 30 },
      { label: "octet par octet, pause 1 ms", pieces: (b) => piecesOf(b.subarray(0, 300), 1).concat(b.subarray(300)), pauseMs: 1 },
    ];
    for (const split of splits) {
      const fake = await ffmpegEmitting(bytes, split);
      expect(await decodes(fake, "image/webp"), split.label).toBe("refusé");
      const r = await runToolDetailed(fake, [], { timeoutMs: 20_000 });
      // Rien n'est perdu sans que la coupe soit signalée : sortie entière (lettres
      // coupées remplacées par U+FFFD, sans rien retirer) ou `stderrTruncated`.
      expect(r.stderr.includes(DROWNED_ERROR) || r.stderrTruncated, split.label).toBe(true);
    }
  }, 120_000);

  it("runToolDetailed : 2000 caractères (ou 2000 « é », 4000 octets) non coupés ; 2001 coupés, quel que soit le découpage", async () => {
    for (const split of SPLITS) {
      for (const [text, truncated] of [
        ["x".repeat(2000), false],
        ["é".repeat(2000), false],
        ["x".repeat(2001), true],
      ] as const) {
        const fake = await ffmpegEmitting(Buffer.from(text), split);
        const r = await runToolDetailed(fake, [], { timeoutMs: 20_000 });
        const label = `${text.length} ${text[0]} — ${split.label}`;
        if (text[0] === "é" && split.pieces(Buffer.from(text)).some((p) => p.length % 2 === 1)) {
          // Une lettre coupée entre deux morceaux devient deux U+FFFD : 2001 caractères, coupe signalée (prudent).
          expect(r.stderrTruncated || r.stderr === text, label).toBe(true);
        } else {
          expect(r.stderrTruncated, label).toBe(truncated);
          expect(r.stderr, label).toBe(text.slice(-2000));
        }
      }
    }
  }, 120_000);

  it("vrai ffmpeg : WebP à l'en-tête VP8 abîmé suivi d'une centaine de WebP entiers à l'EXIF mal formé : refusé à chaque essai", async () => {
    const vp8 = Uint8Array.from(webp.subarray(12));
    vp8[11] = vp8[11]! ^ 0xff;
    const exif = webpChunk("EXIF", concat(ascii("Exif\0\0"), TIFF));
    const good = riff(concat(vp8x(0x08, 640, 480), webp.subarray(12), exif));
    const file = concat(riff(concat(vp8x(0x08, 640, 480), exif, vp8)), ...Array.from({ length: 100 }, () => good));
    for (let i = 0; i < 4; i++) expect(await rejection(importAs(`noye-${i}.webp`, file)), String(i)).toBe(UNREADABLE_FILE);
    await expectNothingLeft();
  }, 120_000);

  it("PNG, JPEG et vidéo pas touchés : lignes EXIF seules (courtes ou longues) refusées, sortie vide acceptée ; recompression et version longue aussi", async () => {
    const short = await ffmpegEmitting(Buffer.from(exifOnly(200)), SPLITS[0]!);
    const long = await ffmpegEmitting(Buffer.from(exifOnly(4096)), SPLITS[0]!);
    const silent = await script("ffmpeg-muet", "exit 0");
    for (const kind of ["image/png", "image/jpeg", "image", "video", "video/mp4"] as const) {
      expect(await decodes(short, kind), kind).toBe("refusé");
      expect(await decodes(long, kind), kind).toBe("refusé");
      expect(await decodes(silent, kind), kind).toBe("accepté");
    }
    expect(await decodes(short, "image/webp")).toBe("accepté");
    const out = path.join(scratch, "sortie.mp4");
    await expect(recompressVideo(short, out, out, { width: 640, height: 480 }, 20_000)).rejects.toBeInstanceOf(MediaToolError);
    await expect(makeVideoLoop(short, out, out, 2, 20_000)).rejects.toBeInstanceOf(MediaToolError);
  }, 60_000);

  it.fails(
    "[DÉFAUT non bloquant, antérieur à T114] vraie erreur suivie de plus de 2000 retours à la ligne : refusé (la fin gardée, vide une fois nettoyée, passe)",
    async () => {
      // La coupe est signalée, mais assertNoDecodeError ne voit que la fin gardée après trim() :
      // vide, donc acceptée. Vaut aussi pour PNG, JPEG et vidéo. ffmpeg n'écrit pas de telles lignes vides.
      const fake = await ffmpegEmitting(Buffer.from(`${DROWNED_ERROR}\n${"\n".repeat(2100)}`), SPLITS[0]!);
      expect(await decodes(fake, "image/webp")).toBe("refusé");
    },
  );
});
