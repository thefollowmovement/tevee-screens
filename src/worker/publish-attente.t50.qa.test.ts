// QA T50 : cas limites de la publication qui rend la main pendant le
// téléchargement, contre le Xibo simulé. Complète `publish-attente.t50.test.ts` :
// demande arrivée à l'instant exact de la fin, payload abîmé, changements
// d'heure, Xibo en panne pendant les reprises, écran retiré puis réattribué,
// deux clients en même temps, plusieurs écrans en attente, pages vues par le
// commerçant (français et anglais), ordre des autres tâches.
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, NotFoundError, PUBLISH_REQUESTS_KEY, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture } from "@/server/auth/auth-test-helpers";
import { setClientActive } from "@/server/admin/management";
import { alerts, jobs, media, screens, users, type JobStep } from "@/server/db/schema";
import { addScreenItem, getPendingChanges, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PUBLISH_DOWNLOAD_TIMEOUT, PUBLISH_DOWNLOADING, PUBLISH_OFFLINE, PUBLISH_WAIT_KEY } from "./jobs/publish";
import { claimNextJob, runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const page = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => page.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => page.handle,
}));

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
    // L'arrivée de la capture simulée prend 30 ms réelles : la limite est large pour une machine chargée.
    screenshotWaitMs: 5000,
  });
  data = createDataAccess(b.handle.db);
  // L'écran simulé contacte Xibo à l'heure du banc, pas à la vraie heure :
  // l'horloge peut avancer (ou changer de date) sans qu'il paraisse hors ligne.
  for (const d of b.mock.state.displays.values()) {
    let offlineAt = d.loggedIn === 1 ? null : d.lastAccessed;
    Object.defineProperty(d, "lastAccessed", {
      configurable: true,
      enumerable: true,
      get: () => (d.loggedIn === 1 ? Math.floor(b.deps.now().getTime() / 1000) : (offlineAt ?? 1)),
      set: (value: number) => {
        offlineAt = value;
      },
    });
  }
  b.mock.control({ type: "displayOnline", displayId: 2 });
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const waitOf = async (id: string) => (await job(id)).payload[PUBLISH_WAIT_KEY] as { since: string; requests: unknown } | undefined;
const alertsOf = (id: string) => b.handle.db.select().from(alerts).where(eq(alerts.targetId, id));
const mediaOn = (playlistId: number) =>
  [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === playlistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]);
const calls = (pattern: RegExp, since = 0) =>
  b.mock
    .requests()
    .slice(since)
    .map((r) => `${r.method} ${r.path}`)
    .filter((line) => pattern.test(line));
const mark = () => b.mock.requests().length;
const COLLECT = /^POST .*\/action\/collectNow$/;
const CAPTURE = /requestscreenshot/;
/** Toute écriture dans Xibo (le jeton mis à part). */
const WRITE = /^(?!GET |POST \/api\/authorize)/;

const hold = (displayId = 1) => b.mock.control({ type: "mediaInventoryStatus", displayId, status: 2, hold: true });
const release = (displayId = 1) => b.mock.control({ type: "mediaInventoryStatus", displayId, status: 1, hold: false });

