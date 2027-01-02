// QA T21 : publication d'un écran quand les modifications de playlist répondent
// sans objet (comme le vrai Xibo 4.5.6 le fait pour PUT /schedule) :
// `POST /playlist/library/assign` sans `widgets` (`[]`, vide, 204, objet sans
// id, `widgets: []`), `POST /playlist/order` et `PUT /playlist/widget/{id}/expiry`
// sans objet. La publication va jusqu'au bout, l'ordre est celui du commerçant,
// aucun widget en double, chaque élément garde son widget. Un ajout répondu `[]`
// mais ignoré par Xibo est rattrapé (relecture, nouvel essai).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { jobs, media, screenItems, screens } from "@/server/db/schema";
import { addScreenItem, getPendingChanges, reorderScreenItems, requestPublish } from "@/server/publish";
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

async function runUntilDone(jobId: string, maxRuns = 15) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed" || current.status === "waiting") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function prepareScreen1() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  expect((await runUntilDone(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
}

async function makeMedia(name: string) {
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
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return row!;
}

const widgetsOf = (playlistId: number) =>
  [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).sort((x, y) => x.displayOrder - y.displayOrder);

async function publishAndRun(ctx: AccessContext = b.ctx.a) {
  const { job: j } = await requestPublish(ctx, b.ids.screen1, data);
  return runUntilDone(j.id);
}

/** Widgets dans Xibo = éléments du commerçant, dans son ordre, chacun avec son widget enregistré. */
async function expectPlaylistMatches(playlistId: number, expectedXiboMediaIds: number[]) {
  const widgets = widgetsOf(playlistId);
  expect(widgets.map((w) => w.mediaIds[0])).toEqual(expectedXiboMediaIds);
  const items = (await b.handle.db.select().from(screenItems).where(eq(screenItems.screenId, b.ids.screen1))).sort(
    (x, y) => x.position - y.position,
  );
  expect(items.map((i) => i.xiboWidgetId)).toEqual(widgets.map((w) => w.widgetId));
}

