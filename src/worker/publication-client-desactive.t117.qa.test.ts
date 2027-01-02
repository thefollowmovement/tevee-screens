// T117 (QA) : cas limites d'une publication dont le client est désactivé.
// Désactivation à chaque point de la publication (avant l'envoi, pendant
// l'envoi, entre l'envoi et collectNow, pendant l'attente sur place, juste avant
// la capture d'une reprise, pendant l'attente d'un média en préparation),
// réactivation à chaque point, deux clients en même temps, changement d'heure,
// « Publier » répété pendant la désactivation, page du commerçant.
// Vrai worker (deux files), base PGlite, Xibo simulé. Chaque requête reçue par
// le Xibo simulé pendant un passage de publication est attribuée à SA tâche
// (gestionnaire enveloppé) : les écritures des tâches d'arrêt ou de remise en
// service de l'écran ne sont jamais comptées comme celles de la publication.
// Aucune date fixe : l'horloge du banc suit la vraie (TEST_AVANCE_JOURS compris).
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { translate } from "@/i18n";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screenItems, screens, type JobStep } from "@/server/db/schema";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { publicationState, type PublicationState } from "@/server/publish/state";
import { assignScreen } from "@/server/screens/assignment";
import { formatXiboDate } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PUBLISH_CLIENT_INACTIVE, PUBLISH_DOWNLOAD_TIMEOUT, PUBLISH_WAIT_KEY } from "./jobs/publish";
import { PUBLISH_SENT_KEY, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { readExpected } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;

let b: Bench;
let data: DataAccess;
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
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

const requests = () => b.mock.requests().map((r) => `${r.method} ${r.path}`);

const basePublish = JOB_HANDLERS.publish!;
const tracked: JobHandlers = {
  ...JOB_HANDLERS,
  publish: {
    ...basePublish,
    async run(r) {
      const from = b.mock.requests().length;
      try {
        return await basePublish.run(r);
      } finally {
        const seen = during.get(r.job.id) ?? [];
        seen.push(...requests().slice(from));
        during.set(r.job.id, seen);
      }
    },
  },
};

const run = (queue: JobQueue) => runNextJob(b.deps, tracked, { queue });
async function drain(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
const advance = (ms: number) => b.shift((offset += ms));
async function recheck() {
  advance(b.deps.config.waitingRecheckMs + 1_000);
  await drain();
}

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const alertsOf = (id: string) => b.handle.db.select().from(alerts).where(eq(alerts.targetId, id));
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: b.deps.now() });
const online = (displayId = 1) => b.mock.control({ type: "displayOnline", displayId });
const offline = (displayId = 1) => b.mock.control({ type: "displayOffline", displayId });
const hold = (displayId = 1) => b.mock.control({ type: "mediaInventoryStatus", displayId, status: 2, hold: true });
const release = (displayId = 1) => b.mock.control({ type: "mediaInventoryStatus", displayId, status: 1, hold: false });
const pageOf = (ctx: AccessContext, screenId: string) => getPublicationState(ctx, screenId, data);
const stepsOf = async (ctx: AccessContext, screenId: string) => (await pageOf(ctx, screenId)).steps.map((s) => s.state);

/** Requêtes de cette publication (tous ses passages). */
const ofJob = (jobId: string) => during.get(jobId) ?? [];
const matching = (lines: string[], pattern: RegExp) => lines.filter((line) => pattern.test(line));
/** Toute écriture dans Xibo (le jeton mis à part). */
const WRITE = /^(?!GET |POST \/api\/authorize)/;
const CAPTURE = /requestscreenshot/;
const COLLECT = /action\/collectNow$/;
const LIST_WRITE = /^(POST .*library\/assign|POST .*playlist\/order|DELETE .*playlist\/widget|PUT .*playlist\/widget)/;
const EXPIRY = /^PUT .*playlist\/widget\/\d+\/expiry$/;

async function inXibo(screenId: string) {
  const { xiboPlaylistId } = await screenRow(screenId);
  return [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === xiboPlaylistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]!);
}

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

async function untilDone(jobId: string) {
  for (let i = 0; i < 10; i++) {
    await recheck();
    if (!["waiting", "pending", "running"].includes((await job(jobId)).status)) break;
    await b.deps.sleep(40);
  }
  return job(jobId);
}

