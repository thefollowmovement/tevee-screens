// T168 — tests QA (cas limites) : `mediaNeedingLoop` prend un objet d'options
// (`{ current, beforeUpload }`). Ce qui doit rester vrai (rien ne change dans
// le comportement) :
//   - la vérification AVANT l'envoi (`notSentReason`, `beforeUpload`) ne compte
//     pas une diffusion express annulée, terminée ou en échec, même encore
//     enregistrée dans Xibo ;
//   - le MÉNAGE (`cleanUnusedVideoLoops`, jamais `beforeUpload`) la compte encore
//     tant qu'elle est enregistrée dans Xibo, et ne compte pour l'écran publié
//     que la liste qu'on vient d'envoyer (`current`) ;
//   - un autre client ne fait jamais envoyer ni garder une version longue.
// Contre le Xibo simulé, en comptant les envois de médias (`POST /api/library`),
// avec de faux outils vidéo ; « pendant la fabrication » = option injectable
// `tools` (début de la fabrication). Dates relatives au « maintenant » du banc
// (passe avec TEST_AVANCE_JOURS).
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign, deleteCampaign, updateCampaign } from "@/server/campaigns/service";
import { campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { createSyncCampaignHandler } from "./jobs/campaign";
import { createSyncExpressHandler } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import type { VideoLoopLimits, VideoLoopOptions } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SOURCE_S = 2;
const REPEATS = 5;
const LIMITS: VideoLoopLimits = { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const HOUR = 3_600_000;
const NOT_SENT = "vidéo plus utilisée seule (écran, diffusion express ou campagne) après la fabrication, version longue non envoyée.";
/** Numéro d'événement Xibo d'une diffusion « encore enregistrée dans Xibo » (ligne forgée, aucune tâche). */
const RECORDED_EVENT = 987_654;

let b: Bench;
let data: DataAccess;
let dir: string;
let h: JobHandlers;
let builds = 0;
/** Ce que fait le commerçant (ou une autre tâche) pendant la PREMIÈRE fabrication. */
let during: (() => Promise<void>) | null = null;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t168-qa-"));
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
const campaignRows = async (id: string) => b.handle.db.select().from(campaigns).where(eq(campaigns.id, id));
const loopsInXibo = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));
const uploads = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/library");
const screenContent = (playlistId: number | null) =>
  [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === playlistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]);
const widgetsShowing = (xiboMediaId: number) => [...b.mock.state.widgets.values()].filter((w) => w.mediaIds.includes(xiboMediaId));
const infos = () => b.logs.filter((l) => l.level === "info").map((l) => l.message);
const incoming = () => readdir(path.join(b.deps.config.storageDir, "media", "incoming")).catch(() => []);
const removedLog = (videoId: string, loop: number) => `Média ${videoId}\u00a0: version longue ${loop} retirée de Xibo (plus utilisée).`;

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

async function launchExpress(ctx: AccessContext, mediaId: string, screenIds: string[]) {
  const now = b.deps.now();
  return createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(now.getTime() + HOUR) }, { data, now });
}

/** Ligne de diffusion express posée directement en base (aucune tâche). */
async function insertExpress(
  clientId: string,
  mediaId: string,
  status: "pending" | "active" | "ended" | "cancelled" | "failed",
  xiboEventId: number | null,
) {
  const now = b.deps.now().getTime();
  await b.handle.db
    .insert(expressBroadcasts)
    .values({ clientId, mediaId, status, xiboEventId, startsAt: new Date(now - 2 * HOUR), endsAt: new Date(now - HOUR) });
}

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

/** Écran 1 du client A, vidéo seule publiée AVEC sa version longue (un envoi). */
async function publishedLoneVideo() {
  const screen = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const video = await makeMedia("video", "promo");
  const item = await addScreenItem(b.ctx.a, screen.id, { mediaId: video.id }, data);
  const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
  await runQueues();
  expect((await job(j.id)).status).toBe("succeeded");
  const loop = (await mediaRowOf(video.id)).loopXiboMediaId!;
  expect(loop).toBeGreaterThan(0);
  expect(screenContent(screen.xiboPlaylistId)).toEqual([loop]);
  expect(uploads()).toHaveLength(1);
  return { screen, video, item, loop };
}

