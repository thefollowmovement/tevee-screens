// QA T31c — cas limites de la règle « type d'événement absent ou illisible » :
// le type ne décide plus ; un événement est à nous seulement si sa campagne
// Xibo est une campagne Xibo de cette campagne ET tous ses groupes d'écrans
// sont des groupes du client (même règle pour les événements enregistrés et
// pour le ménage). Priorité : isolation A/B avec cette nouvelle tolérance.
// Contre le Xibo simulé, deux clients : A (écrans 1 et 3), B (écran 2).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { setClientActive } from "@/server/admin/management";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaignScreens, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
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
const xiboCampaignOf = async (id: string) => (await campaignRow(id))!.xiboCampaignId!;

const mark = () => b.mock.requests().length;
const since = (from: number) => b.mock.requests().slice(from);
/** Écritures (hors GET) sur /schedule/{id}. */
const scheduleWritesOn = (from: number, eventId: number) =>
  since(from)
    .filter((r) => r.method !== "GET" && r.path === `/api/schedule/${eventId}`)
    .map((r) => `${r.method} ${r.path}`);
const createdEvents = (from: number) => since(from).filter((r) => r.method === "POST" && r.path === "/api/schedule");
/** Groupes d'écrans prévenus (collectNow) depuis `from`. */
const collectedGroups = (from: number) =>
  since(from).flatMap((r) => {
    const m = r.method === "POST" ? /^\/api\/displaygroup\/(\d+)\/action\/collectNow$/.exec(r.path) : null;
    return m ? [Number(m[1])] : [];
  });
const warned = (...parts: string[]) => b.logs.some((l) => l.level === "warn" && parts.every((p) => l.message.includes(p)));

const xiboCampaignsOf = (campaignId: string) =>
  [...b.mock.state.campaigns.values()].filter((c) => !c.isLayoutSpecific && (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)));
/** Événements « campagne » (état réel du Xibo simulé) sur ce groupe qui visent une campagne Xibo de cette campagne Tevee. */
const campaignEventsOn = (campaignId: string, groupId: number) => {
  const ids = new Set(xiboCampaignsOf(campaignId).map((x) => x.campaignId));
  return [...b.mock.state.events.values()].filter(
    (e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign && e.campaignId !== null && ids.has(e.campaignId) && e.displayGroupIds.includes(groupId),
  );
};
/** Tous les événements « campagne » qui visent ce groupe d'écrans (quelle que soit la campagne). */
const anyCampaignEventsOn = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign && e.displayGroupIds.includes(groupId));
const snapshotEvents = () => [...b.mock.state.events.values()].map((e) => structuredClone(e));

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

/** Remplace la lecture du planning par le worker (réponse de Xibo modifiée). Un seul appel par test. */
function rewriteSchedule(change: (events: XiboScheduleEvent[]) => unknown[]) {
  const listEvents = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(
    async (f: Parameters<XiboClient["listScheduleEvents"]>[0]) => change(await listEvents(f)) as XiboScheduleEvent[],
  );
}

/** Copie d'une ligne de GET /schedule avec ce type (`undefined` : champ retiré). */
function withType(e: XiboScheduleEvent, value: unknown): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...e };
  if (value === undefined) delete copy.eventTypeId;
  else copy.eventTypeId = value;
  return copy;
}

