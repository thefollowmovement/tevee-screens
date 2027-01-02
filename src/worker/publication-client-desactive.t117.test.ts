// T117 : une publication d'un client désactivé n'écrit plus rien dans Xibo et ne
// prend aucune capture, même quand son attente a été effacée (écran passé hors
// ligne, 15 min dépassées) ou qu'elle est restée « hors ligne » dès l'envoi.
// L'état du client est relu au début de chaque envoi et juste avant la capture.
// Seule exception, inchangée (T58a) : la liste demandée est déjà dans Xibo, la
// publication suit l'écran sans rien renvoyer. Vrai worker (deux files), base
// PGlite, Xibo simulé ; aucune date fixe (l'horloge du banc suit la vraie).
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, NotFoundError, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screenItems, screens } from "@/server/db/schema";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PUBLISH_CLIENT_INACTIVE, PUBLISH_DOWNLOAD_TIMEOUT, PUBLISH_WAIT_KEY } from "./jobs/publish";
import { PUBLISH_SENT_KEY, type JobQueue } from "./jobs/queues";
import { runNextJob } from "./jobs/runner";
import { readExpected } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;

let b: Bench;
let data: DataAccess;
let offset = 0;

beforeEach(async () => {
  offset = 0;
  b = await createBench({
    publishPollMs: 10,
    // Assez long pour qu'un écran simulé (30 ms) finisse d'un trait ; raccourci là où il attend.
    publishInlineWaitMs: 2_000,
    publishRecheckMs: 10,
    publishDownloadTimeoutMs: 15 * MIN,
    screenshotWaitMs: 500,
    // Le Xibo simulé garde la vraie heure pour le dernier contact : l'horloge du banc avance.
    offlineAfterMinutes: 7 * 24 * 60,
  });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

const run = (queue: JobQueue) => runNextJob(b.deps, JOB_HANDLERS, { queue });
/** Les deux files jusqu'à ce qu'il ne reste rien à faire tout de suite. */
async function drain(maxRuns = 60) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
const advance = (ms: number) => b.shift((offset += ms));
/** Laisse passer le délai de reprise d'une tâche en attente, puis vide les files. */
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
const stepsOf = async (ctx: AccessContext, screenId: string) =>
  (await getPublicationState(ctx, screenId, data)).steps.map((s) => s.state);

/** Médias Xibo de la playlist de l'écran, dans l'ordre. */
async function inXibo(screenId: string) {
  const { xiboPlaylistId } = await screenRow(screenId);
  return [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === xiboPlaylistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]!);
}

const requests = () => b.mock.requests().map((r) => `${r.method} ${r.path}`);
const since = (from: number, pattern: RegExp) => requests().slice(from).filter((line) => pattern.test(line));
/** Toute écriture dans Xibo (le jeton mis à part). */
const WRITE = /^(?!GET |POST \/api\/authorize)/;
const CAPTURE = /requestscreenshot/;
/** Écritures de la liste elle-même (ajouts, retraits, durées, périodes, ordre). */
const LIST_WRITE = /^(POST .*library\/assign|POST .*playlist\/order|DELETE .*playlist\/widget|PUT .*playlist\/widget)/;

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

/** Écran prêt pour ce client (préparation passée jusqu'au bout). */
async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await drain();
}

/** Remplace toute la liste de l'écran par cette image (sans « Publier »). */
async function replaceList(ctx: AccessContext, screenId: string, mediaId: string) {
  const items = await b.handle.db.select().from(screenItems).where(eq(screenItems.screenId, screenId));
  for (const item of items) await removeScreenItem(ctx, item.id, data);
  await addScreenItem(ctx, screenId, { mediaId }, data);
}

/** Écran 1 de A hors ligne, `first` publiée : la tâche attend l'écran, sa liste est dans Xibo. */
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

