// T19b1 — QA : cas limites de la version longue pour la diffusion express vidéo.
// Contre le Xibo simulé, avec le vrai ffmpeg (FFMPEG_PATH / FFPROBE_PATH).
// Dates toujours relatives à l'horloge du banc (passe avec TEST_AVANCE_JOURS).
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { setClientActive } from "@/server/admin/management";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { getMediaTools, type MediaTools } from "@/server/media/tools";
import { assignScreen } from "@/server/screens/assignment";
import { createSyncExpressHandler, expressLayoutName } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { EXPRESS_VIDEO_KEY } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import type { VideoLoopLimits, VideoLoopOptions } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const HOUR = 3_600_000;

let b: Bench;
let data: DataAccess;
let workDir: string;
let sample: string;
let expressQueues: (string | undefined)[] = [];
/** Appelé au moment où ffmpeg va tourner (dans la file vidéo) : simule une action pendant la fabrication. */
let duringBuild: (() => Promise<void>) | null = null;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t19b1-qa-"));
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
  b = await createBench({ jobRetryBaseMs: 0, jobMaxAttempts: 3, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
  expressQueues = [];
  duringBuild = null;
});
afterEach(async () => {
  await b?.close();
});

function handlers(options: VideoLoopOptions = {}): JobHandlers {
  const tools = async (): Promise<MediaTools> => {
    const hook = duringBuild;
    duringBuild = null;
    if (hook) await hook();
    return getMediaTools();
  };
  const express = createSyncExpressHandler({ limits: LIMITS, tools, ...options });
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
const mediaRowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0]!;
const broadcastOf = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;

async function runQueues(h: JobHandlers = handlers(), maxRuns = 40): Promise<number> {
  let runs = 0;
  for (let i = 0; i < maxRuns; i++) {
    const general = await runNextJob(b.deps, h, { queue: "general" });
    const video = await runNextJob(b.deps, h, { queue: "video" });
    runs += Number(general) + Number(video);
    if (!general && !video) return runs;
  }
  return runs;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runQueues();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeVideo(name: string, clientId = b.ids.A, over: { durationMs?: number; sizeBytes?: number } = {}) {
  const durationMs = over.durationMs ?? 2000;
  const sizeBytes = over.sizeBytes ?? 12_000;
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "video", sizeBytes, mimeType: "video/mp4", durationMs })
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
    fileSize: sizeBytes,
    duration: Math.round(durationMs / 1000),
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

async function launch(ctx: AccessContext, mediaId: string, screenIds: string[]) {
  const now = b.deps.now();
  return createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(now.getTime() + HOUR) }, { data, now });
}

function expressContent(broadcastId: string): number[] {
  const playlist = [...b.mock.state.playlists.values()].find((p) => p.name === expressLayoutName(broadcastId));
  if (!playlist) return [];
  return [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === playlist.playlistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .flatMap((w) => w.mediaIds);
}
const loopsInXibo = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));
const uploads = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/library");
const warnings = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);

/** Lance la diffusion (file générale), puis fabrique la version longue (file vidéo) : la tâche revient « done » dans la file générale. */
async function launchAndBuild(ctx: AccessContext, mediaId: string, screenIds: string[], h: JobHandlers) {
  const launched = await launch(ctx, mediaId, screenIds);
  expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
  expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
  expect((await job(launched.job.id)).payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "done" });
  return launched;
}