async function runDue(handlers: JobHandlers = JOB_HANDLERS, maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, handlers))) return i;
  throw new Error("La file de tâches ne se vide pas.");
}
/** Reprises successives jusqu'à la fin de la tâche (nombre de tours borné). */
async function runToEnd(id: string, displayId = 1) {
  for (let i = 0; i < 6 && (await job(id)).finishedAt === null; i++) {
    await vi.waitFor(() => expect(b.mock.state.displays.get(displayId)!.mediaInventoryStatus).toBe(1), { timeout: 5000, interval: 5 });
    advance(RECHECK);
    await runDue();
  }
  return job(id);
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

/** Écran préparé, une image publiée, écran figé en téléchargement : la tâche a rendu la main. */
async function publishHeld(
  displayId = 1,
  screenId = b.ids.screen1,
  clientId = b.ids.A,
  ctx: AccessContext = b.ctx.a,
  handlers: JobHandlers = JOB_HANDLERS,
) {
  const s = await prepare(screenId, clientId, `Écran ${displayId}`);
  const img = await makeMedia(clientId, `image-${displayId}.png`);
  const item = await addScreenItem(ctx, s.id, { mediaId: img.id }, data);
  hold(displayId);
  const from = mark();
  const { job: j } = await requestPublish(ctx, s.id, data);
  await runDue(handlers);
  expect(await job(j.id)).toMatchObject({ status: "waiting", error: PUBLISH_DOWNLOADING });
  return { s, img, item, jobId: j.id, from };
}

/** Le vrai gestionnaire de publication, puis `after` juste avant que le moteur n'écrive le résultat. */
function publishThen(after: (status: string) => Promise<void>): JobHandlers {
  const real = JOB_HANDLERS.publish!;
  return {
    ...JOB_HANDLERS,
    publish: {
      ...real,
      run: async (run) => {
        const outcome = await real.run(run);
        await after(outcome.status);
        return outcome;
      },
    },
  };
}

describe("QA T50 — nouvelle demande à l'instant exact de la fin", () => {
  it("entre la dernière relecture du compteur et l'écriture de « réussi » → pas « réussi », la liste récente part", async () => {
    const { s, img, jobId, from } = await publishHeld();
    const img2 = await makeMedia(b.ids.A, "récente.png");
    release();
    const seen: string[] = [];
    advance(RECHECK);
    const handlers = publishThen(async (status) => {
      seen.push(status);
      if (seen.length > 1) return;
      await addScreenItem(b.ctx.a, s.id, { mediaId: img2.id }, data);
      expect(await requestPublish(b.ctx.a, s.id, data)).toMatchObject({ created: false, job: { id: jobId } });
    });
    expect(await runNextJob(b.deps, handlers)).toBe(true);
    expect(seen).toEqual(["succeeded"]);
    // L'ancienne attente est encore en base, mais elle ne vaut plus pour cette demande.
    expect((await job(jobId)).status).toBe("pending");
    expect((await getPublicationState(b.ctx.a, s.id, data)).status).toBe("in_progress");
    await runDue();
    expect(await runToEnd(jobId)).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(mediaOn(s.xiboPlaylistId!)).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect(calls(COLLECT, from)).toHaveLength(2);
    expect(await getPendingChanges(b.ctx.a, s.id, data)).toBe(0);
  });

  it("juste avant que la tâche ne rende la main → la reprise suivante renvoie tout", async () => {
    const target = b.ids.screen1;
    let img2 = { id: "", xiboMediaId: 0 as number | null };
    let done = false;
    const handlers = publishThen(async (status) => {
      if (status !== "waiting" || done) return;
      done = true;
      img2 = await makeMedia(b.ids.A, "récente.png");
      await addScreenItem(b.ctx.a, target, { mediaId: img2.id }, data);
      await requestPublish(b.ctx.a, target, data);
    });
    const { s, img, jobId, from } = await publishHeld(1, target, b.ids.A, b.ctx.a, handlers);
    expect((await job(jobId)).payload).toMatchObject({ [PUBLISH_REQUESTS_KEY]: 1, [PUBLISH_WAIT_KEY]: { requests: null } });
    release();
    expect((await runToEnd(jobId)).status).toBe("succeeded");
    expect(mediaOn(s.xiboPlaylistId!)).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect(calls(COLLECT, from)).toHaveLength(2);
    expect(await getPendingChanges(b.ctx.a, s.id, data)).toBe(0);
  });

  it("juste après la fin → nouvelle tâche, sans l'attente de la précédente, envoi complet", async () => {
    const { s, img, jobId } = await publishHeld();
    release();
    expect((await runToEnd(jobId)).status).toBe("succeeded");
    const img2 = await makeMedia(b.ids.A, "récente.png");
    await addScreenItem(b.ctx.a, s.id, { mediaId: img2.id }, data);
    hold();
    const from = mark();
    const { job: next, created } = await requestPublish(b.ctx.a, s.id, data);
    expect(created).toBe(true);
    expect(next.payload).toEqual({ screenId: s.id });
    await runDue();
    expect(calls(COLLECT, from)).toHaveLength(1);
    expect(mediaOn(s.xiboPlaylistId!)).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect((await job(next.id)).status).toBe("waiting");
    expect((await job(jobId)).status).toBe("succeeded");
  });

  it("élément retiré puis republié pendant l'attente, demande répétée 5 fois → un seul renvoi, l'ancien visuel n'y est plus", async () => {
    const { s, item, jobId, from } = await publishHeld();
    const img2 = await makeMedia(b.ids.A, "récente.png");
    await removeScreenItem(b.ctx.a, item.id, data);
    await addScreenItem(b.ctx.a, s.id, { mediaId: img2.id }, data);
    for (let i = 0; i < 5; i++) await requestPublish(b.ctx.a, s.id, data);
    advance(RECHECK);
    await runDue();
    expect(calls(COLLECT, from)).toHaveLength(2);
    expect(await waitOf(jobId)).toMatchObject({ requests: 5 });
    release();
    expect((await runToEnd(jobId)).status).toBe("succeeded");
    expect(calls(COLLECT, from)).toHaveLength(2);
    expect(mediaOn(s.xiboPlaylistId!)).toEqual([img2.xiboMediaId]);
  });

  it("demande à la seconde où les 15 min sont dépassées → renvoi, pas d'échec ni d'essai compté", async () => {
    const { s, jobId, from } = await publishHeld();
    await requestPublish(b.ctx.a, s.id, data);
    advance(15 * MIN + 1000);
    await runDue();
    expect(await job(jobId)).toMatchObject({ status: "waiting", attempts: 0 });
    expect(calls(COLLECT, from)).toHaveLength(2);
  });
});

describe("QA T50 — payload abîmé", () => {
  it.each<[string, unknown]>([
    ["date en nombre", { since: 1_700_000_000_000, requests: null }],
    ["date vide", { since: "", requests: null }],
    ["date en objet", { since: {}, requests: null }],
    ["date impossible", { since: "2026-13-45T99:99:99Z", requests: null }],
    ["clé vide", {}],
    ["vrai", true],
    ["compteur en objet", { since: "2020-01-01T00:00:00.000Z", requests: { a: 1 } }],
    ["date du futur lointain", { since: "9999-12-31T23:59:59.000Z", requests: null }],
  ])("%s → un seul envoi refait, jamais « publié » tant que l'écran télécharge", async (_name, bad) => {
    const { jobId } = await publishHeld();
    await b.handle.db
      .update(jobs)
      .set({ payload: sql`${jobs.payload} || jsonb_build_object(${PUBLISH_WAIT_KEY}::text, ${JSON.stringify(bad)}::jsonb)` })
      .where(eq(jobs.id, jobId));
    const from = mark();
    for (let i = 0; i < 3; i++) {
      advance(RECHECK);
      await runDue();
    }
    expect(await job(jobId)).toMatchObject({ status: "waiting", attempts: 0 });
    expect(calls(COLLECT, from)).toHaveLength(1);
    expect(calls(CAPTURE, from)).toEqual([]);
  });

  it("date très ancienne mais lisible → un essai compté puis attente neuve, jamais sans fin", async () => {
    const { jobId, from } = await publishHeld();
    await b.handle.db
      .update(jobs)
      .set({ payload: sql`${jobs.payload} || '{"publishWait":{"since":"1970-01-01T00:00:00.000Z","requests":null}}'::jsonb` })
      .where(eq(jobs.id, jobId));
    advance(RECHECK);
    await runDue();
    expect(await job(jobId)).toMatchObject({ status: "waiting", attempts: 1 });
    expect(calls(COLLECT, from)).toHaveLength(2);
    expect(b.deps.now().getTime() - new Date((await waitOf(jobId))!.since).getTime()).toBeLessThan(MIN);
  });

  it("écran d'un autre client glissé dans une attente valable → refusé, ni lecture d'écran ni capture", async () => {
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Chez B");
    const { jobId } = await publishHeld();
    await b.handle.db
      .update(jobs)
      .set({ payload: sql`${jobs.payload} || jsonb_build_object('screenId', ${s2.id}::text)` })
      .where(eq(jobs.id, jobId));
    const from = mark();
    advance(RECHECK);
    await runDue();
    expect((await job(jobId)).status).toBe("failed");
    expect(calls(/\/api\/(?!authorize)/, from)).toEqual([]);
    expect(await screen(s2.id)).toMatchObject({ clientId: b.ids.B, lastScreenshotAt: null, publishedItems: null });
  });
});

describe("QA T50 — changements d'heure et minuit", () => {
  it.each<[string, string]>([
    ["retour à l'heure d'hiver (03:00 → 02:00, 25 octobre 2026)", "2026-10-25T00:52:00Z"],
    ["passage à l'heure d'été (02:00 → 03:00, 28 mars 2027)", "2027-03-28T00:52:00Z"],
    ["minuit à Paris, veille du changement d'heure", "2026-10-24T21:52:00Z"],
    ["minuit du Nouvel An", "2026-12-31T22:52:00Z"],
  ])("%s : la limite reste de 15 min réelles", async (_name, start) => {
    offset = new Date(start).getTime() - Date.now();
    b.shift(offset);
    const { jobId, from } = await publishHeld();
    const { since } = (await waitOf(jobId))!;
    expect(Math.abs(new Date(since).getTime() - new Date(start).getTime())).toBeLessThan(MIN);
    // Une reprise de part et d'autre de la bascule (8 min après le départ), puis 14 min 30.
    for (const ms of [7 * MIN, 2 * MIN, 5.5 * MIN]) {
      advance(ms);
      await runDue();
      expect(await job(jobId)).toMatchObject({ status: "waiting", attempts: 0, error: PUBLISH_DOWNLOADING });
      expect((await job(jobId)).runAfter!.getTime() - b.deps.now().getTime()).toBeLessThanOrEqual(RECHECK);
    }
    expect((await waitOf(jobId))!.since).toBe(since);
    expect(calls(COLLECT, from)).toHaveLength(1);
    advance(MIN);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1, error: PUBLISH_DOWNLOAD_TIMEOUT });
    release();
    await runDue();
    expect((await runToEnd(jobId)).status).toBe("succeeded");
  });

  it("horloge du serveur reculée d'une heure pendant l'attente → renvoi et attente neuve, pas 1 h 15 d'attente", async () => {
    const { jobId, from } = await publishHeld();
    advance(-60 * MIN);
    await b.handle.db.update(jobs).set({ runAfter: b.deps.now() }).where(eq(jobs.id, jobId));
    await runDue();
    expect(calls(COLLECT, from)).toHaveLength(2);
    advance(15 * MIN + 1000);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(jobId)).error).toBe(PUBLISH_DOWNLOAD_TIMEOUT);
  });
});

