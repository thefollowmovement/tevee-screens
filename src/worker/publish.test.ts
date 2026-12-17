// T08a : publication de « ce qui passe sur cet écran » contre le Xibo simulé —
// diff minimal, suivi en 3 étapes, écran hors ligne, pannes à chaque étape,
// idempotence, changements d'heure, isolation des clients.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, NotFoundError, SCREEN_NOT_READY, ValidationError, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screenItems, screens } from "@/server/db/schema";
import {
  addScreenItem,
  getPendingChanges,
  getPublicationState,
  getScreenContent,
  removeScreenItem,
  reorderScreenItems,
  requestPublish,
  updateScreenItem,
} from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { DEFAULT_IMAGE_DURATION_SECONDS } from "./jobs/publish";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ publishDownloadTimeoutMs: 400, publishPollMs: 20 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;

async function runUntilDone(jobId: string, maxRuns = 10) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed" || current.status === "waiting") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

/** Écran 1 (en ligne) attribué au client A et préparé dans Xibo. */
async function prepareScreen1() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", {
    data,
    storageDir: b.deps.config.storageDir,
  });
  expect((await runUntilDone(j.id)).status).toBe("succeeded");
  return screen(b.ids.screen1);
}

/** Média déjà envoyé à Xibo (présent dans le simulé et en base). */
async function makeMedia(clientId: string, type: "image" | "video", name: string, options: { sent?: boolean } = {}) {
  let xiboMediaId: number | null = null;
  if (options.sent !== false) {
    const s = b.mock.state;
    xiboMediaId = nextId(s, "media");
    s.media.set(xiboMediaId, {
      mediaId: xiboMediaId,
      name: `tevee-media-${name}`,
      mediaType: type,
      storedAs: `${xiboMediaId}.bin`,
      fileName: name,
      fileSize: 10,
      duration: type === "video" ? 30 : 10,
      retired: 0,
      folderId: 1,
      tags: null,
      contentType: type === "video" ? "video/mp4" : "image/png",
      bytes: new Uint8Array([1]),
    });
  }
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type, sizeBytes: 10, mimeType: type === "video" ? "video/mp4" : "image/png", xiboMediaId })
    .returning();
  return row!;
}

const widgetsOf = (playlistId: number) =>
  [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).sort((x, y) => x.displayOrder - y.displayOrder);
/** Écritures envoyées à Xibo sur la playlist et ses widgets depuis `since`. */
const playlistWrites = (since: number) =>
  b.mock
    .requests()
    .slice(since)
    .filter((r) => r.method !== "GET" && r.path.startsWith("/api/playlist"));

async function publishAndRun(ctx = b.ctx.a) {
  const { job: j } = await requestPublish(ctx, b.ids.screen1, data);
  return runUntilDone(j.id);
}