/** Type remplacé pour les événements choisis (`pick`) dans toutes les réponses de GET /schedule. */
function typeWhere(pick: (eventId: number) => boolean, value: unknown) {
  rewriteSchedule((events) => events.map((e) => (pick(Number(e.eventId)) ? withType(e, value) : e)));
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

async function resync(campaignId: string, screenIds: string[], ctx = b.ctx.a, patch: Partial<CampaignFormInput> = {}) {
  const j = await runService(
    updateCampaign(ctx, campaignId, form(patch.mediaIds ? [...patch.mediaIds] : await data.campaigns.listMedia(ctx, campaignId), screenIds, patch), { data, now: NOW }),
  );
  expect(j.status, j.error ?? "").toBe("succeeded");
  return j;
}

/** Pointe la ligne `rowId` de la base vers un autre numéro d'événement. */
const repoint = (rowId: string, xiboEventId: number) =>
  b.handle.db.update(campaignXiboEvents).set({ xiboEventId }).where(eq(campaignXiboEvents.id, rowId));

/** Échange les numéros de deux lignes (unicité en base : numéro temporaire). */
async function swapNumbers(r1: { id: string; xiboEventId: number }, r2: { id: string; xiboEventId: number }) {
  await repoint(r1.id, -1);
  await repoint(r2.id, r1.xiboEventId);
  await repoint(r1.id, r2.xiboEventId);
}

/** Toutes les lignes de GET /schedule sans type (et Xibo qui ignore ses filtres si demandé). */
function stripAllTypes(value: unknown = undefined) {
  rewriteSchedule((events) => events.map((e) => withType(e, value)));
}

// =====================================================================================

describe("QA T31c — formes du type : « 0 », négatif, « 5.0 », tableau, booléen, décimal, texte vide", () => {
  it.each<[string, unknown]>([
    ["« 0 » (texte)", "0"],
    ["0 (nombre)", 0],
    ["négatif", -5],
    ["« 5.0 »", "5.0"],
    ["« 5 » avec espace", " 5"],
    ["tableau [5]", [5]],
    ["booléen true", true],
    ["décimal 5.5", 5.5],
    ["texte vide", ""],
  ])(
    "type %s : enregistré → réécrit (même numéro) ; non enregistré sur l'écran de A → retiré ; non enregistré sur l'écran de B → jamais touché",
    async (_t, value) => {
      const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
      const [row] = await rowsOf(ca.id);
      const id = row!.xiboEventId;
      const xc = await xiboCampaignOf(ca.id);
      const extraA = addMockEvent({ campaignId: xc, displayGroupIds: [g(s1)] });
      const onB = addMockEvent({ campaignId: xc, displayGroupIds: [g(s2)] });
      const onBBefore = structuredClone(onB);
      const odd = new Set([id, extraA.eventId, onB.eventId]);
      typeWhere((e) => odd.has(e), value);
      const from = mark();
      await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
      // Enregistré : le même événement est réécrit, aucun neuf.
      expect(scheduleWritesOn(from, id)).toEqual([`PUT /api/schedule/${id}`]);
      expect(createdEvents(from)).toEqual([]);
      expect(b.mock.state.events.get(id)!.eventTypeId).toBe(XIBO_EVENT_TYPE.campaign);
      expect(b.mock.state.events.get(id)!.fromDt).toBe("2026-12-01 18:00:00");
      expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([id]);
      // Non enregistré, écran de A : retiré.
      expect(scheduleWritesOn(from, extraA.eventId)).toEqual([`DELETE /api/schedule/${extraA.eventId}`]);
      expect(campaignEventsOn(ca.id, g(s1)).map((e) => e.eventId)).toEqual([id]);
      // Non enregistré, écran de B (même s'il diffuse notre campagne Xibo) : jamais touché, B jamais prévenu.
      expect(b.mock.state.events.get(onB.eventId)).toEqual(onBBefore);
      expect(scheduleWritesOn(from, onB.eventId)).toEqual([]);
      expect(collectedGroups(from)).not.toContain(g(s2));
      // Journal : le type est nommé.
      expect(warned(`événement Xibo n° ${id} enregistré en base`, "eventTypeId", "reconnu à nous")).toBe(true);
      expect(warned(`événement Xibo n° ${extraA.eventId}`, "eventTypeId", "retiré")).toBe(true);
      expect(warned(`événement Xibo n° ${onB.eventId}`, "eventTypeId", "jamais touché")).toBe(true);
    },
  );

  it.each<[string, unknown]>([
    ["« 5 » (texte)", "5"],
    ["« 05 » (texte, zéro devant)", "05"],
  ])("type %s : lu comme « campagne », réécrit sans ligne « type » au journal", async (_t, value) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    typeWhere((e) => e === row!.xiboEventId, value);
    const from = mark();
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([`PUT /api/schedule/${row!.xiboEventId}`]);
    expect(createdEvents(from)).toEqual([]);
    expect(warned("eventTypeId")).toBe(false);
  });

  it("type lisible d'un autre genre (2 en nombre décimal 2.0, « 1 ») sur notre campagne et notre écran, enregistré : jamais touché, oublié", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const rows = await rowsOf(ca.id);
    const r1 = rows.find((r) => r.displayGroupId === g(s1))!;
    const r3 = rows.find((r) => r.displayGroupId === g(s3))!;
    const before = snapshotEvents().filter((e) => e.eventId === r1.xiboEventId || e.eventId === r3.xiboEventId);
    rewriteSchedule((events) =>
      events.map((e) =>
        Number(e.eventId) === r1.xiboEventId ? withType(e, 2.0) : Number(e.eventId) === r3.xiboEventId ? withType(e, "1") : e,
      ),
    );
    const from = mark();
    await resync(ca.id, [s1.id, s3.id]);
    expect(scheduleWritesOn(from, r1.xiboEventId)).toEqual([]);
    expect(scheduleWritesOn(from, r3.xiboEventId)).toEqual([]);
    for (const e of before) expect(b.mock.state.events.get(e.eventId)).toEqual(e);
    expect(warned(`événement Xibo n° ${r1.xiboEventId} enregistré en base`, "pas à nous", "type 2")).toBe(true);
    expect(warned(`événement Xibo n° ${r3.xiboEventId} enregistré en base`, "pas à nous", "type 1")).toBe(true);
    // Deux passages neufs enregistrés (un par écran), jamais les anciens.
    const now = await rowsOf(ca.id);
    expect(now).toHaveLength(2);
    expect(now.map((r) => r.xiboEventId)).not.toContain(r1.xiboEventId);
    expect(now.map((r) => r.xiboEventId)).not.toContain(r3.xiboEventId);
  });
});

