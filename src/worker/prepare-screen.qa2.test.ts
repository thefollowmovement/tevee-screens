// T06a — tests QA, tour 2 : on essaie de casser les corrections du tour 2,
// contre le Xibo simulé, en vérifiant ce que l'écran DIFFUSE RÉELLEMENT
// d'après l'état du mock (groupes dont il est membre -> événements ->
// campagnes -> layouts -> playlists -> widgets -> médias) :
// - objets renommés ou supprimés à la main, puis réattribution A -> B ;
// - layout qui diffuse une autre playlist ; ancien layout planifié ailleurs ;
// - groupe dédié qui contient 1, 2 ou 3 autres écrans ;
// - Xibo sans `displayGroups` / qui ignore `displayGroupIds[]` ;
// - événement partagé apparu pendant la préparation ;
// - règle « écran toujours au client de la tâche » dans les deux sens ;
// - pannes (500, réponse perdue, coupure) à chaque nouvelle étape ;
// - nom neutre à la libération ; écran supprimé de Xibo.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MockFault } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, ValidationError, type DataAccess, type Job } from "@/server/auth";
import { alerts, auditLog, jobs, screens } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import {
  DISPLAY_GONE,
  EVENTS_WITHOUT_GROUPS,
  PREPARATION_BLOCKED,
  PREPARE_SCREEN_ALERT,
  screenObjectName,
} from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
}, 60_000);
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const opts = () => ({ data, storageDir: b.deps.config.storageDir });
const adminAlerts = () => b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));
const isWrite = (r: { method: string; path: string }) => r.method !== "GET" && !r.path.startsWith("/api/authorize");

async function runUntilDone(jobId: string, maxRuns = 10) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function prepare(screenId: string, clientId: string, name = "Vitrine") {
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, opts());
  const done = await runUntilDone(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return screen(screenId);
}

/** Ce que l'écran Xibo `displayId` diffuse réellement d'après l'état du mock. */
function playing(displayId: number) {
  const st = b.mock.state;
  const display = st.displays.get(displayId);
  const groupIds = new Set<number>([...st.displayGroups.values()].filter((g) => g.displayIds.includes(displayId)).map((g) => g.displayGroupId));
  if (display) groupIds.add(display.displayGroupId);
  const events = [...st.events.values()].filter((e) => e.displayGroupIds.some((g) => groupIds.has(g)));
  const layouts = events.flatMap((e) => {
    const c = e.campaignId === null ? undefined : st.campaigns.get(e.campaignId);
    return (c?.layoutIds ?? []).map((id) => st.layouts.get(id)).filter((l) => l !== undefined);
  });
  const widgets = layouts.flatMap((l) =>
    l.sourceType === "playlist" ? [...st.widgets.values()].filter((w) => w.playlistId === l.sourceId) : [],
  );
  const mediaIds = new Set([
    ...widgets.flatMap((w) => w.mediaIds),
    ...layouts.filter((l) => l.sourceType === "media").map((l) => l.sourceId),
  ]);
  return {
    eventIds: new Set(events.map((e) => e.eventId)),
    layoutIds: new Set(layouts.map((l) => l.layoutId)),
    widgetIds: new Set(widgets.map((w) => w.widgetId)),
    mediaIds,
  };
}

/** Contenu « de A » sur l'écran 1 : 2 médias dans sa playlist + un événement prioritaire de A sur son groupe. */
async function screen1WithContentOfA() {
  const s = await prepare(b.ids.screen1, b.ids.A);
  const mediaIds: number[] = [];
  for (const fileName of ["a1.png", "a2.png"]) {
    mediaIds.push((await b.xibo.uploadMedia({ file: new Blob([new Uint8Array([1])]), fileName, playlistId: s.xiboPlaylistId! })).mediaId);
  }
  const promo = await b.xibo.createFullscreenLayout({ id: mediaIds[0]!, type: "media" });
  const event = await b.xibo.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId: promo.campaignId,
    displayGroupIds: [s.xiboDisplayGroupId!],
    isPriority: 1,
    fromDt: "2026-12-01 08:00:00",
    toDt: "2026-12-01 20:00:00",
  });
  // Sanity : avant réattribution, l'écran diffuse bien le contenu de A.
  const before = playing(1);
  for (const m of mediaIds) expect(before.mediaIds.has(m)).toBe(true);
  expect(before.eventIds.has(event.eventId)).toBe(true);
  return { s, mediaIds, event, promo };
}

/** L'écran 1 ne diffuse plus RIEN de A, et diffuse bien sa playlist dédiée (vide) via l'événement « toujours ». */
async function expectNothingOfA(a: Awaited<ReturnType<typeof screen1WithContentOfA>>) {
  const after = await screen(b.ids.screen1);
  const now = playing(1);
  for (const m of a.mediaIds) expect(now.mediaIds.has(m), `média ${m} de A encore diffusé`).toBe(false);
  expect(now.eventIds.has(a.event.eventId), "événement de A encore sur l'écran").toBe(false);
  expect(now.widgetIds.size).toBe(0);
  // Il reste exactement l'événement « toujours » du layout enregistré, qui diffuse la playlist enregistrée.
  expect([...now.layoutIds]).toEqual([after.xiboLayoutId]);
  expect(b.mock.state.layouts.get(after.xiboLayoutId!)!.sourceId).toBe(after.xiboPlaylistId);
  expect(now.eventIds.size).toBe(1);
  return after;
}