describe("QA T50 — Xibo en panne pendant les reprises", () => {
  it("panne qui dure → échec après 3 essais, une seule alerte, jamais « réussi » ; puis republier refait tout", async () => {
    const { s, jobId } = await publishHeld();
    release(); // l'écran a fini, mais Xibo ne répond plus : rien ne le prouve
    const from = mark();
    b.mock.control({ type: "http", path: "/api/display", status: 500 });
    for (let i = 0; i < 5; i++) {
      advance(RECHECK);
      await runDue();
    }
    expect(await job(jobId)).toMatchObject({ status: "failed", attempts: 3 });
    expect(calls(WRITE, from)).toEqual([]);
    expect(await alertsOf(jobId)).toHaveLength(1);
    const state = await getPublicationState(b.ctx.a, s.id, data);
    expect(state).toMatchObject({ status: "failed", canRetry: true });
    expect(state.steps.map((x) => x.state)).toEqual(["done", "failed", "todo"]);

    b.mock.clearFaults();
    hold();
    const { job: next, created } = await requestPublish(b.ctx.a, s.id, data);
    expect(created).toBe(true);
    await runDue();
    expect(calls(COLLECT, from)).toHaveLength(1);
    release();
    expect((await runToEnd(next.id)).status).toBe("succeeded");
  });

  it.each([
    ["erreur 500", { status: 500 }],
    ["réponse coupée", { network: true }],
    ["réponse illisible (page HTML)", { body: "<html>maintenance</html>" }],
    ["réponse trop lente (délai dépassé)", { delayMs: 1500 }],
  ])("une seule %s → un essai, l'attente garde son heure de départ, puis publié sans renvoi", async (_name, fault) => {
    const { jobId } = await publishHeld();
    const wait = await waitOf(jobId);
    const from = mark();
    b.mock.control({ type: "http", path: "/api/display", times: 1, ...fault });
    advance(RECHECK);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1 });
    expect(await waitOf(jobId)).toEqual(wait);
    release();
    expect((await runToEnd(jobId)).status).toBe("succeeded");
    expect(calls(WRITE, from)).toEqual([expect.stringMatching(CAPTURE)]);
  });

  it("jeton Xibo expiré pendant l'attente → repris sans essai compté ni renvoi", async () => {
    const { jobId } = await publishHeld();
    const from = mark();
    b.mock.control({ type: "expireTokens" });
    advance(RECHECK);
    await runDue();
    expect(await job(jobId)).toMatchObject({ status: "waiting", attempts: 0 });
    expect(calls(WRITE, from)).toEqual([]);
  });

  it("panne au moment de la capture → nouvel essai de la capture, pas de second envoi", async () => {
    const { s, jobId, from } = await publishHeld();
    release();
    b.mock.control({ type: "http", path: "/api/display/requestscreenshot/*", status: 500, times: 1 });
    advance(RECHECK);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(jobId)).status).not.toBe("succeeded");
    expect((await runToEnd(jobId)).status).toBe("succeeded");
    expect(calls(COLLECT, from)).toHaveLength(1);
    expect((await screen(s.id)).lastScreenshotAt).not.toBeNull();
  });

  it("panne pendant le renvoi d'une nouvelle demande → jamais considéré comme envoyé", async () => {
    const { s, img, jobId } = await publishHeld();
    const img2 = await makeMedia(b.ids.A, "récente.png");
    await addScreenItem(b.ctx.a, s.id, { mediaId: img2.id }, data);
    await requestPublish(b.ctx.a, s.id, data);
    release();
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", status: 500, times: 1 });
    const from = mark();
    advance(RECHECK);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(jobId)).status).toBe("pending");
    expect(await waitOf(jobId)).toBeUndefined();
    expect(calls(CAPTURE, from)).toEqual([]);
    expect(await getPendingChanges(b.ctx.a, s.id, data)).toBe(1);
    await runDue();
    expect((await runToEnd(jobId)).status).toBe("succeeded");
    expect(mediaOn(s.xiboPlaylistId!)).toEqual([img.xiboMediaId, img2.xiboMediaId]);
  });

  it("écran disparu de Xibo pendant l'attente → « en attente », jamais « réussi » ni boucle d'essais", async () => {
    const { jobId } = await publishHeld();
    const display = b.mock.state.displays.get(1)!;
    b.mock.state.displays.delete(1);
    const from = mark();
    advance(RECHECK);
    await runDue();
    expect(await job(jobId)).toMatchObject({ status: "waiting", attempts: 0, error: PUBLISH_OFFLINE });
    expect(calls(WRITE, from)).toEqual([]);
    b.mock.state.displays.set(1, display);
    release();
    advance(MIN);
    await runDue();
    expect((await runToEnd(jobId)).status).toBe("succeeded");
  });
});

