// T19a : vidéo seule en boucle sans flash noir (liste de base d'un écran).
// Contre le Xibo simulé, avec le vrai ffmpeg (FFMPEG_PATH / FFPROBE_PATH) :
// une liste d'UNE seule vidéo sans durée choisie est publiée avec sa version
// longue (la même vidéo répétée) ; tout autre cas garde les fichiers d'origine ;
// passage 1 → 2 → 1 élément ; réutilisation entre écrans du même client ;
// ménage ; ffmpeg absent ou en échec ; réponse perdue ; suppression de
// l'original ; réconciliation ; isolation ; conversion Xibo (T20).
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG, TEST_FFPROBE } from "@/server/media/test-samples";
import { detectMediaTools, NO_MEDIA_TOOLS, probeMedia, type MediaTools } from "@/server/media/tools";
import { addScreenItem, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName } from "@/server/xibo";
import { spawnSync } from "node:child_process";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import {
  loneUntimedItem,
  loopRepeats,
  wantsVideoLoop,
  type VideoLoopLimits,
  type VideoLoopOptions,
} from "./jobs/video-loop";
import { compareScreen } from "./reconcile-compare";
import { reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Limites réduites : vidéo de 2 s → 5 répétitions (10 s). */
const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const SOURCE_MS = 2000;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let workDir: string;
let sample: string;
let frozen: Date | null = null;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t19a-"));
  sample = path.join(workDir, "court.mp4");
  if (HAS_FFMPEG) {
    const r = spawnSync(
      TEST_FFMPEG,
      [
        ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=64x48:rate=10"],
        ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000", "-t", "2"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", sample],
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    if (r.status !== 0) throw new Error(`ffmpeg (échantillon) : ${r.stderr?.toString()}`);
  }
});
afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
  await closeSharedDatabase();
});

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
  frozen = null;
  const realNow = b.deps.now;
  b.deps.now = () => frozen ?? realNow();
});
afterEach(async () => {
  await b?.close();
});

function handlers(options: VideoLoopOptions = {}): JobHandlers {
  return { ...JOB_HANDLERS, publish: createPublishHandler({ limits: LIMITS, ...options }) };
}

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0];

async function runAll(h: JobHandlers = handlers(), maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, h))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

/** Vidéo du client, déjà envoyée à Xibo (fichier d'origine sur disque). */
async function makeVideo(
  name: string,
  clientId = b.ids.A,
  over: { durationMs?: number | null; sizeBytes?: number } = {},
) {
  const [row] = await b.handle.db
    .insert(media)
    .values({
      clientId,
      name,
      type: "video",
      sizeBytes: over.sizeBytes ?? 12_000,
      mimeType: "video/mp4",
      durationMs: over.durationMs === undefined ? SOURCE_MS : over.durationMs,
    })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  if (HAS_FFMPEG) await copyFile(sample, file);
  else await writeFile(file, new Uint8Array([0]));
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(row!.id),
    mediaType: "video",
    storedAs: `${xiboMediaId}.mp4`,
    fileName: `${name}.mp4`,
    fileSize: 12_000,
    duration: 2,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "video/mp4",
    bytes: new Uint8Array([1]),
    released: 1,
  });
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { ...row!, xiboMediaId };
}

