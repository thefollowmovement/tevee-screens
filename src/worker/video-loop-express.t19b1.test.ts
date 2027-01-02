// T19b1 : vidéo seule en boucle sans flash noir — diffusion express vidéo.
// Contre le Xibo simulé, avec le vrai ffmpeg (FFMPEG_PATH / FFPROBE_PATH) :
// une diffusion express dont le visuel est une vidéo montre la version longue
// de T19a (réutilisée si elle existe, sinon fabriquée dans la file vidéo après
// le lancement avec l'original) ; image → original ; jamais de diffusion
// bloquée (ffmpeg en échec, version pas prête → original sans attente) ;
// ménage à la fin / à l'arrêt, version partagée avec un écran ; isolation.
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName } from "@/server/xibo";
import { createSyncExpressHandler, expressLayoutName, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { EXPRESS_VIDEO_KEY } from "./jobs/queues";
import { claimNextJob, runNextJob, type JobHandlers } from "./jobs/runner";
import type { VideoLoopLimits, VideoLoopOptions } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Limites réduites : vidéo de 2 s → 5 répétitions (10 s). */
const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const HOUR = 3_600_000;

let b: Bench;
let data: DataAccess;
let workDir: string;
let sample: string;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t19b1-"));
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
});
afterEach(async () => {
  await b?.close();
});

/** Files de tâches vues par la tâche `sync_express` (pour vérifier que la fabrication passe par la file vidéo). */
let expressQueues: (string | undefined)[] = [];

function handlers(options: VideoLoopOptions = {}): JobHandlers {
  const express = createSyncExpressHandler({ limits: LIMITS, ...options });
  return {
    ...JOB_HANDLERS,
    publish: createPublishHandler({ limits: LIMITS, ...options }),
    sync_express: {
      ...express,
      run: (run) => {
        expressQueues.push(run.queue);
        return express.run(run);
      },
    },
  };
}

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0];
const broadcastOf = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;

/** Fait tourner les deux files comme la boucle du worker (générale puis vidéo), jusqu'à ce qu'elles soient vides. */
async function runQueues(h: JobHandlers = handlers(), maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) {
    const general = await runNextJob(b.deps, h, { queue: "general" });
    const video = await runNextJob(b.deps, h, { queue: "video" });
    if (!general && !video) return;
  }
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runQueues();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

/** Vidéo du client, déjà envoyée à Xibo (fichier d'origine sur disque). */
async function makeVideo(name: string, clientId = b.ids.A) {
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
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

/** Lance une diffusion express d'une heure (date relative : passe avec TEST_AVANCE_JOURS). */
async function launch(ctx: AccessContext, mediaId: string, screenIds: string[]) {
  const now = b.deps.now();
  return createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(now.getTime() + HOUR) }, { data, now });
}

async function publish(screenId: string, ctx = b.ctx.a, h: JobHandlers = handlers()) {
  const { job: j } = await requestPublish(ctx, screenId, data);
  await runQueues(h);
  return job(j.id);
}

/** Médias de la playlist dédiée de la diffusion, dans l'ordre. */
function expressContent(broadcastId: string): number[] {
  const playlist = [...b.mock.state.playlists.values()].find((p) => p.name === expressLayoutName(broadcastId));
  if (!playlist) return [];
  return [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === playlist.playlistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .flatMap((w) => w.mediaIds);
}
const screenContent = (playlistId: number | null) =>
  [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === playlistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]);
const loopsInXibo = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));
const uploads = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "POST" && r.path === "/api/library");
const warnings = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);

beforeEach(() => {
  expressQueues = [];
});