describe("QA T50 — écran retiré ou réattribué pendant l'attente", () => {
  it("retiré, donné à B qui publie, puis B ne reçoit rien de A et l'ancienne tâche ne se réveille pas", async () => {
    const { s, img, jobId } = await publishHeld();
    const opts = { data, storageDir: b.deps.config.storageDir };
    await unassignScreen(b.ctx.admin, s.id, opts);
    expect((await job(jobId)).status).toBe("failed");
    expect(await alertsOf(jobId)).toEqual([]);
    const closed = await job(jobId);
    advance(RECHECK);
    await runDue();
    await assignScreen(b.ctx.admin, s.id, b.ids.B, "Chez B", opts);
    advance(RECHECK);
    await runDue();
    const now = await screen(s.id);
    expect(now).toMatchObject({ clientId: b.ids.B, lastScreenshotPath: null, publishedItems: null });
    expect(mediaOn(now.xiboPlaylistId!)).toEqual([]);

    const imgB = await makeMedia(b.ids.B, "chez-b.png");
    await addScreenItem(b.ctx.b, s.id, { mediaId: imgB.id }, data);
    const { job: jb, created } = await requestPublish(b.ctx.b, s.id, data);
    expect(created).toBe(true);
    await runDue();
    release();
    expect((await runToEnd(jb.id)).status).toBe("succeeded");
    expect(mediaOn(now.xiboPlaylistId!)).toEqual([imgB.xiboMediaId]);
    expect(mediaOn(now.xiboPlaylistId!)).not.toContain(img.xiboMediaId);
    expect(await job(jobId)).toEqual(closed);
    await expect(getPublicationState(b.ctx.a, s.id, data)).rejects.toThrow(NotFoundError);
  });

  it("retiré pendant la lecture même de l'écran (reprise en cours) → aucune capture ni photo pour A", async () => {
    const { s, jobId } = await publishHeld();
    release();
    const list = b.xibo.listDisplays.bind(b.xibo);
    vi.spyOn(b.xibo, "listDisplays").mockImplementationOnce(async (...args) => {
      const result = await list(...args);
      await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, s.id));
      return result;
    });
    const from = mark();
    advance(RECHECK);
    await runDue();
    expect((await job(jobId)).status).toBe("failed");
    expect(calls(WRITE, from)).toEqual([]);
    expect((await screen(s.id)).lastScreenshotPath).toBeNull();
  });

  it("préparation relancée pour A puis « Réessayer » → nouvel envoi complet, publié", async () => {
    const { s, img, jobId } = await publishHeld();
    await assignScreen(b.ctx.admin, s.id, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    advance(RECHECK);
    await runDue();
    const { job: next, created } = await requestPublish(b.ctx.a, s.id, data);
    expect(created).toBe(true);
    await runDue();
    release();
    expect((await runToEnd(next.id)).status).toBe("succeeded");
    expect(mediaOn((await screen(s.id)).xiboPlaylistId!)).toEqual([img.xiboMediaId]);
    expect((await job(jobId)).status).toBe("failed");
  });
});

