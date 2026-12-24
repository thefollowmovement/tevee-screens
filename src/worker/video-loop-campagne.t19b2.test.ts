// T19b2 : vidéo seule en boucle sans flash noir — campagnes à une seule vidéo.
// Contre le Xibo simulé, avec le vrai ffmpeg (FFMPEG_PATH / FFPROBE_PATH) :
// une campagne dont la liste ne contient qu'une vidéo montre la version longue
// de T19a (réutilisée si elle existe, sinon fabriquée dans la file vidéo après
// la mise en place avec l'original) ; image seule ou plusieurs designs →
// originaux ; aller-retour sans reconstruction ; jamais de campagne bloquée ;
// ménage (pause, suppression, autre client) ; réconciliation sans faux écart.
// Dates relatives au « maintenant » du banc : passe avec TEST_AVANCE_JOURS.
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { deleteMedia, MediaInUseError } from "@/server/media/delete";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName } from "@/server/xibo";
import { campaignObjectPrefix, CAMPAIGN_PREPARING_LOOP, createSyncCampaignHandler } from "./jobs/campaign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { CAMPAIGN_VIDEO_KEY } from "./jobs/queues";
import { claimNextJob, runNextJob, type JobHandlers } from "./jobs/runner";
import type { VideoLoopLimits, VideoLoopOptions } from "./jobs/video-loop";
import { reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Limites réduites : vidéo de 2 s → 5 répétitions (10 s). */
const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };

let b: Bench;
let data: DataAccess;
let workDir: string;
let sample: string;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t19b2-"));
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

/** Files de tâches vues par la tâche `sync_campaign` (pour vérifier le passage par la file vidéo). */
let campaignQueues: (string | undefined)[] = [];

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
  campaignQueues = [];
});
afterEach(async () => {
  await b?.close();
});

function handlers(options: VideoLoopOptions = {}): JobHandlers {
  const campaign = createSyncCampaignHandler({ limits: LIMITS, ...options });
  return {
    ...JOB_HANDLERS,
    publish: createPublishHandler({ limits: LIMITS, ...options }),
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
const mediaRowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0];
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const recordedEvents = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id)))
    .map((e) => e.xiboEventId)
    .sort((x, y) => x - y);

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

/** Campagne de toute la journée, du jour (Paris) du banc à +30 jours (date relative : TEST_AVANCE_JOURS). */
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

async function launch(ctx: AccessContext, mediaIds: string[], screenIds: string[], patch: Partial<CampaignFormInput> = {}) {
  return createCampaign(ctx, form(mediaIds, screenIds, patch), opts());
}

async function publish(screenId: string, ctx = b.ctx.a, h: JobHandlers = handlers()) {
  const { job: j } = await requestPublish(ctx, screenId, data);
  await runQueues(h);
  return job(j.id);
}

/** Médias Xibo de chaque playlist dédiée de la campagne (par nom, dans l'ordre des designs). */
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
const loopsInXibo = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));
const uploads = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "POST" && r.path === "/api/library");
const warnings = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);

/** Version longue faite par la liste d'un écran (prête dans Xibo). */
async function loopFromScreen(screenId: string, mediaId: string, ctx = b.ctx.a) {
  await addScreenItem(ctx, screenId, { mediaId }, data);
  expect((await publish(screenId, ctx)).status).toBe("succeeded");
  const loop = (await mediaRowOf(mediaId))!.loopXiboMediaId!;
  expect(loop).not.toBeNull();
  return loop;
}

/** Ce qui ne doit pas bouger d'un passage à l'autre (pas de reconstruction). */
async function structure(campaignId: string) {
  const row = (await campaignRow(campaignId))!;
  return {
    xiboCampaignId: row.xiboCampaignId,
    xiboLayoutIds: row.xiboLayoutIds,
    xiboContentKey: row.xiboContentKey,
    events: await recordedEvents(campaignId),
    layouts: campaignLayouts(campaignId).map((l) => l.layoutId).sort((x, y) => x - y),
  };
}

