// QA T07a — médiathèque (service) : fichiers piégés, limites de taille pile,
// identifiants piégés, vignette disparue, isolation, demande de suppression.
// Base PGlite + Xibo simulé (banc du worker). Tests uniquement.
import { createServer, type Server } from "node:http";
import { mkdtemp, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, ValidationError, type DataAccess } from "@/server/auth";
import { campaigns, jobs, media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { deleteMedia, MediaInUseError, UPLOAD_IN_PROGRESS } from "./delete";
import { openMediaFile } from "./files";
import { FORMAT_NOT_SUPPORTED, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, MB, TOO_LARGE_IMAGE, TOO_LARGE_VIDEO } from "./formats";
import { importMedia, MediaRejectedError, TOO_MANY_PIXELS, UNREADABLE_FILE, type MediaServiceDeps } from "./import";
import { ascii, concat, HAS_FFMPEG, MAGIC, makeSamples, TEST_FFMPEG, type Samples } from "./test-samples";
import { detectMediaTools, makeThumbnail, NO_MEDIA_TOOLS, probeMedia, type MediaTools } from "./tools";

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;
let realTools: MediaTools;
let samples: Samples | undefined;
let scratch: string;

beforeAll(async () => {
  realTools = await detectMediaTools();
  if (HAS_FFMPEG) samples = await makeSamples();
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-qa-t07a-"));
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
const readAll = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer());

/** Refus propre : erreur de type MediaRejectedError, et rien n'est resté (ligne, job, fichier). */
async function expectCleanRejection(promise: Promise<unknown>, message?: string) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaRejectedError);
  if (message) expect((error as Error).message).toBe(message);
  expect(await allMedia()).toHaveLength(0);
  expect(await allJobs()).toHaveLength(0);
  expect(await filesIn("media/incoming")).toEqual([]);
  expect((await filesIn("media")).filter((f) => f !== "incoming")).toEqual([]);
}

/** Flux : en-tête puis zéros, par morceaux de 1 Mo, jusqu'à `total` octets exactement. */
async function* zerosAfter(head: Uint8Array, total: number) {
  const zeros = new Uint8Array(MB);
  let sent = 0;
  while (sent < total) {
    const part = sent === 0 ? concat(head, zeros.subarray(head.length)) : zeros;
    const chunk = part.subarray(0, Math.min(MB, total - sent));
    sent += chunk.length;
    yield chunk;
  }
}