/** Écran 1 de A prêt, `names` dans la liste, « Publier » demandé (la tâche n'est pas encore prise). */
async function requested(...names: string[]) {
  await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const images: Awaited<ReturnType<typeof makeImage>>[] = [];
  for (const name of names) {
    const image = await makeImage(b.ids.A, name);
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id }, data);
    images.push(image);
  }
  const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
  // Les tâches d'arrêt demandées ensuite sont plus récentes que la publication.
  advance(1_000);
  return { images, jobId: j.id };
}

/** Écran 1 hors ligne, `first` publiée (liste dans Xibo, marque T58a), la tâche attend l'écran. */
async function sentWhileOffline() {
  await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const first = await makeImage(b.ids.A, "premiere.png");
  await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: first.id }, data);
  offline();
  const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
  await drain();
  expect(await job(j.id)).toMatchObject({ status: "waiting", payload: { [PUBLISH_SENT_KEY]: { requests: null } } });
  expect(await inXibo(b.ids.screen1)).toEqual([first.xiboMediaId]);
  return { first, jobId: j.id };
}

const INTERRUPTED_TEXT = translate("fr", "publication.interrupted");
/** Jargon ou promesse qui ne doit jamais apparaître sur la page d'une publication arrêtée par l'équipe. */
const JARGON = /xibo|collect|playlist|widget|display|http|\b[45]\d\d\b|PUBLISH_|undefined|null|prévenue|n'a pas pu être envoyé/i;

/** Page : publication arrêtée, message neutre, sans jargon, « Réessayer » proposé. */
function expectInterrupted(state: PublicationState) {
  expect(state).toMatchObject({ status: "failed", canRetry: true, messageRef: { key: "publication.interrupted" } });
  expect(state.message).toBe(INTERRUPTED_TEXT);
  expect(state.message).not.toMatch(JARGON);
}

/** Leçon T58a : la liste demandée est dans Xibo → jamais « Envoyée » en échec. */
async function expectNoSendFailureIfInXibo(screenId: string, ctx: AccessContext, expectedInXibo: number[]) {
  expect(await inXibo(screenId)).toEqual(expectedInXibo);
  expect((await stepsOf(ctx, screenId))[0]).not.toBe("failed");
}

/** Désactive A une seule fois, juste après le premier appel de `assignMediaToPlaylist`. */
function deactivateAfterFirstAssign(action: () => Promise<unknown> = () => setActive(false)) {
  const orig = b.deps.xibo.assignMediaToPlaylist.bind(b.deps.xibo);
  const state = { done: false };
  vi.spyOn(b.deps.xibo, "assignMediaToPlaylist").mockImplementation(async (playlistId, input) => {
    const result = await orig(playlistId, input);
    if (!state.done) {
      state.done = true;
      await action();
    }
    return result;
  });
  return state;
}

/** Lance `action` une seule fois, juste après une lecture de l'écran, quand `armed()` est vrai. */
function afterDisplayRead(armed: () => boolean, action: () => Promise<unknown>) {
  const orig = b.deps.xibo.listDisplays.bind(b.deps.xibo);
  const state = { done: false };
  vi.spyOn(b.deps.xibo, "listDisplays").mockImplementation(async (filter) => {
    const result = await orig(filter);
    if (!state.done && armed()) {
      state.done = true;
      await action();
    }
    return result;
  });
  return state;
}

/** Lance `action` une seule fois, à la première pause du worker après `armed()`. */
function atNextSleep(armed: () => boolean, action: () => Promise<unknown>) {
  const sleep = b.deps.sleep;
  const state = { done: false, restore: () => (b.deps.sleep = sleep) };
  b.deps.sleep = async (ms) => {
    if (!state.done && armed()) {
      state.done = true;
      await action();
    }
    return sleep(ms);
  };
  return state;
}

/** Vrai dès que le Xibo simulé a reçu un collectNow pour le groupe de l'écran 1. */
async function collectedFlag() {
  const { xiboDisplayGroupId } = await screenRow(b.ids.screen1);
  const from = b.mock.requests().length;
  return () => requests().slice(from).some((line) => line.endsWith(`displaygroup/${xiboDisplayGroupId}/action/collectNow`));
}