describe("publication : parcours nominal et diff minimal", () => {
  it("publie image + vidéo, suit les 3 étapes, puis n'envoie que le nécessaire", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "promo.png");
    const vid = await makeMedia(b.ids.A, "video", "film.mp4");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const i2 = await addScreenItem(b.ctx.a, s1.id, { mediaId: vid.id }, data);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(2);
    expect((await getPublicationState(b.ctx.a, s1.id, data)).status).toBe("none");

    const done = await publishAndRun();
    expect(done.status).toBe("succeeded");
    const widgets = widgetsOf(s1.xiboPlaylistId!);
    expect(widgets.map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId, vid.xiboMediaId]);
    expect(widgets[0]).toMatchObject({ useDuration: 1, duration: DEFAULT_IMAGE_DURATION_SECONDS });
    expect(widgets[1]).toMatchObject({ useDuration: 0 });
    const items = await data.screenItems.list(b.ctx.a, s1.id);
    expect(items.map((i) => i.xiboWidgetId)).toEqual(widgets.map((w) => w.widgetId));
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.status).toBe("succeeded");
    expect(state.steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(state.message).not.toMatch(/xibo|widget|playlist|\d{3}/i);
    const after = await screen(s1.id);
    expect(after.lastScreenshotAt!.getTime()).toBeGreaterThanOrEqual(after.publishedAt!.getTime());
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);

    // Rien à changer : aucune écriture sur la playlist.
    let since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since)).toEqual([]);

    // Une durée changée : un seul appel.
    await updateScreenItem(b.ctx.a, i1.id, { durationSeconds: 25 }, data);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);
    since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since).map((r) => `${r.method} ${r.path}`)).toEqual([
      `PUT /api/playlist/widget/${widgets[0]!.widgetId}`,
    ]);
    expect(b.mock.state.widgets.get(widgets[0]!.widgetId)).toMatchObject({ useDuration: 1, duration: 25 });

    // Nouvel ordre : un seul appel.
    await reorderScreenItems(b.ctx.a, s1.id, [i2.id, i1.id], data);
    since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since).map((r) => `${r.method} ${r.path}`)).toEqual([
      `POST /api/playlist/order/${s1.xiboPlaylistId}`,
    ]);
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([vid.xiboMediaId, img.xiboMediaId]);

    // Un retrait : un seul appel.
    await removeScreenItem(b.ctx.a, i2.id, data);
    since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since).map((r) => r.method)).toEqual(["DELETE"]);
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId]);
  });

  it("réordonner exige la liste complète des éléments", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    await expect(reorderScreenItems(b.ctx.a, s1.id, [i1.id], data)).rejects.toThrow(ValidationError);
    await expect(reorderScreenItems(b.ctx.a, s1.id, [i1.id, i1.id], data)).rejects.toThrow(ValidationError);
  });
});

describe("publication : refus lisibles et une seule publication active", () => {
  it("écran pas encore préparé, média pas prêt, média en cours de suppression", async () => {
    // Écran 3 : attribué à A mais jamais préparé.
    await expect(requestPublish(b.ctx.a, b.ids.screen3, data)).rejects.toThrow(SCREEN_NOT_READY);
    const s1 = await prepareScreen1();
    const pending = await makeMedia(b.ids.A, "image", "pas-envoye.png", { sent: false });
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: pending.id }, data);
    await expect(requestPublish(b.ctx.a, s1.id, data)).rejects.toThrow(/pas encore prêt/);
    await removeScreenItem(b.ctx.a, item.id, data);
    const doomed = await makeMedia(b.ids.A, "image", "supprime.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: doomed.id }, data);
    await b.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, doomed.id));
    await expect(requestPublish(b.ctx.a, s1.id, data)).rejects.toThrow(/en cours de suppression/);
  });

  it("double clic → la même tâche ; republier pendant la tâche n'en perd rien", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const img2 = await makeMedia(b.ids.A, "image", "b.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const first = await requestPublish(b.ctx.a, s1.id, data);
    const second = await requestPublish(b.ctx.a, s1.id, data);
    expect(first.created).toBe(true);
    expect(second).toMatchObject({ created: false, job: { id: first.job.id } });

    // Pendant l'attente du téléchargement, le commerçant ajoute un média et republie.
    const realSleep = b.deps.sleep;
    let once = true;
    b.deps.sleep = async (ms) => {
      if (once) {
        once = false;
        await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
        const again = await requestPublish(b.ctx.a, s1.id, data);
        expect(again).toMatchObject({ created: false, job: { id: first.job.id } });
      }
      return realSleep(ms);
    };
    expect((await runUntilDone(first.job.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });
});

describe("publication : écran hors ligne et pannes", () => {
  it("écran hors ligne → « en attente », puis reprend à son retour", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    const waiting = await publishAndRun();
    expect(waiting.status).toBe("waiting");
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.status).toBe("waiting");
    expect(state.steps.map((s) => s.state)).toEqual(["done", "waiting", "todo"]);
    expect(state.message).toMatch(/hors ligne/);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, waiting.id))).toEqual([]);

    b.mock.control({ type: "displayOnline", displayId: 1 });
    b.shift(b.deps.config.waitingRecheckMs + 1000);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(waiting.id)).status).toBe("succeeded");
  });

  it("téléchargement trop long → échec lisible, alerte, « Réessayer » crée une nouvelle tâche", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
    const failed = await publishAndRun();
    expect(failed.status).toBe("failed");
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state).toMatchObject({ status: "failed", canRetry: true });
    expect(state.steps.map((s) => s.state)).toEqual(["done", "failed", "todo"]);
    expect(state.message).toMatch(/pas téléchargé/);
    const [alert] = await b.handle.db.select().from(alerts).where(eq(alerts.targetId, failed.id));
    expect(alert).toBeDefined();

    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1, hold: false });
    const retry = await requestPublish(b.ctx.a, s1.id, data);
    expect(retry.created).toBe(true);
    expect((await runUntilDone(retry.job.id)).status).toBe("succeeded");
  });

  it.each([
    ["500 à l'envoi", { type: "http", path: "/api/playlist/library/assign/*", status: 500 }, "sent"],
    ["délai dépassé à la vérification de l'envoi", { type: "http", path: "/api/playlist", delayMs: 1500 }, "sent"],
    ["délai dépassé à la capture", { type: "http", path: "/api/display/requestscreenshot/*", delayMs: 1500 }, "confirmed"],
    ["500 au collectNow", { type: "http", path: "/api/displaygroup/*", status: 500 }, "sent"],
    ["500 à la capture", { type: "http", path: "/api/display/requestscreenshot/*", status: 500 }, "confirmed"],
  ] as const)("%s → échec, pas de faux « publié »", async (_name, fault, step) => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    b.mock.control({ ...fault });
    const failed = await publishAndRun();
    expect(failed.status).toBe("failed");
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.status).toBe("failed");
    expect(state.canRetry).toBe(true);
    expect(state.steps.find((s) => s.key === step)!.state).toBe("failed");
    expect(state.message).not.toMatch(/xibo|http|500|widget/i);
    if (step === "sent" && fault.path.includes("assign")) {
      expect((await screen(s1.id)).publishedAt).toBeNull();
    }
    const [alert] = await b.handle.db.select().from(alerts).where(eq(alerts.targetId, failed.id));
    expect(alert).toBeDefined();
  });

  it("jeton expiré pendant la publication → renouvelé, publication réussie", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    b.mock.control({ type: "expireTokens" });
    expect((await publishAndRun()).status).toBe("succeeded");
  });
});

