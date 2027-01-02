// T119 : dans la file vidéo, la version longue (T19a) fabriquée n'est envoyée à
// Xibo que si elle SERT ENCORE (même règle que le ménage, `mediaNeedingLoop`).
// Contre le Xibo simulé, avec de faux outils vidéo (pas besoin de ffmpeg) ; le
// « pendant la fabrication » passe par l'option injectable `tools`, appelée au
// début de la fabrication (après la lecture de la liste par la tâche).
// Dates relatives au « maintenant » du banc : passe avec TEST_AVANCE_JOURS.
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign } from "@/server/campaigns/service";
import { expressBroadcasts, jobs, media, screenItems, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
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
/** Limites réduites : vidéo de 2 s → 5 répétitions (10 s). */
const LIMITS: VideoLoopLimits = { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const HOUR = 3_600_000;
const NOT_SENT = "vidéo plus utilisée seule (écran, diffusion express ou campagne) après la fabrication, version longue non envoyée.";

let b: Bench;
let data: DataAccess;
let dir: string;
let h: JobHandlers;
/** Fabrications commencées (appels des outils vidéo). */
let builds = 0;
/** Ce que fait le commerçant (ou une autre tâche) pendant la fabrication. */
let during: (() => Promise<void>) | null = null;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t119-"));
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
const loopsInXibo = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));
/** Envois de médias à Xibo (`uploadMedia`). */
const uploads = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/library");
const screenContent = (playlistId: number | null) =>
  [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === playlistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]);
const infos = () => b.logs.filter((l) => l.level === "info").map((l) => l.message);
const warnings = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);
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

/** Écran 1 du client A avec la vidéo seule dans sa liste demandée. */
async function loneVideoScreen() {
  const screen = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const video = await makeMedia("video", "promo");
  const item = await addScreenItem(b.ctx.a, screen.id, { mediaId: video.id }, data);
  return { screen, video, item };
}

/** Diffusion express d'une heure (date relative). */
async function launchExpress(ctx: AccessContext, mediaId: string, screenIds: string[]) {
  const now = b.deps.now();
  return createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(now.getTime() + HOUR) }, { data, now });
}

/** La version longue a été envoyée et enregistrée (une seule fois). */
async function expectSent(videoId: string) {
  expect(builds).toBe(1);
  expect(uploads()).toHaveLength(1);
  const loops = loopsInXibo(videoId);
  expect(loops).toHaveLength(1);
  expect((await mediaRowOf(videoId)).loopXiboMediaId).toBe(loops[0]!.mediaId);
  expect(infos().some((l) => l.includes("version longue non envoyée"))).toBe(false);
  return loops[0]!.mediaId;
}

/** Fabriquée mais pas envoyée : rien dans Xibo, rien en base, fichier fabriqué supprimé, une ligne au journal. */
async function expectNotSent(videoId: string) {
  expect(builds).toBe(1);
  expect(uploads()).toEqual([]);
  expect(loopsInXibo(videoId)).toEqual([]);
  expect((await mediaRowOf(videoId)).loopXiboMediaId).toBeNull();
  expect(await incoming()).toEqual([]);
  expect(infos().filter((l) => l === `Média ${videoId}\u00a0: ${NOT_SENT}`)).toHaveLength(1);
}

