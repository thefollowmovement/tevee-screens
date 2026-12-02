// T23 : deux constats du vrai Xibo 4.5.6, reproduits par le Xibo simulé :
//   1. GET /layout ne renvoie JAMAIS un layout créé par POST /layout/fullscreen
//      (même filtré par `layoutId`) → la réconciliation, la préparation des
//      écrans et la diffusion express ne s'y fient plus : rapport
//      d'utilisation de la playlist, et GET /layout/status/{layoutId} ;
//   2. GET /schedule ignore le filtre `eventId` (et, ici en pire cas piloté,
//      tous ses filtres) → chaque usage refiltre localement : jamais un
//      événement d'un autre client supprimé ou modifié.
// Heures réelles en Europe/Paris (fuseau des tests) ; aucune heure en dur ici.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { expressLayoutName } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const HOUR = 3_600_000;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const broadcastRow = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const openDrifts = async () =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, RECONCILE_DRIFT_ALERT))).filter((a) => !a.resolved);
const keysOf = (rows: { details: Record<string, unknown> }[]) => rows.map((a) => String(a.details.key)).sort();
const layoutsOfPlaylist = (playlistId: number) =>
  [...b.mock.state.layouts.values()].filter((l) => l.sourceType === "playlist" && l.sourceId === playlistId);
const layoutsNamed = (name: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === name);
const playlistsNamed = (name: string) => [...b.mock.state.playlists.values()].filter((p) => p.name === name);
const eventsOfGroup = (groupId: number) => [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId));
/** Copie profonde des événements (pour prouver qu'ils n'ont pas bougé). */
const snapshot = (events: MockEvent[]) => events.map((e) => structuredClone(e)).sort((x, y) => x.eventId - y.eventId);
/** Lectures GET /layout (liste) depuis `from` : il ne doit plus y en avoir. */
const layoutListReads = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "GET" && r.path === "/api/layout");

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return screenRow(screenId);
}

async function makeMedia(name: string, clientId: string) {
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
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

/** Rapport d'utilisation : « playlist non utilisée » (réponse réelle de Xibo 4.5.6, T17). */
function reportSaysNotInUse(times?: number) {
  b.mock.control({
    type: "http",
    method: "GET",
    path: "/api/playlist/usage/layouts/*",
    status: 200,
    body: '{"data":"Specified Playlist item is not in use."}',
    contentType: "application/json",
    headers: { "X-Total-Count": "0" },
    ...(times !== undefined ? { times } : {}),
  });
}

describe("T23 — Xibo simulé fidèle : layouts plein écran cachés de GET /layout", () => {
  it("par défaut, le layout préparé d'un écran est introuvable par GET /layout (même par identifiant)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expect(b.mock.state.layouts.has(s1.xiboLayoutId!)).toBe(true);
    expect(await b.xibo.listLayouts({ layoutId: s1.xiboLayoutId! })).toEqual([]);
  });
});

describe("T23 — réconciliation sans faux écart « layout introuvable »", () => {
  it("écrans préparés : aucun écart, et aucune lecture GET /layout (échouerait si on y revenait)", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const from = b.mock.requests().length;
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 2, failed: 0, drifts: 0 });
    expect(await openDrifts()).toEqual([]);
    expect(layoutListReads(from)).toEqual([]);
  });

  it("layout réellement supprimé dans Xibo → écart détecté ; écran repréparé → écart fermé", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await b.xibo.deleteLayout(s1.xiboLayoutId!);
    await reconcileScreens(b.deps);
    // Xibo retire aussi la campagne propre du layout et son événement « toujours ».
    expect(keysOf(await openDrifts())).toEqual(["always_event_missing", "layout_missing"]);
    const again = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expect(again.xiboLayoutId).not.toBe(s1.xiboLayoutId);
    const r = await reconcileScreens(b.deps);
    expect(r.drifts).toBe(0);
    expect(await openDrifts()).toEqual([]);
  });

  it("layout présent mais absent du rapport de la playlist : relu par son identifiant, pas d'écart", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    reportSaysNotInUse();
    const from = b.mock.requests().length;
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 1, drifts: 0 });
    expect(b.mock.requests().slice(from).filter((q) => q.path.startsWith("/api/layout/status/"))).toHaveLength(1);
  });

  it("même cas, layout supprimé : écart détecté par la relecture par identifiant (404)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    reportSaysNotInUse();
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual(["layout_missing"]);
  });

  it("relecture par identifiant en panne : écran sauté, aucun écart (jamais « absent » par défaut)", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    reportSaysNotInUse();
    b.mock.control({ type: "http", method: "GET", path: "/api/layout/status/*", status: 500 });
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 0, failed: 1, drifts: 0 });
    expect(await openDrifts()).toEqual([]);
  });

  it("GET /schedule renvoie les événements de tout le CMS : aucun écart dû aux événements de l'autre client", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    b.mock.state.scheduleFiltersIgnored = true;
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 2, drifts: 0 });
  });
});