describe("publication : idempotence", () => {
  it("réponse perdue à l'ajout (résultat incertain) → reprise sans doublon", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const vid = await makeMedia(b.ids.A, "video", "b.mp4");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: vid.id, durationSeconds: 12 }, data);
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", status: 500, afterHandler: true, times: 1 });
    expect((await publishAndRun()).status).toBe("succeeded");
    const widgets = widgetsOf(s1.xiboPlaylistId!);
    expect(widgets.map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId, vid.xiboMediaId]);
    expect(widgets[1]).toMatchObject({ useDuration: 1, duration: 12 });
  });

  it("délai dépassé à l'ajout (Xibo l'a fait, réponse jamais reçue) → reprise sans doublon", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", delayMs: 1500 });
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!)).toHaveLength(1);
  });

  it("worker arrêté après la création d'un widget (identifiant non enregistré) → aucun doublon", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    // Le widget existe déjà dans Xibo, mais la base ne le connaît pas.
    await b.xibo.assignMediaToPlaylist(s1.xiboPlaylistId!, { mediaIds: [img.xiboMediaId!], duration: 10, useDuration: true });
    // Tâche « en cours » dont le worker s'est arrêté (bail expiré).
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await b.handle.db.update(jobs).set({ status: "running", runAfter: new Date(Date.now() - 1000) }).where(eq(jobs.id, j.id));
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!)).toHaveLength(1);
    const [item] = await data.screenItems.list(b.ctx.a, s1.id);
    expect(item!.xiboWidgetId).toBe(widgetsOf(s1.xiboPlaylistId!)[0]!.widgetId);
  });
});