describe("T119 — publication d'un écran", () => {
  it("cas normal, rien ne change pendant la fabrication → envoyée et publiée (non-régression)", async () => {
    const { screen, video } = await loneVideoScreen();
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    await runQueues();
    expect(await job(j.id)).toMatchObject({ status: "succeeded", attempts: 0 });
    const loop = await expectSent(video.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([loop]);
  });

  it("vidéo remplacée par une image pendant la fabrication → rien n'est envoyé, l'image est publiée, tâche réussie", async () => {
    const { screen, video, item } = await loneVideoScreen();
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await removeScreenItem(b.ctx.a, item.id, data);
      await addScreenItem(b.ctx.a, screen.id, { mediaId: image.id }, data);
    };
    await runQueues();
    expect(await job(j.id)).toMatchObject({ status: "succeeded", attempts: 0, error: null });
    await expectNotSent(video.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([image.xiboMediaId]);
    expect(warnings().filter((w) => w.includes(video.id))).toEqual([]);
  });

  it("même chose avec un nouveau « Publier » pendant la fabrication : une seule tâche, la liste la plus récente est publiée", async () => {
    const { screen, video, item } = await loneVideoScreen();
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await removeScreenItem(b.ctx.a, item.id, data);
      await addScreenItem(b.ctx.a, screen.id, { mediaId: image.id }, data);
      expect((await requestPublish(b.ctx.a, screen.id, data)).job.id).toBe(j.id);
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectNotSent(video.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([image.xiboMediaId]);
  });

  it("vidéo retirée de cet écran mais encore seule dans la liste DEMANDÉE d'un autre écran du client → envoyée, gardée par le ménage", async () => {
    const { screen, video, item } = await loneVideoScreen();
    const other = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    await addScreenItem(b.ctx.a, other.id, { mediaId: video.id }, data);
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await removeScreenItem(b.ctx.a, item.id, data);
      await addScreenItem(b.ctx.a, screen.id, { mediaId: image.id }, data);
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectSent(video.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([image.xiboMediaId]);
  });

  it("vidéo retirée de cet écran mais encore seule dans la liste PUBLIÉE d'un autre écran du client → envoyée, gardée par le ménage", async () => {
    const { screen, video, item } = await loneVideoScreen();
    // Liste publiée d'un autre écran (publiée avec l'original, liste demandée vidée depuis).
    await b.handle.db
      .update(screens)
      .set({ publishedItems: [{ itemId: crypto.randomUUID(), mediaId: video.id, durationSeconds: null, fromAt: null, toAt: null }] })
      .where(eq(screens.id, b.ids.screen3));
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await removeScreenItem(b.ctx.a, item.id, data);
      await addScreenItem(b.ctx.a, screen.id, { mediaId: image.id }, data);
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectSent(video.id);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([image.xiboMediaId]);
  });

  it("vidéo gardée par une durée choisie ailleurs (pas seule sans durée) → ne compte pas : rien n'est envoyé", async () => {
    const { screen, video, item } = await loneVideoScreen();
    const other = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    await addScreenItem(b.ctx.a, other.id, { mediaId: video.id, durationSeconds: 30 }, data);
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await removeScreenItem(b.ctx.a, item.id, data);
      await addScreenItem(b.ctx.a, screen.id, { mediaId: image.id }, data);
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectNotSent(video.id);
  });

  it("une erreur de lecture de la base pendant la vérification remonte (nouvel essai) : rien n'est envoyé ni effacé en silence", async () => {
    const { screen, video } = await loneVideoScreen();
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    const db = b.deps.db;
    let broken = false;
    during = async () => {
      // Panne de la base sur la lecture des diffusions express du client (une des lectures de la vérification).
      broken = true;
    };
    b.deps.db = new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== "select" || typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const query = value.apply(target, args) as { from: (table: unknown) => unknown };
          const from = query.from.bind(query);
          query.from = (table: unknown) => {
            if (broken && table === expressBroadcasts) {
              broken = false;
              throw new Error("base indisponible");
            }
            return from(table);
          };
          return query;
        };
      },
    });
    // File générale (marque « à fabriquer »), puis file vidéo : fabrication, vérification en panne.
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    expect(await job(j.id)).toMatchObject({ status: "pending", attempts: 1 });
    expect(uploads()).toEqual([]);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
    expect(await incoming()).toEqual([]);
    expect(infos().some((l) => l.includes("version longue non envoyée"))).toBe(false);
    // Nouvel essai, base revenue : fabriquée de nouveau, envoyée, publiée.
    b.deps.db = db;
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(builds).toBe(2);
    expect(uploads()).toHaveLength(1);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
  });

  it("sans les deux files (boucle des tests) : comportement inchangé, la vérification T119 n'a pas lieu", async () => {
    const { screen, video } = await loneVideoScreen();
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    // Même liste changée pendant la fabrication : sans files, la version longue est envoyée, puis retirée par le ménage.
    during = async () => {
      await b.handle.db.delete(screenItems).where(eq(screenItems.screenId, screen.id));
      await addScreenItem(b.ctx.a, screen.id, { mediaId: image.id }, data);
    };
    expect(await runNextJob(b.deps, h)).toBe(true);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(builds).toBe(1);
    expect(uploads()).toHaveLength(1);
    expect(infos().some((l) => l.includes(video.id) && l.includes("version longue non envoyée"))).toBe(false);
  });
});

