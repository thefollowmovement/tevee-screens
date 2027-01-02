// T31c — type d'événement absent ou illisible dans GET /schedule (champ
// manquant, `null`, objet, texte non numérique) : on ne conclut plus sur le
// type. L'événement est à nous seulement si sa campagne Xibo est à cette
// campagne ET tous ses groupes d'écrans sont des groupes du client — la même
// règle pour un événement enregistré (`foreignEventReason`) et pour le ménage
// des événements non enregistrés (`removeUnrecordedEvents`), avec une ligne au
// journal du worker. Un type lisible et différent (commande, layout) n'est
// jamais à nous (inchangé).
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
import { XIBO_EVENT_TYPE, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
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

/** Formes de type « absent ou illisible » renvoyées par Xibo. */
const UNREADABLE: [string, unknown][] = [
  ["champ absent", undefined],
  ["null", null],
  ["objet", { eventTypeId: 5 }],
  ["texte non numérique", "campagne"],
];

/** Réponse de GET /schedule où les événements `ids` ont ce type (`undefined` : champ retiré). Un seul appel par test. */
function typeOf(ids: number | number[], value: unknown) {
  const targets = new Set([ids].flat());
  rewriteSchedule((events) =>
    events.map((e) => {
      if (!targets.has(Number(e.eventId))) return e;
      const copy: Record<string, unknown> = { ...e };
      if (value === undefined) delete copy.eventTypeId;
      else copy.eventTypeId = value;
      return copy;
    }),
  );
}

const sync = async (campaignId: string, screenIds: string[], ctx = b.ctx.a, patch: Partial<CampaignFormInput> = {}) => {
  const j = await runService(updateCampaign(ctx, campaignId, form(await data.campaigns.listMedia(ctx, campaignId), screenIds, patch), { data, now: NOW }));
  expect(j.status, j.error ?? "").toBe("succeeded");
};

describe("T31c (a) — événement ENREGISTRÉ à nous, type absent ou illisible", () => {
  it.each(UNREADABLE)("type %s : la synchro réécrit le même événement (pas de doublon), la pause le retire ; type signalé au journal", async (_t, value) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const id = row!.xiboEventId;
    typeOf(id, value);
    const from = mark();
    await sync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    expect(scheduleWritesOn(from, id)).toEqual([`PUT /api/schedule/${id}`]);
    expect(since(from).filter((r) => r.method === "POST" && r.path === "/api/schedule")).toEqual([]);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([id]);
    expect(campaignEventsOn(ca.id, g(s1)).map((e) => e.eventId)).toEqual([id]);
    expect([...b.mock.state.events.values()].filter((e) => e.eventTypeId !== XIBO_EVENT_TYPE.layout && e.displayGroupIds.includes(g(s1)))).toHaveLength(1);
    expect(b.mock.state.events.get(id)!.fromDt).toBe("2026-12-01 18:00:00");
    expect(warned(`événement Xibo n° ${id} enregistré en base`, "eventTypeId", "reconnu à nous")).toBe(true);
    expect(warned("enregistré en base", "pas à nous")).toBe(false);

    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    expect(scheduleWritesOn(from, id)).toEqual([`PUT /api/schedule/${id}`, `DELETE /api/schedule/${id}`]);
    expect(b.mock.state.events.has(id)).toBe(false);
    expect(campaignEventsOn(ca.id, g(s1))).toEqual([]);
    expect(await rowsOf(ca.id)).toEqual([]);
  });

  it("suppression de la campagne, type absent : l'événement est retiré (DELETE), plus rien de A dans Xibo", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const rows = await rowsOf(ca.id);
    typeOf(rows.map((r) => r.xiboEventId), undefined);
    const from = mark();
    const j = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    for (const r of rows) expect(scheduleWritesOn(from, r.xiboEventId)).toEqual([`DELETE /api/schedule/${r.xiboEventId}`]);
    expect(await campaignRow(ca.id)).toBeUndefined();
    expect(xiboCampaignsOf(ca.id)).toEqual([]);
    expect(campaignEventsOn(ca.id, g(s1))).toEqual([]);
    expect(campaignEventsOn(ca.id, g(s3))).toEqual([]);
  });
});

// =====================================================================================

