// T31b — numéros d'ÉVÉNEMENTS Xibo enregistrés en base (`campaign_xibo_events`) :
// avant d'être supprimé (pause, suppression, écran retiré) ou réécrit (synchro),
// un événement enregistré est relu dans le planning de Xibo et n'est touché que
// s'il est à nous (numéro exact, type « campagne », campagne Xibo de CETTE
// campagne, groupes d'écrans tous du client). Sinon la ligne est oubliée en base,
// l'événement n'est jamais touché, une ligne va au journal du worker.
// Contre le Xibo simulé, deux clients : A (écrans 1 et 3), B (écran 2).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, XIBO_EVENT_TYPE, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
import { campaignObjectPrefix } from "./jobs/campaign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  vi.restoreAllMocks();
  b?.mock.clearFaults();
  await b?.close();
});
afterAll(closeSharedDatabase);

const NOW = new Date("2026-10-01T10:00:00Z");
type Screen = typeof screens.$inferSelect;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const rowsOf = (campaignId: string) =>
  b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const folderOf = (clientId: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(clientId))!;

const mark = () => b.mock.requests().length;
const since = (from: number) => b.mock.requests().slice(from);
/** Écritures (hors GET) sur /schedule/{id}. */
const scheduleWritesOn = (from: number, eventId: number) =>
  since(from)
    .filter((r) => r.method !== "GET" && r.path === `/api/schedule/${eventId}`)
    .map((r) => `${r.method} ${r.path}`);
const warned = (...parts: string[]) => b.logs.some((l) => l.level === "warn" && parts.every((p) => l.message.includes(p)));

const xiboCampaignsOf = (campaignId: string) =>
  [...b.mock.state.campaigns.values()].filter((c) => !c.isLayoutSpecific && (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)));
/** Événements « campagne » sur ce groupe d'écrans qui visent l'une des campagnes Xibo de cette campagne Tevee. */
const campaignEventsOn = (campaignId: string, groupId: number) => {
  const ids = new Set(xiboCampaignsOf(campaignId).map((x) => x.campaignId));
  return [...b.mock.state.events.values()].filter(
    (e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign && e.campaignId !== null && ids.has(e.campaignId) && e.displayGroupIds.includes(groupId),
  );
};

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function runService(p: Promise<{ job: { id: string } }>) {
  const { job: j } = await p;
  await runAll();
  return job(j.id);
}

async function prepare(screenId: string, clientId: string, name: string): Promise<Screen> {
  await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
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

const form = (mediaIds: string[], screenIds: string[], patch: Partial<CampaignFormInput> = {}): CampaignFormInput =>
  ({
    name: "Happy hour",
    frequency: "daily",
    allDay: false,
    startTime: "17:00",
    endTime: "19:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    mediaIds,
    screenIds,
    ...patch,
  }) as CampaignFormInput;

/** Remplace la lecture du planning par le worker (réponse de Xibo modifiée). */
function rewriteSchedule(change: (events: XiboScheduleEvent[]) => unknown[]) {
  const listEvents = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(
    async (f: Parameters<XiboClient["listScheduleEvents"]>[0]) => change(await listEvents(f)) as XiboScheduleEvent[],
  );
}

/** Événement ajouté directement dans le Xibo simulé. */
function addMockEvent(over: Partial<MockEvent> & { displayGroupIds: number[] }): MockEvent {
  const s = b.mock.state;
  const e: MockEvent = {
    eventId: nextId(s, "event"),
    eventTypeId: XIBO_EVENT_TYPE.campaign,
    campaignId: null,
    fromDt: null,
    toDt: null,
    isPriority: 0,
    displayOrder: 0,
    dayPartId: 2,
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

let s1: Screen;
let s3: Screen;
let s2: Screen;
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
});
const g = (s: Screen) => s.xiboDisplayGroupId!;

async function createAndSync(mediaIds: string[], screenIds: string[], ctx = b.ctx.a) {
  const { campaign, job: j } = await createCampaign(ctx, form(mediaIds, screenIds), { data, now: NOW });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return campaign;
}

/**
 * Campagne A (écran 1) et campagne B (écran 2), puis les numéros d'événements
 * sont échangés en base (base restaurée, Xibo réinstallé ; numéro unique en
 * base) : la ligne de A porte le numéro de l'événement de B, et inversement.
 */
async function crossedEvent() {
  const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
  const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
  const [ea] = await rowsOf(ca.id);
  const [eb] = await rowsOf(cb.id);
  await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: -1 }).where(eq(campaignXiboEvents.id, ea!.id));
  await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: ea!.xiboEventId }).where(eq(campaignXiboEvents.id, eb!.id));
  await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: eb!.xiboEventId }).where(eq(campaignXiboEvents.id, ea!.id));
  const bEvent = structuredClone(b.mock.state.events.get(eb!.xiboEventId)!);
  return { ca, cb, aEventId: ea!.xiboEventId, bEventId: eb!.xiboEventId, bEvent };
}