/** Ajoute un 4e écran au mock (avec son groupe propre), et une ligne en base sans client. */
async function addDisplay4() {
  const st = b.mock.state;
  const groupId = nextId(st, "displayGroup");
  st.displays.set(4, { ...structuredClone(st.displays.get(3)!), displayId: 4, display: "Écran 4", displayGroupId: groupId });
  st.displayGroups.set(groupId, {
    displayGroupId: groupId,
    displayGroup: "Écran 4",
    description: null,
    isDisplaySpecific: 1,
    isDynamic: 0,
    folderId: 1,
    tags: null,
    displayIds: [4],
    override: null,
  });
  const [row] = await b.handle.db.insert(screens).values({ clientId: null, name: "Écran 4", xiboDisplayId: 4 }).returning();
  return row!;
}

/** Remplace des méthodes du client Xibo utilisé par le worker. */
function patchWorkerXibo(overrides: Partial<Record<keyof XiboClient, (...args: never[]) => unknown>>) {
  const real = b.deps.xibo;
  b.deps.xibo = new Proxy(real, {
    get(target, prop) {
      if (typeof prop === "string" && prop in overrides) return overrides[prop as keyof XiboClient];
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return real;
}

// ---------------------------------------------------------------------------------

describe("QA2 — objets renommés à la main puis réattribution A -> B : rien de A sur l'écran de B", () => {
  const renames = {
    groupe: (s: { xiboDisplayGroupId: number | null }) => {
      b.mock.state.displayGroups.get(s.xiboDisplayGroupId!)!.displayGroup = "Vitrine du Comptoir (renommé)";
    },
    playlist: (s: { xiboPlaylistId: number | null }) => {
      b.mock.state.playlists.get(s.xiboPlaylistId!)!.name = "Playlist A (renommée)";
    },
    layout: (s: { xiboLayoutId: number | null }) => {
      b.mock.state.layouts.get(s.xiboLayoutId!)!.layout = "Layout A (renommé)";
    },
  };
  type Kind = keyof typeof renames;
  const cases: Kind[][] = [["groupe"], ["playlist"], ["layout"], ["groupe", "playlist", "layout"]];

  it.each(cases)("renommé(s) : %s", async (...kinds) => {
    const a = await screen1WithContentOfA();
    for (const k of kinds) renames[k](a.s);
    const groupsBefore = b.mock.state.displayGroups.size;
    const playlistsBefore = b.mock.state.playlists.size;

    const { job: j } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
    const done = await runUntilDone(j.id);
    expect(done.status, done.error ?? "").toBe("succeeded");

    const after = await expectNothingOfA(a);
    // Mêmes objets (pas de doublon), nom stable remis.
    expect(after.xiboDisplayGroupId).toBe(a.s.xiboDisplayGroupId);
    expect(after.xiboPlaylistId).toBe(a.s.xiboPlaylistId);
    expect(after.xiboLayoutId).toBe(a.s.xiboLayoutId);
    expect(b.mock.state.displayGroups.size).toBe(groupsBefore);
    expect(b.mock.state.playlists.size).toBe(playlistsBefore);
    const name = screenObjectName(a.s.id);
    expect(b.mock.state.displayGroups.get(after.xiboDisplayGroupId!)!.displayGroup).toBe(name);
    expect(b.mock.state.playlists.get(after.xiboPlaylistId!)!.name).toBe(name);
  });

  it("groupe renommé + nouveau groupe créé à la main au nom stable avec un événement de A : l'écran n'y reste pas", async () => {
    const a = await screen1WithContentOfA();
    renames.groupe(a.s);
    const intrus = await b.xibo.createDisplayGroup({ displayGroup: screenObjectName(a.s.id), description: "à la main", folderId: 1 });
    await b.xibo.assignDisplaysToGroup(intrus.displayGroupId, [1]);
    const evIntrus = await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: a.promo.campaignId,
      displayGroupIds: [intrus.displayGroupId],
      isPriority: 1,
      fromDt: "2026-12-02 08:00:00",
      toDt: "2026-12-02 20:00:00",
    });
    const { job: j } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    await expectNothingOfA(a);
    expect(playing(1).eventIds.has(evIntrus.eventId)).toBe(false);
    // L'objet fait à la main n'est pas supprimé (pas à nous), l'écran en est simplement retiré.
    expect(b.mock.state.events.has(evIntrus.eventId)).toBe(true);
    expect(b.mock.state.displayGroups.get(intrus.displayGroupId)!.displayIds).toEqual([]);
  });
});

describe("QA2 — objets supprimés à la main puis réattribution A -> B", () => {
  /** Suppression « comme Xibo » : les liens qui pointent vers l'objet disparaissent avec lui. */
  const deletions = {
    groupe: (s: { xiboDisplayGroupId: number | null }) => {
      const st = b.mock.state;
      st.displayGroups.delete(s.xiboDisplayGroupId!);
      for (const e of [...st.events.values()]) {
        e.displayGroupIds = e.displayGroupIds.filter((g) => g !== s.xiboDisplayGroupId);
        if (e.displayGroupIds.length === 0) st.events.delete(e.eventId);
      }
    },
    playlist: (s: { xiboPlaylistId: number | null }) => {
      const st = b.mock.state;
      st.playlists.delete(s.xiboPlaylistId!);
      for (const w of [...st.widgets.values()]) if (w.playlistId === s.xiboPlaylistId) st.widgets.delete(w.widgetId);
    },
    layout: (s: { xiboLayoutId: number | null; xiboCampaignId: number | null }) => {
      const st = b.mock.state;
      st.layouts.delete(s.xiboLayoutId!);
      st.campaigns.delete(s.xiboCampaignId!);
      for (const e of [...st.events.values()]) if (e.campaignId === s.xiboCampaignId) st.events.delete(e.eventId);
    },
  };
  type Kind = keyof typeof deletions;
  const cases: Kind[][] = [["groupe"], ["playlist"], ["layout"], ["groupe", "playlist", "layout"]];

  it.each(cases)("supprimé(s) : %s", async (...kinds) => {
    const a = await screen1WithContentOfA();
    // Les widgets de A dans l'ancienne playlist : s'il reste une playlist, ils doivent partir.
    for (const k of kinds) deletions[k](a.s);
    const { job: j } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
    const done = await runUntilDone(j.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    const after = await expectNothingOfA(a);
    // Exactement un groupe, une playlist et un layout dédiés à l'écran ; l'écran est seul dans son groupe.
    const name = screenObjectName(a.s.id);
    const st = b.mock.state;
    expect([...st.displayGroups.values()].filter((g) => g.displayGroup === name)).toHaveLength(1);
    expect([...st.playlists.values()].filter((p) => p.name === name)).toHaveLength(1);
    expect([...st.layouts.values()].filter((l) => l.sourceType === "playlist" && l.sourceId === after.xiboPlaylistId)).toHaveLength(1);
    expect(st.displayGroups.get(after.xiboDisplayGroupId!)!.displayIds).toEqual([1]);
    // Aucun ancien layout dédié laissé en plan (l'ancien, s'il existe encore, a été supprimé).
    if (!kinds.includes("layout")) {
      const oldStillPlaysOldPlaylist = st.layouts.has(a.s.xiboLayoutId!) && a.s.xiboLayoutId !== after.xiboLayoutId;
      expect(oldStillPlaysOldPlaylist).toBe(false);
    }
  });
});

describe("QA2 — layout qui diffuse une autre playlist que celle enregistrée", () => {
  it("layout enregistré basculé sur une playlist « Promo A » : remplacé, l'écran ne diffuse plus Promo A, Promo A intacte", async () => {
    const a = await screen1WithContentOfA();
    const promoPlaylist = await b.xibo.createPlaylist({ name: "Promo A", folderId: 1 });
    const promoMedia = await b.xibo.uploadMedia({ file: new Blob([new Uint8Array([2])]), fileName: "promo.png", playlistId: promoPlaylist.playlistId });
    b.mock.state.layouts.get(a.s.xiboLayoutId!)!.sourceId = promoPlaylist.playlistId;
    expect(playing(1).mediaIds.has(promoMedia.mediaId)).toBe(true);

    const { job: j } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    const after = await expectNothingOfA(a);
    expect(playing(1).mediaIds.has(promoMedia.mediaId)).toBe(false);
    expect(after.xiboLayoutId).not.toBe(a.s.xiboLayoutId);
    expect(b.mock.state.layouts.has(a.s.xiboLayoutId!)).toBe(false); // ancien layout dédié supprimé
    // La playlist « Promo A » (pas un objet dédié à l'écran) n'est ni vidée ni supprimée.
    expect(b.mock.state.playlists.has(promoPlaylist.playlistId)).toBe(true);
    expect([...b.mock.state.widgets.values()].filter((w) => w.playlistId === promoPlaylist.playlistId)).toHaveLength(1);
  });

  it("ancien layout encore planifié sur l'écran 3 (autre client) : gardé pour l'écran 3, plus diffusé sur l'écran 1", async () => {
    const a = await screen1WithContentOfA();
    // Écran 2 : client B, préparé, avec un événement qui diffuse l'ancien layout de l'écran 1.
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Caisse B");
    const ailleurs = await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: a.s.xiboCampaignId!,
      displayGroupIds: [s2.xiboDisplayGroupId!],
      isPriority: 1,
      fromDt: "2026-12-01 08:00:00",
      toDt: "2026-12-01 20:00:00",
    });
    const other = await b.xibo.createPlaylist({ name: "Autre", folderId: 1 });
    b.mock.state.layouts.get(a.s.xiboLayoutId!)!.sourceId = other.playlistId;
    const screen2Before = playing(2);

    const { job: j } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    await expectNothingOfA(a);
    expect(playing(1).layoutIds.has(a.s.xiboLayoutId!)).toBe(false);
    expect(b.mock.state.layouts.has(a.s.xiboLayoutId!)).toBe(true);
    expect(b.mock.state.events.has(ailleurs.eventId)).toBe(true);
    expect(playing(2)).toEqual(screen2Before);
  });
});