describe("QA T21 — publication : ajout répondu sans `widgets`", () => {
  it.each([
    ["[]", 200, "[]"],
    ["200 corps vide", 200, ""],
    ["204 sans corps", 204, ""],
    ["objet sans playlistId", 200, '{"message":"Assigned"}'],
    ["objet vide", 200, "{}"],
  ])("assign répond %s (ajout fait) : publication jusqu'au bout, ordre juste, pas de doublon", async (_t, status, body) => {
    const s1 = await prepareScreen1();
    const m = [await makeMedia("a.png"), await makeMedia("b.png"), await makeMedia("c.png")];
    for (const x of m) await addScreenItem(b.ctx.a, s1.id, { mediaId: x.id }, data);
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", status, body, contentType: "application/json", afterHandler: true });
    const done = await publishAndRun();
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    await expectPlaylistMatches(s1.xiboPlaylistId!, m.map((x) => x.xiboMediaId!));
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });

  it("assign répond `[]` puis le commerçant réordonne et ajoute : ordre juste, toujours un widget par élément", async () => {
    const s1 = await prepareScreen1();
    const [a, c] = [await makeMedia("a.png"), await makeMedia("c.png")];
    const ia = await addScreenItem(b.ctx.a, s1.id, { mediaId: a.id }, data);
    const ic = await addScreenItem(b.ctx.a, s1.id, { mediaId: c.id }, data);
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", body: "[]", contentType: "application/json", afterHandler: true });
    b.mock.control({ type: "http", path: "/api/playlist/order/*", method: "POST", body: "[]", contentType: "application/json", afterHandler: true });
    expect((await publishAndRun()).status).toBe("succeeded");

    const bMedia = await makeMedia("b.png");
    const ib = await addScreenItem(b.ctx.a, s1.id, { mediaId: bMedia.id }, data);
    await reorderScreenItems(b.ctx.a, s1.id, [ic.id, ib.id, ia.id], data);
    const since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    // Le réordonnancement est bien passé par POST /playlist/order (réponse `[]`).
    expect(b.mock.requests().slice(since).filter((r) => r.method === "POST" && r.path.startsWith("/api/playlist/order/"))).toHaveLength(1);
    await expectPlaylistMatches(s1.xiboPlaylistId!, [c.xiboMediaId!, bMedia.xiboMediaId!, a.xiboMediaId!]);
  });

  it("assign répond `widgets: []` (liste vide mais présente) : pas de doublon, publication finie", async () => {
    const s1 = await prepareScreen1();
    const a = await makeMedia("a.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: a.id }, data);
    b.mock.control({
      type: "http",
      path: "/api/playlist/library/assign/*",
      method: "POST",
      body: JSON.stringify({ playlistId: s1.xiboPlaylistId, widgets: [] }),
      contentType: "application/json",
      afterHandler: true,
      times: 1,
    });
    const done = await publishAndRun();
    expect(done.status).toBe("succeeded");
    await expectPlaylistMatches(s1.xiboPlaylistId!, [a.xiboMediaId!]);
  });

  it("assign répond `[]` mais Xibo n'a RIEN ajouté (une fois) : relecture, nouvel essai, publication finie sans doublon", async () => {
    const s1 = await prepareScreen1();
    const [a, c] = [await makeMedia("a.png"), await makeMedia("c.png")];
    await addScreenItem(b.ctx.a, s1.id, { mediaId: a.id }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: c.id }, data);
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", body: "[]", contentType: "application/json", times: 1 });
    const done = await publishAndRun();
    expect(done.status).toBe("succeeded");
    await expectPlaylistMatches(s1.xiboPlaylistId!, [a.xiboMediaId!, c.xiboMediaId!]);
  });

  it("assign répond toujours `[]` sans rien ajouter : échec visible, jamais « publié »", async () => {
    const s1 = await prepareScreen1();
    const a = await makeMedia("a.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: a.id }, data);
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", body: "[]", contentType: "application/json" });
    const done = await publishAndRun();
    expect(done.status).toBe("failed");
    expect((await b.handle.db.select().from(screens).where(eq(screens.id, s1.id)))[0]!.publishedAt).toBeNull();
    expect(widgetsOf(s1.xiboPlaylistId!)).toEqual([]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);
  });

  it("assign répond avec un AUTRE playlistId : échec, aucun « publié »", async () => {
    const s1 = await prepareScreen1();
    const a = await makeMedia("a.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: a.id }, data);
    b.mock.control({
      type: "http",
      path: "/api/playlist/library/assign/*",
      method: "POST",
      body: JSON.stringify({ playlistId: s1.xiboPlaylistId! + 1000 }),
      contentType: "application/json",
    });
    const done = await publishAndRun();
    expect(done.status).toBe("failed");
    expect((await b.handle.db.select().from(screens).where(eq(screens.id, s1.id)))[0]!.publishedAt).toBeNull();
  });

  it("période d'affichage : `PUT …/expiry` répond `[]` / 204 → publication finie, période enregistrée dans Xibo", async () => {
    const s1 = await prepareScreen1();
    const a = await makeMedia("a.png");
    const c = await makeMedia("c.png");
    // Minuit pile, heure de Paris (hiver).
    await addScreenItem(b.ctx.a, s1.id, { mediaId: a.id, fromAt: new Date("2026-12-24T23:00:00Z"), toAt: new Date("2026-12-31T23:00:00Z") }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: c.id, toAt: new Date("2027-01-01T00:00:00Z") }, data);
    b.mock.control({ type: "http", path: "/api/playlist/widget/*", method: "PUT", body: "[]", contentType: "application/json", afterHandler: true, times: 1 });
    b.mock.control({ type: "http", path: "/api/playlist/widget/*", method: "PUT", status: 204, body: "", contentType: "application/json", afterHandler: true, times: 1 });
    const before = b.mock.requests().length;
    const done = await publishAndRun();
    expect(done.status).toBe("succeeded");
    const widgetPuts = b.mock.requests().slice(before).filter((r) => r.method === "PUT" && r.path.startsWith("/api/playlist/widget/"));
    expect(widgetPuts.map((r) => r.path.endsWith("/expiry"))).toEqual([true, true]);
    const [wa, wc] = widgetsOf(s1.xiboPlaylistId!);
    expect(wa).toMatchObject({ fromDt: "2026-12-25 00:00:00", toDt: "2027-01-01 00:00:00" });
    expect(wc).toMatchObject({ fromDt: null, toDt: "2027-01-01 01:00:00" });
    // Republier sans changement : aucune écriture (la période relue correspond).
    const since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(b.mock.requests().slice(since).filter((r) => r.method !== "GET" && r.path.startsWith("/api/playlist"))).toEqual([]);
  });

  it("401 sur l'ajout (jeton expiré) puis `[]` : nouveau jeton, publication finie", async () => {
    const s1 = await prepareScreen1();
    const a = await makeMedia("a.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: a.id }, data);
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", status: 401, times: 1 });
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", body: "[]", contentType: "application/json", afterHandler: true, times: 1 });
    const done = await publishAndRun();
    expect(done.status).toBe("succeeded");
    expect(done.attempts).toBe(0);
    await expectPlaylistMatches(s1.xiboPlaylistId!, [a.xiboMediaId!]);
  });
});