// =====================================================================================

describe("T31b — numéro d'événement de B enregistré chez A", () => {
  it("synchro de A : l'événement de B est intact (campagne, écran, dates), A obtient un événement neuf sur son écran", async () => {
    const { ca, bEventId, bEvent } = await crossedEvent();
    const from = mark();
    const j = await runService(updateCampaign(b.ctx.a, ca.id, form((await data.campaigns.listMedia(b.ctx.a, ca.id)), [s1.id], { startTime: "18:00" }), { data, now: NOW }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.get(bEventId)).toEqual(bEvent);
    expect(scheduleWritesOn(from, bEventId)).toEqual([]);
    // A : un seul passage sur son écran, enregistré, jamais le numéro de B.
    const onS1 = campaignEventsOn(ca.id, g(s1));
    expect(onS1).toHaveLength(1);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([onS1[0]!.eventId]);
    expect(onS1[0]!.eventId).not.toBe(bEventId);
    expect(warned(`événement Xibo n° ${bEventId} enregistré en base`, "oublié sans y toucher")).toBe(true);
  });

  it("suppression de A : l'événement de B est intact, plus rien de A dans Xibo, la campagne B reste active", async () => {
    const { ca, cb, bEventId, bEvent } = await crossedEvent();
    const bRows = await rowsOf(cb.id);
    const from = mark();
    const j = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(await campaignRow(ca.id)).toBeUndefined();
    expect(b.mock.state.events.get(bEventId)).toEqual(bEvent);
    expect(scheduleWritesOn(from, bEventId)).toEqual([]);
    expect(xiboCampaignsOf(ca.id)).toEqual([]);
    expect(campaignEventsOn(ca.id, g(s1))).toEqual([]);
    expect(await rowsOf(cb.id)).toEqual(bRows);
    expect((await campaignRow(cb.id))!.status).toBe("active");
    // Xibo qui respecte le filtre de groupe : l'événement de B n'est pas renvoyé (« introuvable »).
    expect(warned(`événement Xibo n° ${bEventId} enregistré en base`, "oublié sans y toucher")).toBe(true);
  });

  it("Xibo qui ignore les filtres de GET /schedule (tout le planning) : pause de A, seul l'événement au bon numéro compte ; B intact", async () => {
    const { ca, aEventId, bEventId, bEvent } = await crossedEvent();
    b.mock.state.scheduleFiltersIgnored = true;
    const others = [...b.mock.state.events.values()].filter((e) => e.eventId !== aEventId).map((e) => structuredClone(e));
    const j = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.get(bEventId)).toEqual(bEvent);
    // Seul l'événement d'origine de A (non enregistré, sur notre campagne Xibo) est retiré (ménage T09b).
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect([...b.mock.state.events.values()]).toEqual(others);
    expect(await rowsOf(ca.id)).toEqual([]);
    // Planning complet renvoyé : l'événement de B est vu, et reconnu étranger.
    expect(warned(`événement Xibo n° ${bEventId} enregistré en base`, "pas à nous", "pas une campagne Xibo de cette campagne")).toBe(true);
  });

  it("le client B ne peut ni mettre en pause ni supprimer la campagne de A (garde)", async () => {
    const { ca } = await crossedEvent();
    await expect(pauseCampaign(b.ctx.b, ca.id, { data })).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.b, ca.id, { data })).rejects.toThrow();
    expect((await campaignRow(ca.id))!.status).toBe("active");
  });
});

// =====================================================================================