// =====================================================================================

describe("QA T31c — isolation A/B avec la tolérance sur le type", () => {
  it("ligne de A → événement de type illisible, campagne Xibo de A, écran de B seul : ni synchro, ni pause, ni suppression de A n'y touchent", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const [rb] = await rowsOf(cb.id);
    const bEventBefore = structuredClone(b.mock.state.events.get(rb!.xiboEventId)!);
    const onB = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s2)] });
    const onBBefore = structuredClone(onB);
    typeWhere(() => true, null);
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();

    const [ra] = await rowsOf(ca.id);
    b.mock.state.events.delete(ra!.xiboEventId);
    await repoint(ra!.id, onB.eventId);
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    expect(b.mock.state.events.get(onB.eventId)).toEqual(onBBefore);
    expect(warned(`événement Xibo n° ${onB.eventId} enregistré en base`, "pas à nous", "groupes d'écrans")).toBe(true);
    // A : un seul passage, neuf, sur son écran.
    const onS1 = campaignEventsOn(ca.id, g(s1));
    expect(onS1).toHaveLength(1);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([onS1[0]!.eventId]);

    // Pause : la ligne de A pointe de nouveau sur l'événement de l'écran de B.
    await b.handle.db.insert(campaignXiboEvents).values({ campaignId: ca.id, xiboEventId: onB.eventId, displayGroupId: g(s2) });
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(b.mock.state.events.get(onB.eventId)).toEqual(onBBefore);
    expect(campaignEventsOn(ca.id, g(s1))).toEqual([]);

    // Suppression : même chose ; on vérifie AVANT le retrait de la campagne Xibo (qui emporte ses événements).
    await b.handle.db.insert(campaignXiboEvents).values({ campaignId: ca.id, xiboEventId: onB.eventId, displayGroupId: g(s1) });
    expect((await runService(deleteCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(scheduleWritesOn(from, onB.eventId)).toEqual([]);
    expect(collectedGroups(from)).not.toContain(g(s2));
    // Le passage de B, lui, n'a jamais bougé.
    expect(b.mock.state.events.get(rb!.xiboEventId)).toEqual(bEventBefore);
    expect(scheduleWritesOn(from, rb!.xiboEventId)).toEqual([]);
  });

  it("contenu de B diffusé sur l'écran de A, type illisible : ni la synchro de A (pas sa campagne Xibo) ni celle de B (pas son écran) n'y touchent", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const intruder = addMockEvent({ campaignId: await xiboCampaignOf(cb.id), displayGroupIds: [g(s1)] });
    const before = structuredClone(intruder);
    typeWhere((e) => e === intruder.eventId, "campaign");
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();
    await resync(ca.id, [s1.id]);
    await resync(cb.id, [s2.id], b.ctx.b);
    expect((await runService(pauseCampaign(b.ctx.b, cb.id, { data }))).status).toBe("succeeded");
    expect(b.mock.state.events.get(intruder.eventId)).toEqual(before);
    expect(scheduleWritesOn(from, intruder.eventId)).toEqual([]);
    expect(warned(`événement Xibo n° ${intruder.eventId}`, "eventTypeId", "jamais touché")).toBe(true);
    expect(warned(`événement Xibo n° ${intruder.eventId}`, "retiré")).toBe(false);
  });

  it("numéros croisés A↔B, tous les types retirés, filtres ignorés : synchro de A puis de B → un passage chacun, jamais l'événement de l'autre", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const [ea] = await rowsOf(ca.id);
    const [eb] = await rowsOf(cb.id);
    await swapNumbers(ea!, eb!);
    const bEvent = structuredClone(b.mock.state.events.get(eb!.xiboEventId)!);
    stripAllTypes();
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    expect(b.mock.state.events.get(eb!.xiboEventId)).toEqual(bEvent);
    expect(scheduleWritesOn(from, eb!.xiboEventId)).toEqual([]);
    expect(collectedGroups(from)).not.toContain(g(s2));
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    expect(campaignEventsOn(ca.id, g(s2))).toEqual([]);

    const fromB = mark();
    await resync(cb.id, [s2.id], b.ctx.b, { startTime: "20:00", endTime: "22:00" });
    expect(collectedGroups(fromB)).not.toContain(g(s1));
    expect(anyCampaignEventsOn(g(s1))).toHaveLength(1);
    expect(anyCampaignEventsOn(g(s2))).toHaveLength(1);
    expect(campaignEventsOn(cb.id, g(s2))[0]!.fromDt).toBe("2026-12-01 20:00:00");
    // Aucune écriture de B sur le passage (neuf) de A.
    const aNow = campaignEventsOn(ca.id, g(s1))[0]!;
    expect(scheduleWritesOn(fromB, aNow.eventId)).toEqual([]);
    expect(aNow.fromDt).toBe("2026-12-01 18:00:00");
  });

  it("numéros croisés entre DEUX campagnes de A sur le même écran, types retirés : chacune garde un seul passage, vers sa propre campagne Xibo", async () => {
    const m = await makeMedia("Café", b.ids.A);
    const c1 = await createAndSync([m.id], [s1.id]);
    const c2 = await createAndSync([m.id], [s1.id]);
    const [r1] = await rowsOf(c1.id);
    const [r2] = await rowsOf(c2.id);
    await swapNumbers(r1!, r2!);
    stripAllTypes();
    b.mock.state.scheduleFiltersIgnored = true;
    await resync(c1.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    await resync(c2.id, [s1.id], b.ctx.a, { startTime: "20:00", endTime: "22:00" });
    await resync(c1.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    const x1 = await xiboCampaignOf(c1.id);
    const x2 = await xiboCampaignOf(c2.id);
    const on1 = anyCampaignEventsOn(g(s1));
    expect(on1.filter((e) => e.campaignId === x1)).toHaveLength(1);
    expect(on1.filter((e) => e.campaignId === x2)).toHaveLength(1);
    expect(on1).toHaveLength(2);
    expect((await rowsOf(c1.id)).map((r) => r.xiboEventId)).toEqual(on1.filter((e) => e.campaignId === x1).map((e) => e.eventId));
    expect((await rowsOf(c2.id)).map((r) => r.xiboEventId)).toEqual(on1.filter((e) => e.campaignId === x2).map((e) => e.eventId));
    expect(on1.find((e) => e.campaignId === x1)!.fromDt).toBe("2026-12-01 18:00:00");
    expect(on1.find((e) => e.campaignId === x2)!.fromDt).toBe("2026-12-01 20:00:00");
  });

  it("même numéro renvoyé deux fois (une ligne chez A, une ligne qui vise l'écran de B), type illisible, ENREGISTRÉ : jugé pas à nous, jamais réécrit", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    rewriteSchedule((events) =>
      events.flatMap((e): unknown[] =>
        Number(e.eventId) === row!.xiboEventId
          ? [withType(e, null), { ...withType(e, null), displayGroups: [{ displayGroupId: g(s2), displayGroup: "Comptoir B" }] }]
          : [e],
      ),
    );
    const from = mark();
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    expect(since(from).filter((r) => r.method === "PUT" && r.path === `/api/schedule/${row!.xiboEventId}`)).toEqual([]);
    expect(warned(`événement Xibo n° ${row!.xiboEventId} enregistré en base`, "pas à nous", "groupes d'écrans")).toBe(true);
    expect(collectedGroups(from)).not.toContain(g(s2));
  });

  // DÉFAUT (non bloquant) — critère 4 « la même règle dans foreignEventReason et
  // removeUnrecordedEvents » : pour un événement ENREGISTRÉ, toutes les lignes de
  // GET /schedule qui portent son numéro doivent être à nous (T31b) ; le ménage,
  // lui, juge chaque ligne SÉPARÉMENT. Si Xibo renvoie le même événement en deux
  // lignes (une par groupe d'écrans, ou doublon de cache, T23), dont l'une vise
  // l'écran de B, la ligne « écran de A » suffit au ménage pour le supprimer :
  // un événement au type illisible qui vise l'écran de B est touché, contrairement
  // à la décision T31c (« on ne touche jamais l'écran d'un autre »). Contenu
  // concerné : toujours NOTRE campagne Xibo (rien de B n'est supprimé).
  // Piste : dans le ménage, regrouper les lignes par numéro et n'agir que si
  // toutes sont à nous (comme `ownRecordedEvents`).
  it.fails("ménage : même numéro renvoyé en deux lignes (écran de A, écran de B), type illisible, NON enregistré : jamais touché", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1), g(s2)] });
    const before = structuredClone(extra);
    rewriteSchedule((events) =>
      events.flatMap((e): unknown[] =>
        Number(e.eventId) === extra.eventId
          ? [
              { ...withType(e, null), displayGroups: [{ displayGroupId: g(s1), displayGroup: "Vitrine" }] },
              { ...withType(e, null), displayGroups: [{ displayGroupId: g(s2), displayGroup: "Comptoir B" }] },
            ]
          : [e],
      ),
    );
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
  });
});