/** Puis le gérant change la liste et clique « Publier » : la liste demandée n'est PAS dans Xibo. */
async function changedAndRequested() {
  const sent = await sentWhileOffline();
  const second = await makeImage(b.ids.A, "seconde.png");
  await replaceList(b.ctx.a, b.ids.screen1, second.id);
  expect((await requestPublish(b.ctx.a, b.ids.screen1, data)).job.id).toBe(sent.jobId);
  return { ...sent, second };
}

/** Désactive A et laisse passer l'arrêt de ses écrans (la publication, en attente, n'est pas encore due). */
async function deactivateA() {
  await setActive(false);
  await drain();
  return b.mock.requests().length;
}

/** Reprises jusqu'à la fin de la publication (le Xibo simulé « télécharge » en temps réel). */
async function untilDone(jobId: string) {
  for (let i = 0; i < 10; i++) {
    await recheck();
    if (!["waiting", "pending", "running"].includes((await job(jobId)).status)) break;
    await b.deps.sleep(40);
  }
  return job(jobId);
}

const INTERRUPTED = { status: "failed", canRetry: true, messageRef: { key: "publication.interrupted" } };

describe("T117 : client désactivé avant un nouvel envoi, attente effacée ou jamais commencée", () => {
  it("écran hors ligne à l'envoi, nouvelle liste demandée, client désactivé, écran revenu : aucune écriture, aucune capture, échec sans alerte", async () => {
    const { first, jobId } = await changedAndRequested();
    const from = await deactivateA();
    online();
    await recheck();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(since(from, WRITE)).toEqual([]);
    expect(since(from, CAPTURE)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([first.xiboMediaId]);
    expect(await alertsOf(jobId)).toEqual([]);
    expect((await screenRow(b.ids.screen1)).lastScreenshotAt).toBeNull();
    // La liste demandée n'est jamais partie : « Envoyée » en échec, texte neutre (T59).
    expect(await getPublicationState(b.ctx.a, b.ids.screen1, data)).toMatchObject(INTERRUPTED);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["failed", "todo", "todo"]);
  });

  it.each(["nouvelle liste demandée", "liste demandée déjà dans Xibo"])(
    "15 min dépassées, client désactivé avant le nouvel essai (%s) : la liste n'est jamais renvoyée, aucune capture",
    async (kind) => {
      b.deps.config.publishInlineWaitMs = 20;
      await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const first = await makeImage(b.ids.A, "premiere.png");
      await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: first.id }, data);
      hold();
      const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
      await drain();
      expect(await job(j.id)).toMatchObject({ status: "waiting" });
      expect((await job(j.id)).payload[PUBLISH_WAIT_KEY]).toBeDefined();
      // 15 min dépassées : attente effacée, nouvel essai prévu.
      advance(15 * MIN + 1_000);
      expect(await run("general")).toBe(true);
      expect(await job(j.id)).toMatchObject({ status: "pending", attempts: 1, error: PUBLISH_DOWNLOAD_TIMEOUT });
      expect((await job(j.id)).payload[PUBLISH_WAIT_KEY]).toBeUndefined();
      if (kind === "nouvelle liste demandée") {
        await replaceList(b.ctx.a, b.ids.screen1, (await makeImage(b.ids.A, "seconde.png")).id);
        await requestPublish(b.ctx.a, b.ids.screen1, data);
      }
      // La publication, plus ancienne, passe avant l'arrêt de l'écran : client déjà désactivé.
      await setActive(false);
      const from = b.mock.requests().length;
      expect(await run("general")).toBe(true);
      expect(since(from, LIST_WRITE)).toEqual([]);
      if (kind === "nouvelle liste demandée") {
        // Ni liste, ni collectNow, ni capture : échec sans alerte.
        expect(since(from, WRITE)).toEqual([]);
        expect(await job(j.id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
      }
      await drain();
      for (let i = 0; i < 3; i++) await recheck();
      expect(await job(j.id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
      expect(since(from, LIST_WRITE)).toEqual([]);
      expect(since(from, CAPTURE)).toEqual([]);
      expect(await inXibo(b.ids.screen1)).toEqual([first.xiboMediaId]);
      expect(await alertsOf(j.id)).toEqual([]);
      expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(
        kind === "nouvelle liste demandée" ? ["failed", "todo", "todo"] : ["done", "failed", "todo"],
      );
    },
  );

  it("client désactivé pendant l'attente sur place, écran qui a fini de télécharger : pas de capture, échec sans alerte", async () => {
    b.deps.config.publishPollMs = 20;
    b.deps.config.publishInlineWaitMs = 3_000;
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const first = await makeImage(b.ids.A, "premiere.png");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: first.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    // Désactivé à la première pause de l'attente sur place, juste après collectNow.
    let collected = false;
    let deactivated = false;
    const collectNow = b.deps.xibo.collectNow.bind(b.deps.xibo);
    vi.spyOn(b.deps.xibo, "collectNow").mockImplementation(async (id) => {
      const result = await collectNow(id);
      collected = true;
      return result;
    });
    const sleep = b.deps.sleep;
    b.deps.sleep = async (ms) => {
      if (collected && !deactivated) {
        deactivated = true;
        await setActive(false);
      }
      return sleep(ms);
    };
    const from = b.mock.requests().length;
    expect(await run("general")).toBe(true);
    b.deps.sleep = sleep;
    expect(deactivated).toBe(true);
    expect(await job(j.id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    // L'écran avait bien tout téléchargé : seule la capture manque.
    expect(b.mock.state.displays.get(1)!.mediaInventoryStatus).toBe(1);
    expect(since(from, CAPTURE)).toEqual([]);
    expect((await job(j.id)).payload[PUBLISH_WAIT_KEY]).toBeUndefined();
    await drain();
    expect(since(from, CAPTURE)).toEqual([]);
    expect((await screenRow(b.ids.screen1)).lastScreenshotAt).toBeNull();
    expect(await alertsOf(j.id)).toEqual([]);
    expect(await getPublicationState(b.ctx.a, b.ids.screen1, data)).toMatchObject(INTERRUPTED);
    // La liste est dans Xibo : « Envoyée » et « Téléchargée » restent réussies.
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["done", "done", "failed"]);
    expect(await inXibo(b.ids.screen1)).toEqual([first.xiboMediaId]);
  });

  it("désactivé puis réactivé avant la reprise : la publication continue et réussit avec la liste demandée", async () => {
    const { second, jobId } = await changedAndRequested();
    await setActive(false);
    await setActive(true);
    await drain();
    online();
    const done = await untilDone(jobId);
    expect(done).toMatchObject({ status: "succeeded" });
    expect(await inXibo(b.ids.screen1)).toEqual([second.xiboMediaId]);
    expect((await screenRow(b.ids.screen1)).lastScreenshotAt).not.toBeNull();
    expect((await readExpected(b.handle.db, b.ids.screen1, b.deps.now()))?.publishedItems).toMatchObject([
      { xiboMediaId: second.xiboMediaId },
    ]);
  });
});

describe("T117, tour 2 : envoi d'un passage précédent sans marque, client désactivé avant le nouvel essai", () => {
  /** Écran 1 de A en ligne, `names` demandés ; `assign` remplace l'ajout dans Xibo (n° d'appel, original). */
  async function failedPass(names: string[], assign: (call: number, orig: () => Promise<unknown>) => Promise<unknown>) {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const images: Awaited<ReturnType<typeof makeImage>>[] = [];
    for (const name of names) {
      const image = await makeImage(b.ids.A, name);
      await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id }, data);
      images.push(image);
    }
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    const orig = b.deps.xibo.assignMediaToPlaylist.bind(b.deps.xibo);
    let call = 0;
    const spy = vi
      .spyOn(b.deps.xibo, "assignMediaToPlaylist")
      .mockImplementation(async (...args) => (await assign((call += 1), () => orig(...args))) as Awaited<ReturnType<typeof orig>>);
    expect(await run("general")).toBe(true);
    spy.mockRestore();
    expect(await job(j.id)).toMatchObject({ status: "pending", attempts: 1 });
    expect((await job(j.id)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
    advance(1_000);
    await setActive(false);
    return { images, jobId: j.id, from: b.mock.requests().length };
  }

  /** Le nouvel essai passe seul (plus ancien que l'arrêt de l'écran) : il n'écrit rien dans Xibo. */
  async function stopped(jobId: string, from: number) {
    expect(await run("general")).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(since(from, WRITE)).toEqual([]);
    await drain();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(await alertsOf(jobId)).toEqual([]);
    // (L'arrêt de l'écran, lui, peut nettoyer la liste : règle T60, hors de cette tâche.)
    expect(since(from, CAPTURE)).toEqual([]);
    expect(await getPublicationState(b.ctx.a, b.ids.screen1, data)).toMatchObject(INTERRUPTED);
  }

  it("réponse perdue sur l'ajout (fait dans Xibo) : la playlist relue sans rien écrire est la liste demandée, « Envoyée » réussie", async () => {
    const { images, jobId, from } = await failedPass(["premiere.png"], async (_call, orig) => {
      await orig();
      throw new XiboUnavailableError("Réponse perdue");
    });
    expect(await inXibo(b.ids.screen1)).toEqual([images[0]!.xiboMediaId]);
    await stopped(jobId, from);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["done", "failed", "todo"]);
    expect(await inXibo(b.ids.screen1)).toEqual([images[0]!.xiboMediaId]);
  });

  it("liste à moitié écrite (panne au 2e ajout) : rien n'est complété, « Envoyée » en échec", async () => {
    const { images, jobId, from } = await failedPass(["premiere.png", "seconde.png"], async (call, orig) => {
      if (call === 2) throw new XiboUnavailableError("Xibo en panne");
      return orig();
    });
    expect(await inXibo(b.ids.screen1)).toEqual([images[0]!.xiboMediaId]);
    await stopped(jobId, from);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["failed", "todo", "todo"]);
    expect(await inXibo(b.ids.screen1)).toEqual([images[0]!.xiboMediaId]);
  });

  it("Xibo illisible au moment de la relecture : « Envoyée » en échec, rien n'est écrit", async () => {
    const { jobId, from } = await failedPass(["premiere.png"], async (_call, orig) => {
      await orig();
      throw new XiboUnavailableError("Réponse perdue");
    });
    b.mock.control({ type: "http", path: "/api/playlist", status: 500, times: 1 });
    await stopped(jobId, from);
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["failed", "todo", "todo"]);
  });
});