describe("T117 QA : désactivation à chaque point de la publication", () => {
  it("avant l'envoi (tâche jamais prise), Xibo en panne en plus : la publication n'appelle pas Xibo du tout, échec sans alerte", async () => {
    const { jobId } = await requested("premiere.png");
    await setActive(false);
    // Panne totale de Xibo : la publication ne doit même pas s'en apercevoir (rien à lui demander).
    b.mock.control({ type: "http", path: "/api/*", status: 500 });
    await drain();
    b.mock.clearFaults();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE, attempts: 0 });
    expect(ofJob(jobId)).toEqual([]);
    await recheck();
    await recheck();
    expect(ofJob(jobId)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([]);
    expect(await alertsOf(jobId)).toEqual([]);
    expect((await screenRow(b.ids.screen1)).lastScreenshotAt).toBeNull();
    expect((await screenRow(b.ids.screen1)).publishedItems).toBeNull();
    expectInterrupted(await pageOf(b.ctx.a, b.ids.screen1));
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["failed", "todo", "todo"]);
  });

  it("pendant l'envoi de la liste (après le premier ajout) : liste complète dans Xibo, aucun collectNow (T166), aucune capture, « Envoyée » réussie", async () => {
    const { images, jobId } = await requested("premiere.png", "seconde.png");
    const hook = deactivateAfterFirstAssign();
    expect(await run("general")).toBe(true);
    expect(hook.done).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    // T166 : le client est relu juste avant collectNow (ancienne limite (2) de T117) ; la capture, jamais.
    expect(matching(ofJob(jobId), COLLECT)).toEqual([]);
    expect(matching(ofJob(jobId), CAPTURE)).toEqual([]);
    expect((await job(jobId)).payload[PUBLISH_WAIT_KEY]).toBeUndefined();
    const sent = ofJob(jobId).length;
    await drain();
    await recheck();
    expect(ofJob(jobId)).toHaveLength(sent);
    expect((await screenRow(b.ids.screen1)).lastScreenshotAt).toBeNull();
    expect(await alertsOf(jobId)).toEqual([]);
    // La liste est entière dans Xibo (jamais une demi-liste) et c'est elle qui est comparée ensuite.
    await expectNoSendFailureIfInXibo(b.ids.screen1, b.ctx.a, images.map((i) => i.xiboMediaId!));
    // « Ce qui est publié » suit ce qui est dans Xibo (les écarts restent comparables).
    expect((await screenRow(b.ids.screen1)).publishedItems).toMatchObject(images.map((i) => ({ mediaId: i.id })));
    expectInterrupted(await pageOf(b.ctx.a, b.ids.screen1));
    // T166 : arrêté avant collectNow, l'écran n'a pas été prévenu : « Téléchargée » en échec.
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["done", "failed", "todo"]);
  });

  it("entre l'envoi et collectNow (pendant la lecture de l'écran) : aucun collectNow (T166), aucune capture, « Envoyée » réussie", async () => {
    const { images, jobId } = await requested("premiere.png");
    const hook = afterDisplayRead(
      () => requests().some((line) => /library\/assign/.test(line)),
      () => setActive(false),
    );
    expect(await run("general")).toBe(true);
    expect(hook.done).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(matching(ofJob(jobId), COLLECT)).toEqual([]);
    expect(matching(ofJob(jobId), CAPTURE)).toEqual([]);
    await drain();
    expect(matching(ofJob(jobId), CAPTURE)).toEqual([]);
    expect((await screenRow(b.ids.screen1)).lastScreenshotAt).toBeNull();
    expect(await alertsOf(jobId)).toEqual([]);
    await expectNoSendFailureIfInXibo(b.ids.screen1, b.ctx.a, [images[0]!.xiboMediaId!]);
    expectInterrupted(await pageOf(b.ctx.a, b.ids.screen1));
    // T166 : arrêté avant collectNow, l'écran n'a pas été prévenu : « Téléchargée » en échec.
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["done", "failed", "todo"]);
  });

  it("pendant l'attente sur place, écran encore en téléchargement : à la reprise, ni renvoi ni capture ; « Téléchargée » en échec", async () => {
    b.deps.config.publishInlineWaitMs = 200;
    const { images, jobId } = await requested("premiere.png");
    hold();
    const collected = await collectedFlag();
    const hook = atNextSleep(collected, () => setActive(false));
    expect(await run("general")).toBe(true);
    hook.restore();
    expect(hook.done).toBe(true);
    // L'écran n'a pas fini : la tâche rend la main, l'attente est enregistrée.
    expect(await job(jobId)).toMatchObject({ status: "waiting" });
    expect((await job(jobId)).payload[PUBLISH_WAIT_KEY]).toBeDefined();
    const sent = ofJob(jobId).length;
    release();
    await recheck();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    // Après la désactivation : la reprise ne fait que lire, rien n'est écrit ni capturé.
    expect(matching(ofJob(jobId).slice(sent), WRITE)).toEqual([]);
    expect(matching(ofJob(jobId), CAPTURE)).toEqual([]);
    expect((await screenRow(b.ids.screen1)).lastScreenshotAt).toBeNull();
    expect(await alertsOf(jobId)).toEqual([]);
    await expectNoSendFailureIfInXibo(b.ids.screen1, b.ctx.a, [images[0]!.xiboMediaId!]);
    expectInterrupted(await pageOf(b.ctx.a, b.ids.screen1));
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["done", "failed", "todo"]);
  });

  it("juste avant la capture d'une reprise (client encore actif au début du passage) : pas de capture, aucune écriture", async () => {
    b.deps.config.publishInlineWaitMs = 30;
    const { images, jobId } = await requested("premiere.png");
    hold();
    expect(await run("general")).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "waiting" });
    expect((await job(jobId)).payload[PUBLISH_WAIT_KEY]).toBeDefined();
    const sent = ofJob(jobId).length;
    expect(matching(ofJob(jobId), COLLECT)).toHaveLength(1);
    // L'écran a fini ; la reprise relit l'état du client (actif), puis il est désactivé pendant sa lecture de l'écran.
    release();
    await b.deps.sleep(60);
    const hook = afterDisplayRead(
      () => true,
      () => setActive(false),
    );
    advance(1_000);
    expect(await run("general")).toBe(true);
    expect(hook.done).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(matching(ofJob(jobId).slice(sent), WRITE)).toEqual([]);
    expect(matching(ofJob(jobId), CAPTURE)).toEqual([]);
    expect((await job(jobId)).payload[PUBLISH_WAIT_KEY]).toBeUndefined();
    vi.restoreAllMocks();
    await drain();
    expect(matching(ofJob(jobId), CAPTURE)).toEqual([]);
    expect((await screenRow(b.ids.screen1)).lastScreenshotAt).toBeNull();
    expect(await alertsOf(jobId)).toEqual([]);
    await expectNoSendFailureIfInXibo(b.ids.screen1, b.ctx.a, [images[0]!.xiboMediaId!]);
    expectInterrupted(await pageOf(b.ctx.a, b.ids.screen1));
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["done", "done", "failed"]);
  });

  it("pendant l'attente d'un média en préparation dans Xibo : média prêt ensuite, rien n'est envoyé, « Envoyée » en échec", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const image = await makeImage(b.ids.A, "lourde.png");
    b.mock.control({ type: "mediaReleased", mediaId: image.xiboMediaId!, released: 0 });
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    await drain();
    expect(await job(j.id)).toMatchObject({ status: "waiting" });
    expect(matching(ofJob(j.id), WRITE)).toEqual([]);
    await setActive(false);
    b.mock.control({ type: "mediaReleased", mediaId: image.xiboMediaId!, released: 1 });
    await recheck();
    await recheck();
    expect(await job(j.id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(matching(ofJob(j.id), WRITE)).toEqual([]);
    expect(matching(ofJob(j.id), CAPTURE)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([]);
    expect(await alertsOf(j.id)).toEqual([]);
    expectInterrupted(await pageOf(b.ctx.a, b.ids.screen1));
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["failed", "todo", "todo"]);
  });
});