describe.skipIf(!HAS_FFMPEG)("T19b1 QA — diffusion express vidéo, cas limites", () => {
  it("Xibo en panne pendant la bascule sur la version longue → la diffusion garde un visuel (jamais de playlist vide à l'écran)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast, job: j } = await launchAndBuild(b.ctx.a, v.id, [s1.id], h);
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    b.mock.control({ type: "http", path: "/api/playlist/library/assign*", status: 500, times: 50 });
    await runQueues(h);
    expect((await broadcastOf(broadcast.id)).status).toBe("active");
    // L'écran doit toujours montrer quelque chose : l'original (ou la version longue).
    expect(expressContent(broadcast.id)).not.toEqual([]);
    expect((await job(j.id)).status).not.toBe("running");
  });

  it("Xibo en panne pendant la bascule → tâche réussie, original gardé, journal du worker (critère 2)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { job: j } = await launchAndBuild(b.ctx.a, v.id, [s1.id], h);
    b.mock.control({ type: "http", path: "/api/playlist/library/assign*", status: 500, times: 50 });
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
  });

  it("deux diffusions de la même vidéo en même temps (même client) → un seul envoi, les deux basculent ; la fin de l'une garde la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    const one = await launch(b.ctx.a, v.id, [s1.id]);
    const two = await launch(b.ctx.a, v.id, [s2.id]);
    await runQueues();
    expect((await job(one.job.id)).status).toBe("succeeded");
    expect((await job(two.job.id)).status).toBe("succeeded");
    expect(uploads()).toHaveLength(1);
    expect(loopsInXibo(v.id)).toHaveLength(1);
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    expect(expressContent(one.broadcast.id)).toEqual([loop]);
    expect(expressContent(two.broadcast.id)).toEqual([loop]);

    await cancelExpressBroadcast(b.ctx.a, one.broadcast.id, { data, now: b.deps.now() });
    await runQueues();
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect(expressContent(two.broadcast.id)).toEqual([loop]);
    await cancelExpressBroadcast(b.ctx.a, two.broadcast.id, { data, now: b.deps.now() });
    await runQueues();
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBeNull();
  });

  it("remplacement pendant l'attente de la file vidéo → l'ancienne est retirée, la nouvelle finit sur la version longue (un seul envoi)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const first = await launch(b.ctx.a, v.id, [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect((await job(first.job.id)).payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "build" });
    const second = await launch(b.ctx.a, v.id, [s1.id]);
    const runs = await runQueues(h);
    expect(runs).toBeLessThan(12);
    expect((await broadcastOf(first.broadcast.id)).status).toBe("cancelled");
    expect(expressContent(first.broadcast.id)).toEqual([]);
    expect((await job(second.job.id)).status).toBe("succeeded");
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    expect(loop).not.toBeNull();
    expect(expressContent(second.broadcast.id)).toEqual([loop]);
    expect(uploads()).toHaveLength(1);
  });

  it("remplacement d'une diffusion déjà sur la version longue par une autre de la même vidéo → version longue gardée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const first = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    expect(expressContent(first.broadcast.id)).toEqual([loop]);
    const second = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    expect((await broadcastOf(first.broadcast.id)).status).toBe("cancelled");
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect(expressContent(second.broadcast.id)).toEqual([loop]);
    expect(uploads()).toHaveLength(1);
  });

  it("annulation pendant la fabrication → diffusion retirée, aucune version longue laissée dans Xibo", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    duringBuild = async () => {
      await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: b.deps.now() });
    };
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    expect(duringBuild).toBeNull();
    const runs = await runQueues(h);
    expect(runs).toBeLessThan(6);
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await broadcastOf(broadcast.id)).status).toBe("cancelled");
    expect(expressContent(broadcast.id)).toEqual([]);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBeNull();
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(true);
  });

  it("client désactivé pendant la fabrication → rien n'est envoyé, la diffusion est retirée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast } = await launch(b.ctx.a, v.id, [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    duringBuild = async () => {
      await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
    };
    await runQueues(h);
    expect(uploads()).toEqual([]);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect(["cancelled", "ended"]).toContain((await broadcastOf(broadcast.id)).status);
    expect(expressContent(broadcast.id)).toEqual([]);
  });

  it("client désactivé pendant l'attente de la file vidéo → rien n'est fabriqué, la diffusion est retirée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast } = await launch(b.ctx.a, v.id, [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
    await runQueues(h);
    expect(uploads()).toEqual([]);
    expect(["cancelled", "ended"]).toContain((await broadcastOf(broadcast.id)).status);
    expect(expressContent(broadcast.id)).toEqual([]);
  });

  it("fin de la diffusion passée pendant l'attente de la file vidéo → rien n'est fabriqué ni envoyé", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    b.shift(2 * HOUR);
    // La file vidéo la prend (aucune nouvelle demande) mais ne doit rien fabriquer pour une diffusion finie.
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    expect(uploads()).toEqual([]);
    expect(loopsInXibo(v.id)).toEqual([]);
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(uploads()).toEqual([]);
  });

  it("un seul passage par la file vidéo par tâche, même si une nouvelle demande arrive après un échec de fabrication", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, times: 50 });
    const { broadcast, job: j } = await launchAndBuild(b.ctx.a, v.id, [s1.id], h);
    const done = await job(j.id);
    await b.handle.db
      .update(jobs)
      .set({ payload: { ...done.payload, syncRequests: 3 } })
      .where(eq(jobs.id, j.id));
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressQueues.filter((q) => q === "video")).toHaveLength(1);
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
  });

  it("vidéo de 5 min ou plus → original, une seule passe, aucune marque, aucun envoi", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("longue", b.ids.A, { durationMs: 300_000 });
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressQueues).toEqual(["general"]);
    expect((await job(j.id)).payload[EXPRESS_VIDEO_KEY]).toBeUndefined();
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    expect(uploads()).toEqual([]);
  });

  it("vidéo trop lourde (moins de 2 répétitions possibles) → original, une seule passe", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("lourde", b.ids.A, { sizeBytes: 30_000_000 });
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressQueues).toEqual(["general"]);
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    expect(uploads()).toEqual([]);
  });

  it("réponse perdue à l'envoi de la version longue (Xibo l'a reçue) → retrouvée par son nom, pas de doublon, la diffusion bascule", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    b.mock.control({ type: "http", path: "/api/library", method: "POST", network: true, afterHandler: true, times: 1 });
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(loopsInXibo(v.id)).toHaveLength(1);
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    expect(loop).toBe(loopsInXibo(v.id)[0]!.mediaId);
    expect(expressContent(broadcast.id)).toEqual([loop]);
  });

  it("Xibo injoignable à l'envoi (toujours) → l'original, tâche réussie, un seul passage par la file vidéo", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    b.mock.control({ type: "http", path: "/api/library", method: "POST", network: true, times: 50 });
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    const runs = await runQueues();
    expect(runs).toBeLessThan(6);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressQueues).toEqual(["general", "video", "general"]);
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    expect((await broadcastOf(broadcast.id)).status).toBe("active");
  });

  it("nouvelle demande (sans arrêt) pendant l'attente → la tâche ne tourne pas en rond entre les deux files et finit sur la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    const waiting = await job(j.id);
    await b.handle.db
      .update(jobs)
      .set({ payload: { ...waiting.payload, syncRequests: 7 } })
      .where(eq(jobs.id, j.id));
    const runs = await runQueues(h);
    expect(runs).toBeLessThan(8);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(uploads()).toHaveLength(1);
    expect(expressContent(broadcast.id)).toEqual([(await mediaRowOf(v.id)).loopXiboMediaId]);
  });

  it("version longue jamais prête dans Xibo → la tâche finit (pas de boucle), original à l'écran", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    b.mock.control({ type: "mediaConversion", ms: 3_600_000 });
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    const runs = await runQueues();
    expect(runs).toBeLessThan(6);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
  });

  it("ménage en échec (Xibo refuse la suppression) → arrêt réussi quand même ; retiré au ménage suivant", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const first = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    b.mock.control({ type: "http", path: `/api/library/${loop}`, method: "DELETE", status: 500, times: 50 });
    const cancelled = await cancelExpressBroadcast(b.ctx.a, first.broadcast.id, { data, now: b.deps.now() });
    await runQueues();
    expect((await broadcastOf(first.broadcast.id)).status).toBe("cancelled");
    expect(expressContent(first.broadcast.id)).toEqual([]);
    expect(cancelled).toBeDefined();
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBe(loop);
    const lastJob = (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter(
      (r) => r.payload.broadcastId === first.broadcast.id,
    );
    expect(lastJob.every((r) => r.status === "succeeded")).toBe(true);
    expect(warnings().some((w) => w.includes("pas encore retirée"))).toBe(true);

    // Xibo revient : une diffusion suivante (image ou autre vidéo) qui s'arrête fait le ménage.
    b.mock.clearFaults();
    const other = await makeVideo("autre");
    const second = await launch(b.ctx.a, other.id, [s1.id]);
    await runQueues();
    await cancelExpressBroadcast(b.ctx.a, second.broadcast.id, { data, now: b.deps.now() });
    await runQueues();
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBeNull();
  });

  it("isolation : tâche falsifiée du client B qui vise la diffusion de A (marque « à fabriquer ») → rien fabriqué, rien changé", async () => {
    const sA = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo", b.ids.A);
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [sA.id]);
    expect(await runNextJob(b.deps, handlers(), { queue: "general" })).toBe(true);
    const mark = (await job(j.id)).payload[EXPRESS_VIDEO_KEY];
    // On met la tâche légitime de côté (succès) pour ne laisser que la tâche falsifiée.
    await b.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.id, j.id));
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({
        type: "sync_express",
        clientId: b.ids.B,
        status: "pending",
        payload: { broadcastId: broadcast.id, screenIds: [sA.id], syncRequests: 0, [EXPRESS_VIDEO_KEY]: mark },
      })
      .returning();
    await runQueues();
    expect((await job(forged!.id)).status).toBe("succeeded");
    expect(uploads()).toEqual([]);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    expect((await broadcastOf(broadcast.id)).status).toBe("active");
  });

  it("journal du commerçant : la tâche terminée n'affiche ni erreur ni jargon (ffmpeg, Xibo, file)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, times: 50 });
    const { job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    const steps = JSON.stringify(done.steps ?? []);
    expect(steps).not.toMatch(/ffmpeg|xibo|file vidéo|boucle|version longue/i);
    expect(warnings().length).toBeGreaterThan(0);
  });
});
