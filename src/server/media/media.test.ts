// Médiathèque (service) : import contrôlé, isolation des clients, lecture des
// fichiers, demande de suppression. Base PGlite + Xibo simulé (banc du worker).
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, ValidationError, type DataAccess } from "@/server/auth";
import { campaigns, jobs, media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { deleteMedia, MediaInUseError, UPLOAD_IN_PROGRESS } from "./delete";
import { openMediaFile } from "./files";
import {
  EMPTY_FILE,
  FORMAT_NOT_SUPPORTED,
  MOV_NEEDS_CONVERSION,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  MB,
  TOO_LARGE_IMAGE,
  TOO_LARGE_VIDEO,
} from "./formats";
import { importMedia, MediaRejectedError, UNREADABLE_FILE, type MediaServiceDeps } from "./import";
import { chunkedStream, concat, HAS_FFMPEG, MAGIC, makeSamples, padded, type Samples } from "./test-samples";
import { detectMediaTools, NO_MEDIA_TOOLS, type MediaTools } from "./tools";

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;
let realTools: MediaTools;
let samples: Samples | undefined;

beforeAll(async () => {
  realTools = await detectMediaTools();
  if (HAS_FFMPEG) samples = await makeSamples();
}, 60_000);
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  // Par défaut sans ffprobe : les en-têtes construits à la main suffisent.
  deps = { data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const allMedia = () => b.handle.db.select().from(mediaTable);
const allJobs = () => b.handle.db.select().from(jobs);

/** Fichiers présents dans un sous-dossier du stockage (vide si absent). */
async function filesIn(folder: string): Promise<string[]> {
  return readdir(path.join(b.deps.config.storageDir, folder)).catch(() => []);
}

/** Flux « infini » : un en-tête puis des zéros, par morceaux de 1 Mo. */
function bigStream(head: Uint8Array, totalBytes: number) {
  const counter = { read: 0, cancelled: false };
  const zeros = new Uint8Array(MB);
  async function* gen() {
    try {
      let sent = 0;
      while (sent < totalBytes) {
        const first = sent === 0 ? concat(head, zeros.subarray(head.length)) : zeros;
        const part = first.subarray(0, Math.min(MB, totalBytes - sent));
        counter.read += 1;
        sent += part.length;
        yield part;
      }
    } finally {
      counter.cancelled = true;
    }
  }
  return { stream: gen(), counter };
}

async function expectRejected(promise: Promise<unknown>, message: string) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaRejectedError);
  expect((error as Error).message).toBe(message);
  // Rien n'est resté : ni ligne, ni job, ni fichier.
  expect(await allMedia()).toHaveLength(0);
  expect(await allJobs()).toHaveLength(0);
  expect(await filesIn("media/incoming")).toEqual([]);
  expect((await filesIn("media")).filter((f) => f !== "incoming")).toEqual([]);
}

