// T29 (reprises de T23), côté worker, contre le Xibo simulé, deux clients
// (A : écrans 1 et 3 ; B : écran 2) :
//   1. préparation : événement au numéro illisible → rien supprimé, tâche
//      bloquée (alerte admin) ;
//   2. ancien layout : message dédié quand il a la même campagne que l'actuel ;
//      gardé si un événement renvoyé n'a pas de campagne lisible ;
//   3. réconciliation : 404 sans corps d'erreur de Xibo → écran sauté, aucun écart ;
//   6. réconciliation : événement d'un autre client sans groupes d'écrans →
//      jamais « événement inconnu » ;
//   7. réconciliation : rapport d'utilisation avec `layoutId` en texte → layout
//      trouvé, aucun faux écart, aucune relecture par identifiant.
// Aucune heure murale en jeu (le ticket ne touche pas au calcul des dates).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { ALWAYS_DAYPART_ID, nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import type { XiboClient, XiboScheduleEvent } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARATION_BLOCKED, PREPARE_SCREEN_ALERT } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { compareScreen, type ExpectedScreen, type ObservedEvent, type ObservedScreen } from "./reconcile-compare";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  b?.mock.clearFaults();
  await b?.close();
});
afterAll(closeSharedDatabase);

const HOUR = 3_600_000;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const openDrifts = async () =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, RECONCILE_DRIFT_ALERT))).filter((a) => !a.resolved);
const adminAlerts = () => b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));
const eventsOfGroup = (groupId: number) => [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId));
const snapshot = (events: MockEvent[]) => events.map((e) => structuredClone(e)).sort((x, y) => x.eventId - y.eventId);
const allEvents = () => snapshot([...b.mock.state.events.values()]);
const writesFrom = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method !== "GET" && !r.path.startsWith("/api/authorize"));

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function assign(screenId: string, clientId: string, name: string) {
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return job(j.id);
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const j = await assign(screenId, clientId, name);
  expect(j.status, j.error ?? "").toBe("succeeded");
  return screenRow(screenId);
}

/** Relance la préparation pour le même client (sans libération). */
const reprepare = (screenId: string, clientId: string, name: string) => assign(screenId, clientId, name);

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

/** Remplace la lecture du planning par le worker (réponse de Xibo modifiée). */
function rewriteSchedule(change: (events: XiboScheduleEvent[]) => unknown[]) {
  const real = b.deps.xibo;
  b.deps.xibo = new Proxy(real, {
    get(target, prop) {
      if (prop === "listScheduleEvents") {
        return (async (filter: Parameters<XiboClient["listScheduleEvents"]>[0]) =>
          change(await real.listScheduleEvents(filter)) as XiboScheduleEvent[]) as XiboClient["listScheduleEvents"];
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Événement ajouté directement dans le Xibo simulé (ex. commande planifiée, sans campagne). */
function addMockEvent(over: Partial<MockEvent> & { displayGroupIds: number[] }): MockEvent {
  const s = b.mock.state;
  const e: MockEvent = {
    eventId: nextId(s, "event"),
    eventTypeId: 1,
    campaignId: null,
    fromDt: null,
    toDt: null,
    isPriority: 0,
    displayOrder: 0,
    dayPartId: ALWAYS_DAYPART_ID,
    syncTimezone: 0,
    recurrenceType: null,
    recurrenceDetail: null,
    recurrenceRange: null,
    recurrenceRepeatsOn: null,
    ...over,
  };
  s.events.set(e.eventId, e);
  return e;
}

describe("T29 (1) — préparation : identifiant d'événement illisible", () => {
  it.each([
    ["texte non numérique", "abc"],
    ["absent", undefined],
    ["zéro", 0],
    ["décimal en texte", "12.5"],
  ])("événement du groupe au numéro %s : rien supprimé, tâche bloquée, détail en alerte admin", async (_titre, valeur) => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    // Événement étranger (campagne inconnue) sur le groupe de l'écran 1, renvoyé avec un numéro illisible.
    const foreign = addMockEvent({ displayGroupIds: [s1.xiboDisplayGroupId!], campaignId: 9999, dayPartId: 1, isPriority: 1 });
    rewriteSchedule((events) => events.map((e) => (e.eventId === foreign.eventId ? { ...e, eventId: valeur } : e)));
    const before = allEvents();
    const from = b.mock.requests().length;

    const j = await reprepare(s1.id, b.ids.A, "Vitrine");
    expect(j.status).toBe("failed");
    expect(j.error).toBe(PREPARATION_BLOCKED);
    expect(allEvents()).toEqual(before);
    expect(writesFrom(from).filter((r) => r.method === "DELETE")).toEqual([]);
    const found = await adminAlerts();
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("numéro illisible");
    expect(found[0]!.clientId).toBeNull();
  });

  it("identifiants en texte (« \"812\" ») : l'événement étranger est retiré par son numéro, ceux du client et de B restent", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const cafe = await makeMedia("Café", b.ids.A);
    const now = new Date();
    const { broadcast, job: jx } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: cafe.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    expect((await job(jx.id)).status).toBe("succeeded");
    const xaEvent = (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id)))[0]!.xiboEventId!;
    const foreign = addMockEvent({ displayGroupIds: [s1.xiboDisplayGroupId!], campaignId: 9999, dayPartId: 1, isPriority: 1 });
    const ofB = snapshot(eventsOfGroup(s2.xiboDisplayGroupId!));
    b.mock.state.scheduleFiltersIgnored = true;
    rewriteSchedule((events) => events.map((e) => ({ ...e, eventId: String(e.eventId), campaignId: e.campaignId === null ? null : String(e.campaignId) })));

    const j = await reprepare(s1.id, b.ids.A, "Vitrine");
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.has(foreign.eventId)).toBe(false);
    expect(b.mock.state.events.has(xaEvent)).toBe(true);
    // Il reste exactement l'événement « toujours » (un seul) et l'express de A.
    const left = eventsOfGroup(s1.xiboDisplayGroupId!);
    expect(left).toHaveLength(2);
    expect(left.filter((e) => e.campaignId === s1.xiboCampaignId)).toHaveLength(1);
    expect(left.map((e) => e.eventId)).toContain(xaEvent);
    expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(ofB);
  });
});