describe("QA2 — groupe dédié qui contient d'autres écrans", () => {
  it.each([[[2]], [[2, 3]], [[2, 3, 4]]])("autres écrans %j : retirés, sans autre effet", async (others) => {
    if (others.includes(4)) await addDisplay4();
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Caisse B"); // un autre client
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse A");
    const ev2 = await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: s2.xiboCampaignId!,
      displayGroupIds: [s2.xiboDisplayGroupId!],
      isPriority: 1,
      fromDt: "2026-12-01 08:00:00",
      toDt: "2026-12-01 20:00:00",
    });
    const a = await screen1WithContentOfA();
    await b.xibo.assignDisplaysToGroup(a.s.xiboDisplayGroupId!, others);
    const st = b.mock.state;
    const otherGroupsBefore = [...st.displayGroups.values()]
      .filter((g) => g.displayGroupId !== a.s.xiboDisplayGroupId)
      .map((g) => structuredClone(g));
    const otherEventsBefore = [...st.events.values()]
      .filter((e) => !e.displayGroupIds.includes(a.s.xiboDisplayGroupId!))
      .map((e) => structuredClone(e));
    const playlistsBefore = [...st.playlists.values()].filter((p) => p.playlistId !== a.s.xiboPlaylistId).map((p) => structuredClone(p));
    const widgetsElsewhere = [...st.widgets.values()].filter((w) => w.playlistId !== a.s.xiboPlaylistId).map((w) => w.widgetId);

    const { job: j } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    await expectNothingOfA(a);
    expect(st.displayGroups.get(a.s.xiboDisplayGroupId!)!.displayIds).toEqual([1]);
    // Sans autre effet : les autres groupes, événements, playlists et widgets sont intacts.
    expect([...st.displayGroups.values()].filter((g) => g.displayGroupId !== a.s.xiboDisplayGroupId)).toEqual(otherGroupsBefore);
    expect([...st.events.values()].filter((e) => !e.displayGroupIds.includes(a.s.xiboDisplayGroupId!))).toEqual(otherEventsBefore);
    expect([...st.playlists.values()].filter((p) => p.playlistId !== a.s.xiboPlaylistId)).toEqual(playlistsBefore);
    for (const id of widgetsElsewhere) expect(st.widgets.has(id)).toBe(true);
    expect(st.events.has(ev2.eventId)).toBe(true);
    // Les autres écrans ne diffusent plus rien de l'écran 1.
    for (const d of others) expect(playing(d).eventIds.has(a.event.eventId)).toBe(false);
    expect(s3.xiboDisplayGroupId).not.toBeNull();
  });
});

