// T117 (QA, tour 3) : l'arrêt anticipé T54 (client désactivé, publication passée
// par la file vidéo) ne vaut plus qu'AVANT la fin du passage vidéo ; ensuite la
// tâche passe par la relecture en lecture seule de `publishOnce`. Vérifié ici :
// désactivé juste après le passage vidéo, avant tout envoi → aucune écriture,
// « Envoyée » en échec, ffmpeg non relancé ; version longue fabriquée mais pas
// encore dans la playlist (premier ajout en panne) → idem ; réactivé ensuite, la
// publication repart et réussit sans refabriquer ; version longue écrite dans la
// playlist, réponse de l'ajout perdue → « Envoyée » réussie, rien n'est écrit.
// Vrai worker (deux files), base PGlite, Xibo simulé ; requêtes attribuées à SA
// tâche. Aucune date fixe : l'horloge du banc suit la vraie (TEST_AVANCE_JOURS compris).
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE } from "./jobs/publish";
import { PUBLISH_SENT_KEY, PUBLISH_VIDEO_KEY, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const SOURCE_S = 2;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;
let offset = 0;
/** Requêtes reçues par le Xibo simulé pendant les passages de chaque publication (par tâche). */
let during: Map<string, string[]>;

beforeEach(async () => {
  offset = 0;
  during = new Map();
  b = await createBench({
    publishPollMs: 10,
    publishInlineWaitMs: 2_000,
    publishRecheckMs: 10,
    publishDownloadTimeoutMs: 15 * MIN,
    screenshotWaitMs: 500,
    offlineAfterMinutes: 7 * 24 * 60,
  });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t117-qa3-"));
  const tools = await fakeTools();
  const publish = createPublishHandler({
    tools: async () => tools,
    limits: { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 },
  });
  handlers = {
    ...JOB_HANDLERS,
    publish: {
      ...publish,
      async run(r) {
        const from = b.mock.requests().length;
        try {
          return await publish.run(r);
        } finally {
          const seen = during.get(r.job.id) ?? [];
          seen.push(...requests().slice(from));
          during.set(r.job.id, seen);
        }
      },
    },
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

/** Faux ffmpeg (note chaque lancement) et faux ffprobe. */
async function fakeTools(): Promise<MediaTools> {
  const script = async (name: string, body: string) => {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(file, 0o755);
    return file;
  };
  const ffmpeg = await script("ffmpeg", `for out; do :; done\nprintf video > "$out"\necho "$out" >> '${dir}/lancements'`);
  const ffprobe = await script(
    "ffprobe",
    `echo '{"streams":[{"codec_type":"video","codec_name":"mpeg4","width":64,"height":48}],"format":{"duration":"${SOURCE_S * REPEATS}"}}'`,
  );
  return { ffmpeg, ffprobe, canEncodeH264: true };
}
const launches = async () => (await readFile(path.join(dir, "lancements"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;

const requests = () => b.mock.requests().map((r) => `${r.method} ${r.path}`);
const run = (queue: JobQueue) => runNextJob(b.deps, handlers, { queue });
async function drain(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
const advance = (ms: number) => b.shift((offset += ms));
async function recheck() {
  advance(b.deps.config.waitingRecheckMs + 1_000);
  await drain();
}
async function untilDone(jobId: string) {
  for (let i = 0; i < 10; i++) {
    await recheck();
    if (!["waiting", "pending", "running"].includes((await job(jobId)).status)) break;
    await b.deps.sleep(40);
  }
  return job(jobId);
}

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const alertsOf = (id: string) => b.handle.db.select().from(alerts).where(eq(alerts.targetId, id));
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: b.deps.now() });
const pageOf = (ctx: AccessContext, screenId: string) => getPublicationState(ctx, screenId, data);
const stepsOf = async (ctx: AccessContext, screenId: string) => (await pageOf(ctx, screenId)).steps.map((s) => s.state);

const ofJob = (jobId: string) => during.get(jobId) ?? [];
const matching = (lines: string[], pattern: RegExp) => lines.filter((line) => pattern.test(line));
/** Toute écriture dans Xibo (le jeton mis à part). */
const WRITE = /^(?!GET |POST \/api\/authorize)/;
const CAPTURE = /requestscreenshot/;
const COLLECT = /action\/collectNow$/;

const IN_XIBO = ["done", "failed", "todo"];
const NOT_SENT = ["failed", "todo", "todo"];

async function widgetsOf(screenId: string) {
  const playlistId = (await screenRow(screenId)).xiboPlaylistId!;
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).sort((x, y) => x.displayOrder - y.displayOrder);
}
const inXibo = async (screenId: string) => (await widgetsOf(screenId)).map((w) => w.mediaIds[0]!);

/** Vidéo courte de A (fichier local + média Xibo prêt) : seule dans une liste, elle demande une version longue. */
async function makeVideo() {
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name: "Ambiance", type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: SOURCE_S * 1000 })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, MAGIC.mp4());
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(row!.id),
    mediaType: "video",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "x",
    fileSize: 12_000,
    duration: SOURCE_S,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "video/mp4",
    bytes: new Uint8Array([1]),
    released: 1,
  });
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { id: row!.id, xiboMediaId };
}
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;

/** Écran 1 attribué à A, sa vidéo seule dans la liste, « Publier ». Rien n'a encore tourné. */
async function videoRequested() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await drain();
  const video = await makeVideo();
  await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: video.id }, data);
  const before = await inXibo(b.ids.screen1);
  const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
  return { video, before, jobId: j.id };
}

