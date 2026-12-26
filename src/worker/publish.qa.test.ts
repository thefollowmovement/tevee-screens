// QA T08a (tour 1) : cas limites de la publication — isolation, entrées
// invalides, concurrence (double clic, republication, retrait pendant la
// tâche), pannes Xibo à chaque étape (500, résultat incertain, jeton expiré),
// worker arrêté au milieu, écran hors ligne pendant les étapes 2 et 3, capture
// qui n'arrive jamais, dates (heure ambiguë d'octobre, minuit, période expirée,
// au-delà de 2038), puis le parcours complet contre le Xibo simulé.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import {
  createDataAccess,
  NotFoundError,
  SCREEN_NOT_READY,
  ValidationError,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { alerts, auditLog, jobs, media, screenItems, screens } from "@/server/db/schema";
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
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ publishDownloadTimeoutMs: 400, publishPollMs: 20, screenshotWaitMs: 300 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const adminAs = (clientId: string): AccessContext => ({ ...b.ctx.admin, actingAsClientId: clientId });
/** Message montré au commerçant : ni jargon Xibo, ni code HTTP. */
const JARGON = /xibo|widget|playlist|http|\b[1-5]\d\d\b|token|jeton|displaygroup|layout/i;

async function runUntilDone(jobId: string, maxRuns = 12) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed" || current.status === "waiting") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, {
    data,
    storageDir: b.deps.config.storageDir,
  });
  expect((await runUntilDone(j.id)).status).toBe("succeeded");
  return screen(screenId);
}
const prepareScreen1 = () => prepare(b.ids.screen1, b.ids.A, "Vitrine");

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
const playlistWrites = (since: number) =>
  b.mock
    .requests()
    .slice(since)
    .filter((r) => r.method !== "GET" && r.path.startsWith("/api/playlist"));

async function publishAndRun(ctx: AccessContext = b.ctx.a, screenId = b.ids.screen1) {
  const { job: j } = await requestPublish(ctx, screenId, data);
  return runUntilDone(j.id);
}

/** Exécute `hook` au premier `sleep` du worker (étape 2 ou 3), une seule fois sauf `every`. */
function onSleep(hook: () => Promise<void>, every = false) {
  const realSleep = b.deps.sleep;
  let done = false;
  b.deps.sleep = async (ms) => {
    if (every || !done) {
      done = true;
      await hook();
    }
    return realSleep(ms);
  };
  return () => {
    b.deps.sleep = realSleep;
  };
}

