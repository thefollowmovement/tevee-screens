// T19b2 — QA : cas limites de la version longue pour les campagnes à une seule vidéo.
// Contre le Xibo simulé, avec le vrai ffmpeg (FFMPEG_PATH / FFPROBE_PATH).
// Dates toujours relatives à l'horloge du banc (passe avec TEST_AVANCE_JOURS).
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { setClientActive } from "@/server/admin/management";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaignMedia, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { getMediaTools, type MediaTools } from "@/server/media/tools";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { campaignObjectPrefix, createSyncCampaignHandler } from "./jobs/campaign";
import { createSyncExpressHandler, expressLayoutName } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { CAMPAIGN_VIDEO_KEY, queueCondition } from "./jobs/queues";
import { claimNextJob, runNextJob, type JobHandlers } from "./jobs/runner";
import type { VideoLoopLimits, VideoLoopOptions } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Limites réduites : vidéo de 2 s → 5 répétitions (10 s). */
const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const HOUR = 3_600_000;
const ASSIGN = "/api/playlist/library/assign*";

let b: Bench;
let data: DataAccess;
let workDir: string;
let sample: string;
let campaignQueues: (string | undefined)[] = [];
/** Appelé au moment où ffmpeg va tourner (dans la file vidéo) : simule une action pendant la fabrication. */
let duringBuild: (() => Promise<void>) | null = null;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t19b2-qa-"));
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
  campaignQueues = [];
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
  const campaign = createSyncCampaignHandler({ limits: LIMITS, tools, ...options });
  return {
    ...JOB_HANDLERS,
    publish: createPublishHandler({ limits: LIMITS, ...options }),
    sync_express: createSyncExpressHandler({ limits: LIMITS, ...options }),
    sync_campaign: {
      ...campaign,
      run: (run) => {
        campaignQueues.push(run.queue);
        return campaign.run(run);
      },
    },
  };
}

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const recordedEvents = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).map((e) => e.xiboEventId);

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

async function makeVideo(name: string, clientId = b.ids.A, over: { durationMs?: number } = {}) {
  const durationMs = over.durationMs ?? 2000;
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs })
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

function form(mediaIds: string[], screenIds: string[], patch: Partial<CampaignFormInput> = {}): CampaignFormInput {
  const today = parisDayOf(b.deps.now());
  return {
    name: "Promo",
    frequency: "daily",
    allDay: true,
    startTime: null,
    endTime: null,
    startDate: today,
    endDate: addDays(today, 30),
    mode: "replace",
    mediaIds,
    screenIds,
    ...patch,
  };
}
const opts = () => ({ data, now: b.deps.now() });
const launch = (ctx: AccessContext, mediaIds: string[], screenIds: string[], patch: Partial<CampaignFormInput> = {}) =>
  createCampaign(ctx, form(mediaIds, screenIds, patch), opts());

function campaignContent(campaignId: string): number[][] {
  const prefix = campaignObjectPrefix(campaignId);
  return [...b.mock.state.playlists.values()]
    .filter((p) => p.name.startsWith(prefix))
    .sort((x, y) => x.name.localeCompare(y.name))
    .map((p) =>
      [...b.mock.state.widgets.values()]
        .filter((w) => w.playlistId === p.playlistId)
        .sort((x, y) => x.displayOrder - y.displayOrder)
        .flatMap((w) => w.mediaIds),
    );
}
const campaignLayouts = (campaignId: string) =>
  [...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(campaignObjectPrefix(campaignId)));
const xiboCampaignsOf = (campaignId: string) =>
  [...b.mock.state.campaigns.values()].filter((c) => (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)));
const loopsInXibo = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));
const uploads = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/library");
const deletesOf = (xiboMediaId: number, from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "DELETE" && r.path === `/api/library/${xiboMediaId}`);
const warnings = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);

async function publish(screenId: string, ctx = b.ctx.a, h: JobHandlers = handlers()) {
  const { job: j } = await requestPublish(ctx, screenId, data);
  await runQueues(h);
  return job(j.id);
}