/** L'écran passe de la vidéo seule à une image, puis « Publier » : le ménage tourne après l'envoi de la liste. */
async function republishWithImage(screenId: string, itemId: string) {
  const image = await makeMedia("image", "affiche");
  await removeScreenItem(b.ctx.a, itemId, data);
  await addScreenItem(b.ctx.a, screenId, { mediaId: image.id }, data);
  const { job: j } = await requestPublish(b.ctx.a, screenId, data);
  await runQueues();
  expect((await job(j.id)).status).toBe("succeeded");
  return image;
}

async function expectNotSent(videoId: string) {
  expect(builds).toBe(1);
  expect(uploads()).toEqual([]);
  expect(loopsInXibo(videoId)).toEqual([]);
  expect((await mediaRowOf(videoId)).loopXiboMediaId).toBeNull();
  expect(await incoming()).toEqual([]);
  expect(infos().filter((l) => l === `Média ${videoId}\u00a0: ${NOT_SENT}`)).toHaveLength(1);
}

const FINISHED = ["cancelled", "ended", "failed"] as const;

describe("T168 QA — ménage et vérification avant l'envoi : même fonction, règles différentes", () => {
  it.each(FINISHED)(
    "ménage : diffusion « %s » du client ENCORE ENREGISTRÉE dans Xibo avec la vidéo → comptée (règle du ménage inchangée) : version longue gardée",
    async (status) => {
      const { screen, video, item, loop } = await publishedLoneVideo();
      await insertExpress(b.ids.A, video.id, status, RECORDED_EVENT);
      const image = await republishWithImage(screen.id, item.id);
      expect(screenContent(screen.xiboPlaylistId)).toEqual([image.xiboMediaId]);
      expect(loopsInXibo(video.id).map((m) => m.mediaId)).toEqual([loop]);
      expect((await mediaRowOf(video.id)).loopXiboMediaId).toBe(loop);
      expect(infos()).not.toContain(removedLog(video.id, loop));
      expect(uploads()).toHaveLength(1);
    },
  );

  it("ménage, témoin : la même diffusion annulée mais PLUS enregistrée dans Xibo → ne compte plus : version longue retirée", async () => {
    const { screen, video, item, loop } = await publishedLoneVideo();
    await insertExpress(b.ids.A, video.id, "cancelled", null);
    await republishWithImage(screen.id, item.id);
    expect(loopsInXibo(video.id)).toEqual([]);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
    expect(infos()).toContain(removedLog(video.id, loop));
  });

  it("ménage après publication : seule la liste qu'on vient d'envoyer compte pour cet écran (pas son ancienne liste publiée, `current`) → retirée", async () => {
    const { screen, video, item, loop } = await publishedLoneVideo();
    // L'instantané publié de l'écran est encore la vidéo seule au moment du ménage.
    expect(JSON.stringify((await b.handle.db.select().from(screens).where(eq(screens.id, screen.id)))[0]!.publishedItems)).toContain(
      video.id,
    );
    await republishWithImage(screen.id, item.id);
    expect(loopsInXibo(video.id)).toEqual([]);
    expect(infos()).toContain(removedLog(video.id, loop));
  });

  it.each(FINISHED)(
    "avant l'envoi : diffusion « %s » du client encore enregistrée dans Xibo avec la vidéo → NE compte PAS : rien n'est envoyé",
    async (status) => {
      const screen = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const video = await makeMedia("video", "promo");
      const image = await makeMedia("image", "affiche");
      await insertExpress(b.ids.A, video.id, status, RECORDED_EVENT);
      const item = await addScreenItem(b.ctx.a, screen.id, { mediaId: video.id }, data);
      const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
      during = async () => {
        await removeScreenItem(b.ctx.a, item.id, data);
        await addScreenItem(b.ctx.a, screen.id, { mediaId: image.id }, data);
      };
      await runQueues();
      expect((await job(j.id)).status).toBe("succeeded");
      expect(screenContent(screen.xiboPlaylistId)).toEqual([image.xiboMediaId]);
      await expectNotSent(video.id);
    },
  );
});

