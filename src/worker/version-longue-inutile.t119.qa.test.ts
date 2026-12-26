// T119 — tests QA (cas limites) : la version longue fabriquée dans la file
// vidéo n'est envoyée à Xibo que si elle sert encore. Le pire défaut ici :
// une version longue UTILE pas envoyée (l'écran montrerait l'original en
// silence). Contre le Xibo simulé, avec de faux outils vidéo (pas de ffmpeg) ;
// « pendant la fabrication » = option injectable `tools` (début de la fabrication).
// Dates relatives au « maintenant » du banc (passe avec TEST_AVANCE_JOURS).
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, isoWeekday, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign, pauseCampaign } from "@/server/campaigns/service";
import { campaignMedia, campaigns, clients, expressBroadcasts, jobs, media, screenItems, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, removeScreenItem, requestPublish } from "@/server/publish";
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
const LIMITS: VideoLoopLimits = { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const HOUR = 3_600_000;
const NOT_SENT = "vidéo plus utilisée seule (écran, diffusion express ou campagne) après la fabrication, version longue non envoyée.";
const GONE = "vidéo supprimée ou client désactivé pendant la fabrication, version longue non envoyée.";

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
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t119-qa-"));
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
  xiboEventId: number | null = null,
) {
  const now = b.deps.now().getTime();
  await b.handle.db
    .insert(expressBroadcasts)
    .values({ clientId, mediaId, status, xiboEventId, startsAt: new Date(now + 2 * HOUR), endsAt: new Date(now + 3 * HOUR) });
}

/** Ligne de campagne posée directement en base (aucune tâche), avec sa liste demandée. */
async function insertCampaign(
  clientId: string,
  mediaIds: string[],
  opts: { status?: "active" | "paused"; startDate?: string; xiboContentKey?: string | null } = {},
) {
  const startDate = opts.startDate ?? parisDayOf(b.deps.now());
  const [row] = await b.handle.db
    .insert(campaigns)
    .values({
      clientId,
      name: "Promo",
      frequency: "daily",
      allDay: true,
      startDate,
      endDate: addDays(startDate, 3),
      mode: "replace",
      status: opts.status ?? "active",
      xiboContentKey: opts.xiboContentKey ?? null,
    })
    .returning();
  if (mediaIds.length > 0) {
    await b.handle.db.insert(campaignMedia).values(mediaIds.map((mediaId, position) => ({ campaignId: row!.id, mediaId, position })));
  }
  return row!;
}

/** Dernier dimanche de mars de l'année suivante (heure de Paris : passage à l'heure d'été). */
function nextSpringForward(): string {
  const year = Number(parisDayOf(b.deps.now()).slice(0, 4)) + 1;
  let day = `${year}-03-31`;
  while (isoWeekday(day) !== 7) day = addDays(day, -1);
  return day;
}

/** Écran 1 du client A avec la vidéo seule dans sa liste demandée. */
async function loneVideoScreen() {
  const screen = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const video = await makeMedia("video", "promo");
  const item = await addScreenItem(b.ctx.a, screen.id, { mediaId: video.id }, data);
  return { screen, video, item };
}

/** Pendant la fabrication : la vidéo de l'écran 1 est remplacée par une image. */
function replaceWithImage(screenId: string, itemId: string, imageId: string) {
  return async () => {
    await removeScreenItem(b.ctx.a, itemId, data);
    await addScreenItem(b.ctx.a, screenId, { mediaId: imageId }, data);
  };
}

async function expectSent(videoId: string) {
  expect(uploads()).toHaveLength(1);
  const loops = loopsInXibo(videoId);
  expect(loops).toHaveLength(1);
  expect((await mediaRowOf(videoId)).loopXiboMediaId).toBe(loops[0]!.mediaId);
  expect(infos().some((l) => l.includes(videoId) && l.includes("version longue non envoyée"))).toBe(false);
  return loops[0]!.mediaId;
}

async function expectNotSent(videoId: string, message = NOT_SENT) {
  expect(builds).toBe(1);
  expect(loopsInXibo(videoId)).toEqual([]);
  expect((await mediaRowOf(videoId)).loopXiboMediaId).toBeNull();
  expect(await incoming()).toEqual([]);
  expect(infos().filter((l) => l === `Média ${videoId}\u00a0: ${message}`)).toHaveLength(1);
}