// ---------------------------------------------------------------------------
describe("QA isolation : chaque fonction exposée, client B et admin dans l'espace de B", () => {
  it("rien n'est modifié chez A par B, même avec une liste d'ordre complète et valide", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const img2 = await makeMedia(b.ids.A, "image", "b.png");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, durationSeconds: 7 }, data);
    const i2 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
    const before = await b.handle.db.select().from(screenItems);
    for (const ctx of [b.ctx.b, adminAs(b.ids.B)]) {
      await expect(reorderScreenItems(ctx, s1.id, [i2.id, i1.id], data)).rejects.toThrow(NotFoundError);
      await expect(updateScreenItem(ctx, i1.id, { durationSeconds: 99 }, data)).rejects.toThrow(NotFoundError);
      await expect(updateScreenItem(ctx, i1.id, { fromAt: null, toAt: null }, data)).rejects.toThrow(NotFoundError);
      await expect(removeScreenItem(ctx, i2.id, data)).rejects.toThrow(NotFoundError);
      await expect(requestPublish(ctx, s1.id, data)).rejects.toThrow(NotFoundError);
      // Le dépôt bas niveau aussi.
      await expect(data.screenItems.get(ctx, i1.id)).rejects.toThrow(NotFoundError);
      await expect(data.publications.request(ctx, s1.id)).rejects.toThrow(NotFoundError);
    }
    expect(await b.handle.db.select().from(screenItems)).toEqual(before);
    expect(await b.handle.db.select().from(jobs).where(eq(jobs.type, "publish"))).toEqual([]);
  });

  it("A ne voit ni ne modifie l'écran de B ; B ne voit pas l'état de publication de A", async () => {
    await prepareScreen1();
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const mediaB = await makeMedia(b.ids.B, "image", "b.png");
    const itemB = await addScreenItem(b.ctx.b, s2.id, { mediaId: mediaB.id }, data);
    await expect(getScreenContent(b.ctx.a, s2.id, data)).rejects.toThrow(NotFoundError);
    await expect(getPublicationState(adminAs(b.ids.A), s2.id, data)).rejects.toThrow(NotFoundError);
    await expect(updateScreenItem(b.ctx.a, itemB.id, { durationSeconds: 3 }, data)).rejects.toThrow(NotFoundError);
    // Média de B mis sur l'écran de A par A, ou par l'admin dans l'espace de A : refusé.
    await expect(addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: mediaB.id }, data)).rejects.toThrow();
    await expect(addScreenItem(adminAs(b.ids.A), b.ids.screen1, { mediaId: mediaB.id }, data)).rejects.toThrow();
    expect(await data.screenItems.list(b.ctx.a, b.ids.screen1)).toEqual([]);
  });

  it("réordonner avec un élément d'un autre écran (même client ou autre client) : refusé, rien ne bouge", async () => {
    const s1 = await prepareScreen1();
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const onScreen3 = await addScreenItem(b.ctx.a, b.ids.screen3, { mediaId: img.id }, data);
    const mediaB = await makeMedia(b.ids.B, "image", "b.png");
    const itemB = await addScreenItem(b.ctx.b, b.ids.screen2, { mediaId: mediaB.id }, data);
    await expect(reorderScreenItems(b.ctx.a, s1.id, [onScreen3.id], data)).rejects.toThrow(ValidationError);
    await expect(reorderScreenItems(b.ctx.a, s1.id, [itemB.id], data)).rejects.toThrow(ValidationError);
    await expect(reorderScreenItems(b.ctx.a, s1.id, [i1.id, itemB.id], data)).rejects.toThrow(ValidationError);
    await expect(reorderScreenItems(b.ctx.a, s1.id, [], data)).rejects.toThrow(ValidationError);
    expect((await data.screenItems.get(b.ctx.b, itemB.id)).position).toBe(itemB.position);
    expect((await data.screenItems.get(b.ctx.a, onScreen3.id)).screenId).toBe(b.ids.screen3);
    // Liste vide sur un écran vide : rien à faire, accepté.
    await removeScreenItem(b.ctx.a, i1.id, data);
    expect(await reorderScreenItems(b.ctx.a, s1.id, [], data)).toEqual([]);
  });

  it("identifiants piégés (caractère nul, très longs, injection) : « introuvable », jamais une erreur de base", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    for (const bad of [`${s1.id}\0`, "\0", "x".repeat(5000), "' OR 1=1 --", ""]) {
      await expect(getScreenContent(b.ctx.a, bad, data)).rejects.toThrow(NotFoundError);
      await expect(getPendingChanges(b.ctx.a, bad, data)).rejects.toThrow(NotFoundError);
      await expect(getPublicationState(b.ctx.a, bad, data)).rejects.toThrow(NotFoundError);
      await expect(requestPublish(b.ctx.a, bad, data)).rejects.toThrow(NotFoundError);
      await expect(addScreenItem(b.ctx.a, bad, { mediaId: img.id }, data)).rejects.toThrow(NotFoundError);
      await expect(addScreenItem(b.ctx.a, s1.id, { mediaId: bad }, data)).rejects.toThrow(NotFoundError);
      await expect(updateScreenItem(b.ctx.a, bad, { durationSeconds: 5 }, data)).rejects.toThrow(NotFoundError);
      await expect(removeScreenItem(b.ctx.a, bad, data)).rejects.toThrow(NotFoundError);
      await expect(reorderScreenItems(b.ctx.a, bad, [i1.id], data)).rejects.toThrow(NotFoundError);
      // Identifiant bien formé mais inconnu : « la liste a changé » (refus lisible) ; malformé : « introuvable ».
      await expect(reorderScreenItems(b.ctx.a, s1.id, [bad], data)).rejects.toSatisfy(
        (e) => e instanceof NotFoundError || e instanceof ValidationError,
      );
    }
    await expect(
      reorderScreenItems(b.ctx.a, s1.id, "pas une liste" as unknown as string[], data),
    ).rejects.toThrow();
    expect(await data.screenItems.list(b.ctx.a, s1.id)).toHaveLength(1);
  });

  it("un client qui crée lui-même une tâche « publish » visant l'écran de B : rien n'est écrit chez B", async () => {
    await prepareScreen1();
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const mediaB = await makeMedia(b.ids.B, "image", "b.png");
    await addScreenItem(b.ctx.b, s2.id, { mediaId: mediaB.id }, data);
    const since = b.mock.requests().length;
    let created;
    try {
      created = await data.jobs.create(b.ctx.a, { type: "publish", payload: { screenId: s2.id } });
    } catch {
      created = undefined; // refusé dès la création : très bien.
    }
    if (created) {
      expect(created.clientId).toBe(b.ids.A);
      const done = await runUntilDone(created.id);
      expect(done.status).toBe("failed");
    }
    expect(playlistWrites(since)).toEqual([]);
    expect(widgetsOf(s2.xiboPlaylistId!)).toEqual([]);
    expect((await screen(s2.id)).publishedAt).toBeNull();
  });

  it("un client ne peut pas écrire l'identifiant Xibo d'un élément ni changer son média par la modification", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const other = await makeMedia(b.ids.A, "image", "b.png");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    await expect(data.screenItems.update(b.ctx.a, i1.id, { xiboWidgetId: 999 } as never)).rejects.toThrow();
    await expect(
      data.screenItems.add(b.ctx.a, s1.id, { mediaId: img.id, position: 5, xiboWidgetId: 999 } as never),
    ).rejects.toThrow();
    const updated = await updateScreenItem(
      b.ctx.a,
      i1.id,
      { durationSeconds: 5, mediaId: other.id, xiboWidgetId: 7, position: 40 } as never,
      data,
    );
    expect(updated).toMatchObject({ mediaId: img.id, xiboWidgetId: null, position: 0, durationSeconds: 5 });
  });
});