describe("T117 QA : réactivation à chaque point", () => {
  // T166 : désactivé pendant l'envoi, la publication s'arrête avant collectNow (aucune attente sur place) ;
  // la désactivation est donc faite juste après collectNow (cas « réactivé pendant l'envoi » : publication-desactive.t166).
  it("désactivé juste après collectNow, réactivé avant la fin de l'attente sur place : la capture est prise, « Publié »", async () => {
    b.deps.config.publishPollMs = 20;
    const { images, jobId } = await requested("premiere.png");
    const collect = b.deps.xibo.collectNow.bind(b.deps.xibo);
    vi.spyOn(b.deps.xibo, "collectNow").mockImplementationOnce(async (groupId) => {
      await collect(groupId);
      await setActive(false);
    });
    const collected = await collectedFlag();
    const back = atNextSleep(collected, () => setActive(true));
    expect(await run("general")).toBe(true);
    back.restore();
    expect(back.done).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "succeeded" });
    expect(matching(ofJob(jobId), CAPTURE)).toHaveLength(1);
    expect((await screenRow(b.ids.screen1)).lastScreenshotAt).not.toBeNull();
    expect(await inXibo(b.ids.screen1)).toEqual([images[0]!.xiboMediaId]);
    expect(await pageOf(b.ctx.a, b.ids.screen1)).toMatchObject({ status: "succeeded" });
  });

  it("15 min dépassées, désactivé puis réactivé avant le nouvel essai : la nouvelle liste demandée part et la publication réussit", async () => {
    b.deps.config.publishInlineWaitMs = 20;
    const { images, jobId } = await requested("premiere.png");
    hold();
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "waiting" });
    advance(15 * MIN + 1_000);
    expect(await run("general")).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1, error: PUBLISH_DOWNLOAD_TIMEOUT });
    const second = await makeImage(b.ids.A, "seconde.png");
    await replaceList(b.ctx.a, b.ids.screen1, second.id);
    await requestPublish(b.ctx.a, b.ids.screen1, data);
    advance(1_000);
    await setActive(false);
    advance(1_000);
    await setActive(true);
    release();
    const done = await untilDone(jobId);
    expect(done).toMatchObject({ status: "succeeded" });
    expect(await inXibo(b.ids.screen1)).toEqual([second.xiboMediaId]);
    expect(images[0]!.xiboMediaId).not.toBe(second.xiboMediaId);
    expect(matching(ofJob(jobId), CAPTURE).length).toBeGreaterThan(0);
    expect((await readExpected(b.handle.db, b.ids.screen1, b.deps.now()))?.publishedItems).toMatchObject([
      { xiboMediaId: second.xiboMediaId },
    ]);
    expect(await alertsOf(jobId)).toEqual([]);
  });

  it("média en préparation, désactivé puis réactivé pendant l'attente : la publication continue et réussit", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const image = await makeImage(b.ids.A, "lourde.png");
    b.mock.control({ type: "mediaReleased", mediaId: image.xiboMediaId!, released: 0 });
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    await drain();
    expect(await job(j.id)).toMatchObject({ status: "waiting" });
    await setActive(false);
    advance(1_000);
    await setActive(true);
    b.mock.control({ type: "mediaReleased", mediaId: image.xiboMediaId!, released: 1 });
    expect(await untilDone(j.id)).toMatchObject({ status: "succeeded" });
    expect(await inXibo(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(matching(ofJob(j.id), CAPTURE).length).toBeGreaterThan(0);
  });

  it("arrêtée avant l'envoi puis client réactivé : la tâche arrêtée ne repart pas seule ; « Publier » met la dernière liste demandée", async () => {
    const { images, jobId } = await requested("premiere.png");
    await setActive(false);
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    // Pendant la désactivation, le gérant change encore sa liste (sans pouvoir publier).
    const second = await makeImage(b.ids.A, "seconde.png");
    await replaceList(b.ctx.a, b.ids.screen1, second.id);
    advance(1_000);
    await setActive(true);
    await drain();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(ofJob(jobId)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([]);
    const prepared = await b.handle.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "prepare_screen"), eq(jobs.clientId, b.ids.A)))
      .orderBy(jobs.createdAt, jobs.id);
    expect(prepared.at(-1)).toMatchObject({ status: "succeeded" });
    const { job: again } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    expect(again.id).not.toBe(jobId);
    expect(await untilDone(again.id)).toMatchObject({ status: "succeeded" });
    expect(await inXibo(b.ids.screen1)).toEqual([second.xiboMediaId]);
    expect(await inXibo(b.ids.screen1)).not.toContain(images[0]!.xiboMediaId);
    expect(await pageOf(b.ctx.a, b.ids.screen1)).toMatchObject({ status: "succeeded" });
  });
});