describe("QA T50 — client désactivé autour de l'attente", () => {
  const setActive = (active: boolean) => setClientActive(b.ctx.admin, b.ids.A, active, { data, now: b.deps.now() });
  const alwaysEvents = (groupId: number | null) => [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId!));

  it("désactivé puis réactivé avant la reprise → la publication continue et se termine, l'écran est remis en route", async () => {
    const { s, img, jobId } = await publishHeld();
    const wait = await waitOf(jobId);
    await setActive(false);
    await setActive(true);
    advance(RECHECK);
    await runDue();
    expect(await job(jobId)).toMatchObject({ status: "waiting", attempts: 0 });
    expect(await waitOf(jobId)).toEqual(wait);
    release();
    expect((await runToEnd(jobId)).status).toBe("succeeded");
    expect(mediaOn(s.xiboPlaylistId!)).toEqual([img.xiboMediaId]);
    expect(alwaysEvents(s.xiboDisplayGroupId)).toHaveLength(1);
  });

  it.each<[string, () => Promise<void>]>([
    [
      "hors ligne pendant l'attente",
      async () => {
        b.mock.control({ type: "displayOffline", displayId: 1 });
        advance(RECHECK);
        await runDue();
      },
    ],
    [
      "15 min dépassées, nouvel essai prévu",
      async () => {
        advance(15 * MIN + 1000);
        await runNextJob(b.deps, JOB_HANDLERS);
      },
    ],
  ])("%s, puis client désactivé → ni capture, ni « réussi », ni alerte, plus rien de programmé sur l'écran", async (_name, before) => {
    const { s, jobId, from } = await publishHeld();
    await before();
    expect(await waitOf(jobId)).toBeUndefined();
    await setActive(false);
    await runDue();
    b.mock.control({ type: "displayOnline", displayId: 1 });
    for (let i = 0; i < 3; i++) {
      advance(MIN);
      await runDue();
    }
    expect((await job(jobId)).status).toBe("failed");
    expect(calls(CAPTURE, from)).toEqual([]);
    expect(await alertsOf(jobId)).toEqual([]);
    expect(alwaysEvents(s.xiboDisplayGroupId)).toEqual([]);
  });
});

