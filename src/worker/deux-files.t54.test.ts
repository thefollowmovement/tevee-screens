// T54 : la préparation d'une vidéo (ffmpeg, plusieurs minutes) ne retient plus
// les autres tâches ni la synchro. Contre le Xibo simulé, avec la vraie boucle
// et de faux outils vidéo qui bloquent jusqu'à ce que le test les libère.
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, PUBLISH_REQUESTS_KEY, type DataAccess } from "@/server/auth";
import { setClientActive } from "@/server/admin/management";
import { alerts, expressBroadcasts, jobs, media, screenItems, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { deleteMedia } from "@/server/media/delete";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { cleanIncomingParts, INCOMING_PART_MAX_AGE_MS } from "./incoming-cleanup";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createUploadMediaHandler } from "./jobs/media";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE, PUBLISH_PREPARING_VIDEO } from "./jobs/publish";
import { PUBLISH_VIDEO_KEY, queueCondition, type JobQueue } from "./jobs/queues";
import { claimNextJob, runNextJob, type JobHandlers } from "./jobs/runner";
import { createWorkerLoop, DEFAULT_WORKER_STEPS, type WorkerSteps } from "./loop";
import { cleanOrphanFiles, ORPHAN_FILE_MAX_AGE_MS } from "./orphan-files-cleanup";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const SOURCE_S = 2;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;

beforeEach(async () => {
  b = await createBench({ jobPollMs: 5, syncIntervalMs: 30, publishPollMs: 10, publishRecheckMs: 10, publishDownloadTimeoutMs: MIN });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t54-"));
  handlers = fakeHandlers(await fakeTools(SOURCE_S), await fakeTools(SOURCE_S * REPEATS));
  await release();
});
afterEach(async () => {
  await release().catch(() => undefined);
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

/**
 * Faux ffmpeg : écrit sa sortie, note son lancement, puis attend le fichier
 * `go` (vignette : finit tout de suite). Fichier daté de l'horloge du test (T38). Faux ffprobe : vidéo de `seconds` s,
 * dans un codec qui demande une conversion.
 */
async function fakeTools(seconds: number): Promise<MediaTools> {
  const script = async (name: string, body: string) => {
    const file = path.join(dir, `${name}-${seconds}`);
    await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(file, 0o755);
    return file;
  };
  const ffmpeg = await script(
    "ffmpeg",
    `for out; do :; done
printf video > "$out"
touch -d '@${Math.floor(Date.now() / 1000)}' "$out"
case "$out" in *.jpg) exit 0;; esac
echo "$out" >> '${dir}/lancements'
while [ ! -f '${dir}/go' ] && [ -d '${dir}' ]; do sleep 0.02; done
[ ! -f '${dir}/echec' ]`,
  );
  const ffprobe = await script(
    "ffprobe",
    `echo '{"streams":[{"codec_type":"video","codec_name":"mpeg4","width":64,"height":48}],"format":{"duration":"${seconds}"}}'`,
  );
  return { ffmpeg, ffprobe, canEncodeH264: true };
}

function fakeHandlers(upload: MediaTools, loop: MediaTools): JobHandlers {
  return {
    ...JOB_HANDLERS,
    upload_media: createUploadMediaHandler({ tools: async () => upload }),
    publish: createPublishHandler({
      tools: async () => loop,
      limits: { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 },
    }),
  };
}

const hold = () => rm(path.join(dir, "go"), { force: true });
const release = () => writeFile(path.join(dir, "go"), "");
/** Conversions lancées (fichier de sortie de chacune), dans l'ordre. */
const launches = async () => (await readFile(path.join(dir, "lancements"), "utf8").catch(() => "")).split("\n").filter(Boolean);

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 10 });
const launched = (count = 1) => until(async () => expect(await launches()).toHaveLength(count));

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const rowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0];
const statuses = async (ids: string[]) =>
  (await Promise.all(ids.map(job))).map((j) => j.status);
const loopsInXibo = (id: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(id));
const widgetMedia = (playlistId: number | null) =>
  [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).map((w) => w.mediaIds[0]);
const calls = (pattern: RegExp, from = 0) =>
  b.mock.requests().slice(from).map((r) => `${r.method} ${r.path}`).filter((line) => pattern.test(line));