describe("T168 QA — diffusion express remplacée pendant la fabrication", () => {
  it("remplacée sur TOUS ses écrans par une seule nouvelle diffusion (image) → rien n'est envoyé, l'image passe partout", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const video = await makeMedia("video", "promo");
    const image = await makeMedia("image", "affiche");
    const first = await launchExpress(b.ctx.a, video.id, [s1.id, s3.id]);
    let next: Awaited<ReturnType<typeof launchExpress>> | undefined;
    during = async () => {
      next = await launchExpress(b.ctx.a, image.id, [s1.id, s3.id]);
    };
    await runQueues();
    expect((await job(first.job.id)).status).toBe("succeeded");
    expect((await job(next!.job.id)).status).toBe("succeeded");
    expect((await broadcastOf(first.broadcast.id)).status).toBe("cancelled");
    expect((await broadcastOf(next!.broadcast.id)).status).toBe("active");
    await expectNotSent(video.id);
    expect(widgetsShowing(video.xiboMediaId)).toEqual([]);
    expect(widgetsShowing(image.xiboMediaId).length).toBeGreaterThan(0);
  });

  it("remplacée écran par écran (deux nouvelles diffusions, une par écran) pendant la fabrication → rien n'est envoyé", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const video = await makeMedia("video", "promo");
    const image = await makeMedia("image", "affiche");
    const first = await launchExpress(b.ctx.a, video.id, [s1.id, s3.id]);
    const later: Awaited<ReturnType<typeof launchExpress>>[] = [];
    during = async () => {
      later.push(await launchExpress(b.ctx.a, image.id, [s1.id]));
      expect((await broadcastOf(first.broadcast.id)).status).toBe("active");
      later.push(await launchExpress(b.ctx.a, image.id, [s3.id]));
    };
    await runQueues();
    expect(later).toHaveLength(2);
    expect((await job(first.job.id)).status).toBe("succeeded");
    for (const l of later) expect((await job(l.job.id)).status).toBe("succeeded");
    expect((await broadcastOf(first.broadcast.id)).status).toBe("cancelled");
    await expectNotSent(video.id);
    expect(widgetsShowing(video.xiboMediaId)).toEqual([]);
  });

  it("remplacée sur une partie des écrans → envoyée ; puis remplacée sur le DERNIER écran → retirée de Xibo par le ménage (aucun reste)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const video = await makeMedia("video", "promo");
    const image = await makeMedia("image", "affiche");
    const first = await launchExpress(b.ctx.a, video.id, [s1.id, s3.id]);
    during = async () => {
      await launchExpress(b.ctx.a, image.id, [s1.id]);
    };
    await runQueues();
    expect(uploads()).toHaveLength(1);
    const loop = (await mediaRowOf(video.id)).loopXiboMediaId!;
    expect(loop).toBeGreaterThan(0);
    expect(widgetsShowing(loop).length).toBeGreaterThan(0);
    // Le commerçant remplace aussi l'écran 3 : la première diffusion n'a plus d'écran.
    const last = await launchExpress(b.ctx.a, image.id, [s3.id]);
    await runQueues();
    expect((await job(last.job.id)).status).toBe("succeeded");
    const firstRow = await broadcastOf(first.broadcast.id);
    expect(firstRow.status).toBe("cancelled");
    expect(firstRow.xiboEventId).toBeNull();
    expect(widgetsShowing(loop)).toEqual([]);
    expect(loopsInXibo(video.id)).toEqual([]);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
    expect(infos()).toContain(removedLog(video.id, loop));
    expect(uploads()).toHaveLength(1);
    expect(builds).toBe(1);
  });
});

