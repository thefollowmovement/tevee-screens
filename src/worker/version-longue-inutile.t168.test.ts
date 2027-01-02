// T168 (reprises T119) : la version longue (T19a) fabriquée dans la file vidéo
// n'est envoyée à Xibo que si elle SERT ENCORE (`mediaNeedingLoop`, option
// `beforeUpload`). Deux cas de plus, contre le Xibo simulé, en comptant les
// envois de médias (`POST /api/library`) : diffusion express remplacée sur une
// PARTIE seulement de ses écrans, et campagne dont le design change pendant la
// fabrication. Faux outils vidéo (pas besoin de ffmpeg) ; le « pendant la
// fabrication » passe par l'option injectable `tools`, appelée au début de la
// fabrication (après la vérification de la liste par la tâche).
// Dates relatives au « maintenant » du banc : passe avec TEST_AVANCE_JOURS.
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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
import { contentKey, createSyncCampaignHandler } from "./jobs/campaign";
import { createSyncExpressHandler } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import type { VideoLoopLimits, VideoLoopOptions } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SOURCE_S = 2;
const REPEATS = 5;
/** Limites réduites : vidéo de 2 s → 5 répétitions (10 s). */
const LIMITS: VideoLoopLimits = { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const HOUR = 3_600_000;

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
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t168-"));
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

/** Faux ffmpeg (écrit sa sortie, datée de l'horloge du test, T38) ; faux ffprobe : vidéo de `seconds` s. */
async function fakeTools(seconds: number): Promise<MediaTools> {
  const script = async (name: string, body: string) => {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(file, 0o755);
    return file;
  };
  const ffmpeg = await script(
    "ffmpeg",
    `for out; do :; done
printf video > "$out"
touch -d '@${Math.floor(Date.now() / 1000)}' "$out"`,
  );
  const ffprobe = await script(
    "ffprobe",
    `echo '{"streams":[{"codec_type":"video","codec_name":"h264","width":64,"height":48}],"format":{"duration":"${seconds}"}}'`,
  );
  return { ffmpeg, ffprobe, canEncodeH264: true };
}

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

describe("T168 — diffusion express remplacée sur une PARTIE de ses écrans pendant la fabrication", () => {
  it("elle reste en cours sur l'autre écran et y montre la vidéo → la version longue EST envoyée, la diffusion bascule dessus", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const video = await makeMedia("video", "promo");
    const image = await makeMedia("image", "affiche");
    const first = await launchExpress(b.ctx.a, video.id, [s1.id, s3.id]);
    let next: Awaited<ReturnType<typeof launchExpress>> | undefined;
    during = async () => {
      // Une nouvelle diffusion (image) reprend l'écran 1 seulement : la première garde l'écran 3.
      next = await launchExpress(b.ctx.a, image.id, [s1.id]);
      expect((await broadcastOf(first.broadcast.id)).status).toBe("active");
    };
    await runQueues();
    expect(builds).toBe(1);
    expect((await job(first.job.id)).status).toBe("succeeded");
    expect((await job(next!.job.id)).status).toBe("succeeded");
    // Toujours en cours : elle compte pour la vérification avant l'envoi.
    expect((await broadcastOf(first.broadcast.id)).status).toBe("active");
    expect((await broadcastOf(next!.broadcast.id)).status).toBe("active");
    expect(uploads()).toHaveLength(1);
    const loops = loopsInXibo(video.id);
    expect(loops).toHaveLength(1);
    const loop = loops[0]!.mediaId;
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBe(loop);
    expect(infos().some((l) => l.includes(video.id) && l.includes("version longue non envoyée"))).toBe(false);
    // Gardée par le ménage, et montrée par la diffusion qui reste (écran 3).
    expect(widgetsShowing(loop).length).toBeGreaterThan(0);
    expect(widgetsShowing(image.xiboMediaId).length).toBeGreaterThan(0);
    expect(await incoming()).toEqual([]);
  });
});

describe("T168 — campagne dont le design change pendant la fabrication", () => {
  it("vidéo seule remplacée par une image : la campagne passe à l'image ; version longue envoyée puis retirée par le ménage (limite T119 : contenu encore enregistré dans Xibo)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const image = await makeMedia("image", "affiche");
    const { campaign, job: j } = await createCampaign(b.ctx.a, campaignForm([video.id], [s1.id]), { data, now: b.deps.now() });
    during = async () => {
      // La campagne est déjà à l'écran avec l'original : son contenu enregistré dans Xibo est la vidéo seule.
      expect((await campaignOf(campaign.id)).xiboContentKey).toBe(contentKey([video.xiboMediaId]));
      const updated = await updateCampaign(b.ctx.a, campaign.id, campaignForm([image.id], [s1.id]), { data, now: b.deps.now() });
      expect(updated.job.id).toBe(j.id);
    };
    await runQueues();
    expect(builds).toBe(1);
    // La campagne suit son chemin habituel : elle passe à l'image, tâche réussie.
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
    expect((await campaignOf(campaign.id)).xiboContentKey).toBe(contentKey([image.xiboMediaId]));
    expect(widgetsShowing(image.xiboMediaId).length).toBeGreaterThan(0);
    expect(widgetsShowing(video.xiboMediaId)).toEqual([]);
    // LIMITE (docs/decisions.md, T119) : pendant la fabrication, le contenu ENREGISTRÉ dans Xibo
    // est encore la vidéo seule (règle du ménage) → la vérification la compte : la version longue
    // EST envoyée (ce n'est pas « rien n'est envoyé »), jamais montrée par la campagne…
    expect(uploads()).toHaveLength(1);
    expect(infos().some((l) => l.includes(video.id) && l.includes("version longue non envoyée"))).toBe(false);
    const sent = infos().find((l) => l.startsWith(`Média ${video.id}\u00a0: version longue envoyée`));
    const loop = Number(/média Xibo n° (\d+)/.exec(sent ?? "")?.[1]);
    expect(Number.isInteger(loop) && loop > 0).toBe(true);
    expect(widgetsShowing(loop)).toEqual([]);
    // T218 : l'attente ci-dessus passe aussi si la version longue n'est jamais envoyée (elle est
    // déjà retirée au moment du contrôle) : le journal des requêtes du Xibo simulé montre l'envoi
    // (`POST /api/library`) PUIS le retrait de CE média (`DELETE /api/library/{loop}`).
    const requests = b.mock.requests();
    // Le premier `POST /api/library` est bien celui de la version longue : `uploads()` en compte exactement un plus haut.
    const sentAt = requests.findIndex((r) => r.method === "POST" && r.path === "/api/library");
    const removedAt = requests.findIndex((r) => r.method === "DELETE" && r.path === `/api/library/${loop}`);
    expect(sentAt).toBeGreaterThanOrEqual(0);
    expect(removedAt).toBeGreaterThan(sentAt);
    // … puis retirée par le ménage dès que la campagne a changé de contenu.
    expect(infos()).toContain(`Média ${video.id}\u00a0: version longue ${loop} retirée de Xibo (plus utilisée).`);
    expect(loopsInXibo(video.id)).toEqual([]);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
    expect(await incoming()).toEqual([]);
  });
});