/** Campagne lancée (file générale, original) puis version longue fabriquée (file vidéo) : marque « done ». */
async function launchAndBuild(ctx: AccessContext, mediaIds: string[], screenIds: string[], h: JobHandlers) {
  const launched = await launch(ctx, mediaIds, screenIds);
  expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
  expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
  expect((await job(launched.job.id)).payload[CAMPAIGN_VIDEO_KEY]).toMatchObject({ step: "done" });
  return launched;
}

/** Met la tâche de côté (pas reprise avant demain) puis la rend aux files. */
const holdJob = (id: string) =>
  b.handle.db.update(jobs).set({ runAfter: new Date(b.deps.now().getTime() + 24 * HOUR) }).where(eq(jobs.id, id));
const releaseJob = (id: string) => b.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, id));

describe.skipIf(!HAS_FFMPEG)("T19b2 QA — suppression, pause, modification pendant l'attente et la fabrication", () => {
  it("suppression pendant l'attente de la file vidéo → rien fabriqué, tout retiré de Xibo, jamais recréé", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect((await job(j.id)).payload[CAMPAIGN_VIDEO_KEY]).toMatchObject({ step: "build" });
    expect(campaignLayouts(campaign.id)).toHaveLength(1);
    const deleted = await deleteCampaign(b.ctx.a, campaign.id, opts());
    expect(deleted.job.id).toBe(j.id);
    // La file vidéo ne la prend plus.
    expect(await claimNextJob(b.deps, "video")).toBeNull();
    const runs = await runQueues(h);
    expect(runs).toBeLessThan(4);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignQueues).toEqual(["general", "general"]);
    expect(await campaignRow(campaign.id)).toBeUndefined();
    expect(campaignLayouts(campaign.id)).toEqual([]);
    expect(xiboCampaignsOf(campaign.id)).toEqual([]);
    expect(campaignContent(campaign.id)).toEqual([]);
    expect(uploads()).toEqual([]);
    expect(loopsInXibo(v.id)).toEqual([]);
    // Encore un tour : rien n'est recréé.
    await runQueues(h);
    expect(campaignLayouts(campaign.id)).toEqual([]);
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(true);
  });

  it("suppression pendant la fabrication → version longue retirée (pas orpheline), campagne jamais recréée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    duringBuild = async () => {
      await deleteCampaign(b.ctx.a, campaign.id, opts());
    };
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    expect(duringBuild).toBeNull();
    const runs = await runQueues(h);
    expect(runs).toBeLessThan(4);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(await campaignRow(campaign.id)).toBeUndefined();
    expect(campaignLayouts(campaign.id)).toEqual([]);
    expect(xiboCampaignsOf(campaign.id)).toEqual([]);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBeNull();
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(true);
  });

  it("pause pendant l'attente → rien fabriqué ; reprise → version longue fabriquée et utilisée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    await pauseCampaign(b.ctx.a, campaign.id, opts());
    expect(await claimNextJob(b.deps, "video")).toBeNull();
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(uploads()).toEqual([]);
    expect(await recordedEvents(campaign.id)).toEqual([]);
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId]]);

    const resumed = await resumeCampaign(b.ctx.a, campaign.id, opts());
    await runQueues(h);
    expect((await job(resumed.job.id)).status).toBe("succeeded");
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    expect(loop).not.toBeNull();
    expect(campaignContent(campaign.id)).toEqual([[loop]]);
    expect(await recordedEvents(campaign.id)).toHaveLength(1);
    expect(uploads()).toHaveLength(1);
  });

  it("pause pendant la fabrication → version longue gardée (la campagne en pause s'en sert) ; reprise → bascule sans nouvel envoi", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    duringBuild = async () => {
      await pauseCampaign(b.ctx.a, campaign.id, opts());
    };
    await runQueues(h);
    expect(duringBuild).toBeNull();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(await recordedEvents(campaign.id)).toEqual([]);
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId;
    expect(loop).not.toBeNull();
    expect(b.mock.state.media.has(loop!)).toBe(true);
    expect(deletesOf(loop!)).toEqual([]);
    expect(uploads()).toHaveLength(1);

    const resumed = await resumeCampaign(b.ctx.a, campaign.id, opts());
    await runQueues(h);
    expect((await job(resumed.job.id)).status).toBe("succeeded");
    expect(campaignContent(campaign.id)).toEqual([[loop]]);
    expect(uploads()).toHaveLength(1);
  });

  it("passage à deux designs pendant la fabrication → originaux dans l'ordre, version longue retirée (pas orpheline)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    const h = handlers();
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    duringBuild = async () => {
      await updateCampaign(b.ctx.a, campaign.id, form([v.id, img.id], [s1.id]), opts());
    };
    const runs = await runQueues(h);
    expect(runs).toBeLessThan(5);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId], [img.xiboMediaId]]);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBeNull();
  });

  it("autre vidéo seule choisie pendant la fabrication → l'ancienne version longue retirée, la nouvelle fabriquée et utilisée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v1 = await makeVideo("promo");
    const v2 = await makeVideo("soldes");
    const h = handlers();
    const { campaign, job: j } = await launch(b.ctx.a, [v1.id], [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    duringBuild = async () => {
      await updateCampaign(b.ctx.a, campaign.id, form([v2.id], [s1.id]), opts());
    };
    const runs = await runQueues(h);
    expect(runs).toBeLessThan(7);
    expect((await job(j.id)).status).toBe("succeeded");
    const loop2 = (await mediaRowOf(v2.id)).loopXiboMediaId!;
    expect(loop2).not.toBeNull();
    expect(campaignContent(campaign.id)).toEqual([[loop2]]);
    expect(loopsInXibo(v1.id)).toEqual([]);
    expect((await mediaRowOf(v1.id)).loopXiboMediaId).toBeNull();
    expect(campaignQueues.filter((q) => q === "video")).toHaveLength(2);
  });

  it("client désactivé pendant l'attente → rien fabriqué, campagne retirée des écrans", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    await setClientActive(b.ctx.admin, b.ids.A, false, opts());
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(uploads()).toEqual([]);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect(await recordedEvents(campaign.id)).toEqual([]);
  });

  it("client désactivé pendant la fabrication → rien envoyé, campagne retirée des écrans", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    duringBuild = async () => {
      await setClientActive(b.ctx.admin, b.ids.A, false, opts());
    };
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(uploads()).toEqual([]);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect(await recordedEvents(campaign.id)).toEqual([]);
  });
});