describe.skipIf(!HAS_FFMPEG)("T19b1 — diffusion express vidéo", () => {
  it("vidéo sans version longue → lancée tout de suite avec l'original, version longue fabriquée dans la file vidéo, puis la diffusion bascule dessus", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);

    // 1. File générale : la diffusion est lancée avec l'original, sans rien fabriquer.
    const h = handlers();
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect((await broadcastOf(broadcast.id)).status).toBe("active");
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    expect(uploads()).toEqual([]);
    const waiting = await job(j.id);
    expect(waiting.status).toBe("waiting");
    expect(waiting.payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "build", mediaId: v.id });
    // La file générale ne la reprend pas : elle est à la file vidéo.
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(false);

    // 2. File vidéo : fabrication et envoi dans le dossier du client, nom stable.
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    expect(uploads()).toHaveLength(1);
    const [loop] = loopsInXibo(v.id);
    expect(loop).toBeDefined();
    const folder = [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(b.ids.A));
    expect(loop!.folderId).toBe(folder!.id);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop!.mediaId);
    // Rien n'a changé sur les écrans pendant la fabrication.
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);

    // 3. Retour dans la file générale : version longue prête (Xibo simulé) → la playlist bascule dessus.
    await runQueues(h);
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    expect(expressQueues).toEqual(["general", "video", "general"]);
    expect(expressContent(broadcast.id)).toEqual([loop!.mediaId]);
    // Plein écran conservé (T22) : layout de playlist, un seul, au nom stable.
    const layouts = [...b.mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(broadcast.id));
    expect(layouts).toHaveLength(1);
    expect((await broadcastOf(broadcast.id)).status).toBe("active");
  });

  it("sans files (boucle des tests) : même parcours, la diffusion finit sur la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    const h = handlers();
    for (let i = 0; i < 10; i++) if (!(await runNextJob(b.deps, h))) break;
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressQueues).toEqual([undefined, undefined, undefined]);
    const [loop] = loopsInXibo(v.id);
    expect(expressContent(broadcast.id)).toEqual([loop!.mediaId]);
  });

  it("image → original, rien n'est fabriqué ni envoyé, une seule passe", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const img = await makeImage("affiche");
    const { broadcast, job: j } = await launch(b.ctx.a, img.id, [s1.id]);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressQueues).toEqual(["general"]);
    expect(expressContent(broadcast.id)).toEqual([img.xiboMediaId]);
    expect(uploads()).toEqual([]);
    expect((await job(j.id)).payload[EXPRESS_VIDEO_KEY]).toBeUndefined();
  });

  it("version longue déjà faite par la liste d'un écran → réutilisée tout de suite, pas de nouvel envoi, pas de passage par la file vidéo", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = (await mediaRowOf(v.id))!.loopXiboMediaId!;
    expect(loop).not.toBeNull();
    const before = uploads().length;
    expressQueues = [];

    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressQueues).toEqual(["general"]);
    expect(uploads().length).toBe(before);
    expect(expressContent(broadcast.id)).toEqual([loop]);
    expect(loopsInXibo(v.id)).toHaveLength(1);
  });

  it("ffmpeg absent ou en échec → la diffusion garde l'original, tâche réussie, journal du worker", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues(handlers({ tools: async () => NO_MEDIA_TOOLS }));
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    expect(expressQueues).toEqual(["general", "video", "general"]);
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    expect(uploads()).toEqual([]);
    expect(warnings().some((w) => w.includes("ffmpeg ou ffprobe absent"))).toBe(true);
    expect((await broadcastOf(broadcast.id)).status).toBe("active");
  });

  it("fabrication qui plante (erreur inattendue) → l'original, tâche réussie, pas de nouvel essai en boucle", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, times: 50 });
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressQueues).toEqual(["general", "video", "general"]);
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
    expect(warnings().some((w) => w.includes("non préparée"))).toBe(true);
  });

  it("version longue toute neuve encore en conversion dans Xibo → la diffusion garde l'original, sans attendre", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    b.mock.control({ type: "mediaConversion", ms: 3_600_000 });
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    const [loop] = loopsInXibo(v.id);
    expect(loop!.released).toBe(0);
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    expect(warnings().some((w) => w.includes("pas prête dans Xibo"))).toBe(true);

    // Une diffusion suivante, une fois la version longue prête, s'en sert.
    b.mock.control({ type: "mediaReleased", mediaId: loop!.mediaId, released: 1 });
    const next = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    expect((await job(next.job.id)).status).toBe("succeeded");
    expect(expressContent(next.broadcast.id)).toEqual([loop!.mediaId]);
  });

  it("version longue connue mais pas prête → original tout de suite (aucune attente de conversion, pas de nouvel envoi)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = (await mediaRowOf(v.id))!.loopXiboMediaId!;
    b.mock.state.media.get(loop)!.released = 0;
    const before = uploads().length;
    expressQueues = [];
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    expect(await runNextJob(b.deps, handlers(), { queue: "general" })).toBe(true);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    expect(uploads().length).toBe(before);
  });

  it("arrêt de la diffusion → version longue retirée de Xibo au ménage (plus rien ne s'en sert)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { broadcast } = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    const loop = (await mediaRowOf(v.id))!.loopXiboMediaId!;
    expect(expressContent(broadcast.id)).toEqual([loop]);

    await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: b.deps.now() });
    await runQueues();
    expect((await broadcastOf(broadcast.id)).status).toBe("cancelled");
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
    // L'original est toujours là.
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(true);
  });

  it("fin naturelle → version longue retirée au ménage", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { broadcast } = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    const loop = (await mediaRowOf(v.id))!.loopXiboMediaId!;
    b.shift(2 * HOUR);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await runQueues();
    expect((await broadcastOf(broadcast.id)).status).toBe("ended");
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
  });

  it("version longue partagée par un écran et une diffusion : la fin de l'une ne la retire pas", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = (await mediaRowOf(v.id))!.loopXiboMediaId!;
    expect(screenContent(s1.xiboPlaylistId)).toEqual([loop]);

    // a) La diffusion s'arrête : l'écran s'en sert encore → gardée.
    const first = await launch(b.ctx.a, v.id, [s2.id]);
    await runQueues();
    expect(expressContent(first.broadcast.id)).toEqual([loop]);
    await cancelExpressBroadcast(b.ctx.a, first.broadcast.id, { data, now: b.deps.now() });
    await runQueues();
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop);

    // b) Une nouvelle diffusion s'en sert ; l'écran passe à deux éléments et republie → gardée (la diffusion s'en sert).
    const second = await launch(b.ctx.a, v.id, [s2.id]);
    await runQueues();
    expect(expressContent(second.broadcast.id)).toEqual([loop]);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(screenContent(s1.xiboPlaylistId)).toEqual([v.xiboMediaId, img.xiboMediaId]);
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop);
    expect(expressContent(second.broadcast.id)).toEqual([loop]);

    // c) La diffusion s'arrête : plus rien ne s'en sert → retirée.
    await cancelExpressBroadcast(b.ctx.a, second.broadcast.id, { data, now: b.deps.now() });
    await runQueues();
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
  });

  it("annulation pendant l'attente de la file vidéo → la tâche revient tout de suite à la file générale et retire la diffusion", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    const h = handlers();
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect((await job(j.id)).status).toBe("waiting");
    await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: b.deps.now() });
    // Plus pour la file vidéo : la file générale la prend et retire la diffusion, sans rien fabriquer.
    const claimedByVideo = await claimNextJob(b.deps, "video");
    expect(claimedByVideo).toBeNull();
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await broadcastOf(broadcast.id)).status).toBe("cancelled");
    expect(expressContent(broadcast.id)).toEqual([]);
    expect(uploads()).toEqual([]);
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(false);
  });

  it("isolation : deux clients, même nom de fichier, même vidéo → chacun sa version longue, dans son dossier ; l'arrêt chez l'un ne retire rien chez l'autre", async () => {
    // L'écran de B est en ligne (il publie plus bas) ; celui de A ne fait que diffuser.
    const sA = await prepare(b.ids.screen2, b.ids.A, "Vitrine");
    const sB = await prepare(b.ids.screen1, b.ids.B, "Vitrine");
    const vA = await makeVideo("promo", b.ids.A);
    const vB = await makeVideo("promo", b.ids.B);
    const a = await launch(b.ctx.a, vA.id, [sA.id]);
    const bb = await launch(b.ctx.b, vB.id, [sB.id]);
    await runQueues();
    const loopA = (await mediaRowOf(vA.id))!.loopXiboMediaId!;
    const loopB = (await mediaRowOf(vB.id))!.loopXiboMediaId!;
    expect(loopA).not.toBe(loopB);
    expect(uploads()).toHaveLength(2);
    expect(expressContent(a.broadcast.id)).toEqual([loopA]);
    expect(expressContent(bb.broadcast.id)).toEqual([loopB]);
    const folderA = [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(b.ids.A))!;
    const folderB = [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(b.ids.B))!;
    expect(b.mock.state.media.get(loopA)!.folderId).toBe(folderA.id);
    expect(b.mock.state.media.get(loopB)!.folderId).toBe(folderB.id);

    // B arrête sa diffusion : seule sa version longue part ; celle de A reste à l'écran.
    await cancelExpressBroadcast(b.ctx.b, bb.broadcast.id, { data, now: b.deps.now() });
    await runQueues();
    expect(b.mock.state.media.has(loopB)).toBe(false);
    expect(b.mock.state.media.has(loopA)).toBe(true);
    expect((await mediaRowOf(vA.id))!.loopXiboMediaId).toBe(loopA);
    expect(expressContent(a.broadcast.id)).toEqual([loopA]);

    // Le ménage d'une publication de B ne touche jamais la version longue de A.
    await addScreenItem(b.ctx.b, sB.id, { mediaId: vB.id }, data);
    expect((await publish(sB.id, b.ctx.b)).status).toBe("succeeded");
    await addScreenItem(b.ctx.b, sB.id, { mediaId: (await makeImage("affiche", b.ids.B)).id }, data);
    expect((await publish(sB.id, b.ctx.b)).status).toBe("succeeded");
    expect(b.mock.state.media.has(loopA)).toBe(true);
    expect((await mediaRowOf(vA.id))!.loopXiboMediaId).toBe(loopA);
  });
});