// ---------------------------------------------------------------------------
describe("QA entrées invalides", () => {
  it("durées : 0, négative, non entière, énorme, NaN, Infini, texte → refus lisible ; 1 s et 24 h acceptées", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    for (const bad of [0, -5, 1.5, 86_401, 1e12, Number.NaN, Number.POSITIVE_INFINITY, "10" as unknown as number]) {
      await expect(addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, durationSeconds: bad }, data)).rejects.toThrow(
        ValidationError,
      );
      await expect(updateScreenItem(b.ctx.a, item.id, { durationSeconds: bad }, data)).rejects.toThrow(
        /durée doit être un nombre entier/,
      );
    }
    expect((await updateScreenItem(b.ctx.a, item.id, { durationSeconds: 1 }, data)).durationSeconds).toBe(1);
    expect((await updateScreenItem(b.ctx.a, item.id, { durationSeconds: 86_400 }, data)).durationSeconds).toBe(86_400);
    expect((await updateScreenItem(b.ctx.a, item.id, { durationSeconds: null }, data)).durationSeconds).toBeNull();
    expect(await data.screenItems.list(b.ctx.a, s1.id)).toHaveLength(1);
  });

  it("périodes : inversée, de durée nulle, date invalide, fin modifiée avant le début existant → refus", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const t = new Date("2026-12-01T10:00:00Z");
    await expect(addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, fromAt: t, toAt: t }, data)).rejects.toThrow(
      ValidationError,
    );
    await expect(
      addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, fromAt: new Date("pas une date") }, data),
    ).rejects.toThrow(
      new ValidationError("Une date de la période d'affichage n'est pas valide\u00a0: choisissez de nouveau la date et l'heure."),
    );
    await expect(
      addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, toAt: "2026-12-01" as unknown as Date }, data),
    ).rejects.toThrow(ValidationError);
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, fromAt: t }, data);
    await expect(updateScreenItem(b.ctx.a, item.id, { toAt: new Date("2026-11-30T10:00:00Z") }, data)).rejects.toThrow(
      /après son début/,
    );
    const ok = await updateScreenItem(b.ctx.a, item.id, { toAt: new Date("2026-12-02T10:00:00Z") }, data);
    // Début inchangé (patch partiel).
    expect(ok.fromAt?.toISOString()).toBe(t.toISOString());
    await expect(updateScreenItem(b.ctx.a, item.id, { fromAt: new Date("2026-12-03T00:00:00Z") }, data)).rejects.toThrow(
      /après son début/,
    );
  });

  it("média inexistant ou en cours de suppression : refus à l'ajout", async () => {
    const s1 = await prepareScreen1();
    await expect(
      addScreenItem(b.ctx.a, s1.id, { mediaId: "00000000-0000-4000-8000-000000000000" }, data),
    ).rejects.toThrow(NotFoundError);
    const doomed = await makeMedia(b.ids.A, "image", "d.png");
    await b.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, doomed.id));
    await expect(addScreenItem(b.ctx.a, s1.id, { mediaId: doomed.id }, data)).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