describe("QA2 — Xibo au comportement inattendu sur les événements", () => {
  /** Écran 2 (B) et 3 (A) préparés, + un événement partagé entre 2 et 3 seulement (sans l'écran 1). */
  async function otherScreensWithEvents() {
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Caisse B");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse A");
    const partage23 = await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: s3.xiboCampaignId!,
      displayGroupIds: [s2.xiboDisplayGroupId!, s3.xiboDisplayGroupId!],
      isPriority: 1,
      fromDt: "2026-12-01 08:00:00",
      toDt: "2026-12-01 20:00:00",
    });
    return { s2, s3, partage23 };
  }
  const eventsNotOn = (groupId: number) =>
    [...b.mock.state.events.values()].filter((e) => !e.displayGroupIds.includes(groupId)).map((e) => e.eventId).sort();

  it.each(["assign", "release"] as const)(
    "filtre `displayGroupIds[]` ignoré (%s) : événements des autres écrans tous conservés, y compris un partagé 2+3",
    async (mode) => {
      const others = await otherScreensWithEvents();
      const a = await screen1WithContentOfA();
      const real = patchWorkerXibo({
        listScheduleEvents: (async (filter: Parameters<XiboClient["listScheduleEvents"]>[0] = {}) =>
          real.listScheduleEvents({ ...filter, displayGroupIds: undefined })) as never,
      });
      const before = eventsNotOn(a.s.xiboDisplayGroupId!);
      expect(before).toContain(others.partage23.eventId);
      const playing2 = playing(2);
      const playing3 = playing(3);
      const { job: j } =
        mode === "assign"
          ? await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts())
          : await unassignScreen(b.ctx.admin, a.s.id, opts());
      const done = await runUntilDone(j.id);
      expect(done.status, done.error ?? "").toBe("succeeded");
      expect(eventsNotOn(a.s.xiboDisplayGroupId!)).toEqual(before);
      expect(playing(2)).toEqual(playing2);
      expect(playing(3)).toEqual(playing3);
      expect(b.mock.state.events.has(a.event.eventId)).toBe(false);
    },
  );

  it("filtre ignoré ET `displayGroups` absent : aucune suppression nulle part dans le CMS, échec + alerte", async () => {
    await otherScreensWithEvents();
    const a = await screen1WithContentOfA();
    const real = patchWorkerXibo({
      listScheduleEvents: (async (filter: Parameters<XiboClient["listScheduleEvents"]>[0] = {}) =>
        (await real.listScheduleEvents({ ...filter, displayGroupIds: undefined })).map((e) => {
          const copy: Partial<XiboScheduleEvent> = { ...e };
          delete copy.displayGroups;
          return copy as XiboScheduleEvent;
        })) as never,
    });
    const eventsBefore = [...b.mock.state.events.keys()].sort();
    const widgetsBefore = [...b.mock.state.widgets.keys()].sort();
    const { job: j } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
    const done = await runUntilDone(j.id);
    expect(done).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    expect([...b.mock.state.events.keys()].sort()).toEqual(eventsBefore);
    expect([...b.mock.state.widgets.keys()].sort()).toEqual(widgetsBefore);
    expect(await adminAlerts()).toHaveLength(1);
    expect((await adminAlerts())[0]!.message).toContain(EVENTS_WITHOUT_GROUPS);
    expect(await data.alerts.list(b.ctx.b)).toHaveLength(0);
  });

  it("un seul événement sans `displayGroups` parmi d'autres normaux : rien n'est supprimé", async () => {
    const a = await screen1WithContentOfA();
    const real = patchWorkerXibo({
      listScheduleEvents: (async (filter: Parameters<XiboClient["listScheduleEvents"]>[0] = {}) =>
        (await real.listScheduleEvents(filter)).map((e) => (e.eventId === a.event.eventId ? { ...e, displayGroups: undefined } : e))) as never,
    });
    const { job: j } = await unassignScreen(b.ctx.admin, a.s.id, opts());
    const done = await runUntilDone(j.id);
    expect(done).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    expect(b.mock.state.events.has(a.event.eventId)).toBe(true);
    expect([...b.mock.state.widgets.values()].filter((w) => w.playlistId === a.s.xiboPlaylistId)).toHaveLength(2);
  });
});