describe("T119 QA — publication : la version longue UTILE est toujours envoyée", () => {
  it("vidéo seule sur deux écrans, les deux publiés ; l'un passe à une image pendant la fabrication → une seule fabrication, un seul envoi, l'autre écran a la version longue", async () => {
    const { screen, video, item } = await loneVideoScreen();
    const other = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    await addScreenItem(b.ctx.a, other.id, { mediaId: video.id }, data);
    const image = await makeMedia("image", "affiche");
    const p1 = await requestPublish(b.ctx.a, screen.id, data);
    const p3 = await requestPublish(b.ctx.a, other.id, data);
    during = replaceWithImage(screen.id, item.id, image.id);
    await runQueues();
    expect((await job(p1.job.id)).status).toBe("succeeded");
    expect((await job(p3.job.id)).status).toBe("succeeded");
    expect(builds).toBe(1);
    const loop = await expectSent(video.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([image.xiboMediaId]);
    expect(screenContent(other.xiboPlaylistId)).toEqual([loop]);
  });

  it("vidéo seule sur deux écrans, seul l'écran 1 publié ; l'AUTRE écran change pendant la fabrication → l'écran 1 a toujours besoin d'elle : envoyée et publiée", async () => {
    const { screen, video } = await loneVideoScreen();
    const other = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const otherItem = await addScreenItem(b.ctx.a, other.id, { mediaId: video.id }, data);
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = replaceWithImage(other.id, otherItem.id, image.id);
    await runQueues();
    expect(await job(j.id)).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(builds).toBe(1);
    const loop = await expectSent(video.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([loop]);
  });

  it("vidéo retirée puis remise seule sur l'écran pendant la fabrication (nouvelle ligne) → envoyée et publiée", async () => {
    const { screen, video, item } = await loneVideoScreen();
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await removeScreenItem(b.ctx.a, item.id, data);
      await addScreenItem(b.ctx.a, screen.id, { mediaId: video.id }, data);
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    const loop = await expectSent(video.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([loop]);
  });

  it("vidéo remplacée par une AUTRE vidéo seule pendant la fabrication → la première n'est pas envoyée, la seconde est fabriquée, envoyée et publiée", async () => {
    const { screen, video, item } = await loneVideoScreen();
    const second = await makeMedia("video", "promo-2");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await removeScreenItem(b.ctx.a, item.id, data);
      await addScreenItem(b.ctx.a, screen.id, { mediaId: second.id }, data);
    };
    await runQueues();
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
    expect(builds).toBe(2);
    expect(loopsInXibo(video.id)).toEqual([]);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
    expect(infos().filter((l) => l === `Média ${video.id}\u00a0: ${NOT_SENT}`)).toHaveLength(1);
    const loop = await expectSent(second.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([loop]);
  });

  it("vidéo passée à une durée choisie sur le même écran pendant la fabrication → pas de version longue : rien n'est envoyé, l'original est publié", async () => {
    const { screen, video, item } = await loneVideoScreen();
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await b.handle.db.update(screenItems).set({ durationSeconds: 20 }).where(eq(screenItems.id, item.id));
    };
    await runQueues();
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
    await expectNotSent(video.id);
    expect(uploads()).toEqual([]);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([video.xiboMediaId]);
  });

  it("vidéo retirée de l'écran, mais seule dans une campagne EN PAUSE du client → comptée (règle du ménage) : envoyée", async () => {
    const { screen, video, item } = await loneVideoScreen();
    await insertCampaign(b.ids.A, [video.id], { status: "paused" });
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = replaceWithImage(screen.id, item.id, image.id);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectSent(video.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([image.xiboMediaId]);
  });

  it("vidéo retirée de l'écran, mais seule dans une campagne PROGRAMMÉE au changement d'heure de mars → envoyée", async () => {
    const { screen, video, item } = await loneVideoScreen();
    await insertCampaign(b.ids.A, [video.id], { startDate: nextSpringForward() });
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = replaceWithImage(screen.id, item.id, image.id);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectSent(video.id);
  });

  it("vidéo retirée de l'écran, campagne seulement ENREGISTRÉE dans Xibo avec elle seule (liste demandée vide) → envoyée", async () => {
    const { screen, video, item } = await loneVideoScreen();
    await insertCampaign(b.ids.A, [], { xiboContentKey: contentKey([video.xiboMediaId]) });
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = replaceWithImage(screen.id, item.id, image.id);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectSent(video.id);
  });

  it("vidéo retirée de l'écran, campagne qui l'a AVEC une image (pas seule) → ne compte pas : rien n'est envoyé", async () => {
    const { screen, video, item } = await loneVideoScreen();
    const image = await makeMedia("image", "affiche");
    await insertCampaign(b.ids.A, [video.id, image.id]);
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = replaceWithImage(screen.id, item.id, image.id);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectNotSent(video.id);
    expect(uploads()).toEqual([]);
  });

  it("vidéo retirée de l'écran, diffusion express du client EN ATTENTE (programmée plus tard) avec elle → envoyée", async () => {
    const { screen, video, item } = await loneVideoScreen();
    await insertExpress(b.ids.A, video.id, "pending");
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = replaceWithImage(screen.id, item.id, image.id);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectSent(video.id);
  });

  it.each(["ended", "cancelled", "failed"] as const)(
    "vidéo retirée de l'écran, diffusion express « %s » encore enregistrée dans Xibo → ne compte pas avant l'envoi : rien n'est envoyé",
    async (status) => {
      const { screen, video, item } = await loneVideoScreen();
      await insertExpress(b.ids.A, video.id, status, 987_654);
      const image = await makeMedia("image", "affiche");
      const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
      during = replaceWithImage(screen.id, item.id, image.id);
      await runQueues();
      expect((await job(j.id)).status).toBe("succeeded");
      await expectNotSent(video.id);
      expect(uploads()).toEqual([]);
    },
  );
});

describe("T119 QA — publication : vidéo supprimée, client désactivé, écran réattribué, base en panne", () => {
  it("client désactivé pendant la fabrication → rien n'est envoyé, message d'avant inchangé (pas le message T119)", async () => {
    const { screen, video } = await loneVideoScreen();
    await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await b.handle.db.update(clients).set({ active: false }).where(eq(clients.id, b.ids.A));
    };
    await runQueues();
    expect(uploads()).toEqual([]);
    await expectNotSent(video.id, GONE);
    expect(infos().some((l) => l.includes(NOT_SENT))).toBe(false);
  });

  it("vidéo mise en suppression pendant la fabrication → rien n'est envoyé, message d'avant inchangé", async () => {
    const { screen, video } = await loneVideoScreen();
    await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await b.handle.db.update(media).set({ deletingAt: b.deps.now() }).where(eq(media.id, video.id));
    };
    await runQueues();
    expect(uploads()).toEqual([]);
    await expectNotSent(video.id, GONE);
  });

  it("écran réattribué à un autre client pendant la fabrication (vidéo utile nulle part ailleurs) → tâche arrêtée DÈS le passage de la file vidéo, rien d'écrit dans Xibo", async () => {
    const { screen, video } = await loneVideoScreen();
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, screen.id));
    };
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    const before = b.mock.requests().length;
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    const done = await job(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/n'est plus attribué/);
    expect(b.mock.requests().slice(before).filter((r) => r.method !== "GET")).toEqual([]);
    expect(loopsInXibo(video.id)).toEqual([]);
    expect(await incoming()).toEqual([]);
  });

  it("écran réattribué pendant la fabrication alors que la vidéo est encore seule sur un autre écran du client → la garde arrête la tâche, rien n'est envoyé par elle", async () => {
    const { screen, video } = await loneVideoScreen();
    await prepare(b.ids.screen3, b.ids.A, "Caisse");
    await addScreenItem(b.ctx.a, b.ids.screen3, { mediaId: video.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, screen.id));
    };
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    const done = await job(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/n'est plus attribué/);
    expect(uploads()).toEqual([]);
    expect(await incoming()).toEqual([]);
  });

  it("panne de la base sur la lecture des campagnes pendant la vérification → nouvel essai, rien d'envoyé ni d'effacé ; ensuite envoyée", async () => {
    const { screen, video } = await loneVideoScreen();
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    const db = b.deps.db;
    let broken = false;
    during = async () => {
      broken = true;
    };
    b.deps.db = new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop !== "select" || typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const query = (value as (...a: unknown[]) => { from: (table: unknown) => unknown }).apply(target, args);
          const from = query.from.bind(query);
          query.from = (table: unknown) => {
            if (broken && table === campaigns) {
              broken = false;
              throw new Error("base indisponible");
            }
            return from(table);
          };
          return query;
        };
      },
    });
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    expect(await job(j.id)).toMatchObject({ status: "pending", attempts: 1 });
    expect(uploads()).toEqual([]);
    expect(await incoming()).toEqual([]);
    expect(infos().some((l) => l.includes("version longue non envoyée"))).toBe(false);
    b.deps.db = db;
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(builds).toBe(2);
    const loop = await expectSent(video.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([loop]);
  });
});

