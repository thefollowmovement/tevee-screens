// T218 (reprises T168) : FIGE une limite connue de la version longue (T19b1,
// T19b2, T119) pour la diffusion express ET la campagne. La marque « fabrication
// faite » (`step: "done"`, video-loop-pass.ts `chooseLoop`) suffit à ne plus
// refabriquer pour ce média, même quand une nouvelle demande arrive ensuite :
// vidéo retirée pendant la fabrication (vérification T119 : version longue NON
// envoyée) puis remise peu après → l'original est diffusé, sans nouvelle
// fabrication (lancements de ffmpeg comptés). Écrit dans docs/decisions.md
// (entrée T119, puce « 2027-01-02 — T218 »). Si ce test rougit parce qu'une
// nouvelle fabrication a lieu, c'est un changement de comportement : mettre à
// jour la décision.
// Comme t168 : faux outils vidéo injectés (option `tools`, appelée au début de
// la fabrication), Xibo simulé. Le « retrait » pendant la fabrication est
// simulé en base (aucun chemin du commerçant ne rend ensuite la même diffusion
// ou le même contenu enregistré). La « remise » : en express, elle est aussi
// simulée en base (statut remis à « active », compteur de demandes augmenté
// comme le fait `markActiveExpressJob`) ; en campagne, c'est un vrai
// `updateCampaign` avec le contenu enregistré remis en base.
// Dates relatives au « maintenant » du banc : passe avec TEST_AVANCE_JOURS.
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, EXPRESS_SYNC_REQUESTS_KEY, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign, updateCampaign } from "@/server/campaigns/service";
import { campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { assignScreen } from "@/server/screens/assignment";
import { contentKey, createSyncCampaignHandler } from "./jobs/campaign";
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
const broadcastOf = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const campaignOf = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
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

/** Même boucle, arrêtée juste après le passage de file vidéo qui a fabriqué (la tâche attend la file générale). */
async function runUntilBuilt(maxRuns = 20) {
  for (let i = 0; i < maxRuns; i++) {
    await runNextJob(b.deps, h, { queue: "general" });
    if (builds > 0) return;
    await runNextJob(b.deps, h, { queue: "video" });
    if (builds > 0) return;
  }
  throw new Error("Aucune fabrication de version longue.");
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

describe("T218 — diffusion express : la marque « fabrication faite » suffit à ne plus refabriquer", () => {
  it("vidéo retirée pendant la fabrication (non envoyée) puis remise peu après, avec une nouvelle demande → l'original reste, aucune nouvelle fabrication", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const { broadcast, job: j } = await launchExpress(b.ctx.a, video.id, [s1.id]);
    during = async () => {
      // Simulé en base : la diffusion n'est plus à l'antenne au moment de la vérification T119.
      await b.handle.db.update(expressBroadcasts).set({ status: "cancelled" }).where(eq(expressBroadcasts.id, broadcast.id));
    };
    await runUntilBuilt();
    expect(builds).toBe(1);
    expect(await ffmpegRuns()).toBe(1);
    // Vérification T119 : rien n'est envoyé ; la tâche revient avec la marque « fabrication faite ».
    expect(uploads()).toEqual([]);
    expect(notSentLogs(video.id)).toHaveLength(1);
    const before = await job(j.id);
    expect(before.payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "done", mediaId: video.id });
    const requestsBefore = before.payload[EXPRESS_SYNC_REQUESTS_KEY];

    // « Remise » peu après, simulée en base : statut remis à « active » et compteur de demandes
    // augmenté comme le fait `markActiveExpressJob` (la file générale refait tout son passage,
    // `chooseLoop` compris).
    await b.handle.db.update(expressBroadcasts).set({ status: "active" }).where(eq(expressBroadcasts.id, broadcast.id));
    await b.handle.db
      .update(jobs)
      .set({ payload: sql`${jobs.payload} || jsonb_build_object(${EXPRESS_SYNC_REQUESTS_KEY}::text, 1 + (${jobs.payload} ->> ${EXPRESS_SYNC_REQUESTS_KEY}::text)::numeric)` })
      .where(eq(jobs.id, j.id));
    expect((await job(j.id)).payload[EXPRESS_SYNC_REQUESTS_KEY]).not.toEqual(requestsBefore);
    await runQueues();

    // LIMITE figée (docs/decisions.md, T119, puce T218) : la marque suffit, pas de nouvelle fabrication.
    expect(builds).toBe(1);
    expect(await ffmpegRuns()).toBe(1);
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
    expect((await job(j.id)).payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "done", mediaId: video.id });
    expect((await broadcastOf(broadcast.id)).status).toBe("active");
    // L'original est diffusé ; aucune version longue dans Xibo.
    expect(uploads()).toEqual([]);
    expect(loopsInXibo(video.id)).toEqual([]);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
    expect(widgetsShowing(video.xiboMediaId).length).toBeGreaterThan(0);
    expect(await incoming()).toEqual([]);
  });
});