describe("QA2 — événement partagé apparu PENDANT la préparation", () => {
  /** Pendant l'étape « layout » (après la 1re vérification des événements), exécute `mutate`. */
  function duringLayoutStep(mutate: () => Promise<void> | void) {
    let done = false;
    const real = patchWorkerXibo({
      listLayoutsUsingPlaylist: (async (playlistId: number) => {
        if (!done) {
          done = true;
          await mutate();
        }
        return real.listLayoutsUsingPlaylist(playlistId);
      }) as never,
    });
  }

  it("événement de A modifié à la main pour viser aussi l'écran 3 : échec neutre + alerte, l'écran 3 garde l'événement", async () => {
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse A");
    const a = await screen1WithContentOfA();
    duringLayoutStep(() => {
      b.mock.state.events.get(a.event.eventId)!.displayGroupIds.push(s3.xiboDisplayGroupId!);
    });
    const { job: j } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(PREPARATION_BLOCKED);
    expect(b.mock.state.events.get(a.event.eventId)!.displayGroupIds).toEqual([a.s.xiboDisplayGroupId, s3.xiboDisplayGroupId]);
    expect(playing(3).eventIds.has(a.event.eventId)).toBe(true);
    const [alert] = await adminAlerts();
    expect(alert!.clientId).toBeNull();
    expect(alert!.message).toContain(`n° ${a.event.eventId}`);
    expect(await data.alerts.list(b.ctx.b)).toHaveLength(0);
    expect(await data.alerts.list(b.ctx.a)).toHaveLength(0);
  });

  it("nouvel événement partagé 1+3 créé à la main pendant la préparation : jamais supprimé, tâche jamais « réussie »", async () => {
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse A");
    const a = await screen1WithContentOfA();
    let nouveau = 0;
    duringLayoutStep(async () => {
      nouveau = (
        await b.xibo.createScheduleEvent({
          eventTypeId: XIBO_EVENT_TYPE.layout,
          campaignId: a.promo.campaignId,
          displayGroupIds: [a.s.xiboDisplayGroupId!, s3.xiboDisplayGroupId!],
          isPriority: 1,
          fromDt: "2026-12-03 08:00:00",
          toDt: "2026-12-03 20:00:00",
        })
      ).eventId;
    });
    const { job: j } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
    const done = await runUntilDone(j.id);
    expect(done).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    expect(b.mock.state.events.has(nouveau)).toBe(true);
    expect(playing(3).eventIds.has(nouveau)).toBe(true);
    // Relance après correction à la main (écran 1 retiré de l'événement) : réussite, rien de A.
    b.mock.state.events.get(nouveau)!.displayGroupIds = [s3.xiboDisplayGroupId!];
    b.deps.xibo = b.xibo;
    const { job: j2 } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
    expect((await runUntilDone(j2.id)).status).toBe("succeeded");
    await expectNothingOfA(a);
    expect(b.mock.state.events.has(nouveau)).toBe(true);
  });
});