describe("T119 QA — diffusion express et campagne", () => {
  it("diffusion express remplacée pendant la fabrication par une autre diffusion du MÊME visuel → envoyée, la nouvelle diffusion bascule sur la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const first = await launchExpress(b.ctx.a, video.id, [s1.id]);
    let next: Awaited<ReturnType<typeof launchExpress>> | undefined;
    during = async () => {
      next = await launchExpress(b.ctx.a, video.id, [s1.id]);
    };
    await runQueues();
    expect((await job(first.job.id)).status).toBe("succeeded");
    expect((await job(next!.job.id)).status).toBe("succeeded");
    expect((await broadcastOf(first.broadcast.id)).status).toBe("cancelled");
    expect((await broadcastOf(next!.broadcast.id)).status).toBe("active");
    const loop = await expectSent(video.id);
    expect(widgetsShowing(loop).length).toBeGreaterThan(0);
  });

  it("diffusion express annulée pendant la fabrication, vidéo seule dans une campagne en pause du client → envoyée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    await insertCampaign(b.ids.A, [video.id], { status: "paused" });
    const { broadcast, job: j } = await launchExpress(b.ctx.a, video.id, [s1.id]);
    during = async () => {
      await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: b.deps.now() });
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectSent(video.id);
  });

  it("diffusion express terminée (« ended ») pendant la fabrication → rien n'est envoyé", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const { broadcast } = await launchExpress(b.ctx.a, video.id, [s1.id]);
    during = async () => {
      await b.handle.db.update(expressBroadcasts).set({ status: "ended" }).where(eq(expressBroadcasts.id, broadcast.id));
    };
    await runQueues();
    expect(uploads()).toEqual([]);
    await expectNotSent(video.id);
  });

  it("campagne à une seule vidéo mise EN PAUSE pendant la fabrication → comptée (règle du ménage) : envoyée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const today = parisDayOf(b.deps.now());
    const { campaign, job: j } = await createCampaign(
      b.ctx.a,
      {
        name: "Promo",
        frequency: "daily",
        allDay: true,
        startTime: null,
        endTime: null,
        startDate: today,
        endDate: addDays(today, 30),
        mode: "replace",
        mediaIds: [video.id],
        screenIds: [s1.id],
      },
      { data, now: b.deps.now() },
    );
    during = async () => {
      await pauseCampaign(b.ctx.a, campaign.id, { data, now: b.deps.now() });
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(builds).toBe(1);
    await expectSent(video.id);
  });

  it("campagne à une seule vidéo programmée sur le changement d'heure de mars → envoyée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const start = nextSpringForward();
    const { job: j } = await createCampaign(
      b.ctx.a,
      {
        name: "Printemps",
        frequency: "daily",
        allDay: false,
        startTime: "01:30",
        endTime: "03:30",
        startDate: start,
        endDate: addDays(start, 1),
        mode: "replace",
        mediaIds: [video.id],
        screenIds: [s1.id],
      },
      { data, now: b.deps.now() },
    );
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(builds).toBe(1);
    await expectSent(video.id);
  });
});