describe("T23 — préparation d'écran sans GET /layout", () => {
  it("repréparation : le même layout est repris (aucun doublon, aucune lecture GET /layout)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const from = b.mock.requests().length;
    const again = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expect(again.xiboLayoutId).toBe(s1.xiboLayoutId);
    expect(again.xiboCampaignId).toBe(s1.xiboCampaignId);
    expect(layoutsOfPlaylist(s1.xiboPlaylistId!)).toHaveLength(1);
    expect(b.mock.requests().slice(from).filter((r) => r.method === "POST" && r.path === "/api/layout/fullscreen")).toEqual([]);
    expect(layoutListReads(from)).toEqual([]);
  });

  it("réponse perdue à la création du layout : repris par le rapport d'utilisation, un seul layout", async () => {
    b.mock.control({ type: "http", method: "POST", path: "/api/layout/fullscreen", network: true, afterHandler: true, times: 1 });
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const layouts = layoutsOfPlaylist(s1.xiboPlaylistId!);
    expect(layouts.map((l) => l.layoutId)).toEqual([s1.xiboLayoutId]);
    expect(layouts[0]!.publishedStatusId).toBe(1);
    expect(eventsOfGroup(s1.xiboDisplayGroupId!).map((e) => e.campaignId)).toEqual([s1.xiboCampaignId]);
  });

  it("publication faite mais refusée en réponse (« pas un brouillon ») : état relu sur le rapport, pas de doublon", async () => {
    b.mock.control({
      type: "http",
      method: "PUT",
      path: "/api/layout/publish/*",
      status: 422,
      afterHandler: true,
      times: 1,
      body: '{"error":{"message":"This Layout is not a Draft, please checkout."}}',
      contentType: "application/json",
    });
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const layouts = layoutsOfPlaylist(s1.xiboPlaylistId!);
    expect(layouts.map((l) => l.layoutId)).toEqual([s1.xiboLayoutId]);
    expect(layouts[0]!.publishedStatusId).toBe(1);
  });

  it("ancien layout (playlist recréée) retiré même si GET /schedule renvoie les événements de l'autre client, qui restent intacts", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const pain = await makeMedia("Pain", b.ids.B);
    const now = new Date();
    const { job: jb } = await createExpressBroadcast(
      b.ctx.b,
      { mediaId: pain.id, screenIds: [s2.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    expect((await job(jb.id)).status).toBe("succeeded");
    const eventsOfB = snapshot(eventsOfGroup(s2.xiboDisplayGroupId!));
    expect(eventsOfB.length).toBeGreaterThanOrEqual(2);
    const layoutsBefore = [...b.mock.state.layouts.keys()].filter((id) => id !== s1.xiboLayoutId);

    // La playlist de l'écran de A a disparu (supprimée à la main) : la préparation en recrée une.
    b.mock.state.playlists.delete(s1.xiboPlaylistId!);
    b.mock.state.scheduleFiltersIgnored = true;
    const again = await prepare(b.ids.screen1, b.ids.A, "Vitrine");

    expect(again.xiboPlaylistId).not.toBe(s1.xiboPlaylistId);
    expect(again.xiboLayoutId).not.toBe(s1.xiboLayoutId);
    expect(b.mock.state.layouts.has(s1.xiboLayoutId!), "ancien layout de A retiré").toBe(false);
    expect(layoutsOfPlaylist(again.xiboPlaylistId!).map((l) => l.layoutId)).toEqual([again.xiboLayoutId]);
    // Rien de B n'a bougé : ses événements (liste + diffusion express) et ses layouts.
    expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(eventsOfB);
    for (const id of layoutsBefore) expect(b.mock.state.layouts.has(id)).toBe(true);
    expect(eventsOfGroup(s1.xiboDisplayGroupId!).map((e) => e.campaignId)).toEqual([again.xiboCampaignId]);
  });

  it("ancien layout encore planifié sur un autre écran (à la main) : gardé, même avec GET /schedule qui ignore ses filtres", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const extra = await b.xibo.createScheduleEvent({
      eventTypeId: 1,
      campaignId: s1.xiboCampaignId!,
      displayGroupIds: [s2.xiboDisplayGroupId!],
      isPriority: 0,
      dayPartId: 2,
    });
    b.mock.state.playlists.delete(s1.xiboPlaylistId!);
    b.mock.state.scheduleFiltersIgnored = true;
    const again = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expect(again.xiboLayoutId).not.toBe(s1.xiboLayoutId);
    expect(b.mock.state.layouts.has(s1.xiboLayoutId!)).toBe(true);
    expect(b.mock.state.events.has(extra.eventId)).toBe(true);
  });

  it("libération avec GET /schedule qui ignore ses filtres : seuls les événements du groupe de l'écran sont retirés", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const eventsOfB = snapshot(eventsOfGroup(s2.xiboDisplayGroupId!));
    const alwaysOfA = snapshot(eventsOfGroup(s1.xiboDisplayGroupId!));
    b.mock.state.scheduleFiltersIgnored = true;
    const { job: j } = await unassignScreen(b.ctx.admin, s1.id, { data, storageDir: b.deps.config.storageDir });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(eventsOfB);
    // L'événement « toujours » de l'écran libéré est gardé (campagne propre lue en base).
    expect(snapshot(eventsOfGroup(s1.xiboDisplayGroupId!))).toEqual(alwaysOfA);
  });
});