describe("T29 (2) — ancien layout de l'écran", () => {
  it("même campagne que le layout actuel : gardé, avec un message qui le dit (pas « campagne inconnue »)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    // Un autre layout plein écran (d'une autre playlist), enregistré comme ancien layout de l'écran,
    // avec la campagne enregistrée du layout actuel.
    const other = await b.xibo.createPlaylist({ name: "autre" });
    const extra = await b.xibo.createFullscreenLayout({ id: other.playlistId, type: "playlist" });
    await b.handle.db.update(screens).set({ xiboLayoutId: extra.layoutId }).where(eq(screens.id, s1.id));

    const j = await reprepare(s1.id, b.ids.A, "Vitrine");
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.layouts.has(extra.layoutId)).toBe(true);
    expect(b.mock.state.layouts.has(s1.xiboLayoutId!)).toBe(true);
    expect(await screenRow(s1.id)).toMatchObject({ xiboLayoutId: s1.xiboLayoutId, xiboCampaignId: s1.xiboCampaignId });
    const warns = b.logs.filter((l) => l.level === "warn" && l.message.includes(`ancien layout n° ${extra.layoutId}`)).map((l) => l.message);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(`même campagne (n° ${s1.xiboCampaignId}) que le layout actuel n° ${s1.xiboLayoutId}`);
    expect(warns[0]).not.toContain("n'est pas connue");
  });

  it.each([
    ["commande planifiée chez B (campagne null), filtres ignorés", "null"],
    ["campagne en texte illisible", "texte"],
  ] as const)("événement sans campagne lisible (%s) : ancien layout gardé, rien de B touché", async (_titre, cas) => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const command = addMockEvent({ displayGroupIds: [s2.xiboDisplayGroupId!], eventTypeId: 2, campaignId: null });
    if (cas === "texte") {
      rewriteSchedule((events) => events.map((e) => (e.eventId === command.eventId ? { ...e, campaignId: "n/a" } : e)));
    }
    const ofB = snapshot(eventsOfGroup(s2.xiboDisplayGroupId!));
    b.mock.state.playlists.delete(s1.xiboPlaylistId!);
    b.mock.state.scheduleFiltersIgnored = true;

    const j = await reprepare(s1.id, b.ids.A, "Vitrine");
    expect(j.status, j.error ?? "").toBe("succeeded");
    const after = await screenRow(s1.id);
    expect(after.xiboLayoutId).not.toBe(s1.xiboLayoutId);
    expect(b.mock.state.layouts.has(s1.xiboLayoutId!), "ancien layout gardé").toBe(true);
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes(`ancien layout n° ${s1.xiboLayoutId}`) && l.message.includes("sans campagne lisible"))).toBe(true);
    expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(ofB);
  });
});