describe("T31c (b) — événement NON enregistré à nous, type absent ou illisible : retiré par le ménage", () => {
  it.each(UNREADABLE)("type %s, sur l'écran de A : la synchro le retire, un seul passage reste (celui enregistré)", async (_t, value) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const extra = addMockEvent({ campaignId: (await campaignRow(ca.id))!.xiboCampaignId!, displayGroupIds: [g(s1)] });
    typeOf(extra.eventId, value);
    const from = mark();
    await sync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([`DELETE /api/schedule/${extra.eventId}`]);
    expect(b.mock.state.events.has(extra.eventId)).toBe(false);
    expect(campaignEventsOn(ca.id, g(s1)).map((e) => e.eventId)).toEqual([row!.xiboEventId]);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([row!.xiboEventId]);
    expect(warned(`événement Xibo n° ${extra.eventId}`, "eventTypeId", "retiré")).toBe(true);
  });

  it("type absent, sur les deux écrans de A : la pause le retire avec le passage enregistré", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const extra = addMockEvent({ campaignId: (await campaignRow(ca.id))!.xiboCampaignId!, displayGroupIds: [g(s1), g(s3)] });
    typeOf(extra.eventId, undefined);
    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.has(extra.eventId)).toBe(false);
    expect(campaignEventsOn(ca.id, g(s1))).toEqual([]);
    expect(campaignEventsOn(ca.id, g(s3))).toEqual([]);
  });

  it("réponse de création perdue + type absent : pas repris (règle T27), un neuf est créé et l'ancien retiré : un seul passage", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    await b.handle.db.delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, ca.id));
    typeOf(row!.xiboEventId, undefined);
    await sync(ca.id, [s1.id]);
    expect(b.mock.state.events.has(row!.xiboEventId)).toBe(false);
    const rows = await rowsOf(ca.id);
    expect(rows).toHaveLength(1);
    expect(campaignEventsOn(ca.id, g(s1)).map((e) => e.eventId)).toEqual([rows[0]!.xiboEventId]);
  });
});

// =====================================================================================

describe("T31c (c) — type lisible et différent (commande, layout) : jamais touché, même sur notre campagne et nos écrans", () => {
  it.each<[string, number, unknown]>([
    ["commande (2)", 2, 2],
    ["commande en texte (« 2 »)", 2, "2"],
    ["layout (1)", XIBO_EVENT_TYPE.layout, XIBO_EVENT_TYPE.layout],
  ])("%s, non enregistré, Xibo qui ignore ses filtres : ni synchro ni pause ne le touchent", async (_t, mockType, shown) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const other = addMockEvent({ eventTypeId: mockType, campaignId: (await campaignRow(ca.id))!.xiboCampaignId!, displayGroupIds: [g(s1)] });
    const before = structuredClone(other);
    typeOf(other.eventId, shown);
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();
    await sync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    expect(b.mock.state.events.get(other.eventId)).toEqual(before);
    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.get(other.eventId)).toEqual(before);
    expect(scheduleWritesOn(from, other.eventId)).toEqual([]);
    expect(warned(`événement Xibo n° ${other.eventId}`)).toBe(false);
  });

  it("commande (2), ENREGISTRÉE chez A : oubliée sans y toucher (pas à nous), un passage neuf pour A", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const other = addMockEvent({ eventTypeId: 2, campaignId: (await campaignRow(ca.id))!.xiboCampaignId!, displayGroupIds: [g(s1)] });
    const before = structuredClone(other);
    await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: other.eventId }).where(eq(campaignXiboEvents.id, row!.id));
    b.mock.state.events.delete(row!.xiboEventId);
    const from = mark();
    await sync(ca.id, [s1.id]);
    expect(b.mock.state.events.get(other.eventId)).toEqual(before);
    expect(scheduleWritesOn(from, other.eventId)).toEqual([]);
    expect(warned(`événement Xibo n° ${other.eventId} enregistré en base`, "pas à nous", "type 2")).toBe(true);
    const rows = await rowsOf(ca.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.xiboEventId).not.toBe(other.eventId);
  });
});

// =====================================================================================

