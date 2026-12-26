// T117 (QA, tour 2) : la relecture en LECTURE SEULE de la playlist d'un client
// désactivé (`requestedListInXibo`). Un premier passage a commencé l'envoi sans
// poser la marque T58a (collectNow en panne, ajout dont la réponse s'est perdue,
// écriture en panne), puis le client est désactivé avant le nouvel essai.
// Vérifié ici : ce chemin n'écrit JAMAIS dans Xibo (widget à recréer, widget en
// trop, durée, ordre, période, média en conversion, vidéo seule à fabriquer,
// ménage des versions longues), il tient une lecture lente, en panne ou un jeton
// expiré, il ne lit que la playlist du client de la tâche, et il compare les
// périodes au changement d'heure sans rien renvoyer. Vrai worker (deux files),
// base PGlite, Xibo simulé ; chaque requête est attribuée à SA tâche. Aucune date
// fixe : l'horloge du banc suit la vraie (TEST_AVANCE_JOURS compris).
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screenItems, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { formatXiboDate, XiboUnavailableError } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE } from "./jobs/publish";
import { PUBLISH_SENT_KEY, PUBLISH_VIDEO_KEY, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const HOUR = 60 * MIN;
const SOURCE_S = 2;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;
let offset = 0;
/** Requêtes reçues par le Xibo simulé pendant les passages de chaque publication (par tâche). */
let during: Map<string, string[]>;
/** Tâche de publication en cours d'exécution (pour attribuer les lectures espionnées). */
let current: string | null;

beforeEach(async () => {
  offset = 0;
  during = new Map();
  current = null;
  b = await createBench({
    publishPollMs: 10,
    publishInlineWaitMs: 2_000,
    publishRecheckMs: 10,
    publishDownloadTimeoutMs: 15 * MIN,
    screenshotWaitMs: 500,
    offlineAfterMinutes: 7 * 24 * 60,
  });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t117-qa2-"));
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
        current = r.job.id;
        try {
          return await publish.run(r);
        } finally {
          current = null;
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
const online = (displayId = 1) => b.mock.control({ type: "displayOnline", displayId });
const pageOf = (ctx: AccessContext, screenId: string) => getPublicationState(ctx, screenId, data);
const stepsOf = async (ctx: AccessContext, screenId: string) => (await pageOf(ctx, screenId)).steps.map((s) => s.state);

const ofJob = (jobId: string) => during.get(jobId) ?? [];
const matching = (lines: string[], pattern: RegExp) => lines.filter((line) => pattern.test(line));
/** Toute écriture dans Xibo (le jeton mis à part). */
const WRITE = /^(?!GET |POST \/api\/authorize)/;
const CAPTURE = /requestscreenshot/;
const COLLECT = /action\/collectNow$/;

/** Étapes de la page : liste dans Xibo (« Envoyée » réussie) ou pas envoyée. */
const IN_XIBO = ["done", "failed", "todo"];
const NOT_SENT = ["failed", "todo", "todo"];

async function playlistOf(screenId: string) {
  return (await screenRow(screenId)).xiboPlaylistId!;
}
async function widgetsOf(screenId: string) {
  const playlistId = await playlistOf(screenId);
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).sort((x, y) => x.displayOrder - y.displayOrder);
}
const inXibo = async (screenId: string) => (await widgetsOf(screenId)).map((w) => w.mediaIds[0]!);

async function makeImage(clientId: string, name: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return row!;
}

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

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await drain();
}

async function replaceList(ctx: AccessContext, screenId: string, mediaId: string) {
  const items = await b.handle.db.select().from(screenItems).where(eq(screenItems.screenId, screenId));
  for (const item of items) await removeScreenItem(ctx, item.id, data);
  await addScreenItem(ctx, screenId, { mediaId }, data);
}

async function failCollectOnce(screenId = b.ids.screen1) {
  const { xiboDisplayGroupId } = await screenRow(screenId);
  b.mock.control({ type: "http", path: `/api/displaygroup/${xiboDisplayGroupId}/action/collectNow`, status: 500, times: 1 });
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

/** Écran 1 de A en ligne, `names` publiés, collectNow en panne : liste entière dans Xibo, sans marque. */
async function sentNotCollected(...names: string[]) {
  await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const images: Awaited<ReturnType<typeof makeImage>>[] = [];
  for (const name of names) {
    const image = await makeImage(b.ids.A, name);
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id }, data);
    images.push(image);
  }
  const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
  await failCollectOnce();
  await untilFirstFailure(j.id);
  expect(await inXibo(b.ids.screen1)).toEqual(images.map((i) => i.xiboMediaId));
  return { images, jobId: j.id };
}

/**
 * Client désactivé, puis le nouvel essai (plus ancien que l'arrêt de l'écran, il passe seul).
 * Renvoie les requêtes de CE passage (et seulement lui).
 */
async function retryWhileInactive(jobId: string) {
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
  expect(await alertsOf(jobId)).toEqual([]);
  expect(await pageOf(b.ctx.a, b.ids.screen1)).toMatchObject({ status: "failed", messageRef: { key: "publication.interrupted" } });
}

describe("T117 QA tour 2 : la relecture n'écrit jamais dans Xibo", () => {
  it("widget retiré à la main dans Xibo avant le nouvel essai : rien n'est recréé, « Envoyée » en échec", async () => {
    const { jobId } = await sentNotCollected("premiere.png");
    for (const w of await widgetsOf(b.ids.screen1)) b.mock.state.widgets.delete(w.widgetId);
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    // La relecture a bien eu lieu (elle seule peut savoir que la liste n'y est plus).
    expect(matching(seen, /^GET \/api\/playlist/).length).toBeGreaterThan(0);
    expect(await inXibo(b.ids.screen1)).toEqual([]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    await staysStopped(jobId);
  });

  it("widget ajouté à la main dans la playlist : il n'est pas retiré, « Envoyée » en échec", async () => {
    const { images, jobId } = await sentNotCollected("premiere.png");
    const extra = await makeImage(b.ids.A, "a-la-main.png");
    const playlistId = await playlistOf(b.ids.screen1);
    const widgetId = nextId(b.mock.state, "widget");
    b.mock.state.widgets.set(widgetId, {
      widgetId,
      playlistId,
      type: "image",
      name: null,
      duration: 10,
      useDuration: 1,
      displayOrder: 2,
      fromDt: null,
      toDt: null,
      deleteOnExpiry: 0,
      mediaIds: [extra.xiboMediaId!],
    });
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([images[0]!.xiboMediaId, extra.xiboMediaId]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    await staysStopped(jobId);
  });

  it("durée changée à la main dans Xibo : elle n'est pas remise, « Envoyée » en échec", async () => {
    const { jobId } = await sentNotCollected("premiere.png");
    const [w] = await widgetsOf(b.ids.screen1);
    w!.duration = 42;
    w!.useDuration = 1;
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect((await widgetsOf(b.ids.screen1))[0]).toMatchObject({ duration: 42 });
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    await staysStopped(jobId);
  });

  it("ordre inversé à la main dans Xibo : il n'est pas remis, « Envoyée » en échec", async () => {
    const { images, jobId } = await sentNotCollected("premiere.png", "seconde.png");
    const [w1, w2] = await widgetsOf(b.ids.screen1);
    [w1!.displayOrder, w2!.displayOrder] = [w2!.displayOrder, w1!.displayOrder];
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([images[1]!.xiboMediaId, images[0]!.xiboMediaId]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    await staysStopped(jobId);
  });

  it("image ajoutée et « Publier », encore en conversion dans Xibo : rien n'est écrit, la tâche n'attend pas le média, « Envoyée » en échec", async () => {
    const { images, jobId } = await sentNotCollected("premiere.png");
    const heavy = await makeImage(b.ids.A, "lourde.png");
    b.mock.control({ type: "mediaReleased", mediaId: heavy.xiboMediaId!, released: 0 });
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: heavy.id }, data);
    expect((await requestPublish(b.ctx.a, b.ids.screen1, data)).job.id).toBe(jobId);
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([images[0]!.xiboMediaId]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    // Média prêt ensuite : la tâche close ne repart pas pour lui.
    const total = ofJob(jobId).length;
    b.mock.control({ type: "mediaReleased", mediaId: heavy.xiboMediaId!, released: 1 });
    await staysStopped(jobId);
    expect(ofJob(jobId).slice(total)).toEqual([]);
  });

  it("vidéo seule à la place (version longue à fabriquer) et « Publier » : rien n'est fabriqué ni envoyé, pas de passage par la file vidéo", async () => {
    const { images, jobId } = await sentNotCollected("premiere.png");
    const video = await makeVideo();
    await replaceList(b.ctx.a, b.ids.screen1, video.id);
    expect((await requestPublish(b.ctx.a, b.ids.screen1, data)).job.id).toBe(jobId);
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect((await job(jobId)).payload[PUBLISH_VIDEO_KEY]).toBeUndefined();
    expect(await inXibo(b.ids.screen1)).toEqual([images[0]!.xiboMediaId]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    // (L'arrêt de l'écran, ensuite, peut nettoyer la liste : règle T60, hors de cette tâche.)
    await staysStopped(jobId);
    expect(await launches()).toBe(0);
    expect(loopOf(video.id)).toBeUndefined();
    expect(matching(ofJob(jobId), /^POST \/api\/library$/)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).not.toContain(video.xiboMediaId);
  });

  it("version longue devenue inutile : la relecture n'en fait pas le ménage ; réactivé, « Publier » le fait", async () => {
    const { jobId } = await sentNotCollected("premiere.png");
    // Version longue d'une vidéo de A qui n'est plus dans aucune liste (apparue après le premier passage).
    const video = await makeVideo();
    const loop = nextId(b.mock.state, "media");
    b.mock.state.media.set(loop, {
      mediaId: loop,
      name: xiboLoopMediaName(video.id),
      mediaType: "video",
      storedAs: `${loop}.bin`,
      fileName: "x",
      fileSize: 12_000,
      duration: SOURCE_S * REPEATS,
      retired: 0,
      folderId: 1,
      tags: null,
      contentType: "video/mp4",
      bytes: new Uint8Array([1]),
      released: 1,
    });
    await b.handle.db.update(media).set({ loopXiboMediaId: loop }).where(eq(media.id, video.id));
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(IN_XIBO);
    await staysStopped(jobId);
    expect(matching(ofJob(jobId), /^DELETE \/api\/library\//)).toEqual([]);
    expect(b.mock.state.media.has(loop)).toBe(true);
    // Témoin : le même ménage est bien fait par un envoi normal (le banc n'est pas trompeur).
    advance(1_000);
    await setActive(true);
    await drain();
    const { job: again } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    expect(await untilDone(again.id)).toMatchObject({ status: "succeeded" });
    expect(matching(ofJob(again.id), new RegExp(`^DELETE /api/library/${loop}$`))).toHaveLength(1);
  });
});

describe("T117 QA tour 2 : lecture de Xibo lente, en panne, jeton expiré", () => {
  it("lecture lente (sous le délai) : la liste est reconnue, « Envoyée » réussie, rien n'est écrit", async () => {
    const { jobId } = await sentNotCollected("premiere.png");
    b.mock.control({ type: "http", path: "/api/playlist", method: "GET", delayMs: 400, times: 10 });
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(IN_XIBO);
    await staysStopped(jobId);
  });

  it("lecture plus lente que le délai du client Xibo : « Envoyée » en échec, tâche close (pas de nouvel essai), sans alerte", async () => {
    const { jobId } = await sentNotCollected("premiere.png");
    b.mock.control({ type: "http", path: "/api/playlist", method: "GET", delayMs: 1_500, times: 10 });
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await job(jobId)).toMatchObject({ attempts: 1 });
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    b.mock.clearFaults();
    await staysStopped(jobId);
  });

  it("Xibo en panne pour toutes les lectures : « Envoyée » en échec, la tâche ne boucle pas, sans alerte ni écriture", async () => {
    const { jobId } = await sentNotCollected("premiere.png");
    b.mock.control({ type: "http", path: "/api/*", method: "GET", status: 500, times: 50 });
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    const total = ofJob(jobId).length;
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed", attempts: 1 });
    b.mock.clearFaults();
    await staysStopped(jobId);
    expect(ofJob(jobId).slice(total)).toEqual([]);
  });

  it("coupure réseau sur la lecture de la playlist : « Envoyée » en échec, rien n'est écrit", async () => {
    const { jobId } = await sentNotCollected("premiere.png");
    b.mock.control({ type: "http", path: "/api/playlist", method: "GET", network: true, times: 10 });
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    b.mock.clearFaults();
    await staysStopped(jobId);
  });

  it("jeton expiré : nouveau jeton demandé, la liste est reconnue, « Envoyée » réussie, aucune écriture", async () => {
    const { jobId } = await sentNotCollected("premiere.png");
    b.mock.control({ type: "expireTokens" });
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(matching(seen, /^POST \/api\/authorize/).length).toBeGreaterThan(0);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(IN_XIBO);
    await staysStopped(jobId);
  });
});

describe("T117 QA tour 2 : liste à moitié écrite par le passage précédent", () => {
  it("retraits à moitié faits (2e retrait en panne) : rien n'est retiré ni ajouté, « Envoyée » en échec", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const one = await makeImage(b.ids.A, "un.png");
    const two = await makeImage(b.ids.A, "deux.png");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: one.id }, data);
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: two.id }, data);
    const { job: first } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    expect(await untilDone(first.id)).toMatchObject({ status: "succeeded" });
    const three = await makeImage(b.ids.A, "trois.png");
    await replaceList(b.ctx.a, b.ids.screen1, three.id);
    const [, w2] = await widgetsOf(b.ids.screen1);
    advance(1_000);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    b.mock.control({ type: "http", path: `/api/playlist/widget/${w2!.widgetId}`, method: "DELETE", status: 500, times: 1 });
    await untilFirstFailure(j.id);
    expect(await inXibo(b.ids.screen1)).toEqual([two.xiboMediaId]);
    const seen = await retryWhileInactive(j.id);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([two.xiboMediaId]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    await staysStopped(j.id);
  });

  it("ajout fait, période pas encore posée (panne) : la période n'est pas posée, « Envoyée » en échec", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const image = await makeImage(b.ids.A, "promo.png");
    const fromAt = new Date(b.deps.now().getTime() + 24 * HOUR);
    const toAt = new Date(b.deps.now().getTime() + 72 * HOUR);
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id, fromAt, toAt }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    b.mock.control({ type: "http", path: "/api/playlist/widget/*", method: "PUT", status: 500, times: 1 });
    await untilFirstFailure(j.id);
    expect(await inXibo(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect((await widgetsOf(b.ids.screen1))[0]).toMatchObject({ fromDt: null, toDt: null });
    const seen = await retryWhileInactive(j.id);
    expect(matching(seen, WRITE)).toEqual([]);
    expect((await widgetsOf(b.ids.screen1))[0]).toMatchObject({ fromDt: null, toDt: null });
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    await staysStopped(j.id);
  });
});

/** Dernier dimanche du mois (0 = janvier), à l'heure UTC donnée. */
function lastSundayUtc(year: number, monthIndex: number, hours: number, minutes: number): Date {
  const d = new Date(Date.UTC(year, monthIndex + 1, 0, hours, minutes));
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d;
}

describe("T117 QA tour 2 : périodes au changement d'heure de Paris", () => {
  /** Image de A diffusée du dimanche du passage à l'heure d'été (03:30) au dimanche d'octobre (02:30 ambiguë). */
  async function dstSentNotCollected() {
    const year = b.deps.now().getUTCFullYear() + 1;
    const fromAt = lastSundayUtc(year, 2, 1, 30);
    const toAt = lastSundayUtc(year, 9, 0, 30);
    expect(formatXiboDate(fromAt, "Europe/Paris")).toMatch(/-03-\d\d 03:30:00$/);
    expect(formatXiboDate(toAt, "Europe/Paris")).toMatch(/-10-\d\d 02:30:00$/);
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const image = await makeImage(b.ids.A, "ete.png");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id, fromAt, toAt }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    await failCollectOnce();
    await untilFirstFailure(j.id);
    expect((await widgetsOf(b.ids.screen1))[0]).toMatchObject({
      fromDt: formatXiboDate(fromAt, "Europe/Paris"),
      toDt: formatXiboDate(toAt, "Europe/Paris"),
    });
    return { fromAt, toAt, jobId: j.id };
  }

  it("période mars → octobre déjà posée : la relecture la reconnaît sans rien renvoyer, « Envoyée » réussie", async () => {
    const { jobId } = await dstSentNotCollected();
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(IN_XIBO);
    await staysStopped(jobId);
  });

  it("fin de période décalée d'une heure à la main (l'autre 02:30 d'octobre) : rien n'est corrigé, « Envoyée » en échec", async () => {
    const { toAt, jobId } = await dstSentNotCollected();
    const [w] = await widgetsOf(b.ids.screen1);
    // Deux heures plus tard en UTC = 03:30 à Paris (heure d'hiver), sans ambiguïté.
    const shifted = formatXiboDate(new Date(toAt.getTime() + 2 * HOUR), "Europe/Paris");
    expect(shifted).toMatch(/-10-\d\d 03:30:00$/);
    w!.toDt = shifted;
    const seen = await retryWhileInactive(jobId);
    expect(matching(seen, WRITE)).toEqual([]);
    expect((await widgetsOf(b.ids.screen1))[0]).toMatchObject({ toDt: shifted });
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(NOT_SENT);
    await staysStopped(jobId);
  });
});