// =====================================================================================

describe("QA T31c — type illisible ET groupes d'écrans vides ou mal formés", () => {
  it.each<[string, unknown]>([
    ["liste vide", []],
    ["null", null],
    ["texte au lieu d'une liste", "12"],
    ["objet au lieu d'une liste", { displayGroupId: 1 }],
    ["entrée null", [null]],
    ["numéro 0", [{ displayGroupId: 0 }]],
    ["un groupe lisible + une entrée illisible", "MIXED"],
  ])("displayGroups %s : enregistré → oublié sans y toucher ; non enregistré → jamais retiré par le ménage", async (_t, groups) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1)] });
    const before = snapshotEvents().filter((e) => e.eventId === row!.xiboEventId || e.eventId === extra.eventId);
    const odd = new Set([row!.xiboEventId, extra.eventId]);
    rewriteSchedule((events) =>
      events.map((e) => {
        if (!odd.has(Number(e.eventId))) return e;
        const shown = groups === "MIXED" ? [...(e.displayGroups ?? []), { displayGroupId: "abc" }] : groups;
        return { ...withType(e, undefined), displayGroups: shown };
      }),
    );
    const from = mark();
    await resync(ca.id, [s1.id]);
    for (const e of before) {
      expect(b.mock.state.events.get(e.eventId)).toEqual(e);
      expect(scheduleWritesOn(from, e.eventId)).toEqual([]);
    }
    expect(warned(`événement Xibo n° ${row!.xiboEventId} enregistré en base`, "pas à nous", "groupes d'écrans")).toBe(true);
    expect(warned(`événement Xibo n° ${extra.eventId}`, "eventTypeId", "jamais touché")).toBe(true);
    // La campagne garde une ligne (un passage neuf, sur l'écran de A seulement).
    const rows = await rowsOf(ca.id);
    expect(rows).toHaveLength(1);
    expect(b.mock.state.events.get(rows[0]!.xiboEventId)!.displayGroupIds).toEqual([g(s1)]);
  });
});