describe("T168 QA — campagne pendant la fabrication", () => {
  it("design changé pour une AUTRE vidéo seule → la première version longue (limite T119) est retirée, la campagne montre la version longue de la seconde, aucun reste", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v1 = await makeMedia("video", "promo");
    const v2 = await makeMedia("video", "soldes");
    const { campaign, job: j } = await createCampaign(b.ctx.a, campaignForm([v1.id], [s1.id]), { data, now: b.deps.now() });
    during = async () => {
      await updateCampaign(b.ctx.a, campaign.id, campaignForm([v2.id], [s1.id]), { data, now: b.deps.now() });
    };
    await runQueues();
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
    // Première vidéo : plus aucune trace dans Xibo.
    expect(loopsInXibo(v1.id)).toEqual([]);
    expect((await mediaRowOf(v1.id)).loopXiboMediaId).toBeNull();
    expect(widgetsShowing(v1.xiboMediaId)).toEqual([]);
    // Seconde vidéo : fabriquée, envoyée et montrée.
    const loop2 = (await mediaRowOf(v2.id)).loopXiboMediaId;
    expect(loop2).not.toBeNull();
    expect(loopsInXibo(v2.id).map((m) => m.mediaId)).toEqual([loop2]);
    expect(widgetsShowing(loop2!).length).toBeGreaterThan(0);
    expect(builds).toBe(2);
    expect(await incoming()).toEqual([]);
  });

  it("campagne supprimée pendant la fabrication → aucune version longue ne reste dans Xibo une fois la suppression finie", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const { campaign, job: j } = await createCampaign(b.ctx.a, campaignForm([video.id], [s1.id]), { data, now: b.deps.now() });
    during = async () => {
      await deleteCampaign(b.ctx.a, campaign.id, { data, now: b.deps.now() });
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(await campaignRows(campaign.id)).toEqual([]);
    expect(loopsInXibo(video.id)).toEqual([]);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
    expect(widgetsShowing(video.xiboMediaId)).toEqual([]);
    expect(await incoming()).toEqual([]);
  });
});

describe("T168 QA — isolation entre clients", () => {
  it("un AUTRE client ne peut pas lancer de diffusion express avec la vidéo de A : refus, aucune tâche, rien d'envoyé", async () => {
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const video = await makeMedia("video", "promo");
    const jobsBefore = (await b.handle.db.select().from(jobs)).length;
    await expect(launchExpress(b.ctx.b, video.id, [b.ids.screen2])).rejects.toThrow();
    expect((await b.handle.db.select().from(jobs)).length).toBe(jobsBefore);
    await runQueues();
    expect(builds).toBe(0);
    expect(uploads()).toEqual([]);
    expect(await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.mediaId, video.id))).toEqual([]);
  });

  it("diffusion de A annulée pendant la fabrication ; un AUTRE client a une ligne forgée EN COURS vers cette vidéo → ne compte pas : rien n'est envoyé", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const image = await makeMedia("image", "affiche");
    await insertExpress(b.ids.B, video.id, "active", RECORDED_EVENT);
    await launchExpress(b.ctx.a, video.id, [s1.id]);
    during = async () => {
      await launchExpress(b.ctx.a, image.id, [s1.id]);
    };
    await runQueues();
    await expectNotSent(video.id);
  });

  it("ménage de A : une ligne forgée d'un AUTRE client (annulée, encore enregistrée dans Xibo) vers la vidéo de A ne garde pas sa version longue", async () => {
    const { screen, video, item, loop } = await publishedLoneVideo();
    await insertExpress(b.ids.B, video.id, "cancelled", RECORDED_EVENT);
    await insertExpress(b.ids.B, video.id, "active", RECORDED_EVENT + 1);
    await republishWithImage(screen.id, item.id);
    expect(loopsInXibo(video.id)).toEqual([]);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
    expect(infos()).toContain(removedLog(video.id, loop));
  });

  it("ménage de B (sa propre publication) ne retire JAMAIS la version longue de A, même plus utile par B", async () => {
    const { video, loop } = await publishedLoneVideo();
    // Écran 3 (en ligne dans le Xibo simulé ; l'écran 2 est hors ligne) attribué à B.
    const s2 = await prepare(b.ids.screen3, b.ids.B, "Comptoir");
    const theirs = await makeMedia("image", "affiche", b.ids.B);
    await addScreenItem(b.ctx.b, s2.id, { mediaId: theirs.id }, data);
    const { job: j } = await requestPublish(b.ctx.b, s2.id, data);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(loopsInXibo(video.id).map((m) => m.mediaId)).toEqual([loop]);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBe(loop);
    expect(b.mock.requests().filter((r) => r.method === "DELETE" && r.path === `/api/library/${loop}`)).toEqual([]);
  });
});