describe("T117 : cas T58a inchangé (liste demandée déjà dans Xibo)", () => {
  it("écran hors ligne, client désactivé : la publication attend l'écran sans rien renvoyer ; écran revenu, elle se termine", async () => {
    const { first, jobId } = await sentWhileOffline();
    const before = await getPublicationState(b.ctx.a, b.ids.screen1, data);
    expect(before).toMatchObject({ status: "waiting", messageRef: { key: "publication.waitingOffline" } });
    const from = await deactivateA();
    await recheck();
    await recheck();
    expect(await getPublicationState(b.ctx.a, b.ids.screen1, data)).toEqual(before);
    expect(since(from, WRITE)).toEqual([]);
    online();
    const done = await untilDone(jobId);
    expect(done).toMatchObject({ status: "succeeded" });
    expect(since(from, LIST_WRITE)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([first.xiboMediaId]);
    expect((await readExpected(b.handle.db, b.ids.screen1, b.deps.now()))?.publishedItems).toMatchObject([
      { xiboMediaId: first.xiboMediaId },
    ]);
    expect(await alertsOf(jobId)).toEqual([]);
  });

  it("liste modifiée sans « Publier », client désactivé : la modification ne part plus dans Xibo ; « Publié » pour la liste demandée", async () => {
    const { first, jobId } = await sentWhileOffline();
    const second = await makeImage(b.ids.A, "seconde.png");
    await replaceList(b.ctx.a, b.ids.screen1, second.id);
    const from = await deactivateA();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "waiting" });
    expect(since(from, WRITE)).toEqual([]);
    online();
    expect(await untilDone(jobId)).toMatchObject({ status: "succeeded" });
    expect(since(from, LIST_WRITE)).toEqual([]);
    expect(await inXibo(b.ids.screen1)).toEqual([first.xiboMediaId]);
    expect((await readExpected(b.handle.db, b.ids.screen1, b.deps.now()))?.publishedItems).toMatchObject([
      { xiboMediaId: first.xiboMediaId },
    ]);
  });
});