describe.skipIf(!HAS_FFMPEG)("T19b2 QA — une seule version longue partagée, ménage", () => {
  it("deux campagnes du même client avec la même vidéo seule → un seul envoi ; gardée tant que l'une s'en sert", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    const c1 = await launch(b.ctx.a, [v.id], [s1.id]);
    const c2 = await launch(b.ctx.a, [v.id], [s2.id], { name: "Promo 2" });
    await runQueues();
    expect((await job(c1.job.id)).status).toBe("succeeded");
    expect((await job(c2.job.id)).status).toBe("succeeded");
    expect(uploads()).toHaveLength(1);
    expect(loopsInXibo(v.id)).toHaveLength(1);
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    expect(campaignContent(c1.campaign.id)).toEqual([[loop]]);
    expect(campaignContent(c2.campaign.id)).toEqual([[loop]]);

    await deleteCampaign(b.ctx.a, c1.campaign.id, opts());
    await runQueues();
    expect(await campaignRow(c1.campaign.id)).toBeUndefined();
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect(deletesOf(loop)).toEqual([]);
    expect(campaignContent(c2.campaign.id)).toEqual([[loop]]);

    await deleteCampaign(b.ctx.a, c2.campaign.id, opts());
    await runQueues();
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBeNull();
  });

  it("campagne + écran + diffusion express avec la même vidéo → une seule version longue, retirée seulement quand le dernier arrête", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    expect(loop).not.toBeNull();
    const c = await launch(b.ctx.a, [v.id], [s2.id]);
    await runQueues();
    expect(campaignContent(c.campaign.id)).toEqual([[loop]]);
    const now = b.deps.now();
    const x = await createExpressBroadcast(b.ctx.a, { mediaId: v.id, screenIds: [s2.id], endsAt: new Date(now.getTime() + HOUR) }, { data, now });
    await runQueues();
    expect((await job(x.job.id)).status).toBe("succeeded");
    const playlist = [...b.mock.state.playlists.values()].find((p) => p.name === expressLayoutName(x.broadcast.id))!;
    expect([...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlist.playlistId).flatMap((w) => w.mediaIds)).toEqual([loop]);
    expect(uploads()).toHaveLength(1);

    // 1. L'écran passe à deux éléments → gardée (campagne + express).
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(deletesOf(loop)).toEqual([]);
    // 2. L'express s'arrête → gardée (campagne).
    await cancelExpressBroadcast(b.ctx.a, x.broadcast.id, { data, now: b.deps.now() });
    await runQueues();
    expect(deletesOf(loop)).toEqual([]);
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBe(loop);
    // 3. La campagne est supprimée → plus rien ne s'en sert : retirée.
    await deleteCampaign(b.ctx.a, c.campaign.id, opts());
    await runQueues();
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBeNull();
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(true);
  });

  it("campagne demandée mais pas encore mise en place (tâche en attente) → l'écran qui ne s'en sert plus ne retire pas la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    const c = await launch(b.ctx.a, [v.id], [s2.id]);
    await holdJob(c.job.id);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect((await job(c.job.id)).status).toBe("pending");
    // Liste DEMANDÉE de la campagne : la version longue reste (Xibo l'aurait laissée partir : plus aucun widget).
    expect(deletesOf(loop)).toEqual([]);
    expect(b.mock.state.media.has(loop)).toBe(true);
    await releaseJob(c.job.id);
    const sent = uploads().length;
    await runQueues();
    expect((await job(c.job.id)).status).toBe("succeeded");
    expect(campaignQueues).toEqual(["general"]);
    expect(uploads()).toHaveLength(sent);
    expect(campaignContent(c.campaign.id)).toEqual([[loop]]);
  });

  it("campagne sur la version longue, modifiée (image) mais pas encore mise à jour → le contenu ENREGISTRÉ protège la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    const c = await launch(b.ctx.a, [v.id], [s2.id]);
    await runQueues();
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    expect(campaignContent(c.campaign.id)).toEqual([[loop]]);
    const changed = await updateCampaign(b.ctx.a, c.campaign.id, form([img.id], [s2.id]), opts());
    await holdJob(changed.job.id);
    // Ménage d'un autre écran du client pendant ce temps.
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(deletesOf(loop)).toEqual([]);
    expect(warnings().some((w) => w.includes("pas encore retirée"))).toBe(false);
    // La mise à jour passe : image, version longue retirée.
    await releaseJob(changed.job.id);
    await runQueues();
    expect((await job(changed.job.id)).status).toBe("succeeded");
    expect(campaignContent(c.campaign.id)).toEqual([[img.xiboMediaId]]);
    expect(b.mock.state.media.has(loop)).toBe(false);
  });

  it("campagne programmée dans le futur → version longue fabriquée et utilisée dès maintenant", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const today = parisDayOf(b.deps.now());
    const c = await launch(b.ctx.a, [v.id], [s1.id], { startDate: addDays(today, 5), endDate: addDays(today, 12) });
    await runQueues();
    expect((await job(c.job.id)).status).toBe("succeeded");
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    expect(loop).not.toBeNull();
    expect(campaignContent(c.campaign.id)).toEqual([[loop]]);
    expect(await recordedEvents(c.campaign.id)).toHaveLength(1);
  });

  it("campagne terminée non encore nettoyée → le ménage d'un écran ne retire pas sa version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    const c = await launch(b.ctx.a, [v.id], [s2.id]);
    await runQueues();
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    const today = parisDayOf(b.deps.now());
    await b.handle.db
      .update(campaigns)
      .set({ startDate: addDays(today, -10), endDate: addDays(today, -1) })
      .where(eq(campaigns.id, c.campaign.id));
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(deletesOf(loop)).toEqual([]);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBe(loop);
    expect(campaignContent(c.campaign.id)).toEqual([[loop]]);
  });

  it("ménage en échec (Xibo refuse la suppression) au passage à deux designs → tâche réussie ; retirée au ménage suivant", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    const c = await launch(b.ctx.a, [v.id], [s1.id]);
    await runQueues();
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    b.mock.control({ type: "http", path: `/api/library/${loop}`, method: "DELETE", status: 500, times: 50 });
    const two = await updateCampaign(b.ctx.a, c.campaign.id, form([v.id, img.id], [s1.id]), opts());
    await runQueues();
    const done = await job(two.job.id);
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    expect(campaignContent(c.campaign.id)).toEqual([[v.xiboMediaId], [img.xiboMediaId]]);
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect(warnings().some((w) => w.includes("pas encore retirée"))).toBe(true);
    b.mock.clearFaults();
    await pauseCampaign(b.ctx.a, c.campaign.id, opts());
    await runQueues();
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBeNull();
  });
});