describe("T117 QA tour 2 : deux clients", () => {
  it("la relecture de A ne lit que la playlist et les médias de A ; B, actif, publie normalement pendant ce temps", async () => {
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    online(2);
    const { images, jobId } = await sentNotCollected("menu.png");
    const imageB = await makeImage(b.ids.B, "pain.png");
    await addScreenItem(b.ctx.b, b.ids.screen2, { mediaId: imageB.id }, data);
    const playlistA = await playlistOf(b.ids.screen1);
    const { xiboPlaylistId: playlistB, xiboDisplayGroupId: groupB } = await screenRow(b.ids.screen2);
    // Lectures faites par chaque tâche de publication (filtres passés au client Xibo).
    const reads: { jobId: string | null; method: string; filter: unknown }[] = [];
    for (const method of ["listPlaylists", "listMedia", "listDisplays"] as const) {
      const xibo = b.deps.xibo as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const orig = xibo[method]!.bind(b.deps.xibo);
      vi.spyOn(xibo, method).mockImplementation(async (...args: unknown[]) => {
        reads.push({ jobId: current, method, filter: args[0] });
        return orig(...args);
      });
    }
    const seen = await retryWhileInactive(jobId);
    const { job: ofB } = await requestPublish(b.ctx.b, b.ids.screen2, data);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(IN_XIBO);
    const ofA = reads.filter((r) => r.jobId === jobId);
    expect(ofA.filter((r) => r.method === "listPlaylists").length).toBeGreaterThan(0);
    for (const r of ofA.filter((x) => x.method === "listPlaylists")) expect(r.filter).toMatchObject({ playlistId: playlistA });
    for (const r of ofA) {
      expect(JSON.stringify(r.filter ?? null)).not.toContain(String(imageB.xiboMediaId));
      if (r.method === "listDisplays") expect(r.filter).toMatchObject({ displayId: 1 });
    }
    expect(matching(seen, new RegExp(`/(${playlistB}|${groupB})(/|$)`))).toEqual([]);
    expect(await untilDone(ofB.id)).toMatchObject({ status: "succeeded" });
    expect(matching(ofJob(ofB.id), new RegExp(`library/assign/${playlistB}$`))).toHaveLength(1);
    expect(matching(ofJob(ofB.id), new RegExp(`displaygroup/${groupB}/action/collectNow$`))).toHaveLength(1);
    expect(matching(ofJob(ofB.id), /requestscreenshot\/2$/)).toHaveLength(1);
    expect(await inXibo(b.ids.screen2)).toEqual([imageB.xiboMediaId]);
    expect(await pageOf(b.ctx.b, b.ids.screen2)).toMatchObject({ status: "succeeded" });
    // L'espace de B ne voit rien de la publication de A.
    await expect(pageOf(b.ctx.b, b.ids.screen1)).rejects.toThrow();
    expect(images).toHaveLength(1);
    await staysStopped(jobId);
  });
});