describe("import : formats acceptés", () => {
  it("image PNG : ligne rattachée au client, fichier media/<id>.png, job d'envoi créé par le client", async () => {
    const { media, job } = await importMedia(b.ctx.a, { fileName: "Promo café.png", buffer: MAGIC.png() }, deps);
    expect(media).toMatchObject({
      clientId: b.ids.A,
      name: "Promo café.png",
      type: "image",
      mimeType: "image/png",
      sizeBytes: MAGIC.png().length,
      xiboMediaId: null,
      thumbnailPath: null,
    });
    expect(job).toMatchObject({ type: "upload_media", clientId: b.ids.A, createdByRole: "client", status: "pending" });
    expect(job.payload).toEqual({ mediaId: media.id });
    const stored = await readFile(path.join(b.deps.config.storageDir, `media/${media.id}.png`));
    expect(new Uint8Array(stored)).toEqual(MAGIC.png());
    expect(await filesIn("media/incoming")).toEqual([]);
  });

  it("JPG, WebP, MP4 reconnus par leur contenu ; type annoncé et extension ignorés", async () => {
    const cases = [
      { data: MAGIC.jpg(), fileName: "a.png", declaredType: "image/png", mime: "image/jpeg", ext: "jpg" },
      { data: MAGIC.webp(), fileName: "b.jpg", declaredType: "image/jpeg", mime: "image/webp", ext: "webp" },
      { data: MAGIC.mp4(), fileName: "c.mov", declaredType: "video/quicktime", mime: "video/mp4", ext: "mp4" },
    ];
    for (const c of cases) {
      const { media } = await importMedia(b.ctx.a, { fileName: c.fileName, buffer: c.data, declaredType: c.declaredType }, deps);
      expect(media.mimeType).toBe(c.mime);
      expect(await filesIn("media")).toContain(`${media.id}.${c.ext}`);
    }
  });

  it("flux lu par morceaux (ReadableStream) : même résultat", async () => {
    const content = padded(MAGIC.jpg(), 5000);
    const { stream } = chunkedStream(content, 7);
    const { media } = await importMedia(b.ctx.a, { fileName: "flux.jpg", stream }, deps);
    expect(media.sizeBytes).toBe(5000);
    const stored = await readFile(path.join(b.deps.config.storageDir, `media/${media.id}.jpg`));
    expect(new Uint8Array(stored)).toEqual(content);
  });

  it("image d'exactement 20 Mo acceptée", async () => {
    const { stream } = bigStream(MAGIC.png(), MAX_IMAGE_BYTES);
    const { media } = await importMedia(b.ctx.a, { fileName: "limite.png", stream }, deps);
    expect(media.sizeBytes).toBe(MAX_IMAGE_BYTES);
  });

  it.runIf(HAS_FFMPEG)("vrais fichiers (ffmpeg) contrôlés par ffprobe : acceptés", async () => {
    deps.tools = async () => realTools;
    for (const [fileName, content] of [
      ["a.png", samples!.png],
      ["a.jpg", samples!.jpg],
      ["a.webp", samples!.webp],
      ["v.mp4", samples!.mp4],
    ] as const) {
      const { media } = await importMedia(b.ctx.a, { fileName, buffer: content }, deps);
      expect(media.sizeBytes).toBe(content.length);
    }
  });
});

describe("import : fichiers refusés avec un message clair", () => {
  it("« .jpg » qui contient un exécutable ou un PDF", async () => {
    await expectRejected(importMedia(b.ctx.a, { fileName: "photo.jpg", buffer: MAGIC.exe(), declaredType: "image/jpeg" }, deps), FORMAT_NOT_SUPPORTED);
    await expectRejected(importMedia(b.ctx.a, { fileName: "photo.jpg", buffer: MAGIC.pdf(), declaredType: "image/jpeg" }, deps), FORMAT_NOT_SUPPORTED);
  });

  it("GIF, HEIC, texte refusés ; MOV (QuickTime) refusé quand le serveur n'a pas ffmpeg", async () => {
    for (const buffer of [MAGIC.gif(), MAGIC.heic(), new TextEncoder().encode("<html><script>alert(1)</script>")]) {
      await expectRejected(importMedia(b.ctx.a, { fileName: "x.mp4", buffer }, deps), FORMAT_NOT_SUPPORTED);
    }
    await expectRejected(importMedia(b.ctx.a, { fileName: "x.mov", buffer: MAGIC.mov() }, deps), MOV_NEEDS_CONVERSION);
  });

  it("fichier vide, flux vide, fichier trop court", async () => {
    await expectRejected(importMedia(b.ctx.a, { fileName: "vide.png", buffer: new Uint8Array(0) }, deps), EMPTY_FILE);
    await expectRejected(importMedia(b.ctx.a, { fileName: "vide.png", stream: chunkedStream(new Uint8Array(0), 10).stream }, deps), EMPTY_FILE);
    await expectRejected(importMedia(b.ctx.a, { fileName: "court.png", buffer: Uint8Array.from([0x89, 0x50]) }, deps), FORMAT_NOT_SUPPORTED);
  });

  it("format inconnu : la lecture s'arrête au premier morceau", async () => {
    const { stream, counter } = bigStream(MAGIC.pdf(), 50 * MB);
    await expectRejected(importMedia(b.ctx.a, { fileName: "doc.jpg", stream }, deps), FORMAT_NOT_SUPPORTED);
    expect(counter.read).toBe(1);
    expect(counter.cancelled).toBe(true);
  });

  it("image juste au-dessus de 20 Mo : refusée dès le dépassement", async () => {
    const { stream, counter } = bigStream(MAGIC.jpg(), MAX_IMAGE_BYTES + 1);
    await expectRejected(importMedia(b.ctx.a, { fileName: "lourde.jpg", stream }, deps), TOO_LARGE_IMAGE);
    expect(counter.read).toBe(21);
    expect(counter.cancelled).toBe(true);
  });

  it("image énorme annoncée : lecture arrêtée sans tout lire", async () => {
    const { stream, counter } = bigStream(MAGIC.png(), 2000 * MB);
    await expectRejected(importMedia(b.ctx.a, { fileName: "énorme.png", stream }, deps), TOO_LARGE_IMAGE);
    expect(counter.read).toBe(21);
  });

  it("vidéo juste au-dessus de 300 Mo : refusée dès le dépassement", async () => {
    const { stream, counter } = bigStream(MAGIC.mp4(), MAX_VIDEO_BYTES + 1);
    await expectRejected(importMedia(b.ctx.a, { fileName: "film.mp4", stream }, deps), TOO_LARGE_VIDEO);
    expect(counter.read).toBe(301);
    expect(counter.cancelled).toBe(true);
  }, 60_000);

  it.runIf(HAS_FFMPEG)("en-tête MP4 valide mais contenu abîmé : refusé par ffprobe", async () => {
    deps.tools = async () => realTools;
    await expectRejected(importMedia(b.ctx.a, { fileName: "cassé.mp4", buffer: padded(MAGIC.mp4(), 4096) }, deps), UNREADABLE_FILE);
    await expectRejected(importMedia(b.ctx.a, { fileName: "cassé.png", buffer: MAGIC.png() }, deps), UNREADABLE_FILE);
  });

  it("morceau qui n'est pas des octets : refusé", async () => {
    async function* bad() {
      yield "pas des octets" as unknown as Uint8Array;
    }
    const error = await importMedia(b.ctx.a, { fileName: "x.png", stream: bad() }, deps).catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(await allMedia()).toHaveLength(0);
  });
});