describe("QA2 — règle « l'écran appartient au client de la tâche », dans les deux sens", () => {
  async function forgeJob(type: Job["type"], clientId: string | null, payload: Record<string, unknown>, status: Job["status"]) {
    const [row] = await b.handle.db
      .insert(jobs)
      .values({
        type,
        clientId,
        createdByRole: "admin",
        payload,
        status,
        runAfter: status === "waiting" ? new Date(Date.now() + 3_600_000) : null,
      })
      .returning();
    return row!;
  }

  // Règle T06a, sauf les synchros de campagne / diffusion express depuis la
  // décision « 2026-12-08 — T33c » (docs/decisions.md) : voir le cas suivant.
  it.each([
    ["publish", { screenId: "S" }, "pending"],
    ["publish", { screenId: "S" }, "waiting"],
    ["screenshot", { screenId: "S" }, "pending"],
  ] as const)("tâche %s %j %s : annulée par la réattribution", async (type, payload, status) => {
    const p = JSON.parse(JSON.stringify(payload).replaceAll('"S"', JSON.stringify(b.ids.screen1)).replaceAll('"X"', JSON.stringify(b.ids.screen3))) as Record<string, unknown>;
    const forged = await forgeJob(type, b.ids.A, p, status);
    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir B", opts());
    expect(await job(forged.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/Remplacée/) });
  });

  // T33c : les synchros de campagne / express ne sont plus « remplacées » (elles
  // visent aussi les autres écrans du client). Elles restent en attente ; une
  // fois exécutées, le worker ne se fie pas au payload (ces tâches forgées ne
  // désignent ni campagne ni diffusion) : refus net, aucune écriture Xibo, rien
  // sur le groupe de l'écran 1 passé à B, et jamais « réussie ».
  it.each([
    ["sync_campaign", { screenIds: ["X", "S"] }, "pending", /campagne non précisée/],
    ["sync_express", { screenIds: ["S"] }, "waiting", /diffusion non précisée/],
  ] as const)("tâche %s %j %s : pas annulée par la réattribution, puis refusée sans rien écrire sur l'écran de B", async (type, payload, status, refusal) => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const p = JSON.parse(JSON.stringify(payload).replaceAll('"S"', JSON.stringify(b.ids.screen1)).replaceAll('"X"', JSON.stringify(b.ids.screen3))) as Record<string, unknown>;
    const forged = await forgeJob(type, b.ids.A, p, status);
    const { job: prep } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir B", opts());
    expect(await job(forged.id)).toMatchObject({ status, error: null });

    // Exécutée (la plus ancienne, donc la première), avant la préparation pour B.
    // Vieillie d'une seconde (T81) : créées dans la même milliseconde, l'ordre des deux tâches serait tiré au hasard.
    await b.handle.db
      .update(jobs)
      .set({ runAfter: null, createdAt: new Date(forged.createdAt.getTime() - 1000) })
      .where(eq(jobs.id, forged.id));
    const eventsOf1 = () => JSON.stringify([...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(s1.xiboDisplayGroupId!)));
    const before = eventsOf1();
    const writesBefore = b.mock.requests().filter(isWrite).length;
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBeTruthy();
    expect(await job(forged.id)).toMatchObject({ status: "failed", error: expect.stringMatching(refusal) });
    expect((await job(forged.id)).error).not.toMatch(/Remplacée/);
    expect(b.mock.requests().filter(isWrite)).toHaveLength(writesBefore);
    expect(eventsOf1()).toBe(before);
    expect((await job(prep.id)).status).toBe("pending");
    expect((await runUntilDone(prep.id)).status).toBe("succeeded");
  });

  it.each([
    ["publish", { screenId: "S" }],
    ["sync_campaign", { screenIds: ["X", "S"] }],
    ["sync_express", { screenIds: ["S"] }],
    ["prepare_screen", { screenId: "S" }],
  ] as const)("tâche %s %j en cours : réattribution ET libération refusées, rien ne change", async (type, payload) => {
    const p = JSON.parse(JSON.stringify(payload).replaceAll('"S"', JSON.stringify(b.ids.screen1)).replaceAll('"X"', JSON.stringify(b.ids.screen3))) as Record<string, unknown>;
    const forged = await forgeJob(type, b.ids.A, p, "running");
    const jobsBefore = (await b.handle.db.select().from(jobs)).length;
    await expect(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir B", opts())).rejects.toBeInstanceOf(ValidationError);
    await expect(unassignScreen(b.ctx.admin, b.ids.screen1, opts())).rejects.toBeInstanceOf(ValidationError);
    expect(await screen(b.ids.screen1)).toMatchObject({ clientId: b.ids.A, name: "Vitrine" });
    expect((await job(forged.id)).status).toBe("running");
    expect((await b.handle.db.select().from(jobs)).length).toBe(jobsBefore);
  });

  it("tâche en cours sur un AUTRE écran (screenIds sans l'écran 1) : n'empêche pas la réattribution", async () => {
    await forgeJob("sync_campaign", b.ids.A, { screenIds: [b.ids.screen3] }, "running");
    await expect(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir B", opts())).resolves.toBeDefined();
  });

  /**
   * Bloque la requête `match` du worker ; pendant qu'elle attend, change le
   * client de l'écran en base (contournement volontaire), puis vérifie
   * qu'aucune écriture Xibo n'a lieu après le changement.
   */
  async function reassignDuring(fault: MockFault, match: (r: { method: string; path: string }) => boolean, startClient: string | null, newClient: string | null) {
    b.mock.control(fault);
    const { job: j } =
      startClient === null
        ? await unassignScreen(b.ctx.admin, b.ids.screen1, opts())
        : await assignScreen(b.ctx.admin, b.ids.screen1, startClient, "Vitrine", opts());
    const running = runUntilDone(j.id);
    for (let i = 0; i < 400 && !b.mock.requests().some(match); i++) await new Promise((r) => setTimeout(r, 5));
    expect(b.mock.requests().some(match)).toBe(true);
    await b.handle.db.update(screens).set({ clientId: newClient }).where(eq(screens.id, b.ids.screen1));
    const cut = b.mock.requests().length;
    const done = await running;
    return { done, writesAfter: b.mock.requests().slice(cut).filter(isWrite) };
  }

  it("préparation : écran passé à B pendant la lecture des layouts -> aucune écriture Xibo ensuite", async () => {
    await prepare(b.ids.screen1, b.ids.A);
    const { done, writesAfter } = await reassignDuring(
      { type: "http", path: "/api/playlist/usage/layouts/*", method: "GET", delayMs: 400, times: 1 },
      (r) => r.path.startsWith("/api/playlist/usage/layouts/"),
      b.ids.A,
      b.ids.B,
    );
    expect(done.status).toBe("failed");
    expect(writesAfter).toEqual([]);
  });

  it("libération : écran attribué à B pendant la lecture des événements -> le nettoyage n'écrit plus rien (contenu de B protégé)", async () => {
    await prepare(b.ids.screen1, b.ids.A);
    const { done, writesAfter } = await reassignDuring(
      { type: "http", path: "/api/schedule", method: "GET", delayMs: 400, times: 1 },
      (r) => r.method === "GET" && r.path === "/api/schedule",
      null,
      b.ids.B,
    );
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/attribué entre-temps/);
    expect(writesAfter).toEqual([]);
  });
});

