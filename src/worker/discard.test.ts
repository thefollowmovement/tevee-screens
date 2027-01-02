// T08b : « Annuler » sur la page « Modifier un écran » — la liste revient
// exactement à la dernière publication (vérifié en republiant : aucune
// écriture vers le Xibo simulé), liste jamais publiée, média publié devenu
// indisponible, isolation des clients.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { AUTO_IMAGE_SECONDS } from "@/app/(client)/ecrans/[id]/editor-state";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { auditLog, jobs, media, screenItems, screens } from "@/server/db/schema";
import {
  addScreenItem,
  discardScreenChanges,
  getPendingChanges,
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

async function runUntilDone(jobId: string, maxRuns = 10) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed" || current.status === "waiting") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function prepareScreen1() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", {
    data,
    storageDir: b.deps.config.storageDir,
  });
  expect((await runUntilDone(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
}

async function makeMedia(clientId: string, type: "image" | "video", name: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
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
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type, sizeBytes: 10, mimeType: type === "video" ? "video/mp4" : "image/png", xiboMediaId })
    .returning();
  return row!;
}

const playlistWrites = (since: number) =>
  b.mock
    .requests()
    .slice(since)
    .filter((r) => r.method !== "GET" && r.path.startsWith("/api/playlist"));

async function publishAndRun(ctx = b.ctx.a) {
  const { job: j } = await requestPublish(ctx, b.ids.screen1, data);
  return runUntilDone(j.id);
}

/** Ce qui compte pour l'écran : identifiants, médias, ordre, durées, périodes, widgets. */
async function snapshot(screenId: string) {
  return (await data.screenItems.list(b.ctx.a, screenId)).map((i) => ({
    id: i.id,
    mediaId: i.mediaId,
    durationSeconds: i.durationSeconds,
    fromAt: i.fromAt?.toISOString() ?? null,
    toAt: i.toAt?.toISOString() ?? null,
    xiboWidgetId: i.xiboWidgetId,
  }));
}