describe("T218 — campagne : la marque « fabrication faite » suffit à ne plus refabriquer", () => {
  it("vidéo retirée pendant la fabrication (non envoyée) puis remise peu après (« Enregistrer ») → l'original reste, aucune nouvelle fabrication", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const image = await makeMedia("image", "affiche");
    const { campaign, job: j } = await createCampaign(b.ctx.a, campaignForm([video.id], [s1.id]), { data, now: b.deps.now() });
    const recorded = contentKey([video.xiboMediaId]);
    during = async () => {
      // Vraie modification : la vidéo est retirée de la campagne (remplacée par une image)…
      expect((await campaignOf(campaign.id)).xiboContentKey).toBe(recorded);
      const updated = await updateCampaign(b.ctx.a, campaign.id, campaignForm([image.id], [s1.id]), { data, now: b.deps.now() });
      expect(updated.job.id).toBe(j.id);
      // … et, simulé en base, le contenu enregistré ne la compte plus (sinon elle serait envoyée : limite T168).
      await b.handle.db.update(campaigns).set({ xiboContentKey: null }).where(eq(campaigns.id, campaign.id));
    };
    await runUntilBuilt();
    expect(builds).toBe(1);
    expect(await ffmpegRuns()).toBe(1);
    // Vérification T119 : rien n'est envoyé ; la tâche revient avec la marque « fabrication faite ».
    expect(uploads()).toEqual([]);
    expect(notSentLogs(video.id)).toHaveLength(1);
    expect((await job(j.id)).payload[CAMPAIGN_VIDEO_KEY]).toMatchObject({ step: "done", mediaId: video.id });

    // « Remise » peu après, avant le passage de la file générale : contenu enregistré rendu tel quel,
    // et vraie nouvelle demande du commerçant (la vidéo redevient le seul design).
    await b.handle.db.update(campaigns).set({ xiboContentKey: recorded }).where(eq(campaigns.id, campaign.id));
    const again = await updateCampaign(b.ctx.a, campaign.id, campaignForm([video.id], [s1.id]), { data, now: b.deps.now() });
    expect(again.job.id).toBe(j.id);
    await runQueues();

    // LIMITE figée (docs/decisions.md, T119, puce T218) : la marque suffit, pas de nouvelle fabrication.
    expect(builds).toBe(1);
    expect(await ffmpegRuns()).toBe(1);
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
    expect((await job(j.id)).payload[CAMPAIGN_VIDEO_KEY]).toMatchObject({ step: "done", mediaId: video.id });
    // L'original est diffusé ; aucune version longue dans Xibo.
    expect((await campaignOf(campaign.id)).xiboContentKey).toBe(recorded);
    expect(uploads()).toEqual([]);
    expect(loopsInXibo(video.id)).toEqual([]);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
    expect(widgetsShowing(video.xiboMediaId).length).toBeGreaterThan(0);
    expect(widgetsShowing(image.xiboMediaId)).toEqual([]);
    expect(await incoming()).toEqual([]);
  });
});