// =====================================================================================

describe("QA T31c — plusieurs écrans, dont un passé chez B", () => {
  it("campagne A sur écrans 1 et 3, types retirés ; l'écran 3 passe chez B avant la synchro de A : la campagne de A ne touche plus jamais l'écran 3", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const xc = await xiboCampaignOf(ca.id);
    // Écran 3 retiré de la campagne (base) puis attribué à B, sans que la synchro de A soit passée.
    await b.handle.db.delete(campaignScreens).where(eq(campaignScreens.screenId, b.ids.screen3));
    const s3b = await prepare(b.ids.screen3, b.ids.B, "Réserve B");
    // B diffuse sa propre campagne sur l'écran 3.
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id, b.ids.screen3], b.ctx.b);
    // Un passage de NOTRE campagne Xibo qui vise l'écran 1 (A) et l'écran 3 (désormais B), non enregistré.
    addMockEvent({ campaignId: xc, displayGroupIds: [g(s1), g(s3b)] });
    stripAllTypes();
    b.mock.state.scheduleFiltersIgnored = true;
    // Ce qui vise encore l'écran 3 (B, et ce que l'attribution a laissé de A).
    const onS3 = snapshotEvents().filter((e) => e.displayGroupIds.includes(g(s3b)) && e.eventTypeId === XIBO_EVENT_TYPE.campaign);
    expect(onS3.length).toBeGreaterThan(0);
    const from = mark();
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    for (const e of onS3) {
      expect(b.mock.state.events.get(e.eventId)).toEqual(e);
      expect(scheduleWritesOn(from, e.eventId)).toEqual([]);
    }
    expect(collectedGroups(from)).not.toContain(g(s3b));
    // Un seul passage de A sur l'écran 1 seul (le passage partagé avec l'écran 3 n'est pas touché : règle T31c).
    expect(campaignEventsOn(ca.id, g(s1)).filter((e) => e.displayGroupIds.length === 1)).toHaveLength(1);
    expect((await rowsOf(ca.id)).every((r) => r.displayGroupId === g(s1))).toBe(true);
    // Pause puis suppression de A : toujours rien sur l'écran 3 ; B garde son passage.
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect((await runService(deleteCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    for (const e of onS3) expect(scheduleWritesOn(from, e.eventId)).toEqual([]);
    expect(campaignEventsOn(cb.id, g(s3b))).toHaveLength(1);
    expect(campaignEventsOn(cb.id, g(s2))).toHaveLength(1);
  });
});