const UPLOAD = /^POST \/api\/library$/;
const COLLECT = /collectNow$/;
/** Toute écriture dans Xibo (le jeton mis à part). */
const WRITE = /^(?!GET |POST \/api\/authorize)/;
const run = (queue?: JobQueue) => runNextJob(b.deps, handlers, queue ? { queue } : {});

async function runDue(queue?: JobQueue, maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await run(queue))) return;
  throw new Error("La file de tâches ne se vide pas.");
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runDue();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

/** Média avec son fichier ; `inXibo` : déjà envoyé, sinon l'appelant crée la tâche d'envoi. */
async function makeMedia(type: "video" | "image", clientId: string, inXibo: boolean) {
  const [row] = await b.handle.db
    .insert(media)
    .values({
      clientId,
      name: `${type} de test`,
      type,
      sizeBytes: 12_000,
      mimeType: type === "video" ? "video/mp4" : "image/png",
      durationMs: type === "video" ? SOURCE_S * 1000 : null,
    })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, type === "video" ? MAGIC.mp4() : MAGIC.png());
  if (!inXibo) return { ...row!, file };
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(row!.id),
    mediaType: type,
    storedAs: `${xiboMediaId}.bin`,
    fileName: "x",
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
  return { ...row!, xiboMediaId, file };
}

async function uploadJob(type: "video" | "image", clientId: string) {
  const m = await makeMedia(type, clientId, false);
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "upload_media", clientId, createdByRole: "client", payload: { mediaId: m.id } })
    .returning();
  return { media: m, jobId: j!.id };
}

/** Écran 1 du client A avec une seule vidéo : sa publication demande une version longue. */
async function loneVideoScreen() {
  const screen = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const video = await makeMedia("video", b.ids.A, true);
  const item = await addScreenItem(b.ctx.a, screen.id, { mediaId: video.id }, data);
  return { screen, video, item };
}

function start(steps: WorkerSteps = DEFAULT_WORKER_STEPS) {
  const loop = createWorkerLoop(b.deps, handlers, steps);
  return { loop, running: loop.run() };
}

/** Tout le reste passe pendant que `busyJobId` (file vidéo) est bloquée dans ffmpeg. */
async function everythingElsePasses(busyJobId: string, imageForExpress: { id: string }) {
  const screen2 = (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen2)))[0]!;
  const { job: publishB } = await requestPublish(b.ctx.b, screen2.id, data);
  const image = await uploadJob("image", b.ids.B);
  const now = b.deps.now();
  const express = await createExpressBroadcast(
    b.ctx.a,
    { mediaId: imageForExpress.id, screenIds: [b.ids.screen3], endsAt: new Date(now.getTime() + 60 * MIN) },
    { data, now },
  );
  await until(async () => {
    expect(await statuses([publishB.id, image.jobId, express.job.id])).toEqual(["succeeded", "succeeded", "succeeded"]);
    const [row] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, express.broadcast.id));
    expect(row!.status).toBe("active");
  });
  // La synchro tourne : le passage hors ligne d'un écran est vu.
  b.mock.control({ type: "displayOffline", displayId: 2 });
  await until(async () =>
    expect((await b.handle.db.select().from(screens).where(eq(screens.id, screen2.id)))[0]!.online).toBe(false),
  );
  expect((await job(busyJobId)).status).toBe("running");
}

/** Écrans 2 (client B, une image à publier) et 3 (client A) prêts, en ligne. */
async function otherScreens() {
  b.mock.control({ type: "displayOnline", displayId: 2 });
  const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
  await prepare(b.ids.screen3, b.ids.A, "Caisse");
  await addScreenItem(b.ctx.b, s2.id, { mediaId: (await makeMedia("image", b.ids.B, true)).id }, data);
  return makeMedia("image", b.ids.A, true);
}