describe.skipIf(!HAS_FFMPEG)("T19b2 — campagne à une seule vidéo", () => {
  it("sans version longue → mise en place tout de suite avec l'original, fabrication dans la file vidéo, puis bascule sans reconstruction", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    const h = handlers();

    // 1. File générale : la campagne est mise en place avec l'original, rien n'est fabriqué.
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId]]);
    expect(await recordedEvents(campaign.id)).toHaveLength(1);
    expect(uploads()).toEqual([]);
    const waiting = await job(j.id);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error).toBe(CAMPAIGN_PREPARING_LOOP);
    expect(waiting.payload[CAMPAIGN_VIDEO_KEY]).toMatchObject({ step: "build", mediaId: v.id });
    const before = await structure(campaign.id);
    // La file générale ne la reprend pas : elle est à la file vidéo.
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(false);

    // 2. File vidéo : fabrication et envoi dans le dossier du client, sans toucher à la campagne.
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    expect(uploads()).toHaveLength(1);
    const [loop] = loopsInXibo(v.id);
    const folder = [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(b.ids.A));
    expect(loop!.folderId).toBe(folder!.id);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop!.mediaId);
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId]]);

    // 3. Retour dans la file générale : la playlist bascule (ajout avant retrait), rien d'autre ne change.
    const from = b.mock.requests().length;
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignQueues).toEqual(["general", "video", "general"]);
    expect(campaignContent(campaign.id)).toEqual([[loop!.mediaId]]);
    expect(await structure(campaign.id)).toEqual(before);
    const calls = b.mock.requests().slice(from);
    const assign = calls.findIndex((r) => r.method === "POST" && r.path.startsWith("/api/playlist/library/assign"));
    const remove = calls.findIndex((r) => r.method === "DELETE" && r.path.startsWith("/api/playlist/widget"));
    expect(assign).toBeGreaterThanOrEqual(0);
    expect(remove).toBeGreaterThan(assign);
    // Rien de recréé : ni layout, ni campagne Xibo, ni événement.
    expect(calls.some((r) => r.method === "POST" && (r.path.startsWith("/api/layout") || r.path === "/api/campaign"))).toBe(false);
    expect(calls.some((r) => r.method === "POST" && r.path === "/api/schedule")).toBe(false);
    // Plein écran conservé (T22) : un seul layout de playlist, publié.
    expect(campaignLayouts(campaign.id)).toHaveLength(1);
    expect(campaignLayouts(campaign.id)[0]!.sourceType).toBe("playlist");
  });

  it("sans files (boucle des tests) : même parcours, la campagne finit sur la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    const h = handlers();
    for (let i = 0; i < 10; i++) if (!(await runNextJob(b.deps, h))) break;
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignQueues).toEqual([undefined, undefined, undefined]);
    expect(campaignContent(campaign.id)).toEqual([[loopsInXibo(v.id)[0]!.mediaId]]);
  });

  it("image seule → original, rien n'est fabriqué, une seule passe", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const img = await makeImage("affiche");
    const { campaign, job: j } = await launch(b.ctx.a, [img.id], [s1.id]);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignQueues).toEqual(["general"]);
    expect(campaignContent(campaign.id)).toEqual([[img.xiboMediaId]]);
    expect(uploads()).toEqual([]);
    expect((await job(j.id)).payload[CAMPAIGN_VIDEO_KEY]).toBeUndefined();
  });

  it("version longue déjà faite par la liste d'un écran → réutilisée tout de suite, sans nouvel envoi ni file vidéo", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const loop = await loopFromScreen(s1.id, v.id);
    const sent = uploads().length;
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignQueues).toEqual(["general"]);
    expect(uploads()).toHaveLength(sent);
    expect(campaignContent(campaign.id)).toEqual([[loop]]);
    expect(loopsInXibo(v.id)).toHaveLength(1);
  });

  it("2e design ajouté → retour aux fichiers d'origine (dans l'ordre) ; retour à la vidéo seule → version longue ; ménage quand plus rien ne s'en sert", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    const { campaign } = await launch(b.ctx.a, [v.id], [s1.id]);
    await runQueues();
    const loop = (await mediaRowOf(v.id))!.loopXiboMediaId!;
    expect(campaignContent(campaign.id)).toEqual([[loop]]);

    // a) Deux designs : originaux, dans l'ordre ; la version longue n'est plus utilisée → retirée.
    campaignQueues = [];
    const two = await updateCampaign(b.ctx.a, campaign.id, form([v.id, img.id], [s1.id]), opts());
    await runQueues();
    expect((await job(two.job.id)).status).toBe("succeeded");
    expect(campaignQueues).toEqual(["general"]);
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId], [img.xiboMediaId]]);
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();

    // b) Retour à la vidéo seule : version longue refaite (file vidéo), la campagne finit dessus.
    campaignQueues = [];
    const one = await updateCampaign(b.ctx.a, campaign.id, form([v.id], [s1.id]), opts());
    await runQueues();
    expect((await job(one.job.id)).status).toBe("succeeded");
    expect(campaignQueues).toEqual(["general", "video", "general"]);
    const again = (await mediaRowOf(v.id))!.loopXiboMediaId!;
    expect(again).not.toBeNull();
    expect(campaignContent(campaign.id)).toEqual([[again]]);
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(true);
  });

  it("pause, reprise, changement d'horaire et d'écrans : la version longue reste, contenu jamais reconstruit", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    const { campaign } = await launch(b.ctx.a, [v.id], [s1.id]);
    await runQueues();
    const loop = (await mediaRowOf(v.id))!.loopXiboMediaId!;
    const content = { xiboCampaignId: (await campaignRow(campaign.id))!.xiboCampaignId, layouts: (await structure(campaign.id)).layouts };
    const sent = uploads().length;
    const check = async () => {
      expect(campaignContent(campaign.id)).toEqual([[loop]]);
      expect(b.mock.state.media.has(loop)).toBe(true);
      expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop);
      const now = await structure(campaign.id);
      expect({ xiboCampaignId: now.xiboCampaignId, layouts: now.layouts }).toEqual(content);
      expect(uploads()).toHaveLength(sent);
    };

    const paused = await pauseCampaign(b.ctx.a, campaign.id, opts());
    await runQueues();
    expect((await job(paused.job.id)).status).toBe("succeeded");
    expect(await recordedEvents(campaign.id)).toEqual([]);
    await check();

    const resumed = await resumeCampaign(b.ctx.a, campaign.id, opts());
    await runQueues();
    expect((await job(resumed.job.id)).status).toBe("succeeded");
    expect(await recordedEvents(campaign.id)).toHaveLength(1);
    await check();

    const moved = await updateCampaign(
      b.ctx.a,
      campaign.id,
      form([v.id], [s1.id, s2.id], { allDay: false, startTime: "11:00", endTime: "14:00" }),
      opts(),
    );
    await runQueues();
    expect((await job(moved.job.id)).status).toBe("succeeded");
    expect(await recordedEvents(campaign.id)).toHaveLength(2);
    await check();
  });

  it("ffmpeg absent → la campagne garde l'original, tâche réussie, journal du worker", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    await runQueues(handlers({ tools: async () => NO_MEDIA_TOOLS }));
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    expect(campaignQueues).toEqual(["general", "video", "general"]);
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId]]);
    expect(uploads()).toEqual([]);
    expect(warnings().some((w) => w.includes("ffmpeg ou ffprobe absent"))).toBe(true);
  });

  it("Xibo en panne pendant l'envoi de la version longue → l'original, tâche réussie, pas de nouvel essai en boucle", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, times: 50 });
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignQueues).toEqual(["general", "video", "general"]);
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId]]);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
    expect(warnings().some((w) => w.includes("non préparée") && w.includes("la campagne garde le fichier d'origine"))).toBe(true);
  });

  it("version longue toute neuve encore en conversion → la campagne garde l'original sans attendre ; la mise à jour suivante s'en sert", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    b.mock.control({ type: "mediaConversion", ms: 3_600_000 });
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    const [loop] = loopsInXibo(v.id);
    expect(loop!.released).toBe(0);
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId]]);
    expect(warnings().some((w) => w.includes("pas prête dans Xibo"))).toBe(true);

    b.mock.control({ type: "mediaReleased", mediaId: loop!.mediaId, released: 1 });
    const before = await structure(campaign.id);
    const next = await updateCampaign(b.ctx.a, campaign.id, form([v.id], [s1.id], { name: "Promo bis" }), opts());
    await runQueues();
    expect((await job(next.job.id)).status).toBe("succeeded");
    expect(campaignContent(campaign.id)).toEqual([[loop!.mediaId]]);
    expect(await structure(campaign.id)).toEqual(before);
  });

  for (const status of [422, 404]) {
    it(`ajout de la version longue refusé par Xibo (${status}) → la campagne est mise en place avec l'original, tâche réussie`, async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const v = await makeVideo("promo");
      await loopFromScreen(s1.id, v.id);
      const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
      b.mock.control({ type: "http", path: "/api/playlist/library/assign*", status, times: 1 });
      await runQueues();
      expect((await job(j.id)).status).toBe("succeeded");
      expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId]]);
      expect(await recordedEvents(campaign.id)).toHaveLength(1);
      expect(warnings().some((w) => w.includes("fichier d'origine diffusé"))).toBe(true);
    });
  }

  it("modification pendant l'attente de la file vidéo → la tâche revient tout de suite à la file générale et l'applique", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
    const h = handlers();
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect((await job(j.id)).status).toBe("waiting");
    const changed = await updateCampaign(b.ctx.a, campaign.id, form([v.id, img.id], [s1.id]), opts());
    expect(changed.job.id).toBe(j.id);
    // Plus pour la file vidéo : la file générale l'applique, sans rien fabriquer.
    expect(await claimNextJob(b.deps, "video")).toBeNull();
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignContent(campaign.id)).toEqual([[v.xiboMediaId], [img.xiboMediaId]]);
    expect(uploads()).toEqual([]);
    expect(campaignQueues).toEqual(["general", "general"]);
  });

  it("tâche sans compteur de demandes → passe par la file vidéo et se termine en un nombre borné de passages", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { campaign, job: j } = await launch(b.ctx.a, [v.id], [s1.id]);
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
    expect(campaignContent(campaign.id)).toEqual([[(await mediaRowOf(v.id))!.loopXiboMediaId]]);
  });

  it("ménage : version longue partagée par un écran et une campagne en pause, puis programmée plus tard ; retirée à la suppression de la campagne", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    const loop = await loopFromScreen(s1.id, v.id);
    const { campaign } = await launch(b.ctx.a, [v.id], [s2.id]);
    await runQueues();
    expect(campaignContent(campaign.id)).toEqual([[loop]]);

    // a) Campagne en pause ; l'écran passe à deux éléments et republie → gardée (la campagne s'en sert).
    await pauseCampaign(b.ctx.a, campaign.id, opts());
    await runQueues();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop);

    // b) Reprise, programmée plus tard (dans 5 jours) → gardée.
    await resumeCampaign(b.ctx.a, campaign.id, opts());
    const today = parisDayOf(b.deps.now());
    await updateCampaign(b.ctx.a, campaign.id, form([v.id], [s2.id], { startDate: addDays(today, 5), endDate: addDays(today, 10) }), opts());
    await runQueues();
    expect(campaignContent(campaign.id)).toEqual([[loop]]);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(b.mock.state.media.has(loop)).toBe(true);

    // c) Suppression de la campagne : plus rien ne s'en sert → retirée, l'original reste.
    const deleted = await deleteCampaign(b.ctx.a, campaign.id, opts());
    await runQueues();
    expect((await job(deleted.job.id)).status).toBe("succeeded");
    expect(await campaignRow(campaign.id)).toBeUndefined();
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(true);
  });

  it("suppression de la vidéo d'origine refusée tant que la campagne l'utilise ; version longue intacte", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { campaign } = await launch(b.ctx.a, [v.id], [s1.id]);
    await runQueues();
    const loop = (await mediaRowOf(v.id))!.loopXiboMediaId!;
    await expect(
      deleteMedia(b.ctx.a, v.id, { data, storageDir: b.deps.config.storageDir } as Parameters<typeof deleteMedia>[2]),
    ).rejects.toBeInstanceOf(MediaInUseError);
    await runQueues();
    expect((await mediaRowOf(v.id))!.deletingAt).toBeNull();
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect(campaignContent(campaign.id)).toEqual([[loop]]);
  });

  it("réconciliation : campagne sur la version longue → aucun écart", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { campaign } = await launch(b.ctx.a, [v.id], [s1.id]);
    await runQueues();
    expect(campaignContent(campaign.id)).toEqual([[(await mediaRowOf(v.id))!.loopXiboMediaId]]);
    const result = await reconcileScreens(b.deps, { screenIds: [s1.id] });
    expect(result.outcomes[0]).toMatchObject({ screenId: s1.id, status: "checked", drifts: 0 });
  });

  it("isolation : chacun sa version longue dans son dossier ; le ménage d'un client ne lit ni ne retire jamais celle de l'autre", async () => {
    const sA = await prepare(b.ids.screen2, b.ids.A, "Vitrine");
    const sB = await prepare(b.ids.screen1, b.ids.B, "Vitrine");
    const vA = await makeVideo("promo", b.ids.A);
    const vB = await makeVideo("promo", b.ids.B);
    const imgA = await makeImage("affiche", b.ids.A);
    const a = await launch(b.ctx.a, [vA.id], [sA.id]);
    const bb = await launch(b.ctx.b, [vB.id], [sB.id]);
    await runQueues();
    const loopA = (await mediaRowOf(vA.id))!.loopXiboMediaId!;
    const loopB = (await mediaRowOf(vB.id))!.loopXiboMediaId!;
    expect(loopA).not.toBe(loopB);
    expect(campaignContent(a.campaign.id)).toEqual([[loopA]]);
    expect(campaignContent(bb.campaign.id)).toEqual([[loopB]]);
    const folderA = [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(b.ids.A))!;
    const folderB = [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(b.ids.B))!;
    expect(b.mock.state.media.get(loopA)!.folderId).toBe(folderA.id);
    expect(b.mock.state.media.get(loopB)!.folderId).toBe(folderB.id);

    // Version longue de B qui ne sert plus à rien chez B (seul le ménage de B peut la retirer).
    const vB2 = await makeVideo("ancienne", b.ids.B);
    const orphanB = nextId(b.mock.state, "media");
    b.mock.state.media.set(orphanB, { ...b.mock.state.media.get(loopB)!, mediaId: orphanB, name: xiboLoopMediaName(vB2.id) });
    await b.handle.db.update(media).set({ loopXiboMediaId: orphanB }).where(eq(media.id, vB2.id));

    // A passe à deux designs puis supprime sa campagne : seule la version longue de A part.
    const from = b.mock.requests().length;
    await updateCampaign(b.ctx.a, a.campaign.id, form([vA.id, imgA.id], [sA.id]), opts());
    await runQueues();
    expect(b.mock.state.media.has(loopA)).toBe(false);
    await deleteCampaign(b.ctx.a, a.campaign.id, opts());
    await runQueues();
    const touched = b.mock
      .requests()
      .slice(from)
      .filter((r) => r.method === "DELETE" && (r.path.endsWith(`/${loopB}`) || r.path.endsWith(`/${orphanB}`)));
    expect(touched).toEqual([]);
    expect(b.mock.state.media.has(loopB)).toBe(true);
    expect(b.mock.state.media.has(orphanB)).toBe(true);
    expect((await mediaRowOf(vB.id))!.loopXiboMediaId).toBe(loopB);
    expect((await mediaRowOf(vB2.id))!.loopXiboMediaId).toBe(orphanB);
    expect(campaignContent(bb.campaign.id)).toEqual([[loopB]]);

    // Le ménage de B, lui, retire sa version longue inutile et garde celle de sa campagne.
    await pauseCampaign(b.ctx.b, bb.campaign.id, opts());
    await runQueues();
    expect(b.mock.state.media.has(orphanB)).toBe(false);
    expect(b.mock.state.media.has(loopB)).toBe(true);
  });
});