describe("import : nom de fichier piégé", () => {
  it("../, NUL et 2 000 caractères : nom nettoyé, fichier toujours sous media/<uuid>", async () => {
    const names = ["../../../etc/passwd.png", "a\u0000b.png", `${"x".repeat(2000)}.png`, "..\\..\\win.ini"];
    for (const fileName of names) {
      const { media } = await importMedia(b.ctx.a, { fileName, buffer: MAGIC.png() }, deps);
      expect(media.name).not.toMatch(/[\u0000/\\]/);
      expect(media.name.length).toBeLessThanOrEqual(120);
      expect(media.name).not.toBe("");
      expect(await filesIn("media")).toContain(`${media.id}.png`);
    }
    const names2 = (await allMedia()).map((m) => m.name).sort();
    expect(names2).toContain("passwd.png");
    expect(names2).toContain("ab.png");
    expect(names2).toContain("win.ini");
    // Rien n'a été écrit en dehors du dossier des médias.
    expect((await readdir(b.deps.config.storageDir)).sort()).toEqual(["media"]);
  });
});

describe("isolation des clients", () => {
  it("l'admin global doit ouvrir l'espace d'un client ; dans l'espace de A, le média est à A", async () => {
    await expect(importMedia(b.ctx.admin, { fileName: "x.png", buffer: MAGIC.png() }, deps)).rejects.toThrow(ValidationError);
    const adminAsA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    const { media, job } = await importMedia(adminAsA, { fileName: "x.png", buffer: MAGIC.png() }, deps);
    expect(media.clientId).toBe(b.ids.A);
    expect(job).toMatchObject({ clientId: b.ids.A, createdByRole: "admin" });
  });

  it("un client ne peut ni lire, ni supprimer, ni utiliser le média d'un autre", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "secret.png", buffer: MAGIC.png() }, deps);
    await expect(data.media.get(b.ctx.b, media.id)).rejects.toThrow(NotFoundError);
    expect(await data.media.list(b.ctx.b)).toEqual([]);
    await expect(data.media.usage(b.ctx.b, media.id)).rejects.toThrow(NotFoundError);
    await expect(deleteMedia(b.ctx.b, media.id, deps)).rejects.toThrow(NotFoundError);
    await expect(
      data.screenItems.add(b.ctx.b, b.ids.screen2, { mediaId: media.id, position: 0 }),
    ).rejects.toThrow(NotFoundError);
    // Aucune tâche de suppression n'a été créée.
    expect((await allJobs()).filter((j) => j.type === "delete_media")).toHaveLength(0);
  });

  it("la lecture des fichiers d'un autre client est refusée (vignette et fichier)", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "secret.png", buffer: MAGIC.png() }, deps);
    await b.handle.db.update(mediaTable).set({ thumbnailPath: "thumbnails/3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f.jpg" }).where(eq(mediaTable.id, media.id));
    await expect(openMediaFile(b.ctx.b, media.id, "original", deps)).rejects.toThrow(NotFoundError);
    await expect(openMediaFile(b.ctx.b, media.id, "thumbnail", deps)).rejects.toThrow(NotFoundError);
    const adminAsB = { ...b.ctx.admin, actingAsClientId: b.ids.B };
    await expect(openMediaFile(adminAsB, media.id, "original", deps)).rejects.toThrow(NotFoundError);
  });

  it("un client ne peut pas écrire la vignette, l'id Xibo ni les métadonnées d'un média", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    for (const patch of [{ thumbnailPath: "thumbnails/x.jpg" }, { xiboMediaId: 1 }, { width: 10 }, { durationMs: 5 }]) {
      await expect(data.media.update(b.ctx.a, media.id, patch)).rejects.toThrow();
    }
  });

  it("la garde refuse un type de média incohérent ou non pris en charge", async () => {
    for (const input of [
      { name: "x", type: "image" as const, sizeBytes: 1, mimeType: "image/gif" },
      { name: "x", type: "video" as const, sizeBytes: 1, mimeType: "image/png" },
      { name: "x", type: "image" as const, sizeBytes: 1, mimeType: "text/html" },
    ]) {
      await expect(data.media.create(b.ctx.a, input)).rejects.toThrow(ValidationError);
    }
  });
});