describe("QA T50 — plusieurs clients, plusieurs écrans", () => {
  it("A et B attendent en même temps : demandes, fins et pages ne se mélangent pas", async () => {
    const a = await publishHeld();
    const other = await publishHeld(2, b.ids.screen2, b.ids.B, b.ctx.b);
    const waitB = await waitOf(other.jobId);
    await expect(getPublicationState(b.ctx.b, a.s.id, data)).rejects.toThrow(NotFoundError);
    await expect(getPublicationState(b.ctx.a, other.s.id, data)).rejects.toThrow(NotFoundError);
    await expect(requestPublish(b.ctx.b, a.s.id, data)).rejects.toThrow(NotFoundError);
    expect((await job(a.jobId)).payload[PUBLISH_REQUESTS_KEY]).toBeUndefined();

    // A redemande ; l'écran de B finit : seul B est publié.
    await requestPublish(b.ctx.a, a.s.id, data);
    release(2);
    const from = mark();
    advance(RECHECK);
    await runDue();
    expect(await job(other.jobId)).toMatchObject({ status: "succeeded", payload: { screenId: other.s.id, [PUBLISH_WAIT_KEY]: waitB } });
    expect((await job(a.jobId)).status).toBe("waiting");
    expect(calls(COLLECT, from)).toEqual([expect.stringContaining(`/${a.s.xiboDisplayGroupId}/`)]);
    expect(calls(CAPTURE, from)).toEqual([expect.stringMatching(/\/2$/)]);
    expect(mediaOn(a.s.xiboPlaylistId!)).toEqual([a.img.xiboMediaId]);
    expect(mediaOn(other.s.xiboPlaylistId!)).toEqual([other.img.xiboMediaId]);
    expect((await screen(a.s.id)).lastScreenshotAt).toBeNull();
    // L'échec de A n'alerte que pour A.
    for (let i = 0; i < 3; i++) {
      advance(15 * MIN + 1000);
      await runDue();
    }
    expect((await job(a.jobId)).status).toBe("failed");
    expect((await alertsOf(a.jobId)).map((x) => x.clientId)).toEqual([b.ids.A]);
    expect(await alertsOf(other.jobId)).toEqual([]);
  });

  it("3 écrans en attente : chacun relu une fois par tour, une tâche nouvelle passe, le premier prêt finit", async () => {
    const one = await publishHeld(1);
    const two = await publishHeld(2, b.ids.screen2, b.ids.B, b.ctx.b);
    const three = await publishHeld(3, b.ids.screen3);
    const all = [one, two, three];
    const ran: string[] = [];
    const handlers: JobHandlers = {
      ...JOB_HANDLERS,
      sync_campaign: {
        run: async ({ job: j }) => {
          ran.push(j.id);
          return { status: "succeeded" };
        },
      },
    };
    for (let round = 1; round <= 4; round++) {
      advance(RECHECK);
      const [extra] = await b.handle.db
        .insert(jobs)
        .values({ clientId: b.ids.B, type: "sync_campaign", payload: { campaignId: `c${round}` } })
        .returning();
      const from = mark();
      expect(await runDue(handlers)).toBe(4);
      expect(ran.at(-1)).toBe(extra!.id);
      expect(calls(/^GET \/api\/display$/, from)).toHaveLength(3);
      expect(calls(WRITE, from)).toEqual([]);
    }
    release(3);
    advance(RECHECK);
    await runDue(handlers);
    expect(await Promise.all(all.map(async (x) => (await job(x.jobId)).status))).toEqual(["waiting", "waiting", "succeeded"]);
  });
});