// T19b1 (tour 2) : jamais d'écran vide ni de diffusion bloquée quand Xibo refuse
// la version longue ; pas de boucle sans fin ; demande arrivée pendant la
// fabrication appliquée ; ménage qui garde la version longue d'une diffusion en attente.
describe.skipIf(!HAS_FFMPEG)("T19b1 (tour 2) — diffusion express vidéo", () => {
  /** Version longue faite par la liste d'un écran (prête dans Xibo). */
  async function loopFromScreen(screenId: string, mediaId: string) {
    await addScreenItem(b.ctx.a, screenId, { mediaId }, data);
    expect((await publish(screenId)).status).toBe("succeeded");
    const loop = (await mediaRowOf(mediaId))!.loopXiboMediaId!;
    expect(loop).not.toBeNull();
    return loop;
  }
  const eventGroups = async (broadcastId: string) => {
    const eventId = (await broadcastOf(broadcastId)).xiboEventId;
    return eventId === null ? [] : (b.mock.state.events.get(eventId)?.displayGroupIds ?? []);
  };

  for (const status of [422, 404]) {
    it(`ajout de la version longue refusé par Xibo (${status}) au lancement → diffusion en cours avec l'original, tâche réussie`, async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const v = await makeVideo("promo");
      await loopFromScreen(s1.id, v.id);
      const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
      b.mock.control({ type: "http", path: "/api/playlist/library/assign*", status, times: 1 });
      await runQueues();
      expect((await job(j.id)).status).toBe("succeeded");
      expect((await broadcastOf(broadcast.id)).status).toBe("active");
      expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
      expect(warnings().some((w) => w.includes("fichier d'origine diffusé"))).toBe(true);
    });
  }

  it("ajout de la version longue refusé (422) pendant la bascule → la playlist garde l'original, tâche réussie", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    b.mock.control({ type: "http", path: "/api/playlist/library/assign*", status: 422, times: 50 });
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    expect((await broadcastOf(broadcast.id)).status).toBe("active");
  });

  it("bascule réussie : le nouveau visuel est ajouté avant le retrait de l'ancien (playlist jamais vide)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast } = await launch(b.ctx.a, v.id, [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    const from = b.mock.requests().length;
    await runQueues(h);
    const loop = (await mediaRowOf(v.id))!.loopXiboMediaId!;
    expect(expressContent(broadcast.id)).toEqual([loop]);
    const calls = b.mock.requests().slice(from);
    const assign = calls.findIndex((r) => r.method === "POST" && r.path.startsWith("/api/playlist/library/assign"));
    const remove = calls.findIndex((r) => r.method === "DELETE" && r.path.startsWith("/api/playlist/widget"));
    expect(assign).toBeGreaterThanOrEqual(0);
    expect(remove).toBeGreaterThan(assign);
  });

  it("tâche sans compteur de demandes (`syncRequests` absent) → passe par la file vidéo et se termine en un nombre borné de passages", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    const payload = { ...(await job(j.id)).payload };
    delete payload.syncRequests;
    await b.handle.db.update(jobs).set({ payload }).where(eq(jobs.id, j.id));
    const h = handlers();
    let runs = 0;
    for (let i = 0; i < 20; i++) {
      const general = await runNextJob(b.deps, h, { queue: "general" });
      const video = await runNextJob(b.deps, h, { queue: "video" });
      runs += Number(general) + Number(video);
      if (!general && !video) break;
    }
    expect(runs).toBeLessThan(6);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressQueues).toEqual(["general", "video", "general"]);
    expect(expressContent(broadcast.id)).toEqual([(await mediaRowOf(v.id))!.loopXiboMediaId]);
  });

  it("nouvelle demande arrivée pendant la fabrication (reprise après bail expiré), version longue pas prête → la demande est appliquée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    const h = handlers();
    const first = await launch(b.ctx.a, v.id, [s1.id, s2.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect(await eventGroups(first.broadcast.id)).toEqual(
      expect.arrayContaining([s1.xiboDisplayGroupId, s2.xiboDisplayGroupId]),
    );
    // La version longue envoyée ne sera pas prête (conversion longue dans Xibo).
    b.mock.control({ type: "mediaConversion", ms: 3_600_000 });
    // Une diffusion plus récente reprend l'écran 2 : nouvelle demande pour la première…
    const second = await launch(b.ctx.a, img.id, [s2.id]);
    // … arrivée alors que la file vidéo la fabriquait (bail expiré : la file vidéo la reprend).
    await b.handle.db
      .update(jobs)
      .set({ status: "running", runAfter: new Date(b.deps.now().getTime() - 1000) })
      .where(eq(jobs.id, first.job.id));
    await runQueues(h);
    expect((await job(first.job.id)).status).toBe("succeeded");
    expect((await job(second.job.id)).status).toBe("succeeded");
    expect(expressQueues.filter((q) => q === "video")).toHaveLength(1);
    // Écran repris : retiré de l'événement de la première diffusion, qui garde l'original.
    const groups = await eventGroups(first.broadcast.id);
    expect(groups).toContain(s1.xiboDisplayGroupId);
    expect(groups).not.toContain(s2.xiboDisplayGroupId);
    expect(expressContent(first.broadcast.id)).toEqual([v.xiboMediaId]);
  });

  for (const later of [false, true]) {
    it(`ménage : la première diffusion retirée pendant que la seconde (même vidéo) est en attente${later ? ", programmée plus tard" : ""} → la version longue reste, aucun envoi en plus`, async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
      const v = await makeVideo("promo");
      const first = await launch(b.ctx.a, v.id, [s1.id]);
      await runQueues();
      const loop = (await mediaRowOf(v.id))!.loopXiboMediaId!;
      expect(expressContent(first.broadcast.id)).toEqual([loop]);
      const sent = uploads().length;

      // Seconde diffusion « en attente » : pas encore lancée dans Xibo (sa tâche attend).
      const second = await launch(b.ctx.a, v.id, [s2.id]);
      const now = b.deps.now();
      await b.handle.db
        .update(jobs)
        .set({ runAfter: new Date(now.getTime() + 10 * HOUR) })
        .where(eq(jobs.id, second.job.id));
      if (later) {
        await b.handle.db
          .update(expressBroadcasts)
          .set({ startsAt: new Date(now.getTime() + 2 * HOUR), endsAt: new Date(now.getTime() + 3 * HOUR) })
          .where(eq(expressBroadcasts.id, second.broadcast.id));
      }
      expect((await broadcastOf(second.broadcast.id)).status).toBe("pending");
      expect((await broadcastOf(second.broadcast.id)).xiboEventId).toBeNull();

      await cancelExpressBroadcast(b.ctx.a, first.broadcast.id, { data, now });
      await runQueues();
      expect((await broadcastOf(first.broadcast.id)).status).toBe("cancelled");
      expect(expressContent(first.broadcast.id)).toEqual([]);
      // Plus rien dans Xibo ne s'en sert : seule la diffusion en attente la garde.
      expect(b.mock.state.media.has(loop)).toBe(true);
      expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop);

      // Lancement de la seconde : la version longue est réutilisée, sans nouvel envoi.
      await b.handle.db.update(jobs).set({ runAfter: b.deps.now() }).where(eq(jobs.id, second.job.id));
      await runQueues();
      expect((await job(second.job.id)).status).toBe("succeeded");
      expect(uploads()).toHaveLength(sent);
      expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop);
      expect(expressContent(second.broadcast.id)).toEqual([loop]);
    });
  }
});