describe("T117 QA : deux clients en même temps", () => {
  it("A et B en file, A désactivé : la publication de A n'appelle pas Xibo, celle de B écrit, synchronise et capture", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    online(2);
    const imageA = await makeImage(b.ids.A, "menu.png");
    const imageB = await makeImage(b.ids.B, "pain.png");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: imageA.id }, data);
    await addScreenItem(b.ctx.b, b.ids.screen2, { mediaId: imageB.id }, data);
    const { job: ofA } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    advance(1_000);
    const { job: ofB } = await requestPublish(b.ctx.b, b.ids.screen2, data);
    advance(1_000);
    await setActive(false);
    await drain();
    expect(await untilDone(ofB.id)).toMatchObject({ status: "succeeded" });
    expect(await job(ofA.id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(ofJob(ofA.id)).toEqual([]);
    const { xiboPlaylistId: playlistB, xiboDisplayGroupId: groupB } = await screenRow(b.ids.screen2);
    expect(matching(ofJob(ofB.id), new RegExp(`library/assign/${playlistB}$`))).toHaveLength(1);
    expect(matching(ofJob(ofB.id), new RegExp(`displaygroup/${groupB}/action/collectNow$`))).toHaveLength(1);
    expect(matching(ofJob(ofB.id), /requestscreenshot\/2$/)).toHaveLength(1);
    expect(await inXibo(b.ids.screen1)).toEqual([]);
    expect(await inXibo(b.ids.screen2)).toEqual([imageB.xiboMediaId]);
    expectInterrupted(await pageOf(b.ctx.a, b.ids.screen1));
    expect(await pageOf(b.ctx.b, b.ids.screen2)).toMatchObject({ status: "succeeded" });
    expect(await alertsOf(ofA.id)).toEqual([]);
  });

  it("A désactivé PENDANT l'envoi de B : B n'en est pas touché (capture prise) ; la publication de A, en file ensuite, n'appelle pas Xibo", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    online(2);
    const imageA = await makeImage(b.ids.A, "menu.png");
    const imageB = await makeImage(b.ids.B, "pain.png");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: imageA.id }, data);
    await addScreenItem(b.ctx.b, b.ids.screen2, { mediaId: imageB.id }, data);
    const { job: ofB } = await requestPublish(b.ctx.b, b.ids.screen2, data);
    advance(1_000);
    const { job: ofA } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    advance(1_000);
    const hook = deactivateAfterFirstAssign();
    expect(await run("general")).toBe(true);
    expect(hook.done).toBe(true);
    expect(await job(ofB.id)).toMatchObject({ status: "succeeded" });
    expect(matching(ofJob(ofB.id), /requestscreenshot\/2$/)).toHaveLength(1);
    vi.restoreAllMocks();
    await drain();
    expect(await job(ofA.id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(ofJob(ofA.id)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([]);
    expect(await inXibo(b.ids.screen2)).toEqual([imageB.xiboMediaId]);
    expect((await screenRow(b.ids.screen2)).lastScreenshotAt).not.toBeNull();
    expect((await screenRow(b.ids.screen1)).lastScreenshotAt).toBeNull();
  });
});