describe("T119 QA — isolation entre clients", () => {
  it("diffusion express d'un AUTRE client (ligne forgée vers la vidéo de A, en cours) → ne compte pas : rien n'est envoyé", async () => {
    const { screen, video, item } = await loneVideoScreen();
    await insertExpress(b.ids.B, video.id, "active");
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = replaceWithImage(screen.id, item.id, image.id);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectNotSent(video.id);
    expect(uploads()).toEqual([]);
  });

  it("campagne d'un AUTRE client (liste forgée vers la vidéo de A, et contenu Xibo enregistré = cette vidéo seule) → ne compte pas : rien n'est envoyé", async () => {
    const { screen, video, item } = await loneVideoScreen();
    await insertCampaign(b.ids.B, [video.id], { xiboContentKey: contentKey([video.xiboMediaId]) });
    const image = await makeMedia("image", "affiche");
    // A a aussi sa propre campagne (une image) : les lectures des campagnes ont bien lieu pour A.
    await insertCampaign(b.ids.A, [image.id], { xiboContentKey: contentKey([image.xiboMediaId]) });
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = replaceWithImage(screen.id, item.id, image.id);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectNotSent(video.id);
    expect(uploads()).toEqual([]);
  });

  it("deux clients, vidéos identiques de nom, chacune seule sur son écran : la vidéo de B retirée pendant la fabrication de A ne change rien pour A", async () => {
    const { screen, video } = await loneVideoScreen();
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const theirs = await makeMedia("video", "promo", b.ids.B);
    const theirItem = await addScreenItem(b.ctx.b, s2.id, { mediaId: theirs.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await removeScreenItem(b.ctx.b, theirItem.id, data);
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    const loop = await expectSent(video.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([loop]);
    expect(loopsInXibo(theirs.id)).toEqual([]);
  });
});
