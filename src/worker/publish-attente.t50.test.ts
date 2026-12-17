// T50 : pendant « Téléchargée par l'écran », la publication rend la main au
// lieu d'attendre sur place. Contre le Xibo simulé : reprise sans rien
// renvoyer, limite de 15 min, nouvelle demande pendant l'attente, attente
// abîmée en base, écran hors ligne ou retiré, client désactivé, arrêt du
// worker, et les autres clients servis pendant ce temps (vraie boucle).
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, NotFoundError, PUBLISH_REQUESTS_KEY, type DataAccess } from "@/server/auth";
import { setClientActive } from "@/server/admin/management";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { addScreenItem, getPendingChanges, getPublicationState, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import {
  PUBLISH_CLIENT_INACTIVE,
  PUBLISH_DOWNLOAD_TIMEOUT,
  PUBLISH_DOWNLOADING,
  PUBLISH_OFFLINE,
  PUBLISH_WAIT_KEY,
} from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { createWorkerLoop } from "./loop";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const RECHECK = 10_000;

let b: Bench;
let data: DataAccess;
let offset = 0;
/** Avance l'horloge du worker et de la base (T38). */
const advance = (ms: number) => b.shift((offset += ms));

beforeEach(async () => {
  offset = 0;
  b = await createBench({
    jobRetryBaseMs: 0,
    publishPollMs: 1,
    publishInlineWaitMs: 3,
    publishRecheckMs: RECHECK,
    publishDownloadTimeoutMs: 15 * MIN,
    screenshotWaitMs: 500,
    // Le Xibo simulé garde la vraie heure pour le dernier contact : sans cela,
    // avancer l'horloge du banc rendrait l'écran « hors ligne ».
    offlineAfterMinutes: 24 * 60,
  });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const waitOf = async (id: string) => (await job(id)).payload[PUBLISH_WAIT_KEY] as { since: string; requests: unknown } | undefined;
const alertsOf = (id: string) => b.handle.db.select().from(alerts).where(eq(alerts.targetId, id));
const widgetsOf = (playlistId: number) =>
  [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).sort((x, y) => x.displayOrder - y.displayOrder);
const calls = (pattern: RegExp, since = 0) =>
  b.mock
    .requests()
    .slice(since)
    .map((r) => `${r.method} ${r.path}`)
    .filter((line) => pattern.test(line));
const COLLECT = /^POST .*\/action\/collectNow$/;
const CAPTURE = /requestscreenshot/;
/** Toute écriture dans Xibo (le jeton mis à part). */
const WRITE = /^(?!GET |POST \/api\/authorize)/;

const hold = (displayId = 1) => b.mock.control({ type: "mediaInventoryStatus", displayId, status: 2, hold: true });
const release = (displayId = 1) => b.mock.control({ type: "mediaInventoryStatus", displayId, status: 1, hold: false });

/** L'écran simulé a fini de télécharger (30 ms réelles après un collectNow, l'horloge du banc n'y change rien). */
const downloaded = (displayId = 1) =>
  vi.waitFor(() => expect(b.mock.state.displays.get(displayId)!.mediaInventoryStatus).toBe(1), { timeout: 2000, interval: 5 });

/** Exécute toutes les tâches disponibles à cet instant. */
async function runDue(maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return i;
  throw new Error("La file de tâches ne se vide pas.");
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runDue();
  expect((await job(j.id)).status).toBe("succeeded");
  return screen(screenId);
}

async function makeMedia(clientId: string, name: string) {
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

/** Écran 1 du client A, une image publiée, écran bloqué en téléchargement : la tâche a rendu la main. */
async function publishHeld() {
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const img = await makeMedia(b.ids.A, "a.png");
  await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
  hold();
  const from = b.mock.requests().length;
  const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
  await runDue();
  expect((await job(j.id)).status).toBe("waiting");
  expect(calls(COLLECT, from)).toHaveLength(1);
  return { s1, img, jobId: j.id, from };
}

describe("rendre la main pendant le téléchargement", () => {
  it("écran rapide : la publication finit d'un trait, en un seul passage", async () => {
    b.deps.config.publishPollMs = 20;
    b.deps.config.publishInlineWaitMs = 2000;
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("succeeded");
  });

  it("écran lent : reprises d'une seule lecture, sans rien renvoyer ni attendre, puis capture", async () => {
    const { s1, jobId } = await publishHeld();
    const first = await job(jobId);
    expect(first).toMatchObject({ error: PUBLISH_DOWNLOADING, attempts: 0 });
    const wait = (await waitOf(jobId))!;
    expect(wait.requests).toBeNull();
    const pause = first.runAfter!.getTime() - b.deps.now().getTime();
    expect(pause).toBeGreaterThan(RECHECK - 5000);
    expect(pause).toBeLessThanOrEqual(RECHECK);

    // Ce que voit le commerçant : « Téléchargée par l'écran » reste en cours.
    const seen = await getPublicationState(b.ctx.a, s1.id, data);
    expect(seen.status).toBe("in_progress");
    expect(seen.messageRef.key).toBe("publication.inProgress");
    expect(seen.steps.map((s) => s.state)).toEqual(["done", "in_progress", "todo"]);
    await expect(getPublicationState(b.ctx.b, s1.id, data)).rejects.toThrow(NotFoundError);

    const from = b.mock.requests().length;
    const sleep = vi.spyOn(b.deps, "sleep");
    for (let i = 1; i <= 4; i++) {
      advance(RECHECK);
      expect(await runDue()).toBe(1);
      expect(await job(jobId)).toMatchObject({ status: "waiting", attempts: 0 });
      expect(calls(/^GET \/api\/display$/, from)).toHaveLength(i);
    }
    expect(sleep).not.toHaveBeenCalled();
    expect(calls(WRITE, from)).toEqual([]);
    expect(await waitOf(jobId)).toEqual(wait);

    release();
    advance(RECHECK);
    await runDue();
    expect((await job(jobId)).status).toBe("succeeded");
    expect(calls(WRITE, from)).toEqual([expect.stringMatching(CAPTURE)]);
    expect((await getPublicationState(b.ctx.a, s1.id, data)).steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect((await screen(s1.id)).lastScreenshotAt).not.toBeNull();
    expect(await alertsOf(jobId)).toEqual([]);
  });

  it("15 min dépassées → même erreur, envoi refait et attente neuve ; au 3e essai, échec et alerte", async () => {
    const { s1, jobId, from } = await publishHeld();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { since } = (await waitOf(jobId))!;
      // Juste avant la limite : toujours en attente, et la reprise suivante ne la dépasse pas.
      advance(new Date(since).getTime() + 15 * MIN - 5000 - b.deps.now().getTime());
      await runDue();
      const before = await job(jobId);
      expect(before).toMatchObject({ status: "waiting", attempts: attempt - 1 });
      expect(before.runAfter!.getTime()).toBeLessThanOrEqual(new Date(since).getTime() + 15 * MIN + 1000);
      expect(calls(COLLECT, from)).toHaveLength(attempt);
      advance(6000);
      expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
      const late = await job(jobId);
      expect(late).toMatchObject({ status: attempt === 3 ? "failed" : "pending", attempts: attempt, error: PUBLISH_DOWNLOAD_TIMEOUT });
      if (attempt === 3) break;
      await runDue();
      expect(new Date((await waitOf(jobId))!.since).getTime()).toBeGreaterThanOrEqual(new Date(since).getTime() + 15 * MIN);
    }
    expect(calls(COLLECT, from)).toHaveLength(3);
    expect(calls(CAPTURE, from)).toEqual([]);
    // T59 : « l'équipe Tevee est prévenue » est vrai, une alerte est ouverte (et T75b : son e-mail est parti).
    await b.handle.db.update(alerts).set({ notifiedAt: b.deps.now() }).where(eq(alerts.targetId, jobId));
    expect(await alertsOf(jobId)).toHaveLength(1);
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state).toMatchObject({ status: "failed", canRetry: true, messageRef: { key: "publication.failed.downloaded" } });
    expect(state.steps.map((s) => s.state)).toEqual(["done", "failed", "todo"]);
  });

  it("téléchargé juste après la limite, avant la dernière lecture → publié, pas d'échec", async () => {
    const { jobId } = await publishHeld();
    release();
    advance(20 * MIN);
    await runDue();
    expect(await job(jobId)).toMatchObject({ status: "succeeded", attempts: 0 });
  });

  it("panne de Xibo à une reprise → un essai compté, attente gardée, rien renvoyé", async () => {
    const { jobId } = await publishHeld();
    const wait = await waitOf(jobId);
    const from = b.mock.requests().length;
    b.mock.control({ type: "http", path: "/api/display", status: 500, times: 1 });
    advance(RECHECK);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1 });
    await runDue();
    expect((await job(jobId)).status).toBe("waiting");
    expect(await waitOf(jobId)).toEqual(wait);
    expect(calls(WRITE, from)).toEqual([]);
  });
});

describe("nouvelle demande de publication pendant l'attente", () => {
  it("envoi refait avec la liste la plus récente, compteur gardé, attente neuve", async () => {
    const { s1, img, jobId, from } = await publishHeld();
    const before = (await waitOf(jobId))!;
    const img2 = await makeMedia(b.ids.A, "b.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
    expect(await requestPublish(b.ctx.a, s1.id, data)).toMatchObject({ created: false, job: { id: jobId } });
    advance(RECHECK);
    await runDue();
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect(calls(COLLECT, from)).toHaveLength(2);
    const after = (await waitOf(jobId))!;
    expect(after.requests).toBe(1);
    expect(new Date(after.since).getTime()).toBeGreaterThan(new Date(before.since).getTime());
    expect((await job(jobId)).payload[PUBLISH_REQUESTS_KEY]).toBe(1);

    release();
    advance(RECHECK);
    await runDue();
    expect((await job(jobId)).status).toBe("succeeded");
    expect(calls(COLLECT, from)).toHaveLength(2);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });

  it("demande arrivée entre la lecture de la liste et l'enregistrement de l'attente → pas écrasée, renvoyée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const img = await makeMedia(b.ids.A, "a.png");
    const img2 = await makeMedia(b.ids.A, "b.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    hold();
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    const collectNow = b.xibo.collectNow.bind(b.xibo);
    vi.spyOn(b.xibo, "collectNow").mockImplementationOnce(async (...args) => {
      await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
      await requestPublish(b.ctx.a, s1.id, data);
      return collectNow(...args);
    });
    await runDue();
    expect((await job(j.id)).payload).toMatchObject({ [PUBLISH_REQUESTS_KEY]: 1, [PUBLISH_WAIT_KEY]: { requests: null } });
    release();
    advance(RECHECK);
    await runDue(); // nouvel envoi
    await downloaded();
    advance(RECHECK);
    await runDue();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });

  it("demande arrivée pendant la dernière reprise (capture) → jamais « réussi » avec l'ancienne liste", async () => {
    const { s1, img, jobId } = await publishHeld();
    const img2 = await makeMedia(b.ids.A, "b.png");
    release();
    const request = b.xibo.requestScreenshot.bind(b.xibo);
    vi.spyOn(b.xibo, "requestScreenshot").mockImplementationOnce(async (...args) => {
      await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
      await requestPublish(b.ctx.a, s1.id, data);
      return request(...args);
    });
    for (let i = 0; i < 4 && (await job(jobId)).status !== "succeeded"; i++) {
      await downloaded();
      advance(RECHECK);
      await runDue();
    }
    expect((await job(jobId)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });
});

describe("attente illisible en base", () => {
  const hourAhead = () => new Date(b.deps.now().getTime() + 60 * MIN).toISOString();
  it.each<[string, () => unknown]>([
    ["absente", () => undefined],
    ["nulle", () => null],
    ["une chaîne", () => "bientôt"],
    ["un tableau", () => []],
    ["date illisible", () => ({ since: "pas une date", requests: null })],
    ["date absente", () => ({ requests: null })],
    ["compteur absent", () => ({ since: new Date().toISOString() })],
    ["date dans le futur", () => ({ since: hourAhead(), requests: null })],
  ])("%s → envoi refait une fois, attente neuve, jamais « publié »", async (_name, value) => {
    const { jobId, s1 } = await publishHeld();
    const bad = value();
    await b.handle.db
      .update(jobs)
      .set({ payload: { screenId: s1.id, ...(bad === undefined ? {} : { [PUBLISH_WAIT_KEY]: bad }) } })
      .where(eq(jobs.id, jobId));
    const from = b.mock.requests().length;
    advance(RECHECK);
    const now = b.deps.now().getTime();
    await runDue();
    expect((await job(jobId)).status).toBe("waiting");
    expect(calls(COLLECT, from)).toHaveLength(1);
    const { since } = (await waitOf(jobId))!;
    expect(new Date(since).getTime()).toBeGreaterThanOrEqual(now);
    expect(new Date(since).getTime()).toBeLessThanOrEqual(b.deps.now().getTime());
    // Le passage suivant ne renvoie plus rien.
    advance(RECHECK);
    await runDue();
    expect(calls(COLLECT, from)).toHaveLength(1);
    expect(calls(CAPTURE, from)).toEqual([]);
  });

  it("compteur de demandes abîmé → la limite de 15 min s'applique quand même", async () => {
    const { jobId } = await publishHeld();
    await b.handle.db
      .update(jobs)
      .set({ payload: sql`${jobs.payload} || '{"publishRequests":"abc"}'::jsonb` })
      .where(eq(jobs.id, jobId));
    advance(RECHECK);
    await runDue(); // compteur changé : un nouvel envoi
    const from = b.mock.requests().length;
    advance(RECHECK);
    await runDue();
    expect(calls(WRITE, from)).toEqual([]);
    advance(15 * MIN);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect(await job(jobId)).toMatchObject({ attempts: 1, error: PUBLISH_DOWNLOAD_TIMEOUT });
  });
});

describe("écran hors ligne, retiré ou client désactivé pendant l'attente", () => {
  it("hors ligne → « en attente » ; à son retour, l'envoi est refait", async () => {
    const { s1, jobId, from } = await publishHeld();
    b.mock.control({ type: "displayOffline", displayId: 1 });
    advance(RECHECK);
    await runDue();
    expect(await job(jobId)).toMatchObject({ status: "waiting", error: PUBLISH_OFFLINE, attempts: 0 });
    expect(await waitOf(jobId)).toBeUndefined();
    expect((await getPublicationState(b.ctx.a, s1.id, data)).messageRef.key).toBe("publication.waitingOffline");
    advance(60 * MIN); // hors ligne longtemps : la limite de 15 min ne court pas

    b.mock.control({ type: "displayOnline", displayId: 1 });
    release();
    for (let i = 0; i < 4 && (await job(jobId)).status !== "succeeded"; i++) {
      await downloaded();
      advance(MIN);
      await runDue();
    }
    expect((await job(jobId)).status).toBe("succeeded");
    expect(calls(COLLECT, from)).toHaveLength(2);
    expect(await alertsOf(jobId)).toEqual([]);
  });

  it("écran donné à un autre client → tâche close, ni envoi ni capture pour l'ancien", async () => {
    const { s1, jobId } = await publishHeld();
    await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Chez B", { data, storageDir: b.deps.config.storageDir });
    release();
    const from = b.mock.requests().length;
    advance(RECHECK);
    await runDue();
    expect((await job(jobId)).status).toBe("failed");
    expect(calls(CAPTURE, from)).toEqual([]);
    expect(calls(/^POST .*(library\/assign|playlist\/order)/, from)).toEqual([]);
    const after = await screen(s1.id);
    expect(after).toMatchObject({ clientId: b.ids.B, lastScreenshotPath: null, publishedItems: null });
    expect((await getPublicationState(b.ctx.b, s1.id, data)).status).toBe("none");
  });

  it("écran changé de client directement en base → la reprise s'arrête sans rien écrire", async () => {
    const { s1, jobId } = await publishHeld();
    await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, s1.id));
    release();
    const from = b.mock.requests().length;
    advance(RECHECK);
    await runDue();
    expect((await job(jobId)).status).toBe("failed");
    expect(calls(WRITE, from)).toEqual([]);
    expect((await screen(s1.id)).lastScreenshotAt).toBeNull();
  });

  it("préparation relancée pour le même client → publication close, plus aucune étape « en cours »", async () => {
    const { s1, jobId } = await publishHeld();
    await assignScreen(b.ctx.admin, s1.id, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    // T59 : aucune alerte, donc jamais « l'équipe Tevee est prévenue ».
    expect(state).toMatchObject({ status: "failed", canRetry: true, messageRef: { key: "publication.interrupted" } });
    expect(await alertsOf(jobId)).toEqual([]);
    expect(state.steps.map((s) => s.state)).toEqual(["done", "failed", "todo"]);
  });

  it("client désactivé → ni envoi ni capture, pas de « réussi », pas d'alerte", async () => {
    const { s1, jobId } = await publishHeld();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "b.png")).id }, data);
    await requestPublish(b.ctx.a, s1.id, data);
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
    release();
    const from = b.mock.requests().length;
    advance(RECHECK);
    await runDue();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(calls(CAPTURE, from)).toEqual([]);
    expect(calls(/library\/assign/, from)).toEqual([]);
    expect(widgetsOf(s1.xiboPlaylistId!)).toHaveLength(1);
    expect(await alertsOf(jobId)).toEqual([]);
    // T59 : ce que lit le commerçant une fois réactivé.
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: b.deps.now() });
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state).toMatchObject({ status: "failed", canRetry: true, messageRef: { key: "publication.interrupted" } });
    await expect(getPublicationState(b.ctx.b, s1.id, data)).rejects.toThrow(NotFoundError);
  });
});