/** Dernier dimanche du mois (0 = janvier), à l'heure UTC donnée. */
function lastSundayUtc(year: number, monthIndex: number, hours: number, minutes: number): Date {
  const d = new Date(Date.UTC(year, monthIndex + 1, 0, hours, minutes));
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d;
}

describe("T117 QA : dates au changement d'heure de Paris", () => {
  it("période de mars (après le saut) à octobre (02:30 ambiguë) : rien n'est écrit pour le client désactivé ; réactivé, « Publier » pose les dates exactes une fois", async () => {
    const year = b.deps.now().getUTCFullYear() + 1;
    // Dernier dimanche de mars, 01:30 UTC = 03:30 à Paris (02:00 → 03:00 vient de passer).
    const fromAt = lastSundayUtc(year, 2, 1, 30);
    // Dernier dimanche d'octobre, 00:30 UTC = première des deux 02:30 de Paris.
    const toAt = lastSundayUtc(year, 9, 0, 30);
    expect(formatXiboDate(fromAt, "Europe/Paris")).toMatch(/-03-\d\d 03:30:00$/);
    expect(formatXiboDate(toAt, "Europe/Paris")).toMatch(/-10-\d\d 02:30:00$/);
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const image = await makeImage(b.ids.A, "ete.png");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id, fromAt, toAt }, data);
    const { job: first } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    advance(1_000);
    await setActive(false);
    await drain();
    expect(await job(first.id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(ofJob(first.id)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([]);
    advance(1_000);
    await setActive(true);
    await drain();
    const { job: again } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    expect(await untilDone(again.id)).toMatchObject({ status: "succeeded" });
    expect(matching(ofJob(again.id), EXPIRY)).toHaveLength(1);
    const { xiboPlaylistId } = await screenRow(b.ids.screen1);
    const widgets = [...b.mock.state.widgets.values()].filter((w) => w.playlistId === xiboPlaylistId);
    expect(widgets).toHaveLength(1);
    expect(widgets[0]).toMatchObject({
      mediaIds: [image.xiboMediaId],
      fromDt: formatXiboDate(fromAt, "Europe/Paris"),
      toDt: formatXiboDate(toAt, "Europe/Paris"),
    });
    // Republier sans rien changer : l'heure ambiguë ne fait rien renvoyer.
    advance(1_000);
    const { job: third } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    expect(await untilDone(third.id)).toMatchObject({ status: "succeeded" });
    expect(matching(ofJob(third.id), LIST_WRITE)).toEqual([]);
  });
});

describe("T117 QA : « Publier » répété pendant la désactivation", () => {
  it("liste déjà dans Xibo, « Publier » recliqué trois fois sans rien changer : rien n'est écrit, la publication suit l'écran et se termine", async () => {
    const { first, jobId } = await sentWhileOffline();
    await setActive(false);
    await drain();
    const from = ofJob(jobId).length;
    for (let i = 0; i < 3; i++) {
      expect((await requestPublish(b.ctx.a, b.ids.screen1, data)).job.id).toBe(jobId);
      await recheck();
      expect((await pageOf(b.ctx.a, b.ids.screen1)).status).not.toBe("failed");
    }
    expect(await job(jobId)).toMatchObject({ status: "waiting" });
    expect(matching(ofJob(jobId).slice(from), WRITE)).toEqual([]);
    online();
    expect(await untilDone(jobId)).toMatchObject({ status: "succeeded" });
    expect(matching(ofJob(jobId).slice(from), LIST_WRITE)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([first.xiboMediaId]);
    expect(await pageOf(b.ctx.a, b.ids.screen1)).toMatchObject({ status: "succeeded" });
    expect(await alertsOf(jobId)).toEqual([]);
  });

  it("liste changée et « Publier » répété : rien n'est écrit, puis chaque nouvelle demande s'arrête sans appeler Xibo ; réactivé, la dernière liste part", async () => {
    const { first, jobId } = await sentWhileOffline();
    const second = await makeImage(b.ids.A, "seconde.png");
    await replaceList(b.ctx.a, b.ids.screen1, second.id);
    await requestPublish(b.ctx.a, b.ids.screen1, data);
    await setActive(false);
    await drain();
    const from = ofJob(jobId).length;
    await requestPublish(b.ctx.a, b.ids.screen1, data);
    online();
    await recheck();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(ofJob(jobId).slice(from)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([first.xiboMediaId]);
    // Nouvelles demandes une fois la tâche close (gérant resté sur sa page) : chacune s'arrête sans rien demander à Xibo.
    const third = await makeImage(b.ids.A, "troisieme.png");
    await replaceList(b.ctx.a, b.ids.screen1, third.id);
    const stopped: string[] = [];
    for (let i = 0; i < 2; i++) {
      advance(1_000);
      const { job: next } = await requestPublish(b.ctx.a, b.ids.screen1, data);
      expect(next.id).not.toBe(jobId);
      await drain();
      expect(await job(next.id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
      expect(ofJob(next.id)).toEqual([]);
      expect(await alertsOf(next.id)).toEqual([]);
      stopped.push(next.id);
    }
    expect(new Set(stopped).size).toBe(2);
    expect(await inXibo(b.ids.screen1)).toEqual([first.xiboMediaId]);
    expect((await screenRow(b.ids.screen1)).lastScreenshotAt).toBeNull();
    expectInterrupted(await pageOf(b.ctx.a, b.ids.screen1));
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["failed", "todo", "todo"]);
    advance(1_000);
    await setActive(true);
    await drain();
    const { job: last } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    expect(await untilDone(last.id)).toMatchObject({ status: "succeeded" });
    expect(await inXibo(b.ids.screen1)).toEqual([third.xiboMediaId]);
  });
});

describe("T117 QA : page du commerçant", () => {
  const step = (key: string, status: JobStep["status"]): JobStep => ({ key, label: key, status });
  const cases: { label: string; steps: JobStep[] }[] = [
    { label: "« Envoyée » en échec", steps: [step("sent", "failed")] },
    { label: "« Téléchargée » en échec", steps: [step("sent", "succeeded"), step("downloaded", "failed")] },
    {
      label: "capture en échec",
      steps: [step("sent", "succeeded"), step("downloaded", "succeeded"), step("confirmed", "failed")],
    },
    { label: "étape restée « en cours »", steps: [step("sent", "succeeded"), step("downloaded", "running")] },
    { label: "sans étape", steps: [] },
  ];
  it.each(cases)("$label : toujours « interrompue par une intervention de l'équipe Tevee », sans jargon, jamais « équipe prévenue »", ({ steps }) => {
    const variants = [PUBLISH_CLIENT_INACTIVE, PUBLISH_CLIENT_INACTIVE.replace(/\u00a0/g, " ")];
    for (const error of variants) {
      for (const teamNotified of [false, true]) {
        const state = publicationState(
          { id: "j", status: "failed", steps, createdAt: new Date(), finishedAt: new Date(), startedAt: new Date(), error },
          teamNotified,
        );
        expectInterrupted(state);
        expect(state.steps.map((s) => s.state)).not.toContain("in_progress");
      }
    }
  });

  it("les étapes posées par le worker : « Envoyée » en échec seulement quand la liste demandée n'est pas dans Xibo", async () => {
    // Pas partie (désactivé avant l'envoi).
    const { jobId } = await requested("premiere.png");
    await setActive(false);
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "failed" });
    expect(await inXibo(b.ids.screen1)).toEqual([]);
    expect((await stepsOf(b.ctx.a, b.ids.screen1))[0]).toBe("failed");
    // L'espace de B ne montre rien de cette publication.
    await expect(pageOf(b.ctx.b, b.ids.screen1)).rejects.toThrow();
  });

  it("collectNow en panne après l'envoi, client désactivé avant le nouvel essai : rien n'est renvoyé ni capturé, message neutre", async () => {
    const { images, jobId } = await requested("premiere.png");
    const { xiboDisplayGroupId } = await screenRow(b.ids.screen1);
    b.mock.control({ type: "http", path: `/api/displaygroup/${xiboDisplayGroupId}/action/collectNow`, status: 500, times: 1 });
    expect(await run("general")).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1 });
    expect(await inXibo(b.ids.screen1)).toEqual([images[0]!.xiboMediaId]);
    const sent = ofJob(jobId).length;
    advance(1_000);
    await setActive(false);
    await drain();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    // T117 tour 2, décision du Chef : lectures permises (relecture de la playlist) ; aucune écriture, aucun collectNow, aucune capture.
    expect(matching(ofJob(jobId).slice(sent), WRITE)).toEqual([]);
    expect(matching(ofJob(jobId).slice(sent), COLLECT)).toEqual([]);
    expect(matching(ofJob(jobId), CAPTURE)).toEqual([]);
    expect(await alertsOf(jobId)).toEqual([]);
    expectInterrupted(await pageOf(b.ctx.a, b.ids.screen1));
  });

  it("collectNow en panne après l'envoi, client désactivé avant le nouvel essai : la liste demandée est dans Xibo, « Envoyée » n'est pas en échec", async () => {
    // Critère (1) de T117 : « si la liste demandée par ce compteur est déjà dans Xibo (envoyée par un
    // passage précédent), l'étape « Envoyée » reste réussie ». Ici le premier passage a écrit toute la
    // liste ; seul collectNow a échoué (la marque PUBLISH_SENT_KEY n'est posée qu'après lui).
    const { images, jobId } = await requested("premiere.png");
    const { xiboDisplayGroupId } = await screenRow(b.ids.screen1);
    b.mock.control({ type: "http", path: `/api/displaygroup/${xiboDisplayGroupId}/action/collectNow`, status: 500, times: 1 });
    expect(await run("general")).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1 });
    advance(1_000);
    await setActive(false);
    await drain();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    await expectNoSendFailureIfInXibo(b.ids.screen1, b.ctx.a, [images[0]!.xiboMediaId!]);
  });
});