describe("QA refus et concurrence à la demande de publication", () => {
  it("écran dont la dernière préparation a échoué, ou sans client : refus lisible", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    // Nouvelle préparation, en échec.
    const prep = await data.jobs.create(b.ctx.admin, { type: "prepare_screen", clientId: b.ids.A, payload: { screenId: s1.id } });
    await b.handle.db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, prep.id));
    await expect(requestPublish(b.ctx.a, s1.id, data)).rejects.toThrow(SCREEN_NOT_READY);
    expect(SCREEN_NOT_READY).not.toMatch(JARGON);
    // Préparation en cours : toujours pas prêt.
    await b.handle.db.update(jobs).set({ status: "running" }).where(eq(jobs.id, prep.id));
    await expect(requestPublish(b.ctx.a, s1.id, data)).rejects.toThrow(SCREEN_NOT_READY);
    // Écran non attribué, par l'admin global.
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, s1.id));
    await expect(requestPublish(b.ctx.admin, s1.id, data)).rejects.toThrow(ValidationError);
    expect(await b.handle.db.select().from(jobs).where(eq(jobs.type, "publish"))).toEqual([]);
  });

  it("5 demandes simultanées → une seule tâche, la même pour toutes", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    const results = await Promise.all([
      requestPublish(b.ctx.a, s1.id, data),
      requestPublish(b.ctx.a, s1.id, data),
      requestPublish(adminAs(b.ids.A), s1.id, data),
      requestPublish(b.ctx.a, s1.id, data),
      requestPublish(b.ctx.admin, s1.id, data),
    ]);
    expect(new Set(results.map((r) => r.job.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(results[0]!.job.clientId).toBe(b.ids.A);
    expect(await b.handle.db.select().from(jobs).where(eq(jobs.type, "publish"))).toHaveLength(1);
  });

  it("média passé « en cours de suppression » entre la demande et l'exécution : échec lisible, rien écrit, pas de faux « publié »", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await b.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, img.id));
    const since = b.mock.requests().length;
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    expect(playlistWrites(since)).toEqual([]);
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state).toMatchObject({ status: "failed", canRetry: true });
    expect(state.message).not.toMatch(JARGON);
    expect((await screen(s1.id)).publishedAt).toBeNull();
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
describe("QA modifications pendant une publication", () => {
  it("republier pendant qu'elle est « à faire » : la tâche publie le contenu le plus récent", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const img2 = await makeMedia(b.ids.A, "image", "b.png");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const first = await requestPublish(b.ctx.a, s1.id, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id, durationSeconds: 4 }, data);
    await removeScreenItem(b.ctx.a, i1.id, data);
    const again = await requestPublish(b.ctx.a, s1.id, data);
    expect(again).toMatchObject({ created: false, job: { id: first.job.id } });
    expect((await runUntilDone(first.job.id)).status).toBe("succeeded");
    const widgets = widgetsOf(s1.xiboPlaylistId!);
    expect(widgets.map((w) => [w.mediaIds[0], w.duration])).toEqual([[img2.xiboMediaId, 4]]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });

  it("retirer un élément pendant la publication sans republier : rien de perdu, « 1 modification » à publier", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const img2 = await makeMedia(b.ids.A, "image", "b.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const i2 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    const restore = onSleep(() => removeScreenItem(b.ctx.a, i2.id, data));
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    restore();
    // L'envoi était déjà fait : l'élément retiré est encore dans Xibo, et c'est compté.
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);
    expect((await getScreenContent(b.ctx.a, s1.id, data)).pendingChanges).toBe(1);
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });

  it("retirer pendant la publication PUIS republier : état final = dernier contenu, une seule tâche", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const img2 = await makeMedia(b.ids.A, "image", "b.png");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const i2 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    onSleep(async () => {
      await removeScreenItem(b.ctx.a, i1.id, data);
      await updateScreenItem(b.ctx.a, i2.id, { durationSeconds: 33 }, data);
      expect((await requestPublish(b.ctx.a, s1.id, data)).job.id).toBe(j.id);
    });
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => [w.mediaIds[0], w.duration])).toEqual([[img2.xiboMediaId, 33]]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
    expect(await b.handle.db.select().from(jobs).where(eq(jobs.type, "publish"))).toHaveLength(1);
  });

  it("republier pendant l'attente « écran hors ligne » : même tâche, le nouveau contenu part au retour de l'écran", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const img2 = await makeMedia(b.ids.A, "video", "b.mp4");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    const waiting = await publishAndRun();
    expect(waiting.status).toBe("waiting");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);
    const again = await requestPublish(b.ctx.a, s1.id, data);
    expect(again).toMatchObject({ created: false, job: { id: waiting.id } });
    b.mock.control({ type: "displayOnline", displayId: 1 });
    b.shift(b.deps.config.waitingRecheckMs + 1000);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(waiting.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });

  it("republications répétées pendant une même exécution : l'état affiché ne dit jamais « hors ligne » pour un écran en ligne", async () => {
    const s1 = await prepareScreen1();
    const medias: Awaited<ReturnType<typeof makeMedia>>[] = [];
    for (let i = 0; i < 6; i++) medias.push(await makeMedia(b.ids.A, "image", `m${i}.png`));
    await addScreenItem(b.ctx.a, s1.id, { mediaId: medias[0]!.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    let n = 1;
    const restore = onSleep(async () => {
      if (n >= medias.length) return;
      await addScreenItem(b.ctx.a, s1.id, { mediaId: medias[n]!.id }, data);
      n += 1;
      await requestPublish(b.ctx.a, s1.id, data);
    }, true);
    const after = await runUntilDone(j.id, 1);
    restore();
    if (after.status !== "succeeded") {
      const state = await getPublicationState(b.ctx.a, s1.id, data);
      // L'écran est en ligne : le commerçant ne doit pas lire « hors ligne ».
      expect(state.message).not.toMatch(/hors ligne/);
    }
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!)).toHaveLength(n);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });

  it("écran réattribué pendant l'attente du téléchargement : arrêt net, aucune capture ni écriture pour B", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    let since = 0;
    onSleep(async () => {
      await b.handle.db
        .update(screens)
        .set({ clientId: b.ids.B, publishedItems: null, publishedAt: null })
        .where(eq(screens.id, s1.id));
      since = b.mock.requests().length;
    });
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    const after = b.mock.requests().slice(since).filter((r) => r.method !== "GET");
    expect(after).toEqual([]);
    const s = await screen(s1.id);
    expect(s.lastScreenshotAt).toBeNull();
    expect(s.publishedItems).toBeNull();
    // B ne voit pas la tâche de A.
    expect((await getPublicationState(b.ctx.b, s1.id, data)).status).toBe("none");
  });

  it("écran réattribué pendant l'attente « hors ligne » : la tâche de A est annulée, invisible pour B", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    const waiting = await publishAndRun();
    expect(waiting.status).toBe("waiting");
    await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Chez B", { data, storageDir: b.deps.config.storageDir });
    expect((await job(waiting.id)).status).toBe("failed");
    expect((await getPublicationState(b.ctx.b, s1.id, data)).status).toBe("none");
    expect(await getPendingChanges(b.ctx.b, s1.id, data)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe("QA Xibo modifié à la main entre deux publications", () => {
  it("widget supprimé à la main → recréé une seule fois ; widget étranger ajouté → retiré ; durée changée → corrigée", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const img2 = await makeMedia(b.ids.A, "image", "b.png");
    const stranger = await makeMedia(b.ids.A, "image", "etranger.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id, durationSeconds: 20 }, data);
    expect((await publishAndRun()).status).toBe("succeeded");
    const [w1, w2] = widgetsOf(s1.xiboPlaylistId!);
    b.mock.state.widgets.delete(w1!.widgetId);
    w2!.duration = 99;
    await b.xibo.assignMediaToPlaylist(s1.xiboPlaylistId!, { mediaIds: [stranger.xiboMediaId!], useDuration: true, duration: 5 });
    expect((await publishAndRun()).status).toBe("succeeded");
    const widgets = widgetsOf(s1.xiboPlaylistId!);
    expect(widgets.map((w) => [w.mediaIds[0], w.duration])).toEqual([
      [img.xiboMediaId, 10],
      [img2.xiboMediaId, 20],
    ]);
    expect(widgets[1]!.widgetId).toBe(w2!.widgetId);
    const since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since)).toEqual([]);
  });

  it("même média deux fois sur l'écran : deux widgets, retrait de l'un garde l'autre, sans réécriture inutile", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, durationSeconds: 5 }, data);
    const i2 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, durationSeconds: 8 }, data);
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.duration)).toEqual([5, 8]);
    let since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since)).toEqual([]);
    const keep = (await data.screenItems.get(b.ctx.a, i2.id)).xiboWidgetId;
    await removeScreenItem(b.ctx.a, i1.id, data);
    since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since).map((r) => r.method)).toEqual(["DELETE"]);
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => [w.widgetId, w.duration])).toEqual([[keep, 8]]);
  });

  it("média supprimé dans Xibo à la main : échec lisible pour le commerçant, alerte pour Tevee, pas de faux « publié »", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const gone = await makeMedia(b.ids.A, "image", "disparu.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publishAndRun()).status).toBe("succeeded");
    const publishedAt = (await screen(s1.id)).publishedAt;
    b.mock.state.media.delete(gone.xiboMediaId!);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: gone.id }, data);
    const failed = await publishAndRun();
    expect(failed.status).toBe("failed");
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state).toMatchObject({ status: "failed", canRetry: true });
    expect(state.steps[0]!.state).toBe("failed");
    expect(state.message).not.toMatch(JARGON);
    expect((await screen(s1.id)).publishedAt).toEqual(publishedAt);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, failed.id))).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe("QA pannes Xibo à chaque écriture de l'étape 1", () => {
  /** Deux éléments publiés, puis une modification qui déclenche un seul type d'écriture. */
  async function base() {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const vid = await makeMedia(b.ids.A, "video", "b.mp4");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const i2 = await addScreenItem(b.ctx.a, s1.id, { mediaId: vid.id }, data);
    expect((await publishAndRun()).status).toBe("succeeded");
    return { s1, i1, i2, img, vid };
  }
  const cases: [string, { path: string; method: string }, (x: Awaited<ReturnType<typeof base>>) => Promise<void>][] = [
    ["retrait", { path: "/api/playlist/widget/*", method: "DELETE" }, async (x) => removeScreenItem(b.ctx.a, x.i1.id, data)],
    [
      "durée",
      { path: "/api/playlist/widget/*", method: "PUT" },
      async (x) => {
        await updateScreenItem(b.ctx.a, x.i2.id, { durationSeconds: 17 }, data);
      },
    ],
    [
      "période",
      { path: "/api/playlist/widget/*", method: "PUT" },
      async (x) => {
        await updateScreenItem(
          b.ctx.a,
          x.i1.id,
          { fromAt: new Date("2026-12-24T23:00:00Z"), toAt: new Date("2026-12-25T23:00:00Z") },
          data,
        );
      },
    ],
    [
      "ordre",
      { path: "/api/playlist/order/*", method: "POST" },
      async (x) => {
        await reorderScreenItems(b.ctx.a, x.s1.id, [x.i2.id, x.i1.id], data);
      },
    ],
  ];

  it.each(cases)("résultat incertain sur « %s » (Xibo l'a fait, réponse perdue) → reprise, état final correct, sans doublon", async (_n, fault, change) => {
    const x = await base();
    await change(x);
    b.mock.control({ type: "http", ...fault, status: 500, afterHandler: true, times: 1 });
    const done = await publishAndRun();
    expect(done.status).toBe("succeeded");
    expect(await getPendingChanges(b.ctx.a, x.s1.id, data)).toBe(0);
    // État Xibo = état demandé, et republier n'écrit plus rien.
    const items = await data.screenItems.list(b.ctx.a, x.s1.id);
    expect(widgetsOf(x.s1.xiboPlaylistId!).map((w) => w.widgetId)).toEqual(items.map((i) => i.xiboWidgetId));
    const since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since)).toEqual([]);
  });

  it.each(cases)("coupure réseau sur « %s » → reprise sans doublon", async (_n, fault, change) => {
    const x = await base();
    await change(x);
    b.mock.control({ type: "http", ...fault, network: true, afterHandler: true, times: 1 });
    expect((await publishAndRun()).status).toBe("succeeded");
    const items = await data.screenItems.list(b.ctx.a, x.s1.id);
    expect(widgetsOf(x.s1.xiboPlaylistId!).map((w) => w.widgetId)).toEqual(items.map((i) => i.xiboWidgetId));
  });

  it.each(cases)("500 persistant sur « %s » → échec lisible, alerte, modifications toujours « à publier »", async (_n, fault, change) => {
    const x = await base();
    await change(x);
    const pending = await getPendingChanges(b.ctx.a, x.s1.id, data);
    expect(pending).toBeGreaterThan(0);
    b.mock.control({ type: "http", ...fault, status: 500 });
    const failed = await publishAndRun();
    expect(failed.status).toBe("failed");
    const state = await getPublicationState(b.ctx.a, x.s1.id, data);
    expect(state).toMatchObject({ status: "failed", canRetry: true });
    expect(state.steps.map((s) => s.state)).toEqual(["failed", "todo", "todo"]);
    expect(state.message).not.toMatch(JARGON);
    expect(await getPendingChanges(b.ctx.a, x.s1.id, data)).toBe(pending);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, failed.id))).toHaveLength(1);
    // « Réessayer » une fois Xibo revenu : tout passe.
    b.mock.clearFaults();
    const retry = await requestPublish(b.ctx.a, x.s1.id, data);
    expect(retry.created).toBe(true);
    expect((await runUntilDone(retry.job.id)).status).toBe("succeeded");
    expect(await getPendingChanges(b.ctx.a, x.s1.id, data)).toBe(0);
  });

  it("jeton expiré pendant l'attente du téléchargement → renouvelé, publication réussie", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    onSleep(async () => {
      b.mock.control({ type: "expireTokens" });
    });
    expect((await publishAndRun()).status).toBe("succeeded");
    expect((await getPublicationState(b.ctx.a, s1.id, data)).status).toBe("succeeded");
  });

  it("500 sur la lecture de l'état de l'écran pendant l'étape 2 → échec sur « Téléchargée », pas de faux « publié »", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    onSleep(async () => {
      b.mock.control({ type: "http", path: "/api/display", method: "GET", status: 500 });
    });
    const failed = await publishAndRun();
    expect(failed.status).toBe("failed");
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.status).toBe("failed");
    expect(state.steps.some((s) => s.state === "failed")).toBe(true);
    expect(state.message).not.toMatch(JARGON);
    expect((await screen(s1.id)).lastScreenshotAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("QA worker arrêté au milieu, écran hors ligne pendant les étapes 2 et 3, capture absente", () => {
  it("arrêt en pleine étape 1 (un widget enregistré, un créé non enregistré, un intrus, mauvais ordre) → reprise exacte", async () => {
    const s1 = await prepareScreen1();
    const img1 = await makeMedia(b.ids.A, "image", "1.png");
    const img2 = await makeMedia(b.ids.A, "image", "2.png");
    const vid = await makeMedia(b.ids.A, "video", "3.mp4");
    const old = await makeMedia(b.ids.A, "image", "ancien.png");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img1.id }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: vid.id }, data);
    const pl = s1.xiboPlaylistId!;
    const add = async (m: { xiboMediaId: number | null }) => {
      const after = await b.xibo.assignMediaToPlaylist(pl, { mediaIds: [m.xiboMediaId!], useDuration: true, duration: 10 });
      return after.widgets!.at(-1)!.widgetId;
    };
    const w2 = await add(img2);
    await add(old);
    const w1 = await add(img1);
    await b.handle.db.update(screenItems).set({ xiboWidgetId: w1 }).where(eq(screenItems.id, i1.id));
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await b.handle.db
      .update(jobs)
      .set({ status: "running", runAfter: new Date(Date.now() - 1000) })
      .where(eq(jobs.id, j.id));
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    const widgets = widgetsOf(pl);
    expect(widgets.map((w) => w.mediaIds[0])).toEqual([img1.xiboMediaId, img2.xiboMediaId, vid.xiboMediaId]);
    expect(widgets.slice(0, 2).map((w) => w.widgetId)).toEqual([w1, w2]);
    expect(widgets[2]).toMatchObject({ useDuration: 0 });
    const items = await data.screenItems.list(b.ctx.a, s1.id);
    expect(items.map((i) => i.xiboWidgetId)).toEqual(widgets.map((w) => w.widgetId));
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });

  it("arrêt pendant l'étape 2 (envoi déjà fait) → reprise sans aucune écriture sur la playlist", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    expect((await publishAndRun()).status).toBe("succeeded");
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await b.handle.db
      .update(jobs)
      .set({
        status: "running",
        runAfter: new Date(Date.now() - 1000),
        steps: [
          { key: "sent", label: "Envoyée au serveur", status: "succeeded" },
          { key: "downloaded", label: "Téléchargée par l'écran", status: "running" },
          { key: "confirmed", label: "Affichage confirmé par capture", status: "pending" },
        ],
        currentStep: "downloaded",
      })
      .where(eq(jobs.id, j.id));
    // Pendant l'arrêt, l'état affiché reste « en cours », jamais « publié ».
    expect((await getPublicationState(b.ctx.a, s1.id, data)).status).toBe("in_progress");
    const since = b.mock.requests().length;
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(playlistWrites(since)).toEqual([]);
    expect(widgetsOf(s1.xiboPlaylistId!)).toHaveLength(1);
  });

  it("écran hors ligne pendant l'attente du téléchargement → « en attente », sans alerte, puis reprise", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    const restore = onSleep(async () => {
      b.mock.control({ type: "displayOffline", displayId: 1 });
    });
    const waiting = await publishAndRun();
    restore();
    expect(waiting.status).toBe("waiting");
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.steps.map((s) => s.state)).toEqual(["done", "waiting", "todo"]);
    expect(state.message).toMatch(/hors ligne/);
    expect(state.canRetry).toBe(false);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, waiting.id))).toEqual([]);
    b.mock.control({ type: "displayOnline", displayId: 1 });
    b.shift(b.deps.config.waitingRecheckMs + 1000);
    const since = b.mock.requests().length;
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(waiting.id)).status).toBe("succeeded");
    expect(playlistWrites(since)).toEqual([]);
  });

  it("écran qui se déconnecte au moment de la capture → finit « en attente », pas en échec ni « publié »", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    const real = b.xibo.requestScreenshot.bind(b.xibo);
    b.xibo.requestScreenshot = async (displayId) => {
      b.mock.control({ type: "displayOffline", displayId: 1 });
      return real(displayId);
    };
    const done = await publishAndRun();
    expect(done.status).toBe("waiting");
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.status).toBe("waiting");
    expect((await screen(s1.id)).lastScreenshotAt).toBeNull();
  });

  it("capture qui n'arrive jamais (écran en ligne) → échec sur « Affichage confirmé », alerte, « Réessayer »", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "image", "a.png")).id }, data);
    const real = b.xibo.listDisplays.bind(b.xibo);
    b.xibo.listDisplays = async (filter) => (await real(filter)).map((d) => ({ ...d, screenShotRequested: 1 }));
    const failed = await publishAndRun();
    expect(failed.status).toBe("failed");
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state).toMatchObject({ status: "failed", canRetry: true });
    expect(state.steps.map((s) => s.state)).toEqual(["done", "done", "failed"]);
    expect(state.message).toMatch(/capture/);
    expect(state.message).not.toMatch(JARGON);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, failed.id))).toHaveLength(1);
    // Le contenu, lui, est bien envoyé : rien « à publier ».
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe("QA dates des périodes (Europe/Paris)", () => {
  async function publishWithPeriod(fromAt: Date | null, toAt: Date | null) {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, fromAt, toAt }, data);
    expect((await publishAndRun()).status).toBe("succeeded");
    return s1;
  }
  async function expectNoRewrite() {
    const since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since).map((r) => `${r.method} ${r.path}`)).toEqual([]);
  }

  it("minuit le 31 décembre (heure d'hiver) et minuit le 14 juillet (heure d'été)", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const img2 = await makeMedia(b.ids.A, "image", "b.png");
    await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: img.id, fromAt: new Date("2026-12-31T23:00:00Z"), toAt: new Date("2027-01-01T22:59:59Z") },
      data,
    );
    await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: img2.id, fromAt: new Date("2027-07-13T22:00:00Z"), toAt: new Date("2027-07-14T22:00:00Z") },
      data,
    );
    expect((await publishAndRun()).status).toBe("succeeded");
    const [w1, w2] = widgetsOf(s1.xiboPlaylistId!);
    expect([w1!.fromDt, w1!.toDt]).toEqual(["2027-01-01 00:00:00", "2027-01-01 23:59:59"]);
    expect([w2!.fromDt, w2!.toDt]).toEqual(["2027-07-14 00:00:00", "2027-07-15 00:00:00"]);
    await expectNoRewrite();
  });

  it("début seul, fin seule, millisecondes : envoyés une fois, sans renvoi ensuite", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    const img2 = await makeMedia(b.ids.A, "image", "b.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, fromAt: new Date("2026-12-01T08:15:30.750Z") }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id, toAt: new Date("2026-12-24T17:00:00Z") }, data);
    expect((await publishAndRun()).status).toBe("succeeded");
    const [w1, w2] = widgetsOf(s1.xiboPlaylistId!);
    expect([w1!.fromDt, w1!.toDt]).toEqual(["2026-12-01 09:15:30", null]);
    expect([w2!.fromDt, w2!.toDt]).toEqual([null, "2026-12-24 18:00:00"]);
    await expectNoRewrite();
  });

  it("période déjà terminée : la publication ne plante pas et n'est pas renvoyée à chaque fois", async () => {
    const s1 = await publishWithPeriod(new Date("2026-01-01T09:00:00Z"), new Date("2026-01-02T09:00:00Z"));
    expect(widgetsOf(s1.xiboPlaylistId!)[0]!.toDt).toBe("2026-01-02 10:00:00");
    await expectNoRewrite();
  });

  it("25 octobre 2026, heure ambiguë 02:30 (1re occurrence, heure d'été) : pas de renvoi à chaque publication", async () => {
    // 00:30Z = 02:30 heure d'été (avant le retour à l'heure d'hiver).
    await publishWithPeriod(new Date("2026-10-25T00:30:00Z"), new Date("2026-10-25T05:00:00Z"));
    await expectNoRewrite();
  });

  it("25 octobre 2026, heure ambiguë 02:30 (2e occurrence, heure d'hiver) : pas de renvoi à chaque publication", async () => {
    // 01:30Z = 02:30 heure d'hiver (après le retour).
    await publishWithPeriod(new Date("2026-10-25T01:30:00Z"), new Date("2026-10-25T05:00:00Z"));
    await expectNoRewrite();
  });

  it("29 mars 2026, période qui enjambe l'heure qui n'existe pas (01:59 → 03:00)", async () => {
    const s1 = await publishWithPeriod(new Date("2026-03-29T00:59:00Z"), new Date("2026-03-29T01:00:00Z"));
    const [w] = widgetsOf(s1.xiboPlaylistId!);
    expect([w!.fromDt, w!.toDt]).toEqual(["2026-03-29 01:59:00", "2026-03-29 03:00:00"]);
    await expectNoRewrite();
  });

  it("date au-delà de 2038 (limite des dates Xibo) : refusée à la saisie, ou publiée sans renvoi perpétuel", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "a.png");
    let added = true;
    try {
      await addScreenItem(
        b.ctx.a,
        s1.id,
        { mediaId: img.id, fromAt: new Date("2026-12-01T00:00:00Z"), toAt: new Date("2040-01-01T00:00:00Z") },
        data,
      );
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      added = false;
    }
    if (added) {
      expect((await publishAndRun()).status).toBe("succeeded");
      await expectNoRewrite();
    }
  });
});