async function makeImage(name: string, clientId = b.ids.A) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-image-${xiboMediaId}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.jpg`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/jpeg",
    bytes: new Uint8Array([1]),
    released: 1,
  });
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId })
    .returning();
  return row!;
}

/** Publie l'écran et fait tourner le worker jusqu'à la fin (ou l'attente). */
async function publish(screenId: string, ctx = b.ctx.a, h: JobHandlers = handlers()) {
  const { job: j } = await requestPublish(ctx, screenId, data);
  for (let i = 0; i < 15; i++) {
    const status = (await job(j.id)).status;
    if (status === "succeeded" || status === "failed" || status === "waiting") break;
    await runNextJob(b.deps, h);
  }
  return job(j.id);
}

const widgetMedia = (playlistId: number | null) =>
  [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === playlistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]);
const loopsInXibo = (mediaId: string) =>
  [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));
const uploads = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "POST" && r.path === "/api/library");
const warnings = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);

async function probeLoop(id: number): Promise<number | null> {
  const m = b.mock.state.media.get(id)!;
  const file = path.join(workDir, `loop-${id}.mp4`);
  await writeFile(file, m.bytes);
  return (await probeMedia(TEST_FFPROBE, file, "video")).durationMs;
}

describe("T19a — règle et longueur (fonctions pures)", () => {
  it("une seule vidéo, rien d'autre, sans durée choisie", () => {
    const video = { media: { type: "video" as const }, durationSeconds: null };
    const image = { media: { type: "image" as const }, durationSeconds: null };
    expect(wantsVideoLoop([video])).toBe(true);
    expect(wantsVideoLoop([])).toBe(false);
    expect(wantsVideoLoop([video, video])).toBe(false);
    expect(wantsVideoLoop([video, image])).toBe(false);
    expect(wantsVideoLoop([image])).toBe(false);
    expect(wantsVideoLoop([{ ...video, durationSeconds: 15 }])).toBe(false);
    // La même règle sert au ménage et à la réconciliation (type inconnu : seul compte « un élément sans durée »).
    expect(loneUntimedItem([{ durationSeconds: null }])).toEqual({ durationSeconds: null });
    expect(loneUntimedItem([{ durationSeconds: 15 }])).toBeNull();
    expect(loneUntimedItem([{ durationSeconds: null }, { durationSeconds: null }])).toBeNull();
    expect(loneUntimedItem([])).toBeNull();
  });

  it("environ 10 min, 300 Mo au plus ; rien au-delà de 5 min, durée inconnue ou N < 2", () => {
    const mb = 1_000_000;
    expect(loopRepeats({ durationMs: 10_000, sizeBytes: 2 * mb })).toBe(60);
    // Vidéo lourde : limitée par la taille (300 Mo / 20 Mo = 15).
    expect(loopRepeats({ durationMs: 10_000, sizeBytes: 20 * mb })).toBe(15);
    // 2 répétitions dépasseraient 300 Mo : rien.
    expect(loopRepeats({ durationMs: 10_000, sizeBytes: 151 * mb })).toBeNull();
    expect(loopRepeats({ durationMs: 10_000, sizeBytes: 150 * mb })).toBe(2);
    expect(loopRepeats({ durationMs: 299_000, sizeBytes: mb })).toBe(2);
    expect(loopRepeats({ durationMs: 300_000, sizeBytes: mb })).toBeNull();
    expect(loopRepeats({ durationMs: 45 * 60_000, sizeBytes: mb })).toBeNull();
    expect(loopRepeats({ durationMs: null, sizeBytes: mb })).toBeNull();
    expect(loopRepeats({ durationMs: 0, sizeBytes: mb })).toBeNull();
    // Vidéo de 7 min… non : déjà ≥ 5 min. Vidéo de 4 min : 600 / 240 = 2,5 → 3.
    expect(loopRepeats({ durationMs: 240_000, sizeBytes: mb })).toBe(3);
  });
});

describe.skipIf(!HAS_FFMPEG)("T19a — publication d'une liste d'écran", () => {
  it("une seule vidéo sans durée choisie → version longue envoyée dans le dossier du client, durée ≈ N × durée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    const before = b.mock.requests().length;
    const done = await publish(s1.id);
    expect(done.status).toBe("succeeded");

    const [loop] = loopsInXibo(v.id);
    expect(loop).toBeDefined();
    expect(loopsInXibo(v.id)).toHaveLength(1);
    expect(uploads(before)).toHaveLength(1);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop!.mediaId);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop!.mediaId]);
    // Rangée dans le dossier Xibo du client.
    const folder = [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(b.ids.A));
    expect(loop!.folderId).toBe(folder!.id);
    // Durée vérifiée : 5 × 2 s (tolérance 5 %).
    const ms = await probeLoop(loop!.mediaId);
    expect(Math.abs(ms! - REPEATS * SOURCE_MS)).toBeLessThanOrEqual(REPEATS * SOURCE_MS * 0.05);
    // Le commerçant ne voit rien : instantané publié = élément d'origine, médiathèque inchangée.
    const screen = (await b.handle.db.select().from(screens).where(eq(screens.id, s1.id)))[0]!;
    expect(screen.publishedItems).toEqual([expect.objectContaining({ itemId: item.id, mediaId: v.id, durationSeconds: null })]);
    expect((await data.media.list(b.ctx.a)).map((m) => m.id)).toEqual([v.id]);
    // Fichier temporaire supprimé.
    const incoming = path.join(b.deps.config.storageDir, "media", "incoming");
    expect(await readdir(incoming).catch(() => [])).toEqual([]);

    // Republier sans changement : la version longue est réutilisée, rien n'est renvoyé.
    const again = b.mock.requests().length;
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(uploads(again)).toEqual([]);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop!.mediaId]);
  });

  it("deux vidéos, vidéo + image, ou vidéo seule avec une durée choisie → fichiers d'origine", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v1 = await makeVideo("v1");
    const v2 = await makeVideo("v2");
    const img = await makeImage("menu.jpg");

    await addScreenItem(b.ctx.a, s1.id, { mediaId: v1.id }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v2.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v1.xiboMediaId, v2.xiboMediaId]);

    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    await addScreenItem(b.ctx.a, s3.id, { mediaId: v1.id }, data);
    await addScreenItem(b.ctx.a, s3.id, { mediaId: img.id }, data);
    expect((await publish(s3.id)).status).toBe("succeeded");
    expect(widgetMedia(s3.xiboPlaylistId)).toEqual([v1.xiboMediaId, img.xiboMediaId]);

    expect(loopsInXibo(v1.id)).toEqual([]);
    expect(loopsInXibo(v2.id)).toEqual([]);
    expect(uploads()).toEqual([]);
  });

  it("vidéo seule avec une durée choisie → original, durée gardée ; une période n'empêche pas la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id, durationSeconds: 15 }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
    const [w] = [...b.mock.state.widgets.values()].filter((x) => x.playlistId === s1.xiboPlaylistId);
    expect(w!.duration).toBe(15);
    expect(loopsInXibo(v.id)).toEqual([]);

    // Durée retirée, période posée : version longue.
    await data.screenItems.update(b.ctx.a, item.id, {
      durationSeconds: null,
      fromAt: new Date("2026-12-01T08:00:00Z"),
      toAt: new Date("2027-01-31T08:00:00Z"),
    });
    expect((await publish(s1.id)).status).toBe("succeeded");
    const [loop] = loopsInXibo(v.id);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop!.mediaId]);
  });

  it("1 → 2 éléments : original remis et version longue retirée de Xibo ; retour à 1 : version longue de nouveau", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const first = loopsInXibo(v.id)[0]!.mediaId;
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([first]);

    const img = await makeImage("menu.jpg");
    const imgItem = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    // Ordre et durées de la liste à plusieurs éléments inchangés.
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId, img.xiboMediaId]);
    const widgets = [...b.mock.state.widgets.values()].filter((x) => x.playlistId === s1.xiboPlaylistId);
    expect(widgets.find((x) => x.mediaIds[0] === v.xiboMediaId)!.useDuration).toBe(0);
    expect(b.mock.state.media.has(first)).toBe(false);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();

    await removeScreenItem(b.ctx.a, imgItem.id, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const [again] = loopsInXibo(v.id);
    expect(again).toBeDefined();
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([again!.mediaId]);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(again!.mediaId);
  });

  it("deux écrans du même client, même vidéo seule : une seule version longue, gardée tant que l'autre écran s'en sert", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    await addScreenItem(b.ctx.a, s3.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect((await publish(s3.id)).status).toBe("succeeded");
    expect(loopsInXibo(v.id)).toHaveLength(1);
    expect(uploads()).toHaveLength(1);
    const loop = loopsInXibo(v.id)[0]!.mediaId;
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop]);
    expect(widgetMedia(s3.xiboPlaylistId)).toEqual([loop]);

    // L'écran 1 passe à 2 éléments : l'écran 3 s'en sert encore, elle reste.
    const img = await makeImage("menu.jpg");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId, img.xiboMediaId]);
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect(widgetMedia(s3.xiboPlaylistId)).toEqual([loop]);

    // L'écran 3 aussi : plus personne ne s'en sert, elle est retirée.
    await addScreenItem(b.ctx.a, s3.id, { mediaId: img.id }, data);
    expect((await publish(s3.id)).status).toBe("succeeded");
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
  });

  it("vidéo de 5 min ou plus, durée inconnue, ou trop lourde → pas de version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const cases = [
      await makeVideo("longue", b.ids.A, { durationMs: 300_000 }),
      await makeVideo("inconnue", b.ids.A, { durationMs: null }),
      // 2 répétitions dépasseraient la limite de 50 Mo du banc.
      await makeVideo("lourde", b.ids.A, { sizeBytes: 30_000_000 }),
    ];
    let current: string | null = null;
    for (const v of cases) {
      if (current) await removeScreenItem(b.ctx.a, current, data);
      current = (await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data)).id;
      expect((await publish(s1.id)).status).toBe("succeeded");
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
      expect(loopsInXibo(v.id)).toEqual([]);
    }
    expect(uploads()).toEqual([]);
  });

  it("ffmpeg absent ou en échec → original publié, publication réussie, noté au journal du worker", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);

    const absent = await publish(s1.id, b.ctx.a, handlers({ tools: async () => NO_MEDIA_TOOLS }));
    expect(absent.status).toBe("succeeded");
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
    expect(warnings().some((m) => m.includes("ffmpeg ou ffprobe absent"))).toBe(true);

    const real = await detectMediaTools();
    const broken: MediaTools = { ...real, ffmpeg: "/bin/false" };
    const failed = await publish(s1.id, b.ctx.a, handlers({ tools: async () => broken }));
    expect(failed.status).toBe("succeeded");
    expect(failed.attempts).toBe(0);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
    expect(warnings().some((m) => m.includes("version longue impossible"))).toBe(true);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect(uploads()).toEqual([]);
    const incoming = path.join(b.deps.config.storageDir, "media", "incoming");
    expect(await readdir(incoming).catch(() => [])).toEqual([]);
  });

  it("fichier refusé par Xibo (données refusées, ou trop lourd pour son serveur web) → original publié, publication réussie", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    for (const status of [422, 413]) {
      b.logs.length = 0;
      b.mock.control({ type: "http", path: "/api/library", method: "POST", status, times: 1 });
      const done = await publish(s1.id);
      expect(done.status).toBe("succeeded");
      expect(done.attempts).toBe(0);
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
      expect(warnings().some((m) => m.includes("version longue refusée par Xibo"))).toBe(true);
      expect(loopsInXibo(v.id)).toEqual([]);
    }
  });

  it("réponse perdue à l'envoi de la version longue → retrouvée par son nom, pas de doublon", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    b.mock.control({ type: "http", path: "/api/library", method: "POST", afterHandler: true, network: true, times: 1 });
    const done = await publish(s1.id);
    expect(done.status).toBe("succeeded");
    expect(loopsInXibo(v.id)).toHaveLength(1);
    const loop = loopsInXibo(v.id)[0]!.mediaId;
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop]);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop);

    // Réponse perdue ET recherche impossible : nouvel essai de la tâche, toujours sans doublon.
    const v2 = await makeVideo("v2");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    await addScreenItem(b.ctx.a, s3.id, { mediaId: v2.id }, data);
    b.mock.control({ type: "http", path: "/api/library", method: "POST", afterHandler: true, network: true, times: 1 });
    b.mock.control({ type: "http", path: "/api/library", method: "GET", status: 503, times: 1, skip: 1 });
    expect((await publish(s3.id)).status).toBe("succeeded");
    expect(loopsInXibo(v2.id)).toHaveLength(1);
    expect(widgetMedia(s3.xiboPlaylistId)).toEqual([loopsInXibo(v2.id)[0]!.mediaId]);
  });

  it("version longue disparue de Xibo → refaite au lieu de publier un identifiant mort", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const first = loopsInXibo(v.id)[0]!.mediaId;
    // Supprimée à la main dans Xibo (avec son widget).
    b.mock.state.media.delete(first);
    for (const w of [...b.mock.state.widgets.values()]) if (w.mediaIds.includes(first)) b.mock.state.widgets.delete(w.widgetId);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const [again] = loopsInXibo(v.id);
    expect(again!.mediaId).not.toBe(first);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([again!.mediaId]);
  });

  it("suppression de l'original → version longue retirée de Xibo d'abord ; encore utilisée → rien n'est supprimé", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = loopsInXibo(v.id)[0]!.mediaId;

    // Retirée de la liste mais pas encore republiée : la version longue est encore sur l'écran.
    await removeScreenItem(b.ctx.a, item.id, data);
    const first = await data.media.requestDeletion(b.ctx.a, v.id);
    await runAll();
    const refused = await job(first.job!.id);
    expect(refused.status).toBe("failed");
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(true);
    const kept = (await mediaRowOf(v.id))!;
    expect(kept.deletingAt).toBeNull();
    expect(kept.loopXiboMediaId).toBe(loop);
    expect(kept.xiboMediaId).toBe(v.xiboMediaId);

    // Publication de la liste vide, ménage en échec (n'échoue pas la publication) :
    // la version longue reste, plus utilisée, et la suppression du média la retire.
    b.mock.control({ type: "http", path: `/api/library/${loop}`, method: "DELETE", status: 503, times: 1 });
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(warnings().some((m) => m.includes("pas encore retirée de Xibo"))).toBe(true);
    expect(b.mock.state.media.has(loop)).toBe(true);

    const second = await data.media.requestDeletion(b.ctx.a, v.id);
    await runAll();
    expect((await job(second.job!.id)).status).toBe("succeeded");
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(false);
    expect(await mediaRowOf(v.id)).toBeUndefined();
  });

  it("réconciliation : la version longue d'une vidéo seule n'est pas un écart", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loopsInXibo(v.id)[0]!.mediaId]);
    const result = await reconcileScreens(b.deps, { screenIds: [s1.id] });
    expect(result).toMatchObject({ checked: 1, drifts: 0 });
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.type, "reconcile_drift"))).toEqual([]);
  });

  it("isolation : la version longue d'un client n'est jamais retirée ni réutilisée par un autre", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const vb = await makeVideo("video-b", b.ids.B);
    await addScreenItem(b.ctx.b, s2.id, { mediaId: vb.id }, data);
    // Écran 2 hors ligne : la publication attend, mais le contenu est envoyé.
    const pb = await publish(s2.id, b.ctx.b);
    expect(["waiting", "succeeded"]).toContain(pb.status);
    const loopB = loopsInXibo(vb.id)[0]!;
    const folderB = [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(b.ids.B))!;
    expect(loopB.folderId).toBe(folderB.id);

    // Le client A publie (son ménage ne regarde que ses propres médias).
    const va = await makeVideo("video-a", b.ids.A);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: va.id }, data);
    const img = await makeImage("menu.jpg");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(b.mock.state.media.has(loopB.mediaId)).toBe(true);
    expect(widgetMedia(s1.xiboPlaylistId)).not.toContain(loopB.mediaId);
    expect((await mediaRowOf(vb.id))!.loopXiboMediaId).toBe(loopB.mediaId);

    // Le client A ne peut ni voir ni utiliser la vidéo de B.
    await expect(data.media.get(b.ctx.a, vb.id)).rejects.toThrow();
    await expect(addScreenItem(b.ctx.a, s1.id, { mediaId: vb.id }, data)).rejects.toThrow();
  });

  it("version longue « en cours de conversion » dans Xibo (T20) → attente, puis publiée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    b.mock.control({ type: "mediaConversion", ms: 3_600_000 });
    const t0 = new Date();
    frozen = t0;
    const waiting = await publish(s1.id);
    expect(waiting.status).toBe("waiting");
    const [loop] = loopsInXibo(v.id);
    expect(loop!.released).toBe(0);
    // Rien d'écrit dans la liste de l'écran pendant l'attente.
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([]);

    b.mock.control({ type: "mediaReleased", mediaId: loop!.mediaId, released: 1 });
    frozen = new Date(t0.getTime() + 60_000);
    for (let i = 0; i < 10 && (await job(waiting.id)).status !== "succeeded"; i++) await runNextJob(b.deps, handlers());
    expect((await job(waiting.id)).status).toBe("succeeded");
    expect(loopsInXibo(v.id)).toHaveLength(1);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop!.mediaId]);
  });
});

describe("T19a — réconciliation (comparaison pure)", () => {
  const base = {
    screenId: "s1",
    clientId: "c1",
    screenName: "Vitrine",
    clientName: "Le Comptoir",
    xiboDisplayId: 1,
    displayGroupId: 10,
    playlistId: 20,
    layoutId: 30,
    layoutCampaignId: 31,
    campaigns: [],
    express: [],
    knownEventIds: [],
    eventsSyncInProgress: false,
  };
  const observed = (mediaIds: number[]) => ({
    displayGroupFound: true,
    displayInGroup: true,
    playlistWidgets: mediaIds.map((id, i) => ({ widgetId: i + 1, mediaIds: [id] })),
    layoutFound: true,
    events: null,
    alwaysDayPartId: null,
  });
  const widgetDrifts = (r: ReturnType<typeof compareScreen>) => r.drifts.filter((d) => d.scope === "widgets");

  it("version longue ou original d'une vidéo seule : pas d'écart ; version longue en double : écart", () => {
    const expected = { ...base, publishedItems: [{ xiboMediaId: 100, mediaName: "Promo", loopXiboMediaId: 900 }] };
    expect(widgetDrifts(compareScreen(expected, observed([900])))).toEqual([]);
    expect(widgetDrifts(compareScreen(expected, observed([100])))).toEqual([]);
    expect(widgetDrifts(compareScreen(expected, observed([900, 100]))).map((d) => d.kind)).toEqual(["widget_extra"]);
    expect(widgetDrifts(compareScreen(expected, observed([]))).map((d) => d.kind)).toEqual(["widget_missing"]);
  });

  it("sans version longue attendue : son widget reste un écart", () => {
    const expected = { ...base, publishedItems: [{ xiboMediaId: 100, mediaName: "Promo" }] };
    expect(widgetDrifts(compareScreen(expected, observed([900]))).map((d) => d.kind).sort()).toEqual([
      "widget_extra",
      "widget_missing",
    ]);
  });
});

describe.skipIf(!HAS_FFMPEG)("T19a — tour 2 : jamais de publication bloquée par la version longue", () => {
  /** Fait tourner la tâche jusqu'au bout, en passant la limite d'attente de T20 à chaque tour. */
  async function finish(id: string) {
    for (let i = 0; i < 10; i++) {
      const s = (await job(id)).status;
      if (s === "succeeded" || s === "failed") break;
      frozen = new Date(frozen!.getTime() + b.deps.config.mediaConversionWaitMs + 60_000);
      await runNextJob(b.deps, handlers());
    }
    return job(id);
  }

  it("conversion jamais finie → original publié après la limite ; publication suivante sans attente ; prête → version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    b.mock.control({ type: "mediaConversion", ms: 365 * 24 * 3_600_000 });
    // Le temps figé avance de plusieurs heures ; le Xibo simulé date l'écran à l'heure réelle : il reste « en ligne ».
    b.deps.config.offlineAfterMinutes = 3 * 24 * 60;
    frozen = new Date();
    const first = await publish(s1.id);
    expect(first.status).toBe("waiting");
    const done = await finish(first.id);
    expect(done.status).toBe("succeeded");
    expect(done.error ?? "").not.toMatch(/promo/);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
    expect(warnings().some((m) => m.includes("pas prête"))).toBe(true);
    const [loop] = loopsInXibo(v.id);
    // Gardée (pas renvoyée à chaque publication) et toujours connue en base.
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop!.mediaId);

    // Publication suivante : réussie au premier passage, sans attente ni nouvel envoi.
    const before = b.mock.requests().length;
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runNextJob(b.deps, handlers());
    expect((await job(j.id)).status).not.toBe("waiting");
    expect((await finish(j.id)).status).toBe("succeeded");
    expect(uploads(before)).toEqual([]);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);

    // Xibo finit enfin : la publication suivante utilise la version longue.
    b.mock.control({ type: "mediaReleased", mediaId: loop!.mediaId, released: 1 });
    expect((await finish((await publish(s1.id)).id)).status).toBe("succeeded");
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop!.mediaId]);
  });

  it("version longue refusée « trop grande » par Xibo (released = 2) → original publié, aucun message qui accuse la vidéo", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    const xibo = b.deps.xibo;
    const upload = xibo.uploadMedia.bind(xibo);
    xibo.uploadMedia = async (input) => {
      const r = await upload(input);
      b.mock.state.media.get(r.mediaId)!.released = 2;
      return r;
    };
    const done = await publish(s1.id);
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
    expect(warnings().some((m) => m.includes("trop grande"))).toBe(true);
    // Republication : pas de nouvel envoi, original tout de suite.
    const before = b.mock.requests().length;
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(uploads(before)).toEqual([]);
  });

  it("erreur imprévue pendant la fabrication (outils introuvables) → original publié", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    const done = await publish(
      s1.id,
      b.ctx.a,
      handlers({
        tools: async () => {
          throw new Error("détection impossible");
        },
      }),
    );
    expect(done.status).toBe("succeeded");
    expect(done.attempts).toBe(0);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
    expect(warnings().some((m) => m.includes("version longue impossible") && m.includes("détection impossible"))).toBe(true);
  });

  it("suppression demandée pendant la fabrication → version longue retirée de Xibo, jamais enregistrée ; la suppression du média réussit", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    const real = await detectMediaTools();
    const done = await publish(
      s1.id,
      b.ctx.a,
      handlers({
        tools: async () => {
          // Course : l'état « en cours de suppression » arrive pendant la publication.
          await b.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, v.id));
          return real;
        },
      }),
    );
    expect(done.status).toBe("succeeded");
    expect(uploads()).toHaveLength(1);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
    expect(warnings().some((m) => m.includes("pendant la suppression du média"))).toBe(true);
  });

  it("suppression de l'original : version longue enregistrée entre-temps par une publication → retirée de Xibo aussi", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v");
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const first = loopsInXibo(v.id)[0]!.mediaId;
    await removeScreenItem(b.ctx.a, item.id, data);
    // Ménage refusé : la version longue reste enregistrée.
    b.mock.control({ type: "http", path: `/api/library/${first}`, method: "DELETE", status: 503, times: 1 });
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(first);

    // Course simulée : pendant la suppression de la 1re, une autre est enregistrée en base.
    const s = b.mock.state;
    const late = nextId(s, "media");
    s.media.set(late, { ...s.media.get(first)!, mediaId: late, name: "autre-nom" });
    const xibo = b.deps.xibo;
    const del = xibo.deleteMedia.bind(xibo);
    xibo.deleteMedia = async (id, options) => {
      await del(id, options);
      if (id === first) await b.handle.db.update(media).set({ loopXiboMediaId: late }).where(eq(media.id, v.id));
    };
    const deletion = await data.media.requestDeletion(b.ctx.a, v.id);
    await runAll();
    expect((await job(deletion.job!.id)).status).toBe("succeeded");
    expect(s.media.has(first)).toBe(false);
    expect(s.media.has(late)).toBe(false);
    expect(s.media.has(v.xiboMediaId)).toBe(false);
    expect(await mediaRowOf(v.id)).toBeUndefined();
  });
});