describe("T117 QA tour 2 : vidéo seule publiée en version longue", () => {
  it("version longue fabriquée et écrite dans la playlist, collectNow en panne, client désactivé : « Envoyée » n'est pas en échec", async () => {
    // Critère (1) : la liste demandée par ce compteur est dans Xibo (la version longue de la vidéo) ;
    // jamais « échec d'envoi » pour une liste qui est dans Xibo (leçon T58a).
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeVideo();
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: video.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    await failCollectOnce();
    await untilFirstFailure(j.id);
    expect(await launches()).toBe(1);
    const loop = loopOf(video.id);
    expect(loop).toBeDefined();
    expect(await inXibo(b.ids.screen1)).toEqual([loop]);
    const seen = await retryWhileInactive(j.id);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(matching(seen, COLLECT)).toEqual([]);
    expect(await launches()).toBe(1);
    expect(await inXibo(b.ids.screen1)).toEqual([loop]);
    expect((await stepsOf(b.ctx.a, b.ids.screen1))[0]).not.toBe("failed");
    await staysStopped(j.id);
  });
});

describe("T117 QA tour 2 : réponse perdue sur l'ajout puis relecture", () => {
  it("le widget retrouvé par la relecture est enregistré pour l'écran de A seulement ; réactivé, « Publier » ne crée aucun doublon", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const image = await makeImage(b.ids.A, "premiere.png");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    const orig = b.deps.xibo.assignMediaToPlaylist.bind(b.deps.xibo);
    const spy = vi.spyOn(b.deps.xibo, "assignMediaToPlaylist").mockImplementation(async (...args) => {
      await orig(...args);
      throw new XiboUnavailableError("Réponse perdue");
    });
    await untilFirstFailure(j.id);
    spy.mockRestore();
    const [item] = await b.handle.db.select().from(screenItems).where(eq(screenItems.screenId, b.ids.screen1));
    expect(item!.xiboWidgetId).toBeNull();
    const seen = await retryWhileInactive(j.id);
    expect(matching(seen, WRITE)).toEqual([]);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(IN_XIBO);
    const [w] = await widgetsOf(b.ids.screen1);
    const [after] = await b.handle.db.select().from(screenItems).where(eq(screenItems.screenId, b.ids.screen1));
    expect(after!.xiboWidgetId).toBe(w!.widgetId);
    expect(await b.handle.db.select().from(screenItems).where(eq(screenItems.screenId, b.ids.screen2))).toEqual([]);
    await staysStopped(j.id);
    advance(1_000);
    await setActive(true);
    await drain();
    const { job: again } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    expect(await untilDone(again.id)).toMatchObject({ status: "succeeded" });
    expect(await inXibo(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(matching(ofJob(again.id), COLLECT)).toHaveLength(1);
  });
});