// =====================================================================================

describe("QA T31c — pause, reprise, changement de designs (types retirés partout)", () => {
  it("pause → reprise → pause : aucun passage en pause, exactement un par écran après la reprise", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    stripAllTypes();
    b.mock.state.scheduleFiltersIgnored = true;
    const bBefore = snapshotEvents().filter((e) => e.displayGroupIds.includes(g(s2)));
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(anyCampaignEventsOn(g(s1))).toEqual([]);
    expect(anyCampaignEventsOn(g(s3))).toEqual([]);
    expect(await rowsOf(ca.id)).toEqual([]);
    const resumed = await runService(resumeCampaign(b.ctx.a, ca.id, { data, now: NOW }));
    expect(resumed.status, resumed.error ?? "").toBe("succeeded");
    expect(anyCampaignEventsOn(g(s1))).toHaveLength(1);
    expect(anyCampaignEventsOn(g(s3))).toHaveLength(1);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId).sort()).toEqual(
      [...anyCampaignEventsOn(g(s1)), ...anyCampaignEventsOn(g(s3))].map((e) => e.eventId).sort(),
    );
    // Resynchro (réécriture des enregistrés au type illisible) : pas de doublon.
    await resync(ca.id, [s1.id, s3.id], b.ctx.a, { startTime: "18:00" });
    expect(anyCampaignEventsOn(g(s1))).toHaveLength(1);
    expect(anyCampaignEventsOn(g(s3))).toHaveLength(1);
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(anyCampaignEventsOn(g(s1))).toEqual([]);
    expect(anyCampaignEventsOn(g(s3))).toEqual([]);
    expect(snapshotEvents().filter((e) => e.displayGroupIds.includes(g(s2)))).toEqual(bBefore);
  });

  it("changement de designs (nouvelle campagne Xibo) : même passage réécrit vers la nouvelle, passage non enregistré de l'ancienne retiré, ancienne campagne Xibo retirée", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const oldXc = await xiboCampaignOf(ca.id);
    const rows = await rowsOf(ca.id);
    const stray = addMockEvent({ campaignId: oldXc, displayGroupIds: [g(s3)] });
    const strayOnB = addMockEvent({ campaignId: oldXc, displayGroupIds: [g(s2)] });
    stripAllTypes();
    const m2 = await makeMedia("Thé", b.ids.A);
    const from = mark();
    await resync(ca.id, [s1.id, s3.id], b.ctx.a, { mediaIds: [m2.id] });
    const newXc = await xiboCampaignOf(ca.id);
    expect(newXc).not.toBe(oldXc);
    for (const r of rows) {
      expect(scheduleWritesOn(from, r.xiboEventId)).toEqual([`PUT /api/schedule/${r.xiboEventId}`]);
      expect(b.mock.state.events.get(r.xiboEventId)!.campaignId).toBe(newXc);
    }
    expect(createdEvents(from)).toEqual([]);
    expect(scheduleWritesOn(from, stray.eventId)).toEqual([`DELETE /api/schedule/${stray.eventId}`]);
    // L'événement sur l'écran de B n'est pas retiré par le ménage (règle T31c) ; il part avec
    // l'ancienne campagne Xibo de A, retirée au nettoyage (comportement d'avant T31c).
    expect(scheduleWritesOn(from, strayOnB.eventId)).toEqual([]);
    expect(b.mock.state.campaigns.has(oldXc)).toBe(false);
    expect(anyCampaignEventsOn(g(s1)).map((e) => e.eventId)).toEqual([rows.find((r) => r.displayGroupId === g(s1))!.xiboEventId]);
    expect(anyCampaignEventsOn(g(s3)).map((e) => e.eventId)).toEqual([rows.find((r) => r.displayGroupId === g(s3))!.xiboEventId]);
    expect(collectedGroups(from)).not.toContain(g(s2));
  });
});