/** PNG minimal dont l'en-tête annonce `w` × `h` pixels (contenu quasi vide : bombe de décompression). */
function pngAnnouncing(w: number, h: number): Uint8Array {
  const chunk = (type: string, body: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    const typed = Buffer.concat([Buffer.from(type, "latin1"), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed));
    return Buffer.concat([len, typed, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // 8 bits
  ihdr[9] = 2; // RVB
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(Buffer.alloc(4096))),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

function ffmpegToBuffer(args: string[], name: string): Uint8Array | null {
  const out = path.join(scratch, name);
  const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", ...args, out], { stdio: "ignore" });
  if (r.status !== 0) return null;
  return new Uint8Array(readFileSync(out));
}

// ─── Fichiers piégés ──────────────────────────────────────────────────────

describe("QA T07a — fichiers piégés", () => {
  it.runIf(HAS_FFMPEG)("polyglotte JPEG + ZIP : accepté comme image JPEG, servi en image/jpeg (jamais en zip)", async () => {
    deps.tools = async () => realTools;
    const zip = concat(ascii("PK\u0003\u0004"), ascii("\u0014\u0000\u0000\u0000evil.html<script>alert(1)</script>"));
    const polyglot = concat(samples!.jpg, zip);
    const { media } = await importMedia(b.ctx.a, { fileName: "photo.zip", buffer: polyglot, declaredType: "application/zip" }, deps);
    expect(media.mimeType).toBe("image/jpeg");
    const file = await openMediaFile(b.ctx.a, media.id, "original", deps);
    expect(file.contentType).toBe("image/jpeg");
    await readAll(file.stream);
  });

  it.runIf(HAS_FFMPEG)("image + HTML : JPEG valide suivi de HTML accepté comme image/jpeg ; PNG suivi de HTML ou seule signature PNG refusés", async () => {
    deps.tools = async () => realTools;
    const html = ascii("<html><body><script>alert(document.cookie)</script></body></html>");
    const { media } = await importMedia(b.ctx.a, { fileName: "a.html", buffer: concat(samples!.jpg, html) }, deps);
    expect(media.mimeType).toBe("image/jpeg");
    expect((await openMediaFile(b.ctx.a, media.id, "original", deps)).contentType).toBe("image/jpeg");
    await b.handle.db.delete(jobs);
    await b.handle.db.delete(mediaTable);
    await rm(path.join(b.deps.config.storageDir, "media"), { recursive: true, force: true });
    // T114 : un PNG est maintenant décodé en entier par ffmpeg, qui signale les octets après la fin de l'image.
    await expectCleanRejection(importMedia(b.ctx.a, { fileName: "a.html", buffer: concat(samples!.png, html) }, deps), UNREADABLE_FILE);
    // Signature PNG puis du HTML : pas une image.
    const fake = concat(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), html);
    await expectCleanRejection(importMedia(b.ctx.a, { fileName: "page.png", buffer: fake }, deps), UNREADABLE_FILE);
  });

  it.runIf(HAS_FFMPEG)("en-tête ftyp valide puis octets aléatoires : refusé (illisible)", async () => {
    deps.tools = async () => realTools;
    const random = new Uint8Array(200_000);
    for (let i = 0; i < random.length; i++) random[i] = (i * 2654435761) >>> 24;
    const corrupt = concat(samples!.mp4.subarray(0, 32), random);
    await expectCleanRejection(importMedia(b.ctx.a, { fileName: "film.mp4", buffer: corrupt }, deps), UNREADABLE_FILE);
  });

  it("playlist HLS déguisée en .mp4 : refusée (format non pris en charge)", async () => {
    const hls = ascii("#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nhttp://127.0.0.1:9/seg.ts\n#EXT-X-ENDLIST\n");
    await expectCleanRejection(importMedia(b.ctx.a, { fileName: "film.mp4", buffer: hls, declaredType: "video/mp4" }, deps), FORMAT_NOT_SUPPORTED);
  });

  describe.runIf(HAS_FFMPEG)("aucune URL externe n'est suivie par ffprobe / ffmpeg", () => {
    let server: Server;
    let hits = 0;
    let base = "";
    beforeAll(async () => {
      server = createServer((_req, res) => {
        hits += 1;
        res.writeHead(200, { "Content-Type": "video/mp2t" }).end(Buffer.alloc(188 * 10, 0x47));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const url = new URL("http://127.0.0.1");
      url.port = String(port);
      base = url.origin;
    });
    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    const playlist = () =>
      ascii(`#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\n${base}/seg0.ts\n#EXT-X-ENDLIST\n`);

    it("MP4 (ftyp) qui contient une playlist HLS vers une URL : refusé, aucune requête réseau", async () => {
      deps.tools = async () => realTools;
      hits = 0;
      const disguised = concat(MAGIC.mp4(), playlist());
      await expectCleanRejection(importMedia(b.ctx.a, { fileName: "film.mp4", buffer: disguised }, deps), UNREADABLE_FILE);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(hits).toBe(0);
    });

    it("ffprobe et ffmpeg (vignette) sur une vraie playlist HLS : aucune requête réseau", async () => {
      hits = 0;
      const file = path.join(scratch, "playlist.part");
      await writeFile(file, playlist());
      await probeMedia(realTools.ffprobe!, file, "video").catch(() => undefined);
      await probeMedia(realTools.ffprobe!, file, "image").catch(() => undefined);
      await makeThumbnail(realTools.ffmpeg!, { file, kind: "video" }, path.join(scratch, "t.jpg")).catch(() => undefined);
      await makeThumbnail(realTools.ffmpeg!, { file, kind: "image" }, path.join(scratch, "t2.jpg")).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(hits).toBe(0);
    });
  });

  it.runIf(HAS_FFMPEG)("image annoncée en 16 000 × 16 000 px (256 Mpx, fichier de quelques Ko) : refusée « trop grande »", async () => {
    deps.tools = async () => realTools;
    const bomb = pngAnnouncing(16_000, 16_000);
    expect(bomb.length).toBeLessThan(10_000);
    await expectCleanRejection(importMedia(b.ctx.a, { fileName: "bombe.png", buffer: bomb }, deps), TOO_MANY_PIXELS);
  });

  it.runIf(HAS_FFMPEG)("image annoncée en 50 000 × 50 000 px : refusée (quel que soit le message)", async () => {
    deps.tools = async () => realTools;
    await expectCleanRejection(importMedia(b.ctx.a, { fileName: "bombe.png", buffer: pngAnnouncing(50_000, 50_000) }, deps));
  });

  it.runIf(HAS_FFMPEG)("image de 10 000 × 10 000 px pile (100 Mpx) : à la limite, pas refusée pour sa taille", async () => {
    deps.tools = async () => realTools;
    const error = await importMedia(b.ctx.a, { fileName: "limite.png", buffer: pngAnnouncing(10_000, 10_000) }, deps).catch(
      (e: unknown) => e,
    );
    // Contenu factice : peut être jugé illisible, mais jamais « trop grande ».
    if (error instanceof Error) expect(error.message).not.toBe(TOO_MANY_PIXELS);
  });

  it.runIf(HAS_FFMPEG)("WebP animé : jamais de plantage ; s'il est refusé, rien ne reste", async () => {
    deps.tools = async () => realTools;
    const anim = ffmpegToBuffer(
      ["-f", "lavfi", "-i", "testsrc=size=64x48:rate=5", "-t", "1", "-loop", "0", "-c:v", "libwebp_anim"],
      "anim.webp",
    );
    if (!anim) return; // encodeur absent
    const result = await importMedia(b.ctx.a, { fileName: "anim.webp", buffer: anim }, deps).catch((e: unknown) => e);
    if (result instanceof Error) {
      expect(result).toBeInstanceOf(MediaRejectedError);
      expect(await allMedia()).toHaveLength(0);
      expect(await filesIn("media/incoming")).toEqual([]);
    } else {
      expect((result as { media: { mimeType: string } }).media.mimeType).toBe("image/webp");
    }
  });

  it.runIf(HAS_FFMPEG)("PNG animé (APNG) : accepté comme image PNG", async () => {
    deps.tools = async () => realTools;
    const apng = ffmpegToBuffer(["-f", "lavfi", "-i", "testsrc=size=64x48:rate=5", "-t", "1", "-plays", "0", "-f", "apng"], "anim.png");
    expect(apng).not.toBeNull();
    const { media } = await importMedia(b.ctx.a, { fileName: "anim.png", buffer: apng! }, deps);
    expect(media).toMatchObject({ type: "image", mimeType: "image/png" });
  });

  it.runIf(HAS_FFMPEG)("MP4 coupé au milieu (moov en fin de fichier) : refusé", async () => {
    deps.tools = async () => realTools;
    const half = samples!.mp4.subarray(0, Math.floor(samples!.mp4.length / 2));
    await expectCleanRejection(importMedia(b.ctx.a, { fileName: "coupé.mp4", buffer: half }, deps), UNREADABLE_FILE);
  });

  it("flux qui casse au milieu de l'envoi : erreur, rien ne reste", async () => {
    async function* broken() {
      yield concat(MAGIC.png(), new Uint8Array(1000));
      throw new Error("connexion coupée par le navigateur");
    }
    const error = await importMedia(b.ctx.a, { fileName: "a.png", stream: broken() }, deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(await allMedia()).toHaveLength(0);
    expect(await allJobs()).toHaveLength(0);
    expect(await filesIn("media/incoming")).toEqual([]);
  });

  it("en-tête découpé en morceaux d'un octet : format reconnu quand même", async () => {
    const content = concat(MAGIC.mp4(), new Uint8Array(100));
    async function* oneByOne() {
      for (const byte of content) yield Uint8Array.of(byte);
    }
    const { media } = await importMedia(b.ctx.a, { fileName: "v.mp4", stream: oneByOne() }, deps);
    expect(media).toMatchObject({ mimeType: "video/mp4", sizeBytes: content.length });
  });
});

// ─── Limites de taille pile ──────────────────────────────────────────────

describe("QA T07a — limites de taille", () => {
  it("image de 20 Mo + 1 octet, en un seul morceau : refusée", async () => {
    const buffer = new Uint8Array(MAX_IMAGE_BYTES + 1);
    buffer.set(MAGIC.jpg());
    await expectCleanRejection(importMedia(b.ctx.a, { fileName: "a.jpg", buffer }, deps), TOO_LARGE_IMAGE);
  });

  it("image de 20 Mo pile, en un seul morceau : acceptée", async () => {
    const buffer = new Uint8Array(MAX_IMAGE_BYTES);
    buffer.set(MAGIC.jpg());
    const { media } = await importMedia(b.ctx.a, { fileName: "a.jpg", buffer }, deps);
    expect(media.sizeBytes).toBe(MAX_IMAGE_BYTES);
  });

  it("vidéo de 300 Mo pile (flux) : acceptée, fichier complet sur le disque", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "film.mp4", stream: zerosAfter(MAGIC.mp4(), MAX_VIDEO_BYTES) }, deps);
    expect(media.sizeBytes).toBe(MAX_VIDEO_BYTES);
    const file = await openMediaFile(b.ctx.a, media.id, "original", deps);
    expect(file.sizeBytes).toBe(MAX_VIDEO_BYTES);
    await file.stream.cancel();
    await rm(path.join(b.deps.config.storageDir, `media/${media.id}.mp4`), { force: true });
  }, 120_000);

  it("une image de 21 Mo dont l'en-tête arrive en tout petits morceaux : refusée (limite image, pas vidéo)", async () => {
    async function* gen() {
      const head = MAGIC.png();
      for (const byte of head) yield Uint8Array.of(byte);
      yield* zerosAfter(new Uint8Array(0), 21 * MB);
    }
    await expectCleanRejection(importMedia(b.ctx.a, { fileName: "a.png", stream: gen() }, deps), TOO_LARGE_IMAGE);
  });

  it("vidéo de 300 Mo + 1 octet en un seul gros morceau après l'en-tête : refusée", async () => {
    async function* gen() {
      yield MAGIC.mp4();
      yield new Uint8Array(MAX_VIDEO_BYTES + 1 - MAGIC.mp4().length);
    }
    await expectCleanRejection(importMedia(b.ctx.a, { fileName: "a.mp4", stream: gen() }, deps), TOO_LARGE_VIDEO);
  }, 60_000);
});

// ─── Identifiants et chemins piégés ──────────────────────────────────────

describe("QA T07a — identifiants et chemins piégés", () => {
  const traps = [
    "../../../etc/passwd",
    "/etc/passwd",
    "..",
    "",
    "a\u0000b",
    "3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f\u0000",
    "' OR 1=1 --",
    "%2e%2e%2fetc%2fpasswd",
    "x".repeat(10_000),
  ];

  it("openMediaFile avec un id piégé : toujours « introuvable », jamais une autre erreur", async () => {
    await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    for (const id of traps) {
      for (const kind of ["original", "thumbnail"] as const) {
        const error = await openMediaFile(b.ctx.a, id, kind, deps).catch((e: unknown) => e);
        expect(error, `id ${JSON.stringify(id.slice(0, 40))} (${kind})`).toBeInstanceOf(NotFoundError);
      }
    }
  });

  it("deleteMedia avec un id piégé : « introuvable », aucune tâche créée", async () => {
    for (const id of traps) {
      const error = await deleteMedia(b.ctx.a, id, deps).catch((e: unknown) => e);
      expect(error, `id ${JSON.stringify(id.slice(0, 40))}`).toBeInstanceOf(NotFoundError);
    }
    expect(await allJobs()).toHaveLength(0);
  });

  it("id en majuscules d'un média existant : introuvable (pas de contournement par la casse)", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    await expect(openMediaFile(b.ctx.b, media.id.toUpperCase(), "original", deps)).rejects.toThrow(NotFoundError);
  });

  it("vignette dont le fichier a été supprimé du disque : introuvable ; le fichier d'origine reste servi", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    const relative = "thumbnails/0c5c9a3e-7d1f-4f2a-9b0e-2d4c6e8fa1b3.jpg";
    await mkdir(path.join(b.deps.config.storageDir, "thumbnails"), { recursive: true });
    await writeFile(path.join(b.deps.config.storageDir, relative), MAGIC.jpg());
    await b.handle.db.update(mediaTable).set({ thumbnailPath: relative }).where(eq(mediaTable.id, media.id));
    await rm(path.join(b.deps.config.storageDir, relative));
    await expect(openMediaFile(b.ctx.a, media.id, "thumbnail", deps)).rejects.toThrow(NotFoundError);
    const original = await openMediaFile(b.ctx.a, media.id, "original", deps);
    expect(await readAll(original.stream)).toEqual(MAGIC.png());
  });

  it("vignette remplacée par un dossier ou un lien vers un fichier hors stockage : jamais servie", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    const relative = "thumbnails/0c5c9a3e-7d1f-4f2a-9b0e-2d4c6e8fa1b3.jpg";
    await mkdir(path.join(b.deps.config.storageDir, relative), { recursive: true });
    await b.handle.db.update(mediaTable).set({ thumbnailPath: relative }).where(eq(mediaTable.id, media.id));
    await expect(openMediaFile(b.ctx.a, media.id, "thumbnail", deps)).rejects.toThrow(NotFoundError);
  });
});