describe("T31c (d) — type absent mais pas à nous (autre campagne, écran d'un autre client) : jamais touché", () => {
  it("numéros croisés A/B, types retirés, Xibo qui ignore ses filtres : la pause de A ne touche pas le passage de B, celle de B pas celui de A", async () => {
    const { ca, cb, aEventId, bEventId, bEvent } = await crossedEvent();
    const aEvent = structuredClone(b.mock.state.events.get(aEventId)!);
    rewriteSchedule((events) =>
      events.map((e) => {
        const copy: Record<string, unknown> = { ...e };
        delete copy.eventTypeId;
        return copy;
      }),
    );
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(b.mock.state.events.get(bEventId)).toEqual(bEvent);
    expect(warned(`événement Xibo n° ${bEventId} enregistré en base`, "pas à nous", "pas une campagne Xibo de cette campagne")).toBe(true);
    // Le passage d'origine de A (non enregistré, notre campagne Xibo, écran de A) est retiré par le ménage.
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(scheduleWritesOn(from, bEventId)).toEqual([]);

    // Dans l'autre sens : l'événement de A remis tel quel, la pause de B n'y touche pas.
    b.mock.state.events.set(aEvent.eventId, structuredClone(aEvent));
    const from2 = mark();
    expect((await runService(pauseCampaign(b.ctx.b, cb.id, { data }))).status).toBe("succeeded");
    expect(b.mock.state.events.get(aEvent.eventId)).toEqual(aEvent);
    expect(scheduleWritesOn(from2, aEvent.eventId)).toEqual([]);
    expect(b.mock.state.events.has(bEventId)).toBe(false);
  });

  it.each<[string, () => number[], (e: XiboScheduleEvent) => unknown]>([
    ["qui vise aussi l'écran de B", () => [g(s1), g(s2)], (e) => e],
    ["qui ne vise que l'écran de B", () => [g(s2)], (e) => e],
    ["sans displayGroups", () => [g(s1)], (e) => ({ ...e, displayGroups: undefined })],
    ["avec une entrée illisible", () => [g(s1)], (e) => ({ ...e, displayGroups: [...(e.displayGroups ?? []), { displayGroupId: "abc" }] })],
  ])("événement non enregistré sur notre campagne Xibo, type absent, %s : ni synchro ni pause ne le touchent", async (_t, groups, change) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const foreign = addMockEvent({ campaignId: (await campaignRow(ca.id))!.xiboCampaignId!, displayGroupIds: groups() });
    const before = structuredClone(foreign);
    rewriteSchedule((events) =>
      events.map((e) => {
        if (Number(e.eventId) !== foreign.eventId) return e;
        const copy = { ...(change(e) as Record<string, unknown>) };
        delete copy.eventTypeId;
        return copy;
      }),
    );
    const from = mark();
    await sync(ca.id, [s1.id]);
    expect(b.mock.state.events.get(foreign.eventId)).toEqual(before);
    expect(warned(`événement Xibo n° ${foreign.eventId}`, "eventTypeId", "jamais touché")).toBe(true);
    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.get(foreign.eventId)).toEqual(before);
    expect(scheduleWritesOn(from, foreign.eventId)).toEqual([]);
    // Notre propre passage, lui, est bien retiré.
    expect(await rowsOf(ca.id)).toEqual([]);
  });

  it("événement ENREGISTRÉ chez A, type absent, qui vise aussi l'écran de B : oublié sans y toucher, A garde un seul passage neuf sur son écran", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const shared = addMockEvent({ campaignId: (await campaignRow(ca.id))!.xiboCampaignId!, displayGroupIds: [g(s1), g(s2)] });
    const before = structuredClone(shared);
    await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: shared.eventId }).where(eq(campaignXiboEvents.id, row!.id));
    b.mock.state.events.delete(row!.xiboEventId);
    typeOf(shared.eventId, undefined);
    const from = mark();
    await sync(ca.id, [s1.id]);
    expect(b.mock.state.events.get(shared.eventId)).toEqual(before);
    expect(scheduleWritesOn(from, shared.eventId)).toEqual([]);
    expect(warned(`événement Xibo n° ${shared.eventId} enregistré en base`, "pas à nous", "groupes d'écrans")).toBe(true);
    const rows = await rowsOf(ca.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.xiboEventId).not.toBe(shared.eventId);
    expect(b.mock.state.events.get(rows[0]!.xiboEventId)!.displayGroupIds).toEqual([g(s1)]);
  });

  it("le client B ne peut ni synchroniser, ni mettre en pause, ni supprimer la campagne de A (garde)", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    await expect(updateCampaign(b.ctx.b, ca.id, form([], [s2.id]), { data, now: NOW })).rejects.toThrow();
    await expect(pauseCampaign(b.ctx.b, ca.id, { data })).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.b, ca.id, { data })).rejects.toThrow();
    expect((await campaignRow(ca.id))!.status).toBe("active");
  });
});