describe("QA T50 — ordre des tâches", () => {
  type Row = { name: string; status: "pending" | "running" | "waiting"; created: number; runAfter: number | null };
  /** Ordre de prise ; toutes les tâches sont prenables maintenant. Heures en minutes avant maintenant. */
  async function order(rows: Row[]) {
    const now = b.deps.now().getTime();
    const names = new Map<string, string>();
    for (const r of rows) {
      const [row] = await b.handle.db
        .insert(jobs)
        .values({
          clientId: b.ids.A,
          type: "sync_campaign",
          payload: {},
          status: r.status,
          createdAt: new Date(now - r.created * MIN),
          runAfter: r.runAfter === null ? null : new Date(now - r.runAfter * MIN),
        })
        .returning();
      names.set(row!.id, r.name);
    }
    const taken: (string | undefined)[] = [];
    for (;;) {
      const next = await claimNextJob(b.deps);
      if (!next) return taken;
      taken.push(names.get(next.id));
    }
  }

  it("sans tâche « en attente », rien ne change : la plus ancienne d'abord, même reprise ou interrompue", async () => {
    expect(
      await order([
        { name: "récente", status: "pending", created: 1, runAfter: null },
        { name: "nouvel essai", status: "pending", created: 40, runAfter: 2 },
        { name: "interrompue", status: "running", created: 30, runAfter: 3 },
        { name: "ancienne", status: "pending", created: 50, runAfter: null },
      ]),
    ).toEqual(["ancienne", "nouvel essai", "interrompue", "récente"]);
  });

  it("« en attente » : à son tour selon l'heure de reprise ; sans heure, selon sa création ; égalité → la plus ancienne", async () => {
    expect(
      await order([
        { name: "attente vieille, reprise tout juste due", status: "waiting", created: 1000, runAfter: 1 },
        { name: "demande d'il y a 5 min", status: "pending", created: 5, runAfter: null },
        { name: "demande à l'instant", status: "pending", created: 0.1, runAfter: null },
        { name: "attente due depuis 10 min", status: "waiting", created: 20, runAfter: 10 },
        { name: "attente sans heure", status: "waiting", created: 30, runAfter: null },
        { name: "égalité, créée avant", status: "waiting", created: 99, runAfter: 10 },
      ]),
    ).toEqual([
      "attente sans heure",
      "égalité, créée avant",
      "attente due depuis 10 min",
      "demande d'il y a 5 min",
      "attente vieille, reprise tout juste due",
      "demande à l'instant",
    ]);
  });
});