// =====================================================================================

describe("QA T31c — client désactivé (T32), types retirés partout", () => {
  it("désactivation de A : ses passages (enregistrés ou non) retirés, rien de B touché, l'événement de type illisible sur l'écran de B reste ; réactivation : un passage par écran", async () => {
    b.shift(NOW.getTime() - Date.now());
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const xc = await xiboCampaignOf(ca.id);
    const stray = addMockEvent({ campaignId: xc, displayGroupIds: [g(s1), g(s3)] });
    const onB = addMockEvent({ campaignId: xc, displayGroupIds: [g(s2)] });
    const onBBefore = structuredClone(onB);
    const bRows = await rowsOf(cb.id);
    const bEvent = structuredClone(b.mock.state.events.get(bRows[0]!.xiboEventId)!);
    stripAllTypes();
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(anyCampaignEventsOn(g(s1))).toEqual([]);
    expect(anyCampaignEventsOn(g(s3))).toEqual([]);
    expect(b.mock.state.events.has(stray.eventId)).toBe(false);
    expect(await rowsOf(ca.id)).toEqual([]);
    expect(b.mock.state.events.get(onB.eventId)).toEqual(onBBefore);
    expect(b.mock.state.events.get(bRows[0]!.xiboEventId)).toEqual(bEvent);
    expect(scheduleWritesOn(from, onB.eventId)).toEqual([]);
    expect(collectedGroups(from)).not.toContain(g(s2));
    const failed = (await b.handle.db.select().from(jobs)).filter((j) => j.status === "failed");
    expect(failed.map((j) => `${j.type}: ${j.error}`)).toEqual([]);

    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW });
    await runAll();
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    expect(campaignEventsOn(ca.id, g(s3))).toHaveLength(1);
    expect((await rowsOf(ca.id))).toHaveLength(2);
    expect(b.mock.state.events.get(bRows[0]!.xiboEventId)).toEqual(bEvent);
  });
});