describe("Annuler les modifications", () => {
  it("retour exact à la version publiée : ajouts, retraits, ordre, durées et périodes défaits ; republier n'écrit rien", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "promo.png");
    const vid = await makeMedia(b.ids.A, "video", "film.mp4");
    const other = await makeMedia(b.ids.A, "image", "menu.png");
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, durationSeconds: 12 }, data);
    // Période posée sur l'heure répétée d'octobre (deuxième passage, heure d'hiver).
    const i2 = await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: vid.id, fromAt: new Date("2026-10-25T01:30:00Z"), toAt: new Date("2027-03-28T01:00:00Z") },
      data,
    );
    expect((await publishAndRun()).status).toBe("succeeded");
    const published = await snapshot(s1.id);
    expect(published.every((i) => i.xiboWidgetId !== null)).toBe(true);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);

    // Toutes sortes de modifications, sans publier.
    await addScreenItem(b.ctx.a, s1.id, { mediaId: other.id }, data);
    await updateScreenItem(b.ctx.a, i2.id, { durationSeconds: 99, fromAt: null }, data);
    await reorderScreenItems(b.ctx.a, s1.id, (await data.screenItems.list(b.ctx.a, s1.id)).map((i) => i.id).reverse(), data);
    await removeScreenItem(b.ctx.a, i1.id, data);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBeGreaterThan(0);

    const stampBefore = (await data.screenItems.get(b.ctx.a, i2.id)).updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const result = await discardScreenChanges(b.ctx.a, s1.id, data);
    expect(result).toEqual({ neverPublished: false, restored: 2, unavailable: [] });
    // Élément réécrit : sa version change (la page oublie une saisie refusée en cours).
    expect((await data.screenItems.get(b.ctx.a, i2.id)).updatedAt.getTime()).toBeGreaterThan(stampBefore.getTime());
    const restored = await snapshot(s1.id);
    // Même identifiants, même ordre, mêmes réglages ; l'élément encore là
    // garde son widget, l'élément recréé le retrouvera à la publication.
    const withoutWidget = (rows: typeof published) => rows.map((r) => ({ ...r, xiboWidgetId: undefined }));
    expect(withoutWidget(restored)).toEqual(withoutWidget(published));
    expect(restored.find((i) => i.id === i2.id)!.xiboWidgetId).toBe(published.find((i) => i.id === i2.id)!.xiboWidgetId);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);

    // Republier : rien à changer dans la playlist.
    const since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since)).toEqual([]);
    expect(await snapshot(s1.id)).toEqual(published);

    // Journal d'audit : l'annulation est tracée pour le client.
    const audit = await b.handle.db.select().from(auditLog).where(eq(auditLog.action, "screen_item.discard"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ clientId: b.ids.A, targetId: s1.id });
  });

  it("liste jamais publiée : Annuler la vide", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "promo.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, durationSeconds: 5 }, data);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(2);
    expect(await discardScreenChanges(b.ctx.a, s1.id, data)).toEqual({ neverPublished: true, restored: 0, unavailable: [] });
    expect(await data.screenItems.list(b.ctx.a, s1.id)).toEqual([]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
    // Rien à annuler : sans effet, sans erreur.
    expect(await discardScreenChanges(b.ctx.a, s1.id, data)).toEqual({ neverPublished: true, restored: 0, unavailable: [] });
  });

  it("média publié devenu indisponible (supprimé, ou en cours de suppression) : pas remis, signalé, sans planter", async () => {
    const s1 = await prepareScreen1();
    const keep = await makeMedia(b.ids.A, "image", "garde.png");
    const gone = await makeMedia(b.ids.A, "image", "parti.png");
    const deleting = await makeMedia(b.ids.A, "video", "en-suppression.mp4");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: gone.id }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: keep.id }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: deleting.id }, data);
    expect((await publishAndRun()).status).toBe("succeeded");
    const [goneItem, keepItem, deletingItem] = await data.screenItems.list(b.ctx.a, s1.id);

    // Retirés de la liste, puis : l'un supprimé de la médiathèque, l'autre en cours de suppression.
    await removeScreenItem(b.ctx.a, goneItem!.id, data);
    await removeScreenItem(b.ctx.a, deletingItem!.id, data);
    await b.handle.db.delete(media).where(eq(media.id, gone.id));
    await b.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, deleting.id));

    const result = await discardScreenChanges(b.ctx.a, s1.id, data);
    expect(result).toEqual({ neverPublished: false, restored: 1, unavailable: [null, "en-suppression.mp4"] });
    const items = await data.screenItems.list(b.ctx.a, s1.id);
    expect(items.map((i) => i.id)).toEqual([keepItem!.id]);
    expect(items[0]!.position).toBe(0);
    // Les médias manquants comptent comme des modifications à publier.
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(2);
  });

  it("isolation : un autre client (ou un admin dans l'espace d'un autre client) ne peut pas annuler, rien ne change", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "image", "promo.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const before = await snapshot(s1.id);
    await expect(discardScreenChanges(b.ctx.b, s1.id, data)).rejects.toBeInstanceOf(NotFoundError);
    const adminInB = { ...b.ctx.admin, actingAsClientId: b.ids.B };
    await expect(discardScreenChanges(adminInB, s1.id, data)).rejects.toBeInstanceOf(NotFoundError);
    await expect(discardScreenChanges(b.ctx.a, "pas-un-identifiant", data)).rejects.toThrow();
    expect(await snapshot(s1.id)).toEqual(before);
    expect(await b.handle.db.select().from(auditLog).where(eq(auditLog.action, "screen_item.discard"))).toEqual([]);
    // Un admin dans l'espace du bon client peut annuler (audit : admin réel + client).
    const adminInA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    expect((await discardScreenChanges(adminInA, s1.id, data)).restored).toBe(0);
    const [entry] = await b.handle.db.select().from(auditLog).where(eq(auditLog.action, "screen_item.discard"));
    expect(entry).toMatchObject({ actorUserId: b.ids.admin, actingAsClientId: b.ids.A, clientId: b.ids.A });
    expect(await b.handle.db.select().from(screenItems)).toEqual([]);
  });

  it("durée automatique d'une image affichée sur la page = durée envoyée par la publication", () => {
    expect(AUTO_IMAGE_SECONDS).toBe(DEFAULT_IMAGE_DURATION_SECONDS);
  });
});