describe("la vraie boucle : rien n'attend une vidéo", () => {
  it("pendant une longue conversion (envoi de vidéo) : express, publication, image et synchro passent ; les vidéos une par une, dans l'ordre ; arrêt propre", async () => {
    const image = await otherScreens();
    await hold();
    const first = await uploadJob("video", b.ids.A);
    const second = await uploadJob("video", b.ids.B);
    const { loop, running } = start();
    let ended = false;
    void running.then(() => (ended = true));
    try {
      await launched();
      await everythingElsePasses(first.jobId, image);
      expect((await job(second.jobId)).status).toBe("pending");
      expect(await launches()).toHaveLength(1);
      // Le nettoyage du premier tour n'a pas touché au fichier en cours d'écriture.
      expect(await readFile((await launches())[0]!, "utf8")).toBe("video");
    } finally {
      loop.stop();
    }
    // Arrêt demandé : la vidéo en cours est finie, la suivante n'est pas commencée.
    await Promise.resolve();
    expect(ended).toBe(false);
    await release();
    await running;
    expect(await statuses([first.jobId, second.jobId])).toEqual(["succeeded", "pending"]);
    expect((await rowOf(first.media.id))!.xiboMediaId).not.toBeNull();
  });

  it("pendant la fabrication d'une version longue : même chose ; la publication finit ensuite avec elle, sans rien montrer au commerçant", async () => {
    const image = await otherScreens();
    const { screen, video } = await loneVideoScreen();
    await hold();
    const from = b.mock.requests().length;
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    const { loop, running } = start();
    try {
      await launched();
      expect(calls(WRITE, from)).toEqual([]);
      await everythingElsePasses(j.id, image);
      expect(await getPublicationState(b.ctx.a, screen.id, data)).toMatchObject({
        status: "in_progress",
        messageRef: { key: "publication.inProgress" },
        steps: [{ state: "in_progress" }, { state: "todo" }, { state: "todo" }],
      });
      expect(widgetMedia(screen.xiboPlaylistId)).toEqual([]);
      await release();
      await until(async () => expect((await job(j.id)).status).toBe("succeeded"));
    } finally {
      await release();
      loop.stop();
    }
    await running;
    const [loopMedia] = loopsInXibo(video.id);
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopMedia!.mediaId]);
    expect((await rowOf(video.id))!.loopXiboMediaId).toBe(loopMedia!.mediaId);
    expect(await launches()).toHaveLength(1);
    expect((await job(j.id)).attempts).toBe(0);
    expect(await readdir(path.join(b.deps.config.storageDir, "media", "incoming"))).toEqual([]);
  });

  it("arrêt avec une tâche dans chaque file : `run()` rend la main quand les deux sont finies", async () => {
    const gates: Record<"general" | "video", () => void> = { general: () => undefined, video: () => undefined };
    const ended: string[] = [];
    const busy = (name: "general" | "video") => async () => {
      await new Promise<void>((resolve) => (gates[name] = resolve));
      ended.push(name);
      return true;
    };
    const generalJob = vi.fn(busy("general"));
    const videoJob = vi.fn(busy("video"));
    const { loop, running } = start({ sync: DEFAULT_WORKER_STEPS.sync, runJob: generalJob, runVideoJob: videoJob });
    void running.then(() => ended.push("run"));
    await until(() => {
      expect(generalJob).toHaveBeenCalledOnce();
      expect(videoJob).toHaveBeenCalledOnce();
    });
    expect(generalJob).toHaveBeenCalledWith(b.deps, handlers, { queue: "general" });
    loop.stop();
    gates.general();
    await until(() => expect(ended).toEqual(["general"]));
    expect(b.logs.some((l) => l.message.includes("Arrêt propre"))).toBe(false);
    gates.video();
    await running;
    expect(ended).toEqual(["general", "video", "run"]);
    expect(generalJob).toHaveBeenCalledOnce();
    expect(videoJob).toHaveBeenCalledOnce();
  });

  it("une erreur imprévue dans une file est journalisée et n'arrête ni cette file, ni l'autre ; `stop()` réveille les deux", async () => {
    const events: string[] = [];
    const count = (name: string) => events.filter((e) => e === name).length;
    const { loop, running } = start({
      sync: async (d) => {
        events.push("synchro");
        return DEFAULT_WORKER_STEPS.sync(d);
      },
      runJob: async () => {
        events.push("générale");
        throw new Error("base indisponible (générale)");
      },
      runVideoJob: async () => {
        events.push("vidéo");
        throw new Error("base indisponible (vidéo)");
      },
    });
    await until(() => {
      expect(count("générale")).toBeGreaterThanOrEqual(3);
      expect(count("vidéo")).toBeGreaterThanOrEqual(3);
    });
    // Pauses très longues : seul `stop()` peut les interrompre (sinon le test dépasse son délai).
    b.deps.config.jobPollMs = 10 * MIN;
    b.deps.config.syncIntervalMs = 10 * MIN;
    events.length = 0;
    await until(() => {
      expect(events).toContain("vidéo");
      expect(events.lastIndexOf("générale")).toBeGreaterThan(events.indexOf("synchro"));
      expect(events).toContain("synchro");
    });
    loop.stop();
    await running;
    const errors = b.logs.filter((l) => l.level === "error").map((l) => l.message);
    expect(errors.some((m) => m.includes("Exécution des tâches interrompue") && m.includes("(générale)"))).toBe(true);
    expect(errors.some((m) => m.includes("Exécution des tâches vidéo interrompue") && m.includes("(vidéo)"))).toBe(true);
  });
});