describe.skipIf(!HAS_FFMPEG)("T19b2 QA — pannes de Xibo, jamais d'écran vide", () => {
  it("Xibo en panne (500) pendant la bascule → original gardé, tâche réussie, structure inchangée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { campaign, job: j } = await launchAndBuild(b.ctx.a, [v.id], [s1.id], h);
    const layouts = campaignLayouts(campaign.id).map((l) => l.layoutId);
    const events = await recordedEvents(campaign.id);
    b.mock.control({ type: "http", path: ASSIGN, status: 500, times: 50 });
    await runQueues(h);
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId]]);
    expect(campaignLayouts(campaign.id).map((l) => l.layoutId)).toEqual(layouts);
    expect(await recordedEvents(campaign.id)).toEqual(events);
    expect(warnings().some((w) => w.includes("fichier d'origine diffusé"))).toBe(true);
  });

  it("délai dépassé pendant la bascule → original gardé, tâche réussie", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { campaign, job: j } = await launchAndBuild(b.ctx.a, [v.id], [s1.id], h);
    b.mock.control({ type: "http", path: ASSIGN, delayMs: 1500, times: 50 });
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId]]);
    expect(warnings().some((w) => w.includes("fichier d'origine diffusé"))).toBe(true);
  });

  it("réponse perdue à l'ajout de la version longue (bascule) → un seul widget, jamais vide, tâche réussie", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { campaign, job: j } = await launchAndBuild(b.ctx.a, [v.id], [s1.id], h);
    b.mock.control({ type: "http", path: ASSIGN, status: 500, afterHandler: true, times: 1 });
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    const content = campaignContent(campaign.id);
    expect(content).toHaveLength(1);
    expect(content[0]).toHaveLength(1);
    expect([v.xiboMediaId, (await mediaRowOf(v.id)).loopXiboMediaId]).toContain(content[0]![0]);
  });

  it("version longue existante, première mise en place : version longue ET original refusés (500 ×2) → nouvel essai habituel, finit sur la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    b.mock.control({ type: "http", path: ASSIGN, status: 500, times: 2 });
    const c = await launch(b.ctx.a, [v.id], [s2.id]);
    const runs = await runQueues();
    expect(runs).toBeLessThan(5);
    expect((await job(c.job.id)).status).toBe("succeeded");
    expect(campaignContent(c.campaign.id)).toEqual([[loop]]);
    expect(campaignLayouts(c.campaign.id)).toHaveLength(1);
    expect(warnings().some((w) => w.includes("non remis en place"))).toBe(true);
  });

  it("version longue existante, 5xx à la première mise en place → l'original, tâche réussie", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    b.mock.control({ type: "http", path: ASSIGN, status: 503, times: 1 });
    const c = await launch(b.ctx.a, [v.id], [s2.id]);
    await runQueues();
    expect((await job(c.job.id)).status).toBe("succeeded");
    expect(campaignContent(c.campaign.id)).toEqual([[v.xiboMediaId]]);
    expect(await recordedEvents(c.campaign.id)).toHaveLength(1);
  });

  it("réponse perdue à l'envoi de la version longue (Xibo l'a reçue) → retrouvée par son nom, pas de doublon, la campagne bascule", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, afterHandler: true, times: 1 });
    const c = await launch(b.ctx.a, [v.id], [s1.id]);
    await runQueues();
    expect((await job(c.job.id)).status).toBe("succeeded");
    const loops = loopsInXibo(v.id);
    // Une seule version longue au final (copie éventuelle de la réponse perdue retrouvée ou retirée).
    expect(loops.length).toBeLessThanOrEqual(1);
    const content = campaignContent(c.campaign.id);
    expect(content).toHaveLength(1);
    expect(content[0]).toHaveLength(1);
    expect([v.xiboMediaId, ...loops.map((m) => m.mediaId)]).toContain(content[0]![0]);
  });

  it("vidéo de 5 min → original, une seule passe, aucune marque, aucun envoi", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("longue", b.ids.A, { durationMs: 300_000 });
    const c = await launch(b.ctx.a, [v.id], [s1.id]);
    await runQueues();
    expect((await job(c.job.id)).status).toBe("succeeded");
    expect(campaignQueues).toEqual(["general"]);
    expect((await job(c.job.id)).payload[CAMPAIGN_VIDEO_KEY]).toBeUndefined();
    expect(uploads()).toEqual([]);
    expect(campaignContent(c.campaign.id)).toEqual([[v.xiboMediaId]]);
  });

  it("version longue jamais prête dans Xibo → la tâche finit (pas de boucle), original à l'écran", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    b.mock.control({ type: "mediaConversion", ms: 3_600_000 });
    const c = await launch(b.ctx.a, [v.id], [s1.id]);
    const runs = await runQueues();
    expect(runs).toBeLessThan(6);
    expect((await job(c.job.id)).status).toBe("succeeded");
    expect(campaignContent(c.campaign.id)).toEqual([[v.xiboMediaId]]);
  });

  it("journal : la tâche terminée (envoi en échec) n'a ni erreur ni jargon dans ses étapes", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, times: 50 });
    const c = await launch(b.ctx.a, [v.id], [s1.id]);
    await runQueues();
    const done = await job(c.job.id);
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    expect(JSON.stringify(done.steps ?? [])).not.toMatch(/ffmpeg|xibo|file vidéo|boucle|version longue/i);
  });
});