/** Premier passage dans la file générale (rien à fabriquer sur place), puis passage vidéo terminé. */
async function videoPassOnly(jobId: string) {
  expect(await run("general")).toBe(true);
  expect((await job(jobId)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "build", requests: null });
  expect(await run("video")).toBe(true);
  expect((await job(jobId)).payload[PUBLISH_VIDEO_KEY]).toMatchObject({ step: "done" });
  expect(await launches()).toBe(1);
}

/** Fait tourner les files jusqu'au premier échec de la tâche ; il n'y a pas de marque T58a. */
async function untilFirstFailure(jobId: string) {
  for (let i = 0; i < 10; i++) {
    if ((await job(jobId)).attempts >= 1) break;
    if (!(await run("video")) && !(await run("general"))) break;
  }
  expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1 });
  expect((await job(jobId)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
}

/** Client désactivé, puis le passage suivant (plus ancien que l'arrêt de l'écran, il passe seul). */
async function nextRunWhileInactive(jobId: string) {
  advance(1_000);
  await setActive(false);
  const from = ofJob(jobId).length;
  expect(await run("general")).toBe(true);
  expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
  return ofJob(jobId).slice(from);
}

/** Puis la suite (arrêt de l'écran, reprises) : la tâche reste close, sans alerte ni capture, message neutre. */
async function staysStopped(jobId: string) {
  await drain();
  await recheck();
  expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
  expect(matching(ofJob(jobId), CAPTURE)).toEqual([]);
  expect(matching(ofJob(jobId), COLLECT)).toEqual([]);
  expect(await alertsOf(jobId)).toEqual([]);
  expect(await pageOf(b.ctx.a, b.ids.screen1)).toMatchObject({ status: "failed", messageRef: { key: "publication.interrupted" } });
}

/** Réactivé : « Publier » repart normalement, avec la version longue déjà faite (ffmpeg non relancé). */
async function reactivatedPublishes(video: { id: string }) {
  advance(1_000);
  await setActive(true);
  await drain();
  const { job: again } = await requestPublish(b.ctx.a, b.ids.screen1, data);
  expect(await untilDone(again.id)).toMatchObject({ status: "succeeded" });
  const loop = loopOf(video.id);
  expect(loop).toBeDefined();
  expect(await inXibo(b.ids.screen1)).toEqual([loop]);
  expect(await launches()).toBe(1);
  expect(await stepsOf(b.ctx.a, b.ids.screen1)).not.toContain("failed");
}

describe("T117 QA tour 3 : client désactivé après le passage vidéo", () => {
  it("juste après le passage vidéo, avant tout envoi : aucune écriture, « Envoyée » en échec, ffmpeg non relancé", async () => {
    const { video, before, jobId } = await videoRequested();
    await videoPassOnly(jobId);
    const loop = loopOf(video.id);
    expect(loop).toBeDefined();
    expect(await inXibo(b.ids.screen1)).toEqual(before);
    const seen = await nextRunWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    await staysStopped(jobId);
    expect(matching(ofJob(jobId), /^POST \/api\/playlist\/library\/assign\//)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).not.toContain(loop);
    expect(await launches()).toBe(1);
  });

  it("puis réactivé : « Publier » repart et réussit avec la version longue déjà faite", async () => {
    const { video, jobId } = await videoRequested();
    await videoPassOnly(jobId);
    await nextRunWhileInactive(jobId);
    await staysStopped(jobId);
    await reactivatedPublishes(video);
  });

  it("version longue fabriquée mais pas encore dans la playlist (premier ajout en panne) : « Envoyée » en échec, aucune écriture ; réactivé, la publication repart", async () => {
    const { video, before, jobId } = await videoRequested();
    const spy = vi.spyOn(b.deps.xibo, "assignMediaToPlaylist").mockRejectedValueOnce(new XiboUnavailableError("Xibo en panne"));
    await untilFirstFailure(jobId);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect((await job(jobId)).payload[PUBLISH_VIDEO_KEY]).toMatchObject({ step: "done" });
    expect(await launches()).toBe(1);
    const loop = loopOf(video.id);
    expect(loop).toBeDefined();
    expect(await inXibo(b.ids.screen1)).toEqual(before);
    const seen = await nextRunWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    await staysStopped(jobId);
    expect(await inXibo(b.ids.screen1)).not.toContain(loop);
    expect(await launches()).toBe(1);
    await reactivatedPublishes(video);
  });

  it("version longue écrite dans la playlist, réponse de l'ajout perdue : « Envoyée » réussie, rien n'est écrit ni capturé", async () => {
    const { video, jobId } = await videoRequested();
    const orig = b.deps.xibo.assignMediaToPlaylist.bind(b.deps.xibo);
    const spy = vi.spyOn(b.deps.xibo, "assignMediaToPlaylist").mockImplementation(async (...args) => {
      await orig(...args);
      throw new XiboUnavailableError("Réponse perdue");
    });
    await untilFirstFailure(jobId);
    spy.mockRestore();
    expect((await job(jobId)).payload[PUBLISH_VIDEO_KEY]).toMatchObject({ step: "done" });
    const loop = loopOf(video.id);
    expect(loop).toBeDefined();
    expect(await inXibo(b.ids.screen1)).toEqual([loop]);
    const seen = await nextRunWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(IN_XIBO);
    expect(await inXibo(b.ids.screen1)).toEqual([loop]);
    // (L'arrêt de l'écran, ensuite, peut nettoyer la liste : règle T60, hors de cette tâche.)
    await staysStopped(jobId);
    expect(await launches()).toBe(1);
  });
});