describe("publication : périodes et changements d'heure (Europe/Paris)", () => {
  it("dates envoyées en heure de Paris autour des changements d'heure, sans renvoi ensuite", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const img2 = await makeMedia(b.ids.A, "image", "b.png");
    // 29 mars 2026 : 01:30 (avant le passage à l'heure d'été) → 03:30 (après).
    await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: img.id, fromAt: new Date("2026-03-29T00:30:00Z"), toAt: new Date("2026-03-29T01:30:00Z") },
      data,
    );
    // 25 octobre 2026 : 01:30 heure d'été → 03:30 heure d'hiver (après le retour).
    await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: img2.id, fromAt: new Date("2026-10-24T23:30:00Z"), toAt: new Date("2026-10-25T02:30:00Z") },
      data,
    );
    expect((await publishAndRun()).status).toBe("succeeded");
    const [w1, w2] = widgetsOf(s1.xiboPlaylistId!);
    expect([w1!.fromDt, w1!.toDt]).toEqual(["2026-03-29 01:30:00", "2026-03-29 03:30:00"]);
    expect([w2!.fromDt, w2!.toDt]).toEqual(["2026-10-25 01:30:00", "2026-10-25 03:30:00"]);
    const since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since)).toEqual([]);

    // Période retirée : un seul appel, dates vidées.
    const [item] = await data.screenItems.list(b.ctx.a, s1.id);
    await updateScreenItem(b.ctx.a, item!.id, { fromAt: null, toAt: null }, data);
    const since2 = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since2).map((r) => `${r.method} ${r.path}`)).toEqual([
      `PUT /api/playlist/widget/${w1!.widgetId}/expiry`,
    ]);
    expect(b.mock.state.widgets.get(w1!.widgetId)).toMatchObject({ fromDt: null, toDt: null });
  });

  it("période incohérente refusée", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    await expect(
      addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, fromAt: new Date("2026-03-29T03:00:00Z"), toAt: new Date("2026-03-29T01:00:00Z") }, data),
    ).rejects.toThrow(ValidationError);
    await expect(addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, durationSeconds: 0 }, data)).rejects.toThrow(ValidationError);
  });
});

describe("publication : isolation des clients", () => {
  it("le client B (et l'admin dans l'espace de B) ne peut rien lire ni modifier sur l'écran de A", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const adminAsB = { ...b.ctx.admin, actingAsClientId: b.ids.B };
    for (const ctx of [b.ctx.b, adminAsB]) {
      await expect(getScreenContent(ctx, s1.id, data)).rejects.toThrow(NotFoundError);
      await expect(getPendingChanges(ctx, s1.id, data)).rejects.toThrow(NotFoundError);
      await expect(getPublicationState(ctx, s1.id, data)).rejects.toThrow(NotFoundError);
      await expect(addScreenItem(ctx, s1.id, { mediaId: img.id }, data)).rejects.toThrow(NotFoundError);
      await expect(updateScreenItem(ctx, item.id, { durationSeconds: 5 }, data)).rejects.toThrow(NotFoundError);
      await expect(removeScreenItem(ctx, item.id, data)).rejects.toThrow(NotFoundError);
      await expect(reorderScreenItems(ctx, s1.id, [item.id], data)).rejects.toThrow(NotFoundError);
      await expect(requestPublish(ctx, s1.id, data)).rejects.toThrow(NotFoundError);
    }
    // Un média de B ne peut pas aller sur l'écran de A, même par l'admin global.
    const mediaB = await makeMedia(b.ids.B, "image", "b.png");
    await expect(addScreenItem(b.ctx.admin, s1.id, { mediaId: mediaB.id }, data)).rejects.toThrow();
    // L'admin dans l'espace de A, lui, y a accès.
    const adminAsA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    expect((await getScreenContent(adminAsA, s1.id, data)).items).toHaveLength(1);
    expect(await b.handle.db.select().from(screenItems)).toHaveLength(1);
  });

  it("écran réattribué pendant la publication → tâche arrêtée net, rien poussé pour l'ancien client", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    // Réattribution en base juste avant la première écriture dans Xibo.
    const realList = b.xibo.listPlaylists.bind(b.xibo);
    b.xibo.listPlaylists = async (filter) => {
      await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, s1.id));
      return realList(filter);
    };
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/n'est plus attribué/);
    expect(widgetsOf(s1.xiboPlaylistId!)).toHaveLength(0);
  });
});