describe("T31b — événement enregistré qui n'est pas à nous : jamais supprimé ni réécrit", () => {
  /** Campagne A sur l'écran 1 ; sa ligne en base pointe vers `foreign` (créé par `make`). */
  async function recordedForeign(make: (ours: { xiboCampaignId: number }) => MockEvent) {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const xiboCampaignId = (await campaignRow(ca.id))!.xiboCampaignId!;
    const foreign = make({ xiboCampaignId });
    const [row] = await rowsOf(ca.id);
    // L'événement d'origine de A disparaît de Xibo ; la ligne pointe vers l'événement étranger.
    b.mock.state.events.delete(row!.xiboEventId);
    await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: foreign.eventId }).where(eq(campaignXiboEvents.id, row!.id));
    return { ca, foreign: structuredClone(foreign) };
  }

  /** Campagne Xibo au nom de la campagne de A, mais rangée dans le dossier de B (jamais « à nous » : T30a/T31). */
  function namedInFolderOfB(campaignId: string) {
    const s = b.mock.state;
    const id = nextId(s, "campaign");
    const copy = structuredClone([...s.campaigns.values()].find((c) => !c.isLayoutSpecific && (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)))!);
    s.campaigns.set(id, { ...copy, campaignId: id, name: `${campaignObjectPrefix(campaignId)}autre`, folderId: folderOf(b.ids.B).id });
    return id;
  }

  const cases: [string, (ours: { xiboCampaignId: number }) => Partial<MockEvent> & { displayGroupIds: number[] }][] = [
    ["type « layout » sur notre campagne Xibo", (o) => ({ eventTypeId: XIBO_EVENT_TYPE.layout, campaignId: o.xiboCampaignId, displayGroupIds: [g(s1)] })],
    ["type « commande » sur notre campagne Xibo", (o) => ({ eventTypeId: 2, campaignId: o.xiboCampaignId, displayGroupIds: [g(s1)] })],
    ["campagne Xibo qui n'est pas à nous (autre numéro)", () => ({ campaignId: 9999, displayGroupIds: [g(s1)] })],
  ];

  it.each(cases)("%s : ni pause, ni synchro, ni suppression ne le touchent ; ligne oubliée, journal du worker", async (_t, over) => {
    const { ca, foreign } = await recordedForeign((o) => addMockEvent(over(o)));
    const from = mark();
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(b.mock.state.events.get(foreign.eventId)).toEqual(foreign);
    expect(await rowsOf(ca.id)).toEqual([]);
    expect(warned(`événement Xibo n° ${foreign.eventId} enregistré en base`, "pas à nous")).toBe(true);

    // Même ligne remise, puis synchro (reprise par une modification) et suppression.
    await b.handle.db.insert(campaignXiboEvents).values({ campaignId: ca.id, xiboEventId: foreign.eventId, displayGroupId: g(s1) });
    await b.handle.db.update(campaigns).set({ status: "active" }).where(eq(campaigns.id, ca.id));
    const synced = await runService(updateCampaign(b.ctx.a, ca.id, form(await data.campaigns.listMedia(b.ctx.a, ca.id), [s1.id]), { data, now: NOW }));
    expect(synced.status, synced.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.get(foreign.eventId)).toEqual(foreign);
    expect(campaignEventsOn(ca.id, g(s1)).filter((e) => e.eventId !== foreign.eventId)).toHaveLength(1);

    await b.handle.db.insert(campaignXiboEvents).values({ campaignId: ca.id, xiboEventId: foreign.eventId, displayGroupId: g(s1) });
    expect((await runService(deleteCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    // Jamais supprimé ni réécrit par nous (si sa campagne Xibo est la nôtre, Xibo l'efface avec elle).
    expect(scheduleWritesOn(from, foreign.eventId)).toEqual([]);
    expect(warned(`événement Xibo n° ${foreign.eventId} enregistré en base`, "pas à nous")).toBe(true);
  });

  it.each<[string, (eventId: number) => (e: XiboScheduleEvent) => unknown]>([
    ["qui vise aussi l'écran de B", () => (e) => e],
    ["sans displayGroups", (id) => (e) => (e.eventId === id ? { ...e, displayGroups: undefined } : e)],
    ["avec une entrée null", (id) => (e) => (e.eventId === id ? { ...e, displayGroups: [...(e.displayGroups ?? []), null] } : e)],
    ["avec un numéro illisible", (id) => (e) => (e.eventId === id ? { ...e, displayGroups: [{ displayGroupId: "abc" }] } : e)],
  ])("groupes d'écrans pas tous du client (%s), campagne Xibo au nom de A : pause et synchro ne le touchent jamais", async (_t, change) => {
    let foreignId = 0;
    const { ca, foreign } = await recordedForeign(() => {
      const e = addMockEvent({ campaignId: 0, displayGroupIds: [g(s1), g(s2)] });
      foreignId = e.eventId;
      return e;
    });
    // Campagne Xibo au nom de A (reconnue pour ses événements) mais pas à nous (dossier de B) : le ménage T09b ne la touche pas.
    b.mock.state.events.get(foreignId)!.campaignId = namedInFolderOfB(ca.id);
    const before = structuredClone(b.mock.state.events.get(foreignId)!);
    expect(before.displayGroupIds).toEqual(foreign.displayGroupIds);
    rewriteSchedule((events) => events.map(change(foreignId)));
    const from = mark();
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(b.mock.state.events.get(foreignId)).toEqual(before);
    expect(await rowsOf(ca.id)).toEqual([]);
    expect(warned(`événement Xibo n° ${foreignId} enregistré en base`, "groupes d'écrans")).toBe(true);

    await b.handle.db.insert(campaignXiboEvents).values({ campaignId: ca.id, xiboEventId: foreignId, displayGroupId: g(s1) });
    await b.handle.db.update(campaigns).set({ status: "active" }).where(eq(campaigns.id, ca.id));
    const synced = await runService(updateCampaign(b.ctx.a, ca.id, form(await data.campaigns.listMedia(b.ctx.a, ca.id), [s1.id]), { data, now: NOW }));
    expect(synced.status, synced.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.get(foreignId)).toEqual(before);
    expect(scheduleWritesOn(from, foreignId)).toEqual([]);
    // A a son propre passage, neuf, sur son seul écran.
    const own = (await rowsOf(ca.id)).map((r) => r.xiboEventId);
    expect(own).toHaveLength(1);
    expect(own[0]).not.toBe(foreignId);
    expect(b.mock.state.events.get(own[0]!)!.displayGroupIds).toEqual([g(s1)]);
  });

  it("événement de notre campagne Xibo qui vise aussi l'écran de B : jamais réécrit vers l'écran de A ; retiré ensuite par le ménage des événements non enregistrés (il diffuse notre contenu chez B)", async () => {
    const { ca, foreign } = await recordedForeign((o) => addMockEvent({ campaignId: o.xiboCampaignId, displayGroupIds: [g(s1), g(s2)] }));
    const from = mark();
    const synced = await runService(updateCampaign(b.ctx.a, ca.id, form(await data.campaigns.listMedia(b.ctx.a, ca.id), [s1.id]), { data, now: NOW }));
    expect(synced.status, synced.error ?? "").toBe("succeeded");
    expect(since(from).filter((r) => r.method === "PUT" && r.path === `/api/schedule/${foreign.eventId}`)).toEqual([]);
    expect(warned(`événement Xibo n° ${foreign.eventId} enregistré en base`, "groupes d'écrans")).toBe(true);
    // Règle T09b/T30a inchangée : un événement « campagne » non enregistré qui vise NOTRE campagne Xibo est retiré.
    expect(b.mock.state.events.has(foreign.eventId)).toBe(false);
    const own = await rowsOf(ca.id);
    expect(own).toHaveLength(1);
    expect(b.mock.state.events.get(own[0]!.xiboEventId)!.displayGroupIds).toEqual([g(s1)]);
  });
});

// =====================================================================================

describe("T31b — panne de lecture, cas normal, numéros en texte", () => {
  it("pause : lecture du planning en panne → rien supprimé, ligne gardée, la tâche réessaie ; Xibo revenu → passage retiré", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const rows = await rowsOf(ca.id);
    expect(rows).toHaveLength(2);
    const before = [...b.mock.state.events.values()].map((e) => structuredClone(e));
    b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 503 });
    const from = mark();
    const { job: j } = await pauseCampaign(b.ctx.a, ca.id, { data });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const first = await job(j.id);
    expect(first.status).toBe("pending");
    expect(first.attempts).toBe(1);
    expect([...b.mock.state.events.values()]).toEqual(before);
    expect(since(from).filter((r) => r.method === "DELETE")).toEqual([]);
    expect((await rowsOf(ca.id)).map((r) => r.id).sort()).toEqual(rows.map((r) => r.id).sort());

    b.mock.clearFaults();
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    for (const r of rows) expect(b.mock.state.events.has(r.xiboEventId)).toBe(false);
    expect(await rowsOf(ca.id)).toEqual([]);
  });

  it("suppression : lecture du planning en panne jusqu'au bout → échec, rien supprimé, lignes et campagne gardées", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const rows = await rowsOf(ca.id);
    const before = [...b.mock.state.events.values()].map((e) => structuredClone(e));
    b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 500 });
    const j = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(j.status).toBe("failed");
    expect([...b.mock.state.events.values()]).toEqual(before);
    expect(await rowsOf(ca.id)).toEqual(rows);
    expect(await campaignRow(ca.id)).toBeDefined();
  });

  it("synchro : lecture du planning en panne → aucune réécriture ni création, lignes gardées", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const rows = await rowsOf(ca.id);
    b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 503 });
    const from = mark();
    const { job: j } = await updateCampaign(b.ctx.a, ca.id, form(await data.campaigns.listMedia(b.ctx.a, ca.id), [s1.id], { startTime: "18:00" }), { data, now: NOW });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("pending");
    expect(since(from).filter((r) => r.path.startsWith("/api/schedule") && r.method !== "GET")).toEqual([]);
    expect(await rowsOf(ca.id)).toEqual(rows);
  });

  it("cas normal : la synchro réécrit le même événement (PUT), la pause le supprime (DELETE) ; aucune ligne au journal", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const id = row!.xiboEventId;
    const from = mark();
    const synced = await runService(updateCampaign(b.ctx.a, ca.id, form(await data.campaigns.listMedia(b.ctx.a, ca.id), [s1.id], { startTime: "18:00" }), { data, now: NOW }));
    expect(synced.status, synced.error ?? "").toBe("succeeded");
    expect(scheduleWritesOn(from, id)).toEqual([`PUT /api/schedule/${id}`]);
    expect(since(from).filter((r) => r.method === "POST" && r.path === "/api/schedule")).toEqual([]);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([id]);

    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    expect(scheduleWritesOn(from, id)).toEqual([`PUT /api/schedule/${id}`, `DELETE /api/schedule/${id}`]);
    expect(await rowsOf(ca.id)).toEqual([]);
    expect(warned("enregistré en base", "pas à nous")).toBe(false);
  });

  it("écran retiré de la campagne : son événement (à nous) est supprimé, l'autre réécrit", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const rows = await rowsOf(ca.id);
    const on3 = rows.find((r) => r.displayGroupId === g(s3))!;
    const on1 = rows.find((r) => r.displayGroupId === g(s1))!;
    const from = mark();
    const j = await runService(updateCampaign(b.ctx.a, ca.id, form(await data.campaigns.listMedia(b.ctx.a, ca.id), [s1.id]), { data, now: NOW }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(scheduleWritesOn(from, on3.xiboEventId)).toEqual([`DELETE /api/schedule/${on3.xiboEventId}`]);
    expect(scheduleWritesOn(from, on1.xiboEventId)).toEqual([`PUT /api/schedule/${on1.xiboEventId}`]);
  });

  it("événement enregistré supprimé dans Xibo : oublié (ligne au journal), la synchro en crée un neuf (comportement d'avant)", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    b.mock.state.events.delete(row!.xiboEventId);
    const from = mark();
    const j = await runService(updateCampaign(b.ctx.a, ca.id, form(await data.campaigns.listMedia(b.ctx.a, ca.id), [s1.id]), { data, now: NOW }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([]);
    const now = await rowsOf(ca.id);
    expect(now).toHaveLength(1);
    expect(b.mock.state.events.get(now[0]!.xiboEventId)!.displayGroupIds).toEqual([g(s1)]);
    expect(warned(`n° ${row!.xiboEventId} enregistré en base`, "introuvable dans Xibo")).toBe(true);
    expect(warned("enregistré en base", "pas à nous")).toBe(false);
  });

  it("numéros renvoyés en texte (« \"42\" ») : l'événement est reconnu, réécrit à la synchro puis supprimé à la pause", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const id = row!.xiboEventId;
    rewriteSchedule((events) =>
      events.map((e) => ({
        ...e,
        eventId: String(e.eventId),
        eventTypeId: String(e.eventTypeId),
        campaignId: e.campaignId === null ? null : String(e.campaignId),
        displayGroups: (e.displayGroups ?? []).map((d) => ({ ...d, displayGroupId: String(d.displayGroupId) })),
      })),
    );
    const from = mark();
    const synced = await runService(updateCampaign(b.ctx.a, ca.id, form(await data.campaigns.listMedia(b.ctx.a, ca.id), [s1.id], { startTime: "18:00" }), { data, now: NOW }));
    expect(synced.status, synced.error ?? "").toBe("succeeded");
    expect(scheduleWritesOn(from, id)).toEqual([`PUT /api/schedule/${id}`]);
    expect(since(from).filter((r) => r.method === "POST" && r.path === "/api/schedule")).toEqual([]);
    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.has(id)).toBe(false);
    expect(await rowsOf(ca.id)).toEqual([]);
    expect(warned("enregistré en base", "pas à nous")).toBe(false);
  });
});
