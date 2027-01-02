// T218 QA (cas limites de la marque « fabrication faite », voir
// version-longue-inutile.t218.test.ts dont les outils de banc sont repris) :
// la marque ne vaut que pour SON média (campagne dont la vidéo change pendant
// la fabrication) et que pour SA tâche (un autre client ne la partage pas).
// Dates relatives au « maintenant » du banc : passe avec TEST_AVANCE_JOURS.
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign, updateCampaign } from "@/server/campaigns/service";
import { campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { assignScreen } from "@/server/screens/assignment";
import { createSyncCampaignHandler } from "./jobs/campaign";
import { createSyncExpressHandler } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { CAMPAIGN_VIDEO_KEY, EXPRESS_VIDEO_KEY } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import type { VideoLoopLimits, VideoLoopOptions } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SOURCE_S = 2;
const REPEATS = 5;
/** Limites réduites : vidéo de 2 s → 5 répétitions (10 s). */
const LIMITS: VideoLoopLimits = { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const HOUR = 3_600_000;
const NOT_SENT = "version longue non envoyée";

let b: Bench;
let data: DataAccess;
let dir: string;
let h: JobHandlers;
/** Fabrications commencées (appels des outils vidéo). */
let builds = 0;
/** Ce que fait le commerçant pendant la PREMIÈRE fabrication. */
let during: (() => Promise<void>) | null = null;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t218-"));
  builds = 0;
  during = null;
  const tools = await fakeTools(SOURCE_S * REPEATS);
  const options: VideoLoopOptions = {
    limits: LIMITS,
    tools: async () => {
      builds++;
      const action = during;
      during = null;
      await action?.();
      return tools;
    },
  };
  h = {
    ...JOB_HANDLERS,
    publish: createPublishHandler(options),
    sync_express: createSyncExpressHandler(options),
    sync_campaign: createSyncCampaignHandler(options),
  };
});
afterEach(async () => {
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

/**
 * Faux ffmpeg (écrit sa sortie, datée de l'horloge du test, T38, et note chaque
 * lancement dans `ffmpeg-runs`) ; faux ffprobe : vidéo de `seconds` s.
 */
async function fakeTools(seconds: number): Promise<MediaTools> {
  const script = async (name: string, body: string) => {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(file, 0o755);
    return file;
  };
  const ffmpeg = await script(
    "ffmpeg",
    `echo run >> '${path.join(dir, "ffmpeg-runs")}'
for out; do :; done
printf video > "$out"
touch -d '@${Math.floor(Date.now() / 1000)}' "$out"`,
  );
  const ffprobe = await script(
    "ffprobe",
    `echo '{"streams":[{"codec_type":"video","codec_name":"h264","width":64,"height":48}],"format":{"duration":"${seconds}"}}'`,
  );
  return { ffmpeg, ffprobe, canEncodeH264: true };
}

/** Lancements du faux ffmpeg depuis le début du test. */
const ffmpegRuns = async () =>
  (await readFile(path.join(dir, "ffmpeg-runs"), "utf8").catch(() => "")).split("\n").filter((l) => l === "run").length;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0]!;
const loopsInXibo = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));
/** Envois de médias à Xibo (`uploadMedia`). */
const uploads = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/library");
const widgetsShowing = (xiboMediaId: number) => [...b.mock.state.widgets.values()].filter((w) => w.mediaIds.includes(xiboMediaId));
const infos = () => b.logs.filter((l) => l.level === "info").map((l) => l.message);
const notSentLogs = (mediaId: string) => infos().filter((l) => l.includes(mediaId) && l.includes(NOT_SENT));
const incoming = () => readdir(path.join(b.deps.config.storageDir, "media", "incoming")).catch(() => []);

/** Fait tourner les deux files comme la boucle du worker (générale puis vidéo), jusqu'à ce qu'elles soient vides. */
async function runQueues(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) {
    const general = await runNextJob(b.deps, h, { queue: "general" });
    const video = await runNextJob(b.deps, h, { queue: "video" });
    if (!general && !video) return;
  }
  throw new Error("Les files de tâches ne se vident pas.");
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runQueues();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

/** Média du client, déjà envoyé à Xibo (fichier d'origine sur le disque). */
async function makeMedia(type: "video" | "image", name: string, clientId = b.ids.A) {
  const [row] = await b.handle.db
    .insert(media)
    .values({
      clientId,
      name,
      type,
      sizeBytes: 12_000,
      mimeType: type === "video" ? "video/mp4" : "image/png",
      durationMs: type === "video" ? SOURCE_S * 1000 : null,
    })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, type === "video" ? MAGIC.mp4() : MAGIC.png());
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(row!.id),
    mediaType: type,
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 12_000,
    duration: SOURCE_S,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: row!.mimeType,
    bytes: new Uint8Array([1]),
    released: 1,
  });
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { ...row!, xiboMediaId };
}