// ─── Isolation ────────────────────────────────────────────────────────────

describe("QA T07a — isolation des clients", () => {
  it("B ne voit, ne lit, ne supprime ni n'utilise rien de A (écran, campagne, diffusion express)", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "secret-a.png", buffer: MAGIC.png() }, deps);
    await b.handle.db.update(jobs).set({ status: "succeeded" });
    expect((await data.media.list(b.ctx.b)).map((m) => m.id)).not.toContain(media.id);
    await expect(openMediaFile(b.ctx.b, media.id, "original", deps)).rejects.toThrow(NotFoundError);
    await expect(deleteMedia(b.ctx.b, media.id, deps)).rejects.toThrow(NotFoundError);
    await expect(data.media.update(b.ctx.b, media.id, { name: "volé" })).rejects.toThrow(NotFoundError);

    const [campaignB] = await b.handle.db
      .insert(campaigns)
      .values({ clientId: b.ids.B, name: "Campagne B", frequency: "once", allDay: true, startDate: "2026-03-29", mode: "replace" })
      .returning();
    await expect(data.campaigns.setMedia(b.ctx.b, campaignB!.id, [media.id])).rejects.toThrow();
    // T10b1 : B passe par le service (seul chemin ouvert à un client) : le média de A est introuvable.
    await expect(
      data.expressBroadcasts.createWithSyncJob(b.ctx.b, {
        mediaId: media.id,
        startsAt: new Date("2026-03-29T00:30:00Z"),
        endsAt: new Date("2026-03-29T02:30:00Z"),
        screenIds: [b.ids.screen2],
      }),
    ).rejects.toThrow(NotFoundError);
    // A utilise son média sur l'écran de B : refusé aussi.
    await expect(data.screenItems.add(b.ctx.a, b.ids.screen2, { mediaId: media.id, position: 0 })).rejects.toThrow();
    // Le média de A est intact et non utilisé.
    expect(await data.media.usage(b.ctx.a, media.id)).toEqual([]);
    expect((await data.media.get(b.ctx.a, media.id)).name).toBe("secret-a.png");
  });

  it("B ne peut pas créer, via la garde, un job d'envoi ou de suppression rattaché au client A", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    await b.handle.db.update(jobs).set({ status: "succeeded" });
    for (const type of ["upload_media", "delete_media"] as const) {
      await expect(data.jobs.create(b.ctx.b, { type, clientId: b.ids.A, payload: { mediaId: media.id } })).rejects.toThrow();
    }
    expect((await allJobs()).filter((j) => j.status !== "succeeded")).toHaveLength(0);
  });

  it("un job forgé par B sur le média de A n'empêche pas A de supprimer son média", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    await b.handle.db.update(jobs).set({ status: "succeeded" });
    await b.handle.db
      .insert(jobs)
      .values({ type: "delete_media", clientId: b.ids.B, createdByRole: "client", payload: { mediaId: media.id } });
    const job = await deleteMedia(b.ctx.a, media.id, deps);
    expect(job).toMatchObject({ type: "delete_media", clientId: b.ids.A });
  });

  it("admin global sans espace ouvert : import refusé, rien d'écrit ni lu dans le flux au-delà du nécessaire", async () => {
    let read = 0;
    async function* gen() {
      read += 1;
      yield MAGIC.png();
    }
    const error = await importMedia(b.ctx.admin, { fileName: "x.png", stream: gen() }, deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toMatch(/Ouvrez l'espace d'un client/);
    expect(read).toBe(0);
    expect(await allMedia()).toHaveLength(0);
    expect(await filesIn("media")).toEqual([]);
  });

  it("admin dans l'espace de B : ne lit pas le fichier de A ; dans l'espace de A : oui", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    await expect(openMediaFile({ ...b.ctx.admin, actingAsClientId: b.ids.B }, media.id, "original", deps)).rejects.toThrow(
      NotFoundError,
    );
    const file = await openMediaFile({ ...b.ctx.admin, actingAsClientId: b.ids.A }, media.id, "original", deps);
    expect(await readAll(file.stream)).toEqual(MAGIC.png());
  });

  it("un client ne peut pas fixer lui-même le client d'un média créé via la garde", async () => {
    await expect(
      data.media.create(b.ctx.b, { clientId: b.ids.A, name: "x", type: "image", sizeBytes: 1, mimeType: "image/png" }),
    ).rejects.toThrow();
  });
});