describe("QA2 — pannes à chaque nouvelle étape : aucun doublon, aucun objet orphelin, rien de A", () => {
  const PANNES: { name: string; fault: Partial<MockFault> }[] = [
    { name: "500", fault: { status: 500 } },
    { name: "action faite, 500", fault: { status: 500, afterHandler: true } },
    { name: "coupure", fault: { network: true } },
    { name: "action faite, coupure", fault: { network: true, afterHandler: true } },
  ];

  /** Prépare un scénario où l'étape visée a lieu, et renvoie la panne à poser. */
  const ETAPES: { name: string; setup: (a: Awaited<ReturnType<typeof screen1WithContentOfA>>) => Promise<MockFault> | MockFault }[] = [
    {
      name: "PUT renommage du groupe",
      setup: ({ s }) => {
        b.mock.state.displayGroups.get(s.xiboDisplayGroupId!)!.displayGroup = "renommé";
        return { type: "http", method: "PUT", path: `/api/displaygroup/${s.xiboDisplayGroupId}` };
      },
    },
    {
      name: "PUT renommage de la playlist",
      setup: ({ s }) => {
        b.mock.state.playlists.get(s.xiboPlaylistId!)!.name = "renommée";
        return { type: "http", method: "PUT", path: `/api/playlist/${s.xiboPlaylistId}` };
      },
    },
    {
      name: "PUT renommage du layout",
      setup: ({ s }) => {
        b.mock.state.layouts.get(s.xiboLayoutId!)!.layout = "renommé";
        return { type: "http", method: "PUT", path: `/api/layout/${s.xiboLayoutId}` };
      },
    },
    {
      name: "unassign des autres écrans",
      setup: async ({ s }) => {
        await b.xibo.assignDisplaysToGroup(s.xiboDisplayGroupId!, [2, 3]);
        return { type: "http", method: "POST", path: `/api/displaygroup/${s.xiboDisplayGroupId}/display/unassign` };
      },
    },
    {
      name: "usage des layouts (playlist recréée)",
      setup: ({ s }) => {
        b.mock.state.layouts.get(s.xiboLayoutId!)!.sourceId = -1; // l'ancien layout ne diffuse plus la playlist
        return { type: "http", method: "GET", path: "/api/playlist/usage/layouts/*" };
      },
    },
    {
      name: "suppression de l'ancien layout",
      setup: ({ s }) => {
        b.mock.state.layouts.get(s.xiboLayoutId!)!.sourceId = -1;
        return { type: "http", method: "DELETE", path: `/api/layout/${s.xiboLayoutId}` };
      },
    },
  ];

  for (const etape of ETAPES) {
    for (const panne of PANNES) {
      it(`${etape.name} — ${panne.name}`, async () => {
        const a = await screen1WithContentOfA();
        const fault = await etape.setup(a);
        b.mock.control({ ...fault, ...panne.fault, times: 1 } as MockFault);
        const { job: j } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
        const done = await runUntilDone(j.id);
        expect(done.status, done.error ?? "").toBe("succeeded");
        // La panne a bien eu lieu.
        expect(b.mock.requests().filter((r) => r.method === fault.method && (fault.path.endsWith("*") ? r.path.startsWith(fault.path.slice(0, -1)) : r.path === fault.path)).length).toBeGreaterThan(0);

        const after = await expectNothingOfA(a);
        const st = b.mock.state;
        const name = screenObjectName(a.s.id);
        expect([...st.displayGroups.values()].filter((g) => g.displayGroup === name)).toHaveLength(1);
        expect([...st.playlists.values()].filter((p) => p.name === name)).toHaveLength(1);
        expect(st.displayGroups.get(after.xiboDisplayGroupId!)!.displayIds).toEqual([1]);
        // Aucun layout orphelin issu de la préparation : un seul layout lit la playlist de l'écran,
        // et l'ancien layout dédié (s'il a été remplacé) a disparu.
        expect([...st.layouts.values()].filter((l) => l.sourceType === "playlist" && l.sourceId === after.xiboPlaylistId)).toHaveLength(1);
        if (after.xiboLayoutId !== a.s.xiboLayoutId) expect(st.layouts.has(a.s.xiboLayoutId!)).toBe(false);
        // Exactement un événement sur le groupe de l'écran : le « toujours ».
        expect([...st.events.values()].filter((e) => e.displayGroupIds.includes(after.xiboDisplayGroupId!))).toHaveLength(1);
        // Layouts dédiés : nom stable, pas de doublon.
        expect([...st.layouts.values()].filter((l) => l.layout === name)).toHaveLength(1);
        // Pas de campagne propre sans layout.
        for (const c of st.campaigns.values()) if (c.isLayoutSpecific) expect(c.layoutIds.length).toBeGreaterThan(0);
      }, 60_000);
    }
  }
});