describe("partition des deux files", () => {
  it("chaque tâche est dans exactement une file, même avec un payload abîmé ; sans file précisée, tout est pris", async () => {
    const video = await makeMedia("video", b.ids.A, false);
    const image = await makeMedia("image", b.ids.A, false);
    const build = { [PUBLISH_VIDEO_KEY]: { step: "build" } };
    const cases: [JobQueue, { type: "upload_media" | "delete_media" | "publish" | "sync_campaign"; payload: Record<string, unknown> }][] = [
      ["video", { type: "upload_media", payload: { mediaId: video.id } }],
      ["video", { type: "publish", payload: { screenId: "a", ...build } }],
      ["general", { type: "upload_media", payload: { mediaId: image.id } }],
      ["general", { type: "upload_media", payload: {} }],
      ["general", { type: "upload_media", payload: { mediaId: null, n: 1 } }],
      ["general", { type: "upload_media", payload: { mediaId: 42 } }],
      ["general", { type: "upload_media", payload: { mediaId: "pas-un-uuid" } }],
      ["general", { type: "upload_media", payload: { mediaId: { id: video.id } } }],
      ["general", { type: "publish", payload: { screenId: "b" } }],
      ["general", { type: "publish", payload: { screenId: "c", [PUBLISH_VIDEO_KEY]: null } }],
      ["general", { type: "publish", payload: { screenId: "d", [PUBLISH_VIDEO_KEY]: "build" } }],
      ["general", { type: "publish", payload: { screenId: "e", [PUBLISH_VIDEO_KEY]: ["step", "build"] } }],
      ["general", { type: "publish", payload: { screenId: "f", [PUBLISH_VIDEO_KEY]: { step: "done", mediaId: video.id, requests: null } } }],
      ["general", { type: "sync_campaign", payload: { campaignId: "g", mediaId: video.id, ...build } }],
    ];
    const expected: Record<JobQueue, string[]> = { general: [], video: [] };
    for (const [queue, values] of cases) {
      const [row] = await b.handle.db.insert(jobs).values({ ...values, clientId: b.ids.A }).returning();
      expected[queue].push(row!.id);
    }
    for (const queue of ["general", "video"] as const) {
      const rows = await b.handle.db.select({ id: jobs.id }).from(jobs).where(queueCondition(queue));
      expect(rows.map((r) => r.id).sort(), queue).toEqual([...expected[queue]].sort());
    }
    const claimed: string[] = [];
    for (let j = await claimNextJob(b.deps, "video"); j; j = await claimNextJob(b.deps, "video")) claimed.push(j.id);
    expect(claimed.sort()).toEqual([...expected.video].sort());
    for (let j = await claimNextJob(b.deps); j; j = await claimNextJob(b.deps)) claimed.push(j.id);
    expect(claimed).toHaveLength(cases.length);
  });

  it("une tâche « en cours » au bail expiré n'est reprise que par sa file", async () => {
    const past = new Date(b.deps.now().getTime() - MIN);
    const { jobId } = await uploadJob("video", b.ids.A);
    const [publish] = await b.handle.db
      .insert(jobs)
      .values({ type: "publish", clientId: b.ids.A, payload: { screenId: b.ids.screen1 } })
      .returning();
    await b.handle.db.update(jobs).set({ status: "running", runAfter: past }).where(inArray(jobs.id, [jobId, publish!.id]));
    expect((await claimNextJob(b.deps, "general"))!.id).toBe(publish!.id);
    expect(await claimNextJob(b.deps, "general")).toBeNull();
    expect(await claimNextJob(b.deps, "video")).toMatchObject({ id: jobId, resultUncertain: true, attempts: 1 });
    expect(await claimNextJob(b.deps)).toBeNull();
  });
});