describe("T117 : isolation et réactivation", () => {
  it("un autre client actif publie normalement pendant ce temps ; rien de A ne part", async () => {
    const { first, jobId } = await changedAndRequested();
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const { xiboPlaylistId: playlistA, xiboDisplayGroupId: groupA } = await screenRow(b.ids.screen1);
    const widgetsOfA = [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistA).map((w) => w.widgetId);
    expect(widgetsOfA).toHaveLength(1);
    const from = await deactivateA();
    // B publie une fois A désactivé ; les deux publications passent dans les mêmes reprises.
    const own = await makeImage(b.ids.B, "pain.png");
    await addScreenItem(b.ctx.b, b.ids.screen2, { mediaId: own.id }, data);
    const { job: ofB } = await requestPublish(b.ctx.b, b.ids.screen2, data);
    online();
    online(2);
    expect(await untilDone(ofB.id)).toMatchObject({ status: "succeeded" });
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(await inXibo(b.ids.screen2)).toEqual([own.xiboMediaId]);
    expect(await inXibo(b.ids.screen1)).toEqual([first.xiboMediaId]);
    // Aucune écriture sur la liste, le groupe ou l'écran de A ; celles de B ont bien eu lieu.
    expect(since(from, new RegExp(`^POST .*playlist/(library/assign|order)/${playlistA}$`))).toEqual([]);
    expect(since(from, new RegExp(`^(DELETE|PUT) .*playlist/widget/${widgetsOfA[0]}(/|$)`))).toEqual([]);
    expect(since(from, new RegExp(`displaygroup/${groupA}/action/collectNow$`))).toEqual([]);
    expect(since(from, /requestscreenshot\/1$/)).toEqual([]);
    expect(since(from, LIST_WRITE).length).toBeGreaterThan(0);
    expect(since(from, /requestscreenshot\/2$/).length).toBeGreaterThan(0);
    expect((await screenRow(b.ids.screen2)).lastScreenshotAt).not.toBeNull();
    expect(await getPublicationState(b.ctx.b, b.ids.screen2, data)).toMatchObject({ status: "succeeded" });
    // Le gérant de B ne voit rien de la publication de A.
    await expect(getPublicationState(b.ctx.b, b.ids.screen1, data)).rejects.toThrow(NotFoundError);
  });

  it("client réactivé : la remise en service garde ce qui est dans Xibo, puis « Publier sur l'écran » met la dernière liste demandée", async () => {
    const { first, second, jobId } = await changedAndRequested();
    await deactivateA();
    online();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    await setActive(true);
    await drain();
    // T58c : la liste publiée reste à l'écran, rien de neuf n'est envoyé par la remise en service.
    const prepared = await b.handle.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "prepare_screen"), eq(jobs.clientId, b.ids.A)))
      .orderBy(jobs.createdAt, jobs.id);
    expect(prepared.at(-1)).toMatchObject({ status: "succeeded" });
    expect(await inXibo(b.ids.screen1)).toEqual([first.xiboMediaId]);
    expect(await getPublicationState(b.ctx.a, b.ids.screen1, data)).toMatchObject(INTERRUPTED);
    const { job: again } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    expect(again.id).not.toBe(jobId);
    await drain();
    expect(await untilDone(again.id)).toMatchObject({ status: "succeeded" });
    expect(await inXibo(b.ids.screen1)).toEqual([second.xiboMediaId]);
    expect((await readExpected(b.handle.db, b.ids.screen1, b.deps.now()))?.publishedItems).toMatchObject([
      { xiboMediaId: second.xiboMediaId },
    ]);
  });
});