// ---------------------------------------------------------------------------
describe("QA parcours complet contre le Xibo simulé", () => {
  it("ajouts (image, vidéo, durée, période) → réordonner → publier → 3 étapes observées → capture enregistrée", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "promo.png");
    const vid = await makeMedia(b.ids.A, "video", "film.mp4");
    const img2 = await makeMedia(b.ids.A, "image", "noel.png");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const i2 = await addScreenItem(b.ctx.a, s1.id, { mediaId: vid.id }, data);
    const i3 = await addScreenItem(
      b.ctx.a,
      s1.id,
      {
        mediaId: img2.id,
        durationSeconds: 15,
        fromAt: new Date("2026-12-01T07:00:00Z"),
        toAt: new Date("2026-12-26T07:00:00Z"),
      },
      data,
    );
    await reorderScreenItems(b.ctx.a, s1.id, [i3.id, i1.id, i2.id], data);

    let content = await getScreenContent(b.ctx.a, s1.id, data);
    expect(content.items.map((i) => [i.mediaName, i.mediaType, i.mediaReady, i.position])).toEqual([
      ["noel.png", "image", true, 0],
      ["promo.png", "image", true, 1],
      ["film.mp4", "video", true, 2],
    ]);
    expect(content.pendingChanges).toBe(3);
    expect(content.publication.status).toBe("none");
    expect(content.publication.message).not.toMatch(JARGON);

    const start = b.mock.requests().length;
    const { job: j, created } = await requestPublish(b.ctx.a, s1.id, data);
    expect(created).toBe(true);
    expect((await getPublicationState(b.ctx.a, s1.id, data)).status).toBe("in_progress");

    // États observés à chaque attente du worker.
    const seen: string[] = [];
    onSleep(async () => {
      const st = await getPublicationState(b.ctx.a, s1.id, data);
      const sig = `${st.status}:${st.steps.map((s) => s.state).join(",")}`;
      if (seen.at(-1) !== sig) seen.push(sig);
      expect(st.message).not.toMatch(JARGON);
    }, true);
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(seen).toEqual(["in_progress:done,in_progress,todo", "in_progress:done,done,in_progress"]);

    const widgets = widgetsOf(s1.xiboPlaylistId!);
    expect(widgets.map((w) => w.mediaIds[0])).toEqual([img2.xiboMediaId, img.xiboMediaId, vid.xiboMediaId]);
    expect(widgets[0]).toMatchObject({ useDuration: 1, duration: 15, fromDt: "2026-12-01 08:00:00", toDt: "2026-12-26 08:00:00" });
    expect(widgets[1]).toMatchObject({ useDuration: 1, duration: 10, fromDt: null, toDt: null });
    expect(widgets[2]).toMatchObject({ useDuration: 0 });

    content = await getScreenContent(b.ctx.a, s1.id, data);
    expect(content.pendingChanges).toBe(0);
    expect(content.publication).toMatchObject({ status: "succeeded", canRetry: false, jobId: j.id });
    expect(content.publication.steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(content.publication.message).not.toMatch(JARGON);
    const s = await screen(s1.id);
    expect(s.lastScreenshotPath).not.toBeNull();
    expect(s.lastScreenshotAt!.getTime()).toBeGreaterThanOrEqual(s.publishedAt!.getTime());
    // collectNow envoyé au groupe dédié de l'écran, une capture demandée.
    const reqs = b.mock.requests().slice(start);
    expect(reqs.filter((r) => r.path === `/api/displaygroup/${s1.xiboDisplayGroupId}/action/collectNow`)).toHaveLength(1);
    expect(reqs.filter((r) => r.path === `/api/display/requestscreenshot/${s1.xiboDisplayId}`)).toHaveLength(1);
    // Journal d'audit des modifications du commerçant.
    const audit = await b.handle.db.select().from(auditLog).where(eq(auditLog.targetId, s1.id));
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["screen_item.add", "screen_item.reorder"]),
    );
    // Une seule tâche de publication, aucune alerte.
    expect(await b.handle.db.select().from(jobs).where(eq(jobs.type, "publish"))).toHaveLength(1);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, j.id))).toEqual([]);
  });
});