describe("arrêt du worker et autres tâches", () => {
  it("arrêt brutal pendant une reprise → repris sans doublon, l'heure de départ ne bouge pas", async () => {
    const { s1, jobId } = await publishHeld();
    const wait = (await waitOf(jobId))!;
    const from = b.mock.requests().length;
    // Tâche prise, puis worker tué : elle reste « en cours » avec un bail expiré.
    advance(12 * MIN);
    await b.handle.db
      .update(jobs)
      .set({ status: "running", runAfter: new Date(b.deps.now().getTime() - 1000) })
      .where(eq(jobs.id, jobId));
    await runDue();
    expect((await job(jobId)).status).toBe("waiting");
    expect(await waitOf(jobId)).toEqual(wait);
    expect(calls(WRITE, from)).toEqual([]);
    expect(widgetsOf(s1.xiboPlaylistId!)).toHaveLength(1);
    // 3 min plus tard (15 au total), pas 15 de plus.
    advance(3 * MIN);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(jobId)).error).toBe(PUBLISH_DOWNLOAD_TIMEOUT);
  });

  it("beaucoup d'écrans en attente n'affament pas une demande plus récente", async () => {
    const ids: string[] = [];
    const insert = async (type: "publish" | "sync_campaign", payload: Record<string, unknown>) => {
      const [row] = await b.handle.db.insert(jobs).values({ clientId: b.ids.A, type, payload }).returning();
      ids.push(row!.id);
      advance(10);
    };
    for (let i = 0; i < 3; i++) await insert("publish", { screenId: `ecran-${i}` });
    const ran: string[] = [];
    const handlers: JobHandlers = {
      // Xibo très lent : quand une reprise finit, la précédente est déjà à refaire.
      publish: {
        run: async ({ job: j }) => {
          ran.push(j.id);
          advance(RECHECK);
          return { status: "waiting", message: PUBLISH_DOWNLOADING, retryInMs: 1 };
        },
      },
      sync_campaign: {
        run: async ({ job: j }) => {
          ran.push(j.id);
          return { status: "succeeded" };
        },
      },
    };
    for (let i = 0; i < 4; i++) await runNextJob(b.deps, handlers);
    await insert("sync_campaign", { campaignId: "campagne" });
    for (let i = 0; i < 6; i++) await runNextJob(b.deps, handlers);
    const name = (id: string) => ids.indexOf(id);
    // La demande passe au plus tard après un tour de chaque écran, et chaque écran continue d'être relu.
    expect(ran.slice(4, 8).map(name)).toContain(3);
    expect(new Set(ran.slice(4).map(name))).toEqual(new Set([0, 1, 2, 3]));
  });

  it("vraie boucle : écran de A bloqué, la publication de B, une diffusion express et la synchro passent ; arrêt et reprise", async () => {
    b.mock.control({ type: "displayOnline", displayId: 2 });
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const imgA = await makeMedia(b.ids.A, "a.png");
    const imgB = await makeMedia(b.ids.B, "b.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: imgA.id }, data);
    await addScreenItem(b.ctx.b, s2.id, { mediaId: imgB.id }, data);
    hold(1);
    release(2);

    const deps = { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 50, jobPollMs: 5, publishPollMs: 20, publishInlineWaitMs: 60, publishRecheckMs: 40 } };
    let syncs = 0;
    const start = () => {
      const loop = createWorkerLoop(deps, JOB_HANDLERS, {
        sync: async (d) => {
          const result = await syncScreens(d);
          syncs += 1;
          return result;
        },
        runJob: runNextJob,
      });
      return { loop, running: loop.run() };
    };
    const until = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 10_000, interval: 20 });

    const from = b.mock.requests().length;
    const collectsOfA = () => calls(COLLECT, from).filter((line) => line.includes(`/${s1.xiboDisplayGroupId}/`));
    const { job: jobA } = await requestPublish(b.ctx.a, s1.id, data);
    const first = start();
    let ids: { b: string; express: string };
    try {
      await until(async () => expect((await job(jobA.id)).status).toBe("waiting"));
      const syncsBefore = syncs;
      const { job: jobB } = await requestPublish(b.ctx.b, s2.id, data);
      const now = b.deps.now();
      const express = await createExpressBroadcast(
        b.ctx.a,
        { mediaId: imgA.id, screenIds: [s3.id], endsAt: new Date(now.getTime() + 60 * MIN) },
        { data, now },
      );
      ids = { b: jobB.id, express: express.broadcast.id };
      await until(async () => {
        expect((await job(ids.b)).status).toBe("succeeded");
        const [row] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, ids.express));
        expect(row!.status).toBe("active");
        expect(syncs).toBeGreaterThan(syncsBefore);
      });
      // A attend toujours son écran.
      expect(["waiting", "running"]).toContain((await job(jobA.id)).status);
      expect((await getPublicationState(b.ctx.a, s1.id, data)).status).toBe("in_progress");
    } finally {
      first.loop.stop();
    }
    await first.running;
    // Arrêt propre : l'attente est en base, aucune tâche laissée « en cours ».
    expect((await job(jobA.id)).status).toBe("waiting");
    const wait = await waitOf(jobA.id);
    expect(wait).toBeDefined();

    const second = start();
    try {
      release(1);
      await until(async () => expect((await job(jobA.id)).status).toBe("succeeded"));
    } finally {
      second.loop.stop();
    }
    await second.running;
    expect(collectsOfA()).toHaveLength(1);
    expect(await waitOf(jobA.id)).toEqual(wait);
    expect(widgetsOf(s1.xiboPlaylistId!)).toHaveLength(1);
    expect(widgetsOf(s2.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([imgB.xiboMediaId]);
  });
});