describe("lecture des fichiers", () => {
  const read = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer());

  it("fichier d'origine : contenu, type et taille", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.jpg", buffer: padded(MAGIC.jpg(), 300) }, deps);
    const file = await openMediaFile(b.ctx.a, media.id, "original", deps);
    expect(file.contentType).toBe("image/jpeg");
    expect(file.sizeBytes).toBe(300);
    expect(await read(file.stream)).toEqual(padded(MAGIC.jpg(), 300));
  });

  it("vignette : introuvable tant qu'elle n'existe pas, servie ensuite ; chemin hors format refusé", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    await expect(openMediaFile(b.ctx.a, media.id, "thumbnail", deps)).rejects.toThrow(NotFoundError);

    const relative = "thumbnails/3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f.jpg";
    await mkdir(path.join(b.deps.config.storageDir, "thumbnails"), { recursive: true });
    await writeFile(path.join(b.deps.config.storageDir, relative), MAGIC.jpg());
    await b.handle.db.update(mediaTable).set({ thumbnailPath: relative }).where(eq(mediaTable.id, media.id));
    const thumb = await openMediaFile(b.ctx.a, media.id, "thumbnail", deps);
    expect(thumb.contentType).toBe("image/jpeg");
    expect(await read(thumb.stream)).toEqual(MAGIC.jpg());

    // Chemin trafiqué en base (autre dossier, remontée) : jamais ouvert.
    for (const bad of ["../secret.jpg", "screenshots/3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f.png", `media/${media.id}.png`, "/etc/passwd"]) {
      await b.handle.db.update(mediaTable).set({ thumbnailPath: bad }).where(eq(mediaTable.id, media.id));
      await expect(openMediaFile(b.ctx.a, media.id, "thumbnail", deps)).rejects.toThrow(NotFoundError);
    }
  });

  it("fichier manquant sur le disque : introuvable", async () => {
    const [row] = await b.handle.db
      .insert(mediaTable)
      .values({ clientId: b.ids.A, name: "fantôme", type: "image", sizeBytes: 1, mimeType: "image/png" })
      .returning();
    await expect(openMediaFile(b.ctx.a, row!.id, "original", deps)).rejects.toThrow(NotFoundError);
  });
});