describe("QA2 — nom neutre à la libération", () => {
  it("le nom donné par A disparaît partout ; réattribution sans nom refusée, nom vide refusé", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine secrète du Comptoir");
    const { screen: released, job: j } = await unassignScreen(b.ctx.admin, b.ids.screen1, opts());
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(released.name).toBe("Écran non attribué n° 1");
    expect((await screen(b.ids.screen1)).name).toBe("Écran non attribué n° 1");
    // Écran libre -> client B : le nom est obligatoire, un nom vide ou blanc est refusé.
    await expect(data.screens.assignWithXiboJob(b.ctx.admin, b.ids.screen1, b.ids.B)).rejects.toBeInstanceOf(ValidationError);
    await expect(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "   ", opts())).rejects.toBeInstanceOf(ValidationError);
    await expect(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "", opts())).rejects.toBeInstanceOf(ValidationError);
    expect((await screen(b.ids.screen1)).clientId).toBeNull();
    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir B", opts());
    // B ne voit nulle part l'ancien nom donné par A.
    const visible = JSON.stringify([await data.screens.list(b.ctx.b), await data.jobs.list(b.ctx.b)]);
    expect(visible).not.toContain("secrète");
    const auditB = await b.handle.db.select().from(auditLog).where(eq(auditLog.clientId, b.ids.B));
    expect(JSON.stringify(auditB)).not.toContain("secrète");
  });
});

describe("QA2 — écran supprimé de Xibo", () => {
  it("libération d'un écran supprimé de Xibo : la playlist et les événements de A sont quand même nettoyés", async () => {
    const a = await screen1WithContentOfA();
    const st = b.mock.state;
    st.displays.delete(1);
    for (const g of st.displayGroups.values()) g.displayIds = g.displayIds.filter((id) => id !== 1);
    const { job: j } = await unassignScreen(b.ctx.admin, a.s.id, opts());
    const cut = b.mock.requests().length;
    const done = await runUntilDone(j.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    expect([...st.widgets.values()].filter((w) => w.playlistId === a.s.xiboPlaylistId)).toHaveLength(0);
    expect(st.events.has(a.event.eventId)).toBe(false);
    expect(b.mock.requests().slice(cut).some((r) => r.path.includes("collectNow"))).toBe(false);
  });

  it("réattribution A -> B d'un écran supprimé de Xibo : échec lisible, aucun objet créé dans Xibo pour l'écran", async () => {
    const a = await screen1WithContentOfA();
    b.mock.state.displays.delete(1);
    const groups = b.mock.state.displayGroups.size;
    const playlists = b.mock.state.playlists.size;
    const layouts = b.mock.state.layouts.size;
    const { job: j } = await assignScreen(b.ctx.admin, a.s.id, b.ids.B, "Comptoir B", opts());
    const done = await runUntilDone(j.id);
    expect(done).toMatchObject({ status: "failed", error: DISPLAY_GONE });
    expect([b.mock.state.displayGroups.size, b.mock.state.playlists.size, b.mock.state.layouts.size]).toEqual([groups, playlists, layouts]);
    // Message lisible pour B, sans détail technique.
    expect((await data.jobs.get(b.ctx.b, j.id)).error).toBe(DISPLAY_GONE);
  });
});