describe("T23 — diffusion express : GET /schedule qui renvoie les événements de l'autre client", () => {
  it("réponses perdues (layout, événement) : un seul layout, un seul événement, celui de B jamais repris ni modifié ; ménage complet", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const pain = await makeMedia("Pain", b.ids.B);
    const cafe = await makeMedia("Café", b.ids.A);
    const now = new Date();
    const { broadcast: bb, job: jb } = await createExpressBroadcast(
      b.ctx.b,
      { mediaId: pain.id, screenIds: [s2.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    expect((await job(jb.id)).status).toBe("succeeded");
    const eventOfB = (await broadcastRow(bb.id)).xiboEventId!;
    const eventsOfB = snapshot(eventsOfGroup(s2.xiboDisplayGroupId!));
    const [layoutOfB] = layoutsNamed(expressLayoutName(bb.id));

    b.mock.state.scheduleFiltersIgnored = true;
    b.mock.control({ type: "http", method: "POST", path: "/api/layout/fullscreen", network: true, afterHandler: true, times: 1 });
    b.mock.control({ type: "http", method: "POST", path: "/api/schedule", network: true, afterHandler: true, times: 1 });
    const from = b.mock.requests().length;
    const { broadcast: ba, job: ja } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: cafe.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    expect((await job(ja.id)).status).toBe("succeeded");
    const name = expressLayoutName(ba.id);
    const [layoutOfA, ...otherLayouts] = layoutsNamed(name);
    expect(otherLayouts).toEqual([]);
    const eventOfA = (await broadcastRow(ba.id)).xiboEventId!;
    expect(eventOfA).not.toBe(eventOfB);
    expect(b.mock.state.events.get(eventOfA)).toMatchObject({ campaignId: layoutOfA!.campaignId, displayGroupIds: [s1.xiboDisplayGroupId] });
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === layoutOfA!.campaignId)).toHaveLength(1);
    expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(eventsOfB);
    expect(layoutListReads(from)).toEqual([]);

    // Arrêt de la diffusion de A : tout ce qui est à A part, rien de B ne bouge.
    await cancelExpressBroadcast(b.ctx.a, ba.id, { data, now: new Date() });
    await runAll();
    expect(layoutsNamed(name)).toEqual([]);
    expect(playlistsNamed(name)).toEqual([]);
    expect(b.mock.state.events.has(eventOfA)).toBe(false);
    expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(eventsOfB);
    expect(b.mock.state.layouts.has(layoutOfB!.layoutId)).toBe(true);
    expect((await broadcastRow(bb.id)).xiboEventId).toBe(eventOfB);
    expect(layoutListReads(from)).toEqual([]);
  });
});