/** Diffusion express d'une heure (date relative). */
async function launchExpress(ctx: AccessContext, mediaId: string, screenIds: string[]) {
  const now = b.deps.now();
  return createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(now.getTime() + HOUR) }, { data, now });
}

/** Formulaire de campagne quotidienne, toute la journée, sur 30 jours à partir d'aujourd'hui (heure de Paris). */
function campaignForm(mediaIds: string[], screenIds: string[]) {
  const today = parisDayOf(b.deps.now());
  return {
    name: "Promo",
    frequency: "daily" as const,
    allDay: true,
    startTime: null,
    endTime: null,
    startDate: today,
    endDate: addDays(today, 30),
    mode: "replace" as const,
    mediaIds,
    screenIds,
  };
}


describe("T218 QA — la marque « fabrication faite » ne vaut que pour SON média", () => {
  it("campagne : vidéo 1 remplacée par la vidéo 2 pendant la fabrication (vidéo 1 non envoyée) → la vidéo 2 est fabriquée, envoyée et diffusée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const first = await makeMedia("video", "promo-1");
    const second = await makeMedia("video", "promo-2");
    const { campaign, job: j } = await createCampaign(b.ctx.a, campaignForm([first.id], [s1.id]), { data, now: b.deps.now() });
    during = async () => {
      const updated = await updateCampaign(b.ctx.a, campaign.id, campaignForm([second.id], [s1.id]), { data, now: b.deps.now() });
      expect(updated.job.id).toBe(j.id);
      // Simulé en base (comme le test T218) : le contenu enregistré ne compte plus la vidéo 1 → non envoyée.
      await b.handle.db.update(campaigns).set({ xiboContentKey: null }).where(eq(campaigns.id, campaign.id));
    };
    await runQueues();
    expect(notSentLogs(first.id)).toHaveLength(1);
    // La marque « fabrication faite » de la vidéo 1 n'empêche pas la fabrication de la vidéo 2.
    expect(builds).toBe(2);
    expect(await ffmpegRuns()).toBe(2);
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
    expect((await job(j.id)).payload[CAMPAIGN_VIDEO_KEY]).toMatchObject({ step: "done", mediaId: second.id });
    expect(uploads()).toHaveLength(1);
    expect(loopsInXibo(first.id)).toEqual([]);
    const loops = loopsInXibo(second.id);
    expect(loops).toHaveLength(1);
    expect((await mediaRowOf(second.id)).loopXiboMediaId).toBe(loops[0]!.mediaId);
    expect(widgetsShowing(loops[0]!.mediaId).length).toBeGreaterThan(0);
    expect(widgetsShowing(first.xiboMediaId)).toEqual([]);
    expect(await incoming()).toEqual([]);
  });
});

describe("T218 QA — isolation : la marque d'un autre client ne compte pas", () => {
  it("client B : fabrication faite mais non envoyée ; client A lance ensuite sa propre vidéo → A est fabriquée et envoyée, B n'a aucune version longue", async () => {
    const sA = await prepare(b.ids.screen1, b.ids.A, "Vitrine A");
    const sB = await prepare(b.ids.screen2, b.ids.B, "Vitrine B");
    const videoB = await makeMedia("video", "promo", b.ids.B);
    const videoA = await makeMedia("video", "promo", b.ids.A);
    const bb = await launchExpress(b.ctx.b, videoB.id, [sB.id]);
    during = async () => {
      await b.handle.db.update(expressBroadcasts).set({ status: "cancelled" }).where(eq(expressBroadcasts.id, bb.broadcast.id));
    };
    await runQueues();
    expect(builds).toBe(1);
    expect(notSentLogs(videoB.id)).toHaveLength(1);
    expect((await job(bb.job.id)).payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "done", mediaId: videoB.id });
    await b.handle.db.update(expressBroadcasts).set({ status: "active" }).where(eq(expressBroadcasts.id, bb.broadcast.id));

    const aa = await launchExpress(b.ctx.a, videoA.id, [sA.id]);
    await runQueues();
    expect(builds).toBe(2);
    expect(await ffmpegRuns()).toBe(2);
    expect(await job(aa.job.id)).toMatchObject({ status: "succeeded", error: null });
    expect(uploads()).toHaveLength(1);
    const loopsA = loopsInXibo(videoA.id);
    expect(loopsA).toHaveLength(1);
    expect(widgetsShowing(loopsA[0]!.mediaId).length).toBeGreaterThan(0);
    // B : aucune version longue ; sa tâche garde SA marque, celle de A est à A.
    expect(loopsInXibo(videoB.id)).toEqual([]);
    expect((await mediaRowOf(videoB.id)).loopXiboMediaId).toBeNull();
    expect((await job(bb.job.id)).payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "done", mediaId: videoB.id });
    expect((await job(aa.job.id)).payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "done", mediaId: videoA.id });
    expect(await incoming()).toEqual([]);
  });
});