describe.skipIf(!HAS_FFMPEG)("T19b2 QA — files : pas de boucle sans fin", () => {
  it("nouvelles demandes répétées pendant l'attente (5 fois) → passages bornés, un seul envoi, finit sur la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    let runs = 0;
    for (let n = 1; n <= 5; n++) {
      runs += Number(await runNextJob(b.deps, h, { queue: "general" }));
      const current = await job(j.id);
      await b.handle.db
        .update(jobs)
        .set({ payload: { ...current.payload, syncRequests: 100 + n } })
        .where(eq(jobs.id, j.id));
      expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(false);
    }
    runs += await runQueues(h);
    expect(runs).toBeLessThan(10);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignQueues.filter((q) => q === "video")).toHaveLength(1);
    expect(uploads()).toHaveLength(1);
    expect(campaignContent(campaign.id)).toEqual([[(await mediaRowOf(v.id)).loopXiboMediaId]]);
  });

  it("marque « à fabriquer » périmée reprise par la file générale : pendant ce passage la tâche n'appartient jamais à la file vidéo", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    const waiting = await job(j.id);
    expect(waiting.payload[CAMPAIGN_VIDEO_KEY]).toMatchObject({ step: "build" });
    await b.handle.db
      .update(jobs)
      .set({ payload: { ...waiting.payload, syncRequests: 42 } })
      .where(eq(jobs.id, j.id));
    const seen: number[] = [];
    const xibo = b.xibo as unknown as Record<string, unknown>;
    const proto = Object.getPrototypeOf(b.xibo) as Record<string, unknown>;
    const names = Object.getOwnPropertyNames(proto).filter((n) => n !== "constructor" && typeof proto[n] === "function");
    for (const n of names) {
      const original = (proto[n] as (...a: unknown[]) => unknown).bind(b.xibo);
      xibo[n] = async (...args: unknown[]) => {
        if (seen.length === 0) {
          const rows = await b.handle.db
            .select({ id: jobs.id })
            .from(jobs)
            .where(and(eq(jobs.id, j.id), queueCondition("video")));
          seen.push(rows.length);
        }
        return original(...args);
      };
    }
    try {
      expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    } finally {
      for (const n of names) delete xibo[n];
    }
    expect(seen).toEqual([0]);
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
  });

  it("worker arrêté pendant la fabrication (bail expiré) → reprise par la file vidéo seule, un seul envoi, finit sur la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    const claimed = await claimNextJob(b.deps, "video");
    expect(claimed?.id).toBe(j.id);
    // Le worker « meurt » : bail expiré.
    await b.handle.db
      .update(jobs)
      .set({ runAfter: new Date(b.deps.now().getTime() - 1000) })
      .where(eq(jobs.id, j.id));
    // Jamais reprise par la file générale tant qu'elle « tourne » dans la file vidéo.
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(false);
    const runs = await runQueues(h);
    expect(runs).toBeLessThan(5);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(uploads()).toHaveLength(1);
    expect(campaignContent(campaign.id)).toEqual([[(await mediaRowOf(v.id)).loopXiboMediaId]]);
  });
});