describe("T119 — diffusion express", () => {
  it("diffusion en cours, rien ne change → envoyée, la diffusion bascule dessus", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const { broadcast, job: j } = await launchExpress(b.ctx.a, video.id, [s1.id]);
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectSent(video.id);
    expect((await broadcastOf(broadcast.id)).status).toBe("active");
  });

  it("diffusion repassée « en attente » pendant la fabrication → elle compte : envoyée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const { broadcast, job: j } = await launchExpress(b.ctx.a, video.id, [s1.id]);
    during = async () => {
      await b.handle.db.update(expressBroadcasts).set({ status: "pending" }).where(eq(expressBroadcasts.id, broadcast.id));
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectSent(video.id);
  });

  it("diffusion annulée pendant la fabrication → rien n'est envoyé, la diffusion est retirée, tâche réussie", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const { broadcast, job: j } = await launchExpress(b.ctx.a, video.id, [s1.id]);
    during = async () => {
      await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: b.deps.now() });
      // Encore enregistrée dans Xibo (le ménage la compterait) : la vérification avant l'envoi, non.
      expect((await broadcastOf(broadcast.id)).xiboEventId).not.toBeNull();
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectNotSent(video.id);
    expect(await broadcastOf(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
  });

  it("diffusion remplacée par une autre (image) pendant la fabrication → rien n'est envoyé ; la nouvelle passe", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const image = await makeMedia("image", "affiche");
    const { broadcast, job: j } = await launchExpress(b.ctx.a, video.id, [s1.id]);
    let next: Awaited<ReturnType<typeof launchExpress>> | undefined;
    during = async () => {
      next = await launchExpress(b.ctx.a, image.id, [s1.id]);
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await job(next!.job.id)).status).toBe("succeeded");
    await expectNotSent(video.id);
    expect((await broadcastOf(broadcast.id)).status).toBe("cancelled");
    expect((await broadcastOf(next!.broadcast.id)).status).toBe("active");
  });

  it("diffusion annulée, mais la vidéo est seule sur un écran du client → envoyée quand même", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const { broadcast, job: j } = await launchExpress(b.ctx.a, video.id, [s1.id]);
    during = async () => {
      await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: b.deps.now() });
      await addScreenItem(b.ctx.a, b.ids.screen3, { mediaId: video.id }, data);
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectSent(video.id);
  });
});

describe("T119 — campagne", () => {
  it("campagne qui garde la vidéo pour seul design → envoyée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", "promo");
    const today = parisDayOf(b.deps.now());
    const { job: j } = await createCampaign(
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
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectSent(video.id);
  });
});

describe("T119 — isolation", () => {
  it("une vidéo seule sur l'écran d'un AUTRE client (même nom, et même une ligne forgée vers cette vidéo) ne rend pas utile la version longue de ce client", async () => {
    const { screen, video, item } = await loneVideoScreen();
    // Client B : sa propre vidéo du même nom, seule sur son écran ; et une ligne forgée en base vers la vidéo de A.
    const theirs = await makeMedia("video", "promo", b.ids.B);
    await b.handle.db.insert(screenItems).values([
      { screenId: b.ids.screen2, mediaId: theirs.id, position: 0 },
    ]);
    await b.handle.db
      .update(screens)
      .set({ publishedItems: [{ itemId: crypto.randomUUID(), mediaId: video.id, durationSeconds: null, fromAt: null, toAt: null }] })
      .where(eq(screens.id, b.ids.screen2));
    const image = await makeMedia("image", "affiche");
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    during = async () => {
      await removeScreenItem(b.ctx.a, item.id, data);
      await addScreenItem(b.ctx.a, screen.id, { mediaId: image.id }, data);
    };
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectNotSent(video.id);
    expect(loopsInXibo(theirs.id)).toEqual([]);
    expect(screenContent(screen.xiboPlaylistId)).toEqual([image.xiboMediaId]);
  });
});
