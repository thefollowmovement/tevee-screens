// T67, partie A : « par qui » sur la dernière publication. L'auteur est celui
// de la publication réellement partie (`screens.published_at`), jamais celui
// d'une demande qui a échoué. Contre le Xibo simulé, avec les vraies tâches.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadAdminOverview } from "@/server/admin/overview";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { auditLog, jobs, media, screens, users } from "@/server/db/schema";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const RECHECK = 10_000;
let b: Bench;
let data: DataAccess;
let lea: AccessContext;
let tevee: AccessContext;
let screenId: string;
let img: typeof media.$inferSelect;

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
async function runDue(maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
  throw new Error("La file de tâches ne se vide pas.");
}
const screen = async () => (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const author = async () => {
  const { clients } = await loadAdminOverview(b.ctx.admin, new Date(), { data });
  return clients.find((c) => c.id === b.ids.A)!.lastPublishedBy;
};
const hold = () => b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
const release = () => b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1, hold: false });

beforeEach(async () => {
  b = await createBench({
    jobRetryBaseMs: 0,
    publishPollMs: 20,
    publishInlineWaitMs: 2000,
    publishRecheckMs: RECHECK,
    screenshotWaitMs: 500,
    offlineAfterMinutes: 24 * 60,
  });
  const { db } = b.handle;
  data = createDataAccess(db);
  const [row] = await db
    .insert(users)
    .values({ email: "lea.t67@example.com", name: "Léa", role: "client", clientId: b.ids.A })
    .returning();
  lea = { userId: row!.id, role: "client", clientId: b.ids.A };
  tevee = { userId: b.ids.admin, role: "admin", clientId: null, actingAsClientId: b.ids.A };
  screenId = b.ids.screen1;
  await db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await runDue();
  img = await makeMedia(b.ids.A, "a.png");
  await addScreenItem(b.ctx.a, screenId, { mediaId: img.id }, data);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

describe("auteur de la publication arrivée", () => {
  it("rien avant l'envoi ; ensuite le bon auteur ; un collègue, puis l'équipe Tevee dans l'espace du client", async () => {
    await requestPublish(b.ctx.a, screenId, data);
    expect(await author()).toBeNull();
    await runDue();
    expect((await screen()).publishedByUserId).toBe(b.ids.userA);
    expect(await author()).toMatchObject({ team: false });

    await requestPublish(lea, screenId, data);
    expect((await screen()).publishedByUserId).toBe(b.ids.userA);
    await runDue();
    expect(await author()).toEqual({ name: "Léa", team: false });

    await requestPublish(tevee, screenId, data);
    await runDue();
    expect((await screen()).publishedByUserId).toBe(b.ids.admin);
    expect(await author()).toMatchObject({ team: true });
  });

  it("demande suivante en échec : la date et l'auteur restent ceux de la publication arrivée", async () => {
    await requestPublish(b.ctx.a, screenId, data);
    await runDue();
    const before = await screen();
    const { job: failed } = await requestPublish(lea, screenId, data);
    await b.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, img.id));
    await runDue();
    expect((await job(failed.id)).status).toBe("failed");
    expect(await screen()).toMatchObject({ publishedAt: before.publishedAt, publishedByUserId: b.ids.userA });
  });

  it("le worker reprend la publication tout seul (T50) : même auteur ; « Publier » recliqué par un collègue : le collègue", async () => {
    b.deps.config.publishInlineWaitMs = 20;
    hold();
    const { job: j } = await requestPublish(b.ctx.a, screenId, data);
    await runDue();
    expect((await job(j.id)).status).toBe("waiting");
    expect((await screen()).publishedByUserId).toBe(b.ids.userA);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    b.shift(RECHECK + 1);
    await runDue();
    const again = await requestPublish(lea, screenId, data);
    expect(again).toMatchObject({ created: false, job: { id: j.id } });
    // Pas encore renvoyée : c'est toujours la publication du premier qui est partie.
    expect((await screen()).publishedByUserId).toBe(b.ids.userA);
    b.mock.control({ type: "displayOnline", displayId: 1 });
    release();
    b.deps.config.publishInlineWaitMs = 2000;
    await b.handle.db.update(jobs).set({ status: "pending", runAfter: null }).where(eq(jobs.id, j.id));
    await runDue();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await screen()).publishedByUserId).toBe(lea.userId);
  });

  it("demande d'un collègue pendant l'envoi, mais sa version ne part pas : l'auteur reste celui de la version partie", async () => {
    const { job: j } = await requestPublish(b.ctx.a, screenId, data);
    const collect = b.deps.xibo.collectNow;
    vi.spyOn(b.deps.xibo, "collectNow").mockImplementationOnce(async (...args) => {
      const result = await collect.apply(b.deps.xibo, args);
      // Liste déjà envoyée : Léa redemande, puis son envoi est refusé.
      await requestPublish(lea, screenId, data);
      await b.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, img.id));
      return result;
    });
    await runDue();
    expect((await job(j.id)).status).toBe("failed");
    expect(await screen()).toMatchObject({ publishedByUserId: b.ids.userA, publishedAt: expect.any(Date) });
  });

  it("écran hors ligne puis de retour : renvoi automatique, l'auteur ne change pas", async () => {
    b.mock.control({ type: "displayOffline", displayId: 1 });
    const { job: j } = await requestPublish(lea, screenId, data);
    await runDue();
    const first = await screen();
    expect(first.publishedByUserId).toBe(lea.userId);
    b.mock.control({ type: "displayOnline", displayId: 1 });
    b.shift(1000);
    await b.handle.db.update(jobs).set({ status: "pending", runAfter: null }).where(eq(jobs.id, j.id));
    await runDue();
    const second = await screen();
    expect(second.publishedAt!.getTime()).toBeGreaterThan(first.publishedAt!.getTime());
    expect(second.publishedByUserId).toBe(lea.userId);
  });

  it("auteur inconnu (tâche d'avant la mise à jour) : la date seule, jamais l'auteur précédent", async () => {
    await requestPublish(b.ctx.a, screenId, data);
    await runDue();
    const { job: old } = await requestPublish(lea, screenId, data);
    await b.handle.db.update(jobs).set({ requestedByUserId: null }).where(eq(jobs.id, old.id));
    await runDue();
    expect(await screen()).toMatchObject({ publishedByUserId: null, publishedAt: expect.any(Date) });
    expect(await author()).toBeNull();
  });

  it("compte supprimé, avant ou après l'envoi : la publication réussit, date seule", async () => {
    const removeLea = async () => {
      await b.handle.db.delete(auditLog).where(eq(auditLog.actorUserId, lea.userId));
      await b.handle.db.delete(users).where(eq(users.id, lea.userId));
    };
    await requestPublish(lea, screenId, data);
    await runDue();
    expect(await author()).toEqual({ name: "Léa", team: false });
    const { job: j } = await requestPublish(lea, screenId, data);
    await removeLea();
    expect(await author()).toBeNull();
    await runDue();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(await screen()).toMatchObject({ publishedByUserId: null, publishedAt: expect.any(Date) });
  });

  it("écran retiré du client : ni date ni auteur chez le suivant", async () => {
    await requestPublish(b.ctx.a, screenId, data);
    await runDue();
    await assignScreen(b.ctx.admin, screenId, b.ids.B, "Four", { data, storageDir: b.deps.config.storageDir });
    expect(await screen()).toMatchObject({ clientId: b.ids.B, publishedAt: null, publishedByUserId: null });
  });

  it("l'auteur vient de la session : refusé s'il est fourni, ignoré dans le contenu de la tâche", async () => {
    const payload = { screenId, requestedByUserId: b.ids.admin };
    const forged = { type: "publish" as const, clientId: b.ids.A, payload, requestedByUserId: b.ids.admin };
    await expect(data.jobs.create(lea, forged)).rejects.toThrow();
    const created = await data.jobs.create(lea, { type: "publish", clientId: b.ids.A, payload });
    expect(created.requestedByUserId).toBe(lea.userId);
    await expect(
      data.screens.update(b.ctx.admin, screenId, { publishedByUserId: b.ids.admin }),
    ).rejects.toThrow();
  });
});