describe("demande de suppression", () => {
  async function imported() {
    const { media, job } = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, deps);
    // L'envoi est terminé (le worker n'est pas lancé ici).
    await b.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.id, job.id));
    return media;
  }

  it("refusée si le média est utilisé, avec la liste lisible des endroits", async () => {
    const media = await imported();
    await data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 0 });
    await data.screenItems.add(b.ctx.a, b.ids.screen3, { mediaId: media.id, position: 0 });
    const [campaign] = await b.handle.db
      .insert(campaigns)
      .values({ clientId: b.ids.A, name: "Soldes d'hiver", frequency: "once", allDay: true, startDate: "2026-03-29", mode: "replace" })
      .returning();
    await data.campaigns.setMedia(b.ctx.a, campaign!.id, [media.id]);
    // T10b1 : préparation par l'admin global (écriture brute refusée au client).
    await data.expressBroadcasts.create(b.ctx.admin, {
      clientId: b.ids.A,
      mediaId: media.id,
      startsAt: new Date("2026-10-25T01:30:00Z"), // 02:30 heure d'hiver à Paris, jour du changement d'heure
      endsAt: new Date("2026-10-25T03:00:00Z"),
      screenIds: [b.ids.screen1],
    });

    const error = await deleteMedia(b.ctx.a, media.id, deps).catch((e) => e);
    expect(error).toBeInstanceOf(MediaInUseError);
    expect(error.places).toEqual([
      "l'écran « Caisse »",
      "l'écran « Vitrine »",
      "la campagne « Soldes d'hiver »",
      "la diffusion express du 25 octobre 2026 à 02:30 (heure d'hiver)",
    ]);
    expect(error.message).toContain("Retirez-le d'abord");
    expect((await allJobs()).filter((j) => j.type === "delete_media")).toHaveLength(0);
  });

  it("campagne terminée depuis longtemps : bloque aussi ; retirée de la campagne, le média se supprime (T40)", async () => {
    const media = await imported();
    const [campaign] = await b.handle.db
      .insert(campaigns)
      .values({ clientId: b.ids.A, name: "Été 2020", frequency: "once", allDay: true, startDate: "2020-07-01", endDate: "2020-07-02", mode: "replace" })
      .returning();
    await data.campaigns.setMedia(b.ctx.a, campaign!.id, [media.id]);
    const error = await deleteMedia(b.ctx.a, media.id, deps).catch((e) => e);
    expect(error).toBeInstanceOf(MediaInUseError);
    expect(error.places).toEqual(["la campagne « Été 2020 »"]);
    expect(error.message).toContain("des campagnes, même terminées");
    await data.campaigns.setMedia(b.ctx.a, campaign!.id, []);
    expect((await deleteMedia(b.ctx.a, media.id, deps)).type).toBe("delete_media");
  });

  it("refusée pendant l'envoi ; ensuite une seule tâche de suppression (double clic)", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    await expect(deleteMedia(b.ctx.a, media.id, deps)).rejects.toThrow(UPLOAD_IN_PROGRESS);
    await b.handle.db.update(jobs).set({ status: "failed" }).where(eq(jobs.type, "upload_media"));
    const [first, second] = await Promise.all([deleteMedia(b.ctx.a, media.id, deps), deleteMedia(b.ctx.a, media.id, deps)]);
    expect(first!.id).toBe(second!.id);
    expect(first).toMatchObject({ type: "delete_media", clientId: b.ids.A, payload: { mediaId: media.id } });
    expect((await allJobs()).filter((j) => j.type === "delete_media")).toHaveLength(1);
  });

  it("la base refuse deux tâches actives sur le même média", async () => {
    const media = await imported();
    await data.jobs.create(b.ctx.a, { type: "delete_media", clientId: b.ids.A, payload: { mediaId: media.id } });
    await expect(
      data.jobs.create(b.ctx.a, { type: "upload_media", clientId: b.ids.A, payload: { mediaId: media.id } }),
    ).rejects.toThrow();
  });
});