describe("une publication passe par la file vidéo", () => {
  /** Publication demandée, marquée pour la file vidéo par la file générale. */
  async function marked() {
    const ready = await loneVideoScreen();
    const { job: j } = await requestPublish(b.ctx.a, ready.screen.id, data);
    const from = b.mock.requests().length;
    expect(await run("general")).toBe(true);
    const row = await job(j.id);
    expect(row).toMatchObject({ status: "waiting", attempts: 0, error: PUBLISH_PREPARING_VIDEO, payload: { [PUBLISH_VIDEO_KEY]: { step: "build" } } });
    expect(await launches()).toEqual([]);
    expect(calls(WRITE, from)).toEqual([]);
    expect(await run("general")).toBe(false);
    return { ...ready, jobId: j.id, from };
  }

  it("le message interne entre deux files n'est jamais montré", async () => {
    const { screen } = await marked();
    const state = await getPublicationState(b.ctx.a, screen.id, data);
    expect(state).toMatchObject({ status: "in_progress", messageRef: { key: "publication.inProgress" } });
    expect(JSON.stringify(state)).not.toContain(PUBLISH_PREPARING_VIDEO);
  });

  it("dans la file vidéo : seulement le dossier et l'envoi de la version longue, rien sur l'écran", async () => {
    const { video, jobId, from } = await marked();
    expect(await run("video")).toBe(true);
    expect(calls(WRITE, from).every((line) => UPLOAD.test(line) || line === "POST /api/folders")).toBe(true);
    expect(calls(UPLOAD, from)).toHaveLength(1);
    expect((await rowOf(video.id))!.loopXiboMediaId).toBe(loopsInXibo(video.id)[0]!.mediaId);
    expect(await job(jobId)).toMatchObject({ status: "waiting", attempts: 0 });
    expect(await run("video")).toBe(false);
  });

  it("fabrication impossible → l'original est publié, un seul essai de ffmpeg, aucun aller-retour de plus", async () => {
    const { screen, video, jobId } = await marked();
    await writeFile(path.join(dir, "echec"), "");
    expect(await run("video")).toBe(true);
    await runDue("general");
    expect(await run("video")).toBe(false);
    expect(await job(jobId)).toMatchObject({ status: "succeeded", attempts: 0, error: null });
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([video.xiboMediaId]);
    expect(await launches()).toHaveLength(1);
    // Une demande suivante retente (nouvelle tâche).
    await rm(path.join(dir, "echec"));
    const { job: next } = await requestPublish(b.ctx.a, screen.id, data);
    await run("general");
    await run("video");
    await runDue("general");
    expect((await job(next.id)).status).toBe("succeeded");
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
  });

  it("version longue refusée par Xibo → l'original est publié", async () => {
    const { screen, video, jobId } = await marked();
    b.mock.control({ type: "http", method: "POST", path: "/api/library", status: 413, body: "trop lourd" });
    await run("video");
    await runDue("general");
    expect(await job(jobId)).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([video.xiboMediaId]);
    expect(await run("video")).toBe(false);
  });

  it("Xibo en panne pendant l'envoi : nouveaux essais dans la file vidéo, l'original au dernier", async () => {
    const { screen, video, jobId } = await marked();
    b.mock.control({ type: "http", method: "POST", path: "/api/library", status: 503 });
    await run("video");
    expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1 });
    expect(await run("general")).toBe(false);
    await run("video");
    expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 2 });
    await run("video");
    expect(await job(jobId)).toMatchObject({ status: "waiting", attempts: 2 });
    await runDue("general");
    expect((await job(jobId)).status).toBe("succeeded");
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([video.xiboMediaId]);
  });

  it("version longue en conversion dans Xibo après l'envoi : la publication l'attend, comme avant", async () => {
    const { screen, video, jobId } = await marked();
    b.mock.control({ type: "mediaConversion", ms: 10 * MIN });
    await run("video");
    expect(await run("general")).toBe(true);
    expect((await job(jobId)).status).toBe("waiting");
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([]);
    const loop = loopsInXibo(video.id)[0]!.mediaId;
    b.mock.control({ type: "mediaReleased", mediaId: loop, released: 1 });
    b.shift(b.deps.config.mediaConversionRecheckMs);
    await runDue("general");
    expect((await job(jobId)).status).toBe("succeeded");
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loop]);
  });

  it("liste changée et nouvelle demande pendant la fabrication : la liste la plus récente est publiée, la demande n'est pas écrasée", async () => {
    const { screen, jobId, item, video } = await marked();
    const image = await makeMedia("image", b.ids.A, true);
    await hold();
    const pass = run("video");
    await launched();
    await removeScreenItem(b.ctx.a, item.id, data);
    await addScreenItem(b.ctx.a, screen.id, { mediaId: image.id }, data);
    expect((await requestPublish(b.ctx.a, screen.id, data)).job.id).toBe(jobId);
    await release();
    await pass;
    expect((await job(jobId)).payload).toMatchObject({ [PUBLISH_REQUESTS_KEY]: 1, [PUBLISH_VIDEO_KEY]: { step: "done", requests: 1 } });
    await runDue("general");
    expect((await job(jobId)).status).toBe("succeeded");
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([image.xiboMediaId]);
    // Version longue devenue inutile : retirée de Xibo.
    expect(loopsInXibo(video.id)).toEqual([]);
  });

  it("client désactivé pendant la fabrication : l'écran est coupé sans attendre, rien n'est envoyé ensuite, pas d'alerte", async () => {
    const { screen, jobId, from } = await marked();
    await hold();
    const pass = run("video");
    await launched();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
    await runDue("general");
    await release();
    await pass;
    await runDue("general");
    expect(calls(UPLOAD, from)).toEqual([]);
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([]);
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, jobId))).toEqual([]);
  });

  it("écran attribué à un autre client : accepté avant la fabrication (publication close), refusé pendant ; jamais le contenu de l'un chez l'autre", async () => {
    const { screen, jobId } = await marked();
    const assignToB = () => assignScreen(b.ctx.admin, screen.id, b.ids.B, "Chez B", { data, storageDir: b.deps.config.storageDir });
    await hold();
    const pass = run("video");
    await launched();
    await expect(assignToB()).rejects.toThrow();
    // Même forcé en base pendant la fabrication : la garde arrête tout avant l'envoi.
    const from = b.mock.requests().length;
    await b.handle.db.delete(screenItems).where(eq(screenItems.screenId, screen.id));
    await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, screen.id));
    await release();
    await pass;
    expect((await job(jobId)).status).toBe("failed");
    expect(calls(WRITE, from)).toEqual([]);

    await b.handle.db.update(screens).set({ clientId: b.ids.A }).where(eq(screens.id, screen.id));
    const again = await makeMedia("video", b.ids.A, true);
    await addScreenItem(b.ctx.a, screen.id, { mediaId: again.id }, data);
    const { job: next } = await requestPublish(b.ctx.a, screen.id, data);
    await run("general");
    await b.handle.db.delete(screenItems).where(eq(screenItems.screenId, screen.id));
    await assignToB();
    expect((await job(next.id)).status).toBe("failed");
    expect(await run("video")).toBe(false);
  });

  it("vidéo supprimée pendant la fabrication : la suppression passe dans l'autre file, la version longue n'est pas envoyée", async () => {
    const { screen, video, item, jobId, from } = await marked();
    await hold();
    const pass = run("video");
    await launched();
    await removeScreenItem(b.ctx.a, item.id, data);
    const deletion = await deleteMedia(b.ctx.a, video.id, { data, storageDir: b.deps.config.storageDir } as Parameters<typeof deleteMedia>[2]);
    await runDue("general");
    expect((await job(deletion.id)).status).toBe("succeeded");
    await release();
    await pass;
    await runDue("general");
    expect(calls(UPLOAD, from)).toEqual([]);
    expect(await rowOf(video.id)).toBeUndefined();
    expect([...b.mock.state.media.values()].filter((m) => m.name.includes(video.id))).toEqual([]);
    expect((await job(jobId)).status).toBe("succeeded");
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([]);
  });

  it("deux écrans avec la même vidéo seule, et le ménage d'un autre écran pendant la fabrication : une seule version longue, gardée", async () => {
    const other = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const { screen, video, jobId, from } = await marked();
    const image = await makeMedia("image", b.ids.A, true);
    const imageItem = await addScreenItem(b.ctx.a, other.id, { mediaId: image.id }, data);
    // L'autre écran publie une image (avec son ménage) pendant la fabrication.
    await hold();
    const pass = run("video");
    await launched();
    const { job: first } = await requestPublish(b.ctx.a, other.id, data);
    await runDue("general");
    expect((await job(first.id)).status).toBe("succeeded");
    // Puis la même vidéo seule : sa publication attend son tour dans la file vidéo.
    await removeScreenItem(b.ctx.a, imageItem.id, data);
    await addScreenItem(b.ctx.a, other.id, { mediaId: video.id }, data);
    const { job: second } = await requestPublish(b.ctx.a, other.id, data);
    await runDue("general");
    expect((await job(second.id)).status).toBe("waiting");
    await release();
    await pass;
    await runDue("video");
    await runDue("general");
    expect(await statuses([jobId, second.id])).toEqual(["succeeded", "succeeded"]);
    expect(await launches()).toHaveLength(1);
    expect(calls(UPLOAD, from)).toHaveLength(1);
    const loop = loopsInXibo(video.id)[0]!.mediaId;
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loop]);
    expect(widgetMedia(other.xiboPlaylistId)).toEqual([loop]);
    expect(calls(COLLECT, from)).toHaveLength(3);
  });

  it("worker arrêté en pleine fabrication : la tâche est reprise dans la file vidéo", async () => {
    const { screen, video, jobId } = await marked();
    const claimed = await claimNextJob(b.deps, "video");
    expect(claimed!.id).toBe(jobId);
    // Le Xibo simulé garde la vraie heure pour le dernier contact : l'écran reste « en ligne ».
    b.deps.config.offlineAfterMinutes = 24 * 60;
    b.shift(b.deps.config.jobLeaseMs + 1000);
    expect(await run("general")).toBe(false);
    expect(await run("video")).toBe(true);
    await runDue("general");
    expect(await job(jobId)).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
  });

  it("appel sans file (une seule boucle) : la version longue est faite sur place, comme avant", async () => {
    const { screen, video } = await loneVideoScreen();
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    expect(await run()).toBe(true);
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    expect(done.payload).not.toHaveProperty(PUBLISH_VIDEO_KEY);
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
  });
});