// ─── Demande de suppression ──────────────────────────────────────────────

describe("QA T07a — demande de suppression", () => {
  async function imported(ctx = b.ctx.a) {
    const { media, job } = await importMedia(ctx, { fileName: "Promo.png", buffer: MAGIC.png() }, deps);
    await b.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.id, job.id));
    return media;
  }

  // T112 : décision de Mehdi du 2026-12-25 — terminée ou annulée ET retirée de Xibo : acceptée ;
  // encore enregistrée dans Xibo : refusée, « (terminée, pas encore retirée des écrans) » dans la liste.
  it("utilisé par une diffusion express terminée ou annulée : acceptée une fois retirée, refusée tant qu'elle ne l'est pas", async () => {
    const removed = await imported();
    const media = await imported();
    // T10b1 : préparation par l'admin global (seul autorisé à écrire un statut directement).
    let eventId = 801;
    for (const [mediaId, xiboEventId] of [[removed.id, null], [media.id, "next"]] as const) {
      for (const [status, day] of [["ended", 29], ["cancelled", 30]] as const) {
        await data.expressBroadcasts.create(b.ctx.admin, {
          clientId: b.ids.A,
          mediaId,
          startsAt: new Date(`2026-03-${day}T00:30:00Z`),
          endsAt: new Date(`2026-03-${day}T01:30:00Z`),
          screenIds: [b.ids.screen1],
          status,
          xiboEventId: xiboEventId === null ? null : eventId++,
        });
      }
    }
    expect((await deleteMedia(b.ctx.a, removed.id, deps)).type).toBe("delete_media");
    const error = await deleteMedia(b.ctx.a, media.id, deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaInUseError);
    expect((error as MediaInUseError).places).toEqual([
      "la diffusion express du 29 mars 2026 à 01:30 (terminée, pas encore retirée des écrans)",
      "la diffusion express du 30 mars 2026 à 02:30 (terminée, pas encore retirée des écrans)",
    ]);
  });

  it("utilisé seulement par une campagne : refusée avec son nom", async () => {
    const media = await imported();
    const [campaign] = await b.handle.db
      .insert(campaigns)
      .values({ clientId: b.ids.A, name: "Brunch du dimanche", frequency: "once", allDay: true, startDate: "2026-10-25", mode: "rotation" })
      .returning();
    await data.campaigns.setMedia(b.ctx.a, campaign!.id, [media.id]);
    const error = await deleteMedia(b.ctx.a, media.id, deps).catch((e: unknown) => e);
    expect((error as MediaInUseError).places).toEqual(["la campagne « Brunch du dimanche »"]);
  });

  it("triple clic simultané : une seule tâche de suppression", async () => {
    const media = await imported();
    const results = await Promise.all([1, 2, 3].map(() => deleteMedia(b.ctx.a, media.id, deps)));
    expect(new Set(results.map((j) => j.id)).size).toBe(1);
    expect((await allJobs()).filter((j) => j.type === "delete_media")).toHaveLength(1);
  });

  it("suppression demandée pendant que l'envoi est en cours (job « running ») : refusée", async () => {
    const { media, job } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    await b.handle.db.update(jobs).set({ status: "running" }).where(eq(jobs.id, job.id));
    await expect(deleteMedia(b.ctx.a, media.id, deps)).rejects.toThrow(UPLOAD_IN_PROGRESS);
    await b.handle.db.update(jobs).set({ status: "waiting" }).where(eq(jobs.id, job.id));
    await expect(deleteMedia(b.ctx.a, media.id, deps)).rejects.toThrow(UPLOAD_IN_PROGRESS);
  });

  it("deux clients suppriment chacun leur média en même temps : deux tâches, chacune à son client", async () => {
    const ma = await imported(b.ctx.a);
    const mb = await imported(b.ctx.b);
    const [ja, jb] = await Promise.all([deleteMedia(b.ctx.a, ma.id, deps), deleteMedia(b.ctx.b, mb.id, deps)]);
    expect(ja).toMatchObject({ clientId: b.ids.A, payload: { mediaId: ma.id } });
    expect(jb).toMatchObject({ clientId: b.ids.B, payload: { mediaId: mb.id } });
  });
});