// =====================================================================================

describe("QA T31c — pannes et réponses perdues (types retirés)", () => {
  it("PUT de réécriture appliqué par Xibo mais réponse perdue : au réessai, le même événement est réécrit, aucun doublon", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    stripAllTypes();
    b.mock.control({ type: "http", path: `/api/schedule/${row!.xiboEventId}`, method: "PUT", network: true, afterHandler: true, times: 1 });
    const from = mark();
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    expect(scheduleWritesOn(from, row!.xiboEventId).filter((w) => w.startsWith("PUT")).length).toBeGreaterThanOrEqual(2);
    expect(createdEvents(from)).toEqual([]);
    expect(anyCampaignEventsOn(g(s1)).map((e) => e.eventId)).toEqual([row!.xiboEventId]);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([row!.xiboEventId]);
  });

  it("POST /schedule appliqué mais réponse perdue, type illisible au réessai : pas repris (T27), un neuf créé et le perdu retiré → un seul passage", async () => {
    const mA = await makeMedia("Café", b.ids.A);
    stripAllTypes("campaign");
    b.mock.state.scheduleFiltersIgnored = true;
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", network: true, afterHandler: true, times: 1 });
    const ca = await createAndSync([mA.id], [s1.id]);
    const onS1 = anyCampaignEventsOn(g(s1));
    expect(onS1).toHaveLength(1);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([onS1[0]!.eventId]);
    expect(anyCampaignEventsOn(g(s2))).toEqual([]);
  });

  it("pause : GET /schedule en panne → rien supprimé ni oublié ; au réessai tout est retiré", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const rows = await rowsOf(ca.id);
    stripAllTypes();
    b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 500, times: 1 });
    const { job: j } = await pauseCampaign(b.ctx.a, ca.id, { data });
    const from = mark();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("pending");
    expect(since(from).filter((r) => r.method === "DELETE" && r.path.startsWith("/api/schedule/"))).toEqual([]);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId).sort()).toEqual(rows.map((r) => r.xiboEventId).sort());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(anyCampaignEventsOn(g(s1))).toEqual([]);
    expect(anyCampaignEventsOn(g(s3))).toEqual([]);
  });

  it("ménage : DELETE d'un passage non enregistré au type illisible appliqué mais réponse perdue → réessai sans erreur, un seul passage", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1)] });
    stripAllTypes();
    b.mock.control({ type: "http", path: `/api/schedule/${extra.eventId}`, method: "DELETE", status: 500, afterHandler: true, times: 1 });
    await resync(ca.id, [s1.id]);
    expect(b.mock.state.events.has(extra.eventId)).toBe(false);
    expect(anyCampaignEventsOn(g(s1)).map((e) => e.eventId)).toEqual([row!.xiboEventId]);
  });
});