describe("QA T50 — ce que voit le commerçant pendant l'attente", () => {
  it("page « Modifier un écran » et « Mes écrans », français et anglais : en cours, ni hors ligne ni réussi, sans jargon", async () => {
    // Les étapes et le message réellement écrits par le worker…
    const { jobId } = await publishHeld();
    const held = await job(jobId);
    // … dans une base avec des comptes qui peuvent se connecter.
    const f = await createAuthFixture();
    try {
      page.handle = f.handle;
      const { db } = f.handle;
      const now = new Date();
      const [s] = await db
        .insert(screens)
        .values({
          name: "Vitrine",
          clientId: f.ids.A,
          xiboDisplayId: 1,
          xiboPlaylistId: 5,
          xiboDisplayGroupId: 6,
          online: true,
          mediaStatus: "downloading",
          lastSeenAt: now,
        })
        .returning();
      await db.insert(jobs).values([
        { clientId: f.ids.A, type: "prepare_screen", payload: { screenId: s!.id }, status: "succeeded", createdAt: new Date(now.getTime() - MIN) },
        {
          clientId: f.ids.A,
          type: "publish",
          payload: { ...held.payload, screenId: s!.id },
          status: held.status,
          steps: held.steps as JobStep[],
          currentStep: held.currentStep,
          error: held.error,
          startedAt: now,
          runAfter: new Date(now.getTime() + RECHECK),
        },
      ]);
      page.headers = await f.login("a");
      const clean = (html: string) =>
        html
          .replace(/&#x27;/g, "'")
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&");
      const { default: Editor } = await import("@/app/(client)/ecrans/[id]/page");
      const { default: List } = await import("@/app/(client)/ecrans/page");
      const props = (params: object) => ({ params: Promise.resolve(params), searchParams: Promise.resolve({}) }) as never;
      for (const [locale, text, noneOffline, offline] of [
        ["fr", "Publication en cours…", "0 hors ligne", /hors ligne/i],
        ["en", "Publishing…", "0 offline", /offline/i],
      ] as const) {
        await db.update(users).set({ locale }).where(eq(users.id, f.ids.userA));
        const editor = clean(renderToStaticMarkup((await Editor(props({ id: s!.id }))) as ReactElement));
        expect([...editor.matchAll(/data-testid="etape-publication" data-etat="([a-z_]+)"/g)].map((m) => m[1])).toEqual([
          "done",
          "in_progress",
          "todo",
        ]);
        expect(/data-testid="message-publication"[^>]*>([^<]+)</.exec(editor)?.[1]).toBe(text);
        const list = clean(renderToStaticMarkup((await List(props({}))) as ReactElement));
        expect(list).toContain("Vitrine");
        // Le résumé compte les écrans hors ligne : aucun.
        expect(list).toContain(noneOffline);
        for (const html of [editor, list]) {
          const visible = html.replace(/<[^>]+>/g, " ").replace(noneOffline, "");
          expect(visible).not.toMatch(offline);
          expect(visible).not.toMatch(/xibo|playlist|collectnow|publishWait/i);
          expect(visible).not.toContain(PUBLISH_DOWNLOADING);
        }
      }
      // Un autre client ne voit pas cette page.
      page.headers = await f.login("b");
      await expect(Editor(props({ id: s!.id }))).rejects.toThrow("404");
    } finally {
      await f.close();
    }
  });
});