describe.skipIf(!HAS_FFMPEG)("T19b2 QA — isolation entre clients", () => {
  it("tâche falsifiée du client B qui vise la campagne de A (marque « à fabriquer ») → rien fabriqué, rien changé", async () => {
    const sA = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo", b.ids.A);
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [sA.id]);
    expect(await runNextJob(b.deps, handlers(), { queue: "general" })).toBe(true);
    const mark = (await job(j.id)).payload[CAMPAIGN_VIDEO_KEY];
    expect(mark).toMatchObject({ step: "build" });
    await b.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.id, j.id));
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({
        type: "sync_campaign",
        clientId: b.ids.B,
        status: "pending",
        payload: { campaignId: campaign.id, syncRequests: (mark as { requests: unknown }).requests, [CAMPAIGN_VIDEO_KEY]: mark },
      })
      .returning();
    await runQueues();
    expect(["succeeded", "failed"]).toContain((await job(forged!.id)).status);
    expect(uploads()).toEqual([]);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId]]);
    expect((await campaignRow(campaign.id))?.deletingAt).toBeNull();
  });

  it("campagne de B dont la liste contient (en base) la vidéo de A → refusée « pas prête », rien envoyé, la version longue de A intacte", async () => {
    const sA = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const sB = await prepare(b.ids.screen2, b.ids.B, "Vitrine");
    const vA = await makeVideo("promo", b.ids.A);
    const vB = await makeVideo("promo", b.ids.B);
    await addScreenItem(b.ctx.a, sA.id, { mediaId: vA.id }, data);
    expect((await publish(sA.id)).status).toBe("succeeded");
    const loopA = (await mediaRowOf(vA.id)).loopXiboMediaId!;
    const cB = await launch(b.ctx.b, [vB.id], [sB.id]);
    await runQueues();
    const loopB = (await mediaRowOf(vB.id)).loopXiboMediaId!;
    expect(campaignContent(cB.campaign.id)).toEqual([[loopB]]);
    // Ligne falsifiée : la liste de B pointe vers la vidéo de A.
    await b.handle.db
      .update(campaignMedia)
      .set({ mediaId: vA.id })
      .where(eq(campaignMedia.campaignId, cB.campaign.id));
    const sent = uploads().length;
    const [forced] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_campaign", clientId: b.ids.B, status: "pending", payload: { campaignId: cB.campaign.id, syncRequests: 0 } })
      .returning();
    await runQueues();
    expect((await job(forced!.id)).status).toBe("failed");
    expect(uploads()).toHaveLength(sent);
    expect(campaignContent(cB.campaign.id).flat()).not.toContain(loopA);
    expect(campaignContent(cB.campaign.id).flat()).not.toContain(vA.xiboMediaId);
    expect(b.mock.state.media.has(loopA)).toBe(true);
    expect((await mediaRowOf(vA.id)).loopXiboMediaId).toBe(loopA);
    expect(deletesOf(loopA)).toEqual([]);
  });
});