describe("nettoyages pendant une conversion", () => {
  it("le fichier en cours d'écriture, la vignette et la vidéo d'origine (même vieille) sont gardés ; un vrai abandon est retiré", async () => {
    const { media: video, jobId } = await uploadJob("video", b.ids.A);
    const old = new Date(Date.now() - ORPHAN_FILE_MAX_AGE_MS - INCOMING_PART_MAX_AGE_MS);
    await utimes(video.file, old, old);
    await hold();
    const pass = run("video");
    await launched();
    const part = (await launches())[0]!;
    const abandoned = path.join(path.dirname(part), `${crypto.randomUUID()}.part`);
    await writeFile(abandoned, "x");
    await utimes(abandoned, old, old);
    const thumbnail = path.join(b.deps.config.storageDir, (await rowOf(video.id))!.thumbnailPath!);
    expect(await cleanIncomingParts(b.deps)).toEqual({ removed: 1, failed: 0 });
    // Même une vignette écrite mais pas encore enregistrée en base (fenêtre entre les deux) : trop récente.
    await b.handle.db.update(media).set({ thumbnailPath: null }).where(eq(media.id, video.id));
    expect(await cleanOrphanFiles(b.deps)).toEqual({ removed: 0, failed: 0 });
    for (const file of [part, thumbnail, video.file]) await access(file);
    await release();
    await pass;
    expect((await job(jobId)).status).toBe("succeeded");
    // Une conversion (bornée par le bail de la tâche) est très loin de l'âge minimal des deux nettoyages.
    expect(b.deps.config.jobLeaseMs * 10).toBeLessThan(Math.min(INCOMING_PART_MAX_AGE_MS, ORPHAN_FILE_MAX_AGE_MS));
  });
});

describe("isolation", () => {
  it("une publication marquée avec l'écran d'un autre client est refusée dans la file vidéo, sans rien fabriquer ni envoyer", async () => {
    const { screen } = await loneVideoScreen();
    const from = b.mock.requests().length;
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({
        type: "publish",
        clientId: b.ids.B,
        createdByRole: "client",
        payload: { screenId: screen.id, [PUBLISH_VIDEO_KEY]: { step: "build" } },
      })
      .returning();
    expect(await run("video")).toBe(true);
    expect((await job(forged!.id)).status).toBe("failed");
    expect(await launches()).toEqual([]);
    expect(calls(WRITE, from)).toEqual([]);
    const [{ count }] = (await b.handle.db.select({ count: sql<number>`count(*)::int` }).from(media).where(eq(media.clientId, b.ids.B))) as [{ count: number }];
    expect(count).toBe(0);
  });
});