describe("T29 (3) — réconciliation : 404 sans corps d'erreur de Xibo", () => {
  it.each([
    ["page HTML d'un proxy", "<html><body>404 Not Found</body></html>"],
    ["corps vide", ""],
  ])("rapport « non utilisée » + relecture en 404 %s : écran sauté, aucun écart, aucune écriture", async (_titre, body) => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/playlist/usage/layouts/*",
      status: 200,
      body: '{"data":"Specified Playlist item is not in use."}',
      contentType: "application/json",
      headers: { "X-Total-Count": "0" },
    });
    b.mock.control({ type: "http", method: "GET", path: "/api/layout/status/*", status: 404, body });
    const from = b.mock.requests().length;
    expect(await reconcileScreens(b.deps)).toMatchObject({ checked: 0, failed: 1, drifts: 0 });
    expect(await openDrifts()).toEqual([]);
    expect(writesFrom(from)).toEqual([]);
  });

  it("même cas avec le 404 de Xibo (layout vraiment supprimé) : écart détecté", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/playlist/usage/layouts/*",
      status: 200,
      body: '{"data":"Specified Playlist item is not in use."}',
      contentType: "application/json",
      headers: { "X-Total-Count": "0" },
    });
    await reconcileScreens(b.deps);
    expect((await openDrifts()).map((a) => String(a.details.key))).toEqual(["layout_missing"]);
  });
});

describe("T29 (6) — événement d'un autre client sans groupes d'écrans", () => {
  it("GET /schedule sans filtres ni groupes : aucun « événement inconnu » sur les écrans de A ; ceux de B restent reconnus", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const pain = await makeMedia("Pain", b.ids.B);
    const now = new Date();
    const { job: jb } = await createExpressBroadcast(
      b.ctx.b,
      { mediaId: pain.id, screenIds: [s2.id], endsAt: new Date(now.getTime() + 3 * HOUR) },
      { data, now },
    );
    await runAll();
    expect((await job(jb.id)).status).toBe("succeeded");
    const ofB = new Set(eventsOfGroup(s2.xiboDisplayGroupId!).map((e) => e.eventId));
    expect(ofB.size).toBe(2);
    b.mock.state.scheduleFiltersIgnored = true;
    // Les événements de B (liste permanente + diffusion express) arrivent sans leurs groupes.
    rewriteSchedule((events) => events.map((e) => (ofB.has(e.eventId) ? { ...e, displayGroups: undefined } : e)));

    expect(await reconcileScreens(b.deps)).toMatchObject({ checked: 3, failed: 0, drifts: 0 });
    expect(await openDrifts()).toEqual([]);
  });

  it("comparaison pure : événement étranger sans groupes ignoré ; événements connus de l'écran sans groupes gardés", () => {
    const expected: ExpectedScreen = {
      screenId: "s1",
      clientId: "c1",
      screenName: "Vitrine",
      clientName: "Le Comptoir",
      xiboDisplayId: 1,
      displayGroupId: 10,
      playlistId: 20,
      layoutId: 30,
      layoutCampaignId: 31,
      publishedItems: [],
      campaigns: [{ campaignId: "camp1", name: "Soldes", expected: true, syncInProgress: false, lastSyncSucceeded: true, recordedEventIds: [41] }],
      express: [{ broadcastId: "exp1", mediaName: "Flash", expected: true, syncInProgress: false, xiboEventId: 42 }],
      knownEventIds: [41, 42],
      eventsSyncInProgress: false,
    };
    const ev = (over: Partial<ObservedEvent> & { eventId: number }): ObservedEvent => ({
      eventTypeId: 1,
      campaignId: 999,
      dayPartId: 1,
      isAlways: 0,
      isPriority: 0,
      displayGroupIds: null,
      ...over,
    });
    const observed: ObservedScreen = {
      displayGroupFound: true,
      displayInGroup: true,
      playlistWidgets: [],
      layoutFound: true,
      events: [
        ev({ eventId: 40, campaignId: 31, dayPartId: 2, isAlways: 1 }), // « toujours » de l'écran
        ev({ eventId: 41, eventTypeId: 5, campaignId: 500 }), // campagne de l'écran
        ev({ eventId: 42, campaignId: 600, isPriority: 10 }), // diffusion express de l'écran
        ev({ eventId: 77, campaignId: 888, isPriority: 10 }), // autre client : ignoré
        ev({ eventId: 78, campaignId: null, eventTypeId: 2 }), // commande d'un autre client : ignorée
      ],
      alwaysDayPartId: 2,
    };
    expect(compareScreen(expected, observed)).toEqual({ drifts: [], skipped: [] });
    // Le même événement étranger, rattaché à l'écran par ses groupes, reste un écart.
    const attached = compareScreen(expected, { ...observed, events: [...observed.events!, ev({ eventId: 79, displayGroupIds: [10] })] });
    expect(attached.drifts.map((d) => d.key)).toEqual(["orphan_event:79"]);
  });
});

describe("T29 (7) — rapport d'utilisation avec `layoutId` en texte", () => {
  it("réconciliation : layout trouvé dans le rapport, aucun écart, aucune relecture par identifiant ni écriture", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const l = b.mock.state.layouts.get(s1.xiboLayoutId!)!;
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/playlist/usage/layouts/*",
      status: 200,
      body: JSON.stringify([{ layoutId: String(l.layoutId), layout: l.layout, campaignId: l.campaignId, publishedStatusId: 1, folderId: l.folderId }]),
      contentType: "application/json",
      headers: { "X-Total-Count": "0" },
    });
    const from = b.mock.requests().length;
    expect(await reconcileScreens(b.deps)).toMatchObject({ checked: 1, failed: 0, drifts: 0 });
    expect(await openDrifts()).toEqual([]);
    expect(b.mock.requests().slice(from).filter((r) => r.path.startsWith("/api/layout/status/"))).toEqual([]);
    expect(writesFrom(from)).toEqual([]);
  });
});
