// QA T31c (tour 2) — le ménage des passages non enregistrés regroupe les lignes
// de GET /schedule par numéro d'événement. Cas limites du regroupement :
// même numéro en 3 lignes, lignes dupliquées, lignes de deux de nos campagnes
// Xibo, numéro à nous + numéro étranger dans la même lecture, panne d'une 2e
// lecture, type « campagne » lisible inchangé, valeur de type énorme.
// Contre le Xibo simulé, deux clients : A (écrans 1 et 3), B (écran 2).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, pauseCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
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
type Row = Record<string, unknown>;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const rowsOf = (campaignId: string) =>
  b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
const xiboCampaignOf = async (id: string) =>
  (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!.xiboCampaignId!;

const mark = () => b.mock.requests().length;
const since = (from: number) => b.mock.requests().slice(from);
/** Écritures (hors GET) sur /schedule/{id}. */
const scheduleWritesOn = (from: number, eventId: number) =>
  since(from)
    .filter((r) => r.method !== "GET" && r.path === `/api/schedule/${eventId}`)
    .map((r) => `${r.method} ${r.path}`);
const collectedGroups = (from: number) =>
  since(from).flatMap((r) => {
    const m = r.method === "POST" ? /^\/api\/displaygroup\/(\d+)\/action\/collectNow$/.exec(r.path) : null;
    return m ? [Number(m[1])] : [];
  });
/** Lignes du journal du worker (avertissements) qui parlent de ce numéro d'événement et du type. */
const typeWarnings = (eventId: number) =>
  b.logs.filter((l) => l.level === "warn" && l.message.includes(`événement Xibo n° ${eventId} `) && l.message.includes("eventTypeId"));

const xiboCampaignsOf = (campaignId: string) =>
  [...b.mock.state.campaigns.values()].filter((c) => !c.isLayoutSpecific && (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)));
/** Événements « campagne » sur ce groupe qui visent une campagne Xibo de cette campagne Tevee. */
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

/** Copie d'une ligne avec ce type (`undefined` : champ retiré). */
function withType(e: Row, value: unknown): Row {
  const copy: Row = { ...e };
  if (value === undefined) delete copy.eventTypeId;
  else copy.eventTypeId = value;
  return copy;
}

const group = (s: Screen) => ({ displayGroupId: s.xiboDisplayGroupId!, displayGroup: s.name ?? "écran" });

/**
 * Réponse de GET /schedule modifiée : chaque ligne passe par `change` (qui peut
 * renvoyer 0, 1 ou plusieurs lignes). `failCampaignRead` : numéro (1, 2…) de la
 * lecture filtrée par campagne qui échoue (une seule fois).
 */
function rewriteSchedule(change: (e: Row) => Row[], opts: { failCampaignRead?: number } = {}) {
  const listEvents = b.xibo.listScheduleEvents.bind(b.xibo);
  let campaignReads = 0;
  let failed = false;
  const reads: Parameters<XiboClient["listScheduleEvents"]>[0][] = [];
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Parameters<XiboClient["listScheduleEvents"]>[0]) => {
    reads.push(f);
    if (f && "campaignId" in f && f.campaignId !== undefined) {
      campaignReads++;
      if (!failed && opts.failCampaignRead === campaignReads) {
        failed = true;
        throw new Error("Xibo simulé : lecture du planning en panne (QA)");
      }
    }
    return (await listEvents(f)).flatMap((e) => change(e as unknown as Row)) as unknown as XiboScheduleEvent[];
  });
  return { reads };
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

async function resync(campaignId: string, screenIds: string[], patch: Partial<CampaignFormInput> = {}) {
  const j = await runService(
    updateCampaign(b.ctx.a, campaignId, form(patch.mediaIds ? [...patch.mediaIds] : await data.campaigns.listMedia(b.ctx.a, campaignId), screenIds, patch), {
      data,
      now: NOW,
    }),
  );
  expect(j.status, j.error ?? "").toBe("succeeded");
  return j;
}

/** Lignes de cet événement remplacées par `rows(e)` ; les autres inchangées. */
const onlyEvent = (eventId: number, rows: (e: Row) => Row[]) => (e: Row) => (Number(e.eventId) === eventId ? rows(e) : [e]);

// =====================================================================================

describe("QA T31c tour 2 — même numéro en plusieurs lignes", () => {
  it("3 lignes au même numéro (écran 1 de A, écran 3 de A, écran 2 de B), type null, non enregistré : jamais touché, une seule ligne au journal", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1), g(s3), g(s2)] });
    const before = structuredClone(extra);
    rewriteSchedule(
      onlyEvent(extra.eventId, (e) => [
        { ...withType(e, null), displayGroups: [group(s1)] },
        { ...withType(e, null), displayGroups: [group(s3)] },
        { ...withType(e, null), displayGroups: [group(s2)] },
      ]),
    );
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    const lines = typeWarnings(extra.eventId);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain("jamais touché");
    expect(collectedGroups(from)).not.toContain(g(s2));
  });

  it("3 lignes au même numéro (écran 1, écran 3, de nouveau écran 1), type null, toutes à A : un seul DELETE, une ligne au journal, écrans 1 et 3 prévenus", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1), g(s3)] });
    rewriteSchedule(
      onlyEvent(extra.eventId, (e) => [
        { ...withType(e, null), displayGroups: [group(s1)] },
        { ...withType(e, null), displayGroups: [group(s3)] },
        { ...withType(e, null), displayGroups: [group(s1)] },
      ]),
    );
    const from = mark();
    await resync(ca.id, [s1.id, s3.id], { startTime: "18:00" });
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([`DELETE /api/schedule/${extra.eventId}`]);
    expect(b.mock.state.events.has(extra.eventId)).toBe(false);
    const lines = typeWarnings(extra.eventId);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain("retiré");
    expect(collectedGroups(from)).toEqual(expect.arrayContaining([g(s1), g(s3)]));
    expect(collectedGroups(from)).not.toContain(g(s2));
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    expect(campaignEventsOn(ca.id, g(s3))).toHaveLength(1);
  });

  it("deux lignes identiques (doublon de cache), type absent, écran de A : un seul DELETE, une seule ligne au journal", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1)] });
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, undefined), withType(e, undefined)]));
    const del = vi.spyOn(b.xibo, "deleteScheduleEvent");
    await resync(ca.id, [s1.id]);
    expect(del.mock.calls.filter(([id]) => id === extra.eventId)).toHaveLength(1);
    expect(b.mock.state.events.has(extra.eventId)).toBe(false);
    expect(typeWarnings(extra.eventId)).toHaveLength(1);
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
  });

  it("deux lignes identiques, type absent, écran de B : jamais touché, une seule ligne au journal", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s2)] });
    const before = structuredClone(extra);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, undefined), withType(e, undefined)]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    expect(typeWarnings(extra.eventId)).toHaveLength(1);
    expect(collectedGroups(from)).not.toContain(g(s2));
  });

  it("un numéro à nous (écran de A) et un numéro étranger (écran de B) dans la même lecture, types illisibles : seul le premier part, chacun sa ligne au journal", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const xc = await xiboCampaignOf(ca.id);
    const mine = addMockEvent({ campaignId: xc, displayGroupIds: [g(s1)] });
    const foreign = addMockEvent({ campaignId: xc, displayGroupIds: [g(s2)] });
    const foreignBefore = structuredClone(foreign);
    rewriteSchedule((e) => ([mine.eventId, foreign.eventId].includes(Number(e.eventId)) ? [withType(e, "abc")] : [e]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, mine.eventId)).toEqual([`DELETE /api/schedule/${mine.eventId}`]);
    expect(scheduleWritesOn(from, foreign.eventId)).toEqual([]);
    expect(b.mock.state.events.get(foreign.eventId)).toEqual(foreignBefore);
    expect(typeWarnings(mine.eventId).map((l) => l.message)).toEqual([expect.stringContaining("retiré")]);
    expect(typeWarnings(foreign.eventId).map((l) => l.message)).toEqual([expect.stringContaining("jamais touché")]);
    expect(collectedGroups(from)).not.toContain(g(s2));
  });

  it("numéro dont une ligne a un type lisible d'un autre genre (commande) et l'autre un type illisible, même écran de A : jamais touché", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1)] });
    const before = structuredClone(extra);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), withType(e, 2)]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
  });
});

// =====================================================================================

describe("QA T31c tour 2 — lignes venant de deux de nos campagnes Xibo (changement de designs)", () => {
  it("filtres ignorés : chaque lecture (ancienne et nouvelle campagne Xibo) renvoie les mêmes lignes → chaque passage non enregistré retiré une seule fois, une ligne au journal chacun, rien de B touché", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const oldXc = await xiboCampaignOf(ca.id);
    const stray1 = addMockEvent({ campaignId: oldXc, displayGroupIds: [g(s1)] });
    const stray3 = addMockEvent({ campaignId: oldXc, displayGroupIds: [g(s3)] });
    const strayOnB = addMockEvent({ campaignId: oldXc, displayGroupIds: [g(s2)] });
    const bRow = (await rowsOf(cb.id))[0]!;
    const bEvent = structuredClone(b.mock.state.events.get(bRow.xiboEventId)!);
    b.mock.state.scheduleFiltersIgnored = true;
    const { reads } = rewriteSchedule((e) => [withType(e, null)]);
    const del = vi.spyOn(b.xibo, "deleteScheduleEvent");
    const from = mark();
    await resync(ca.id, [s1.id, s3.id], { mediaIds: [(await makeMedia("Thé", b.ids.A)).id] });
    expect(await xiboCampaignOf(ca.id)).not.toBe(oldXc);
    // Deux lectures filtrées par campagne (ancienne et nouvelle) : les mêmes lignes lues deux fois.
    expect(reads.filter((f) => f && "campaignId" in f && f.campaignId !== undefined).length).toBeGreaterThanOrEqual(2);
    for (const stray of [stray1, stray3]) {
      expect(del.mock.calls.filter(([id]) => id === stray.eventId)).toHaveLength(1);
      expect(b.mock.state.events.has(stray.eventId)).toBe(false);
      expect(typeWarnings(stray.eventId)).toHaveLength(1);
    }
    expect(del.mock.calls.filter(([id]) => id === strayOnB.eventId)).toEqual([]);
    expect(typeWarnings(strayOnB.eventId)).toHaveLength(1);
    expect(del.mock.calls.filter(([id]) => id === bRow.xiboEventId)).toEqual([]);
    expect(b.mock.state.events.get(bRow.xiboEventId)).toEqual(bEvent);
    expect(collectedGroups(from)).not.toContain(g(s2));
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    expect(campaignEventsOn(ca.id, g(s3))).toHaveLength(1);
    expect(campaignEventsOn(cb.id, g(s2))).toHaveLength(1);
  });

  it("même numéro, une ligne sur l'ancienne campagne Xibo (écran 1), une sur la nouvelle (écran 3), type null : toutes à nous → un seul DELETE", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const oldXc = await xiboCampaignOf(ca.id);
    const stray = addMockEvent({ campaignId: oldXc, displayGroupIds: [g(s1)] });
    let newXc: number | undefined;
    // La nouvelle campagne Xibo n'existe qu'au passage : on la lit dans le Xibo simulé au moment de la lecture.
    rewriteSchedule(
      onlyEvent(stray.eventId, (e) => {
        newXc ??= xiboCampaignsOf(ca.id).map((x) => x.campaignId).find((id) => id !== oldXc);
        return [
          { ...withType(e, null), displayGroups: [group(s1)] },
          ...(newXc === undefined ? [] : [{ ...withType(e, null), campaignId: newXc, displayGroups: [group(s3)] }]),
        ];
      }),
    );
    b.mock.state.scheduleFiltersIgnored = true;
    const del = vi.spyOn(b.xibo, "deleteScheduleEvent");
    await resync(ca.id, [s1.id, s3.id], { mediaIds: [(await makeMedia("Thé", b.ids.A)).id] });
    expect(newXc).toBeDefined();
    expect(del.mock.calls.filter(([id]) => id === stray.eventId)).toHaveLength(1);
    expect(b.mock.state.events.has(stray.eventId)).toBe(false);
    expect(typeWarnings(stray.eventId)).toHaveLength(1);
  });

  it("même numéro, une ligne sur notre campagne Xibo (écran de A), une ligne sur la campagne Xibo de B (même écran de A), type null : jamais touché", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const xb = await xiboCampaignOf(cb.id);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1)] });
    const before = structuredClone(extra);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), { ...withType(e, null), campaignId: xb }]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    expect(typeWarnings(extra.eventId).map((l) => l.message)).toEqual([expect.stringContaining("jamais touché")]);
  });
});

// =====================================================================================

describe("QA T31c tour 2 — panne d'une 2e lecture du planning", () => {
  it("changement de designs, types retirés : 1re lecture du ménage réussie, 2e en panne → aucun DELETE du ménage à ce passage, tâche réessayée ; au réessai : chaque passage non enregistré retiré une fois, un passage par écran, rien de B", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const oldXc = await xiboCampaignOf(ca.id);
    const recorded = await rowsOf(ca.id);
    const stray = addMockEvent({ campaignId: oldXc, displayGroupIds: [g(s3)] });
    const strayOnB = addMockEvent({ campaignId: oldXc, displayGroupIds: [g(s2)] });
    const strayOnBBefore = structuredClone(strayOnB);
    const bRow = (await rowsOf(cb.id))[0]!;
    const bEvent = structuredClone(b.mock.state.events.get(bRow.xiboEventId)!);
    const { reads } = rewriteSchedule((e) => [withType(e, undefined)], { failCampaignRead: 2 });
    const m2 = await makeMedia("Thé", b.ids.A);
    const { job: j } = await updateCampaign(b.ctx.a, ca.id, form([m2.id], [s1.id, s3.id]), { data, now: NOW });
    const from = mark();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    // Premier passage : la 2e lecture filtrée par campagne a échoué.
    const afterFirst = await job(j.id);
    expect(afterFirst.status).toBe("pending");
    expect(reads.filter((f) => f && "campaignId" in f && f.campaignId !== undefined)).toHaveLength(2);
    const deletesFirst = since(from).filter((r) => r.method === "DELETE" && r.path.startsWith("/api/schedule/"));
    expect(deletesFirst).toEqual([]);
    // Les passages enregistrés ont déjà été réécrits vers la nouvelle campagne Xibo (aucun écran vide).
    const newXc = await xiboCampaignOf(ca.id);
    for (const r of recorded) expect(b.mock.state.events.get(r.xiboEventId)!.campaignId).toBe(newXc);
    expect(b.mock.state.events.has(stray.eventId)).toBe(true);
    // Réessai : tout se termine.
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(scheduleWritesOn(from, stray.eventId)).toEqual([`DELETE /api/schedule/${stray.eventId}`]);
    expect(b.mock.state.events.has(stray.eventId)).toBe(false);
    // Passage de l'ancienne campagne Xibo sur l'écran de B : pas touché par le ménage (il part avec l'ancienne campagne Xibo, T30a/T31c).
    expect(scheduleWritesOn(from, strayOnB.eventId)).toEqual([]);
    expect(strayOnBBefore.displayGroupIds).toEqual([g(s2)]);
    expect(b.mock.state.events.get(bRow.xiboEventId)).toEqual(bEvent);
    expect(collectedGroups(from)).not.toContain(g(s2));
    expect(campaignEventsOn(ca.id, g(s1)).map((e) => e.eventId)).toEqual([recorded.find((r) => r.displayGroupId === g(s1))!.xiboEventId]);
    expect(campaignEventsOn(ca.id, g(s3)).map((e) => e.eventId)).toEqual([recorded.find((r) => r.displayGroupId === g(s3))!.xiboEventId]);
  });

  it("pause, types retirés, 1re lecture du ménage en panne : passages enregistrés déjà retirés (vérifiés avant), orphelin laissé ; au réessai l'orphelin part, rien de B", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const stray = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1)] });
    const onB = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s2)] });
    const onBBefore = structuredClone(onB);
    rewriteSchedule((e) => [withType(e, null)], { failCampaignRead: 1 });
    const { job: j } = await pauseCampaign(b.ctx.a, ca.id, { data });
    const from = mark();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("pending");
    expect(b.mock.state.events.has(stray.eventId)).toBe(true);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(b.mock.state.events.has(stray.eventId)).toBe(false);
    expect(b.mock.state.events.get(onB.eventId)).toEqual(onBBefore);
    expect(campaignEventsOn(ca.id, g(s1))).toEqual([]);
    expect(await rowsOf(ca.id)).toEqual([]);
    expect(collectedGroups(from)).not.toContain(g(s2));
  });
});

// =====================================================================================

describe("QA T31c tour 2 — type « campagne » lisible : inchangé", () => {
  // Décision T31d (docs/decisions.md, « 2026-12-08 — T31d ») : un passage de type
  // « campagne » lisible sur NOTRE campagne Xibo est notre contenu ; le ménage le
  // retire quels que soient ses écrans, y compris l'écran d'un autre client (où ce
  // contenu ne devrait pas passer). Comportement voulu, couvert ici.
  it.each<[string, unknown]>([
    ["nombre 1", XIBO_EVENT_TYPE.campaign],
    ["texte « 1 »", String(XIBO_EVENT_TYPE.campaign)],
  ])("orphelin de notre campagne Xibo, type %s : retiré sur l'écran de A ET sur l'écran de B (décision T31d), sans ligne « eventTypeId » au journal", async (_t, type) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const xc = await xiboCampaignOf(ca.id);
    const onA = addMockEvent({ campaignId: xc, displayGroupIds: [g(s1)] });
    const onB = addMockEvent({ campaignId: xc, displayGroupIds: [g(s2)] });
    rewriteSchedule((e) => [withType(e, type)]);
    const del = vi.spyOn(b.xibo, "deleteScheduleEvent");
    await resync(ca.id, [s1.id]);
    expect(del.mock.calls.filter(([id]) => id === onA.eventId)).toHaveLength(1);
    expect(del.mock.calls.filter(([id]) => id === onB.eventId)).toHaveLength(1);
    expect(typeWarnings(onA.eventId)).toEqual([]);
    expect(typeWarnings(onB.eventId)).toEqual([]);
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
  });

  it("orphelin « campagne » lisible renvoyé en deux lignes identiques : un seul DELETE", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1)] });
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [e, e]));
    const del = vi.spyOn(b.xibo, "deleteScheduleEvent");
    await resync(ca.id, [s1.id]);
    expect(del.mock.calls.filter(([id]) => id === extra.eventId)).toHaveLength(1);
  });

  it("passage « campagne » d'une AUTRE campagne Xibo (celle de B) sur l'écran de A : jamais touché par le ménage de A", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const foreign = addMockEvent({ campaignId: await xiboCampaignOf(cb.id), displayGroupIds: [g(s1)] });
    const before = structuredClone(foreign);
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, foreign.eventId)).toEqual([]);
    expect(b.mock.state.events.get(foreign.eventId)).toEqual(before);
  });
});

// =====================================================================================

describe("QA T31c tour 2 — valeur de type énorme (journal tronqué)", () => {
  const HUGE = "x".repeat(20_000);

  it.each<[string, unknown]>([
    ["texte de 20 000 caractères", HUGE],
    ["objet énorme", { nom: HUGE, liste: [1, 2, 3] }],
  ])("ménage, type %s : la ligne au journal ne contient que 100 caractères de la valeur (suivis de « … »)", async (_t, value) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1)] });
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, value)]));
    await resync(ca.id, [s1.id]);
    expect(b.mock.state.events.has(extra.eventId)).toBe(false);
    const [line] = typeWarnings(extra.eventId);
    expect(line).toBeDefined();
    const raw = JSON.stringify(value);
    expect(line!.message).toContain(`${raw.slice(0, 100)}…`);
    expect(line!.message).not.toContain(raw.slice(0, 101));
    expect(line!.message.length).toBeLessThan(500);
  });

  it("passage ENREGISTRÉ, type texte de 20 000 caractères : réécrit, ligne au journal tronquée", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    rewriteSchedule(onlyEvent(row!.xiboEventId, (e) => [withType(e, HUGE)]));
    const from = mark();
    await resync(ca.id, [s1.id], { startTime: "18:00" });
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([`PUT /api/schedule/${row!.xiboEventId}`]);
    const lines = typeWarnings(row!.xiboEventId);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l.message.length).toBeLessThan(500);
  });

  it("toutes les lignes du journal du worker restent courtes quand le type est énorme (ménage, écran de B : jamais touché)", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s2)] });
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, HUGE)]));
    await resync(ca.id, [s1.id]);
    expect(b.mock.state.events.has(extra.eventId)).toBe(true);
    for (const l of b.logs) expect(l.message.length).toBeLessThan(1000);
  });

  // Défaut trouvé au tour 2 de T31c, corrigé par T31d : un type LISIBLE d'un autre
  // genre (`readXiboId` accepte un texte fait uniquement de chiffres, zéros en tête
  // compris : « 000…0002 » vaut 2) était écrit en entier par `foreignEventReason`
  // dans la ligne « enregistré en base … pas à nous (…) » de `ownRecordedEvents`.
  // Depuis T31d, `foreignEventReason` tronque le type et la campagne Xibo à 100
  // caractères avec la même fonction que `rawType` (`clip`).
  it("passage ENREGISTRÉ, type lisible « 000…0002 » (20 000 caractères) : la raison au journal est tronquée", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const padded = `${"0".repeat(19_999)}2`;
    rewriteSchedule(onlyEvent(row!.xiboEventId, (e) => [withType(e, padded)]));
    await resync(ca.id, [s1.id]);
    // Le type lisible « 2 » n'est pas « campagne » : oublié, jamais touché (comportement attendu).
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes(`événement Xibo n° ${row!.xiboEventId} enregistré en base`))).toBe(true);
    for (const l of b.logs) expect(l.message.length).toBeLessThan(1000);
  });
});

// =====================================================================================
// T31d — reprises de T31c : vraie raison au journal du ménage (type illisible,
// passage jamais touché) et valeurs venues de Xibo tronquées à 100 caractères.

describe("T31d — ménage, type illisible, jamais touché : la vraie raison au journal", () => {
  it.each<[string, (ctx: { xb: number }) => (e: Row) => Row[], number[] | "B", string]>([
    [
      "passage sur l'écran de B",
      () => (e) => [withType(e, null)],
      "B",
      "groupes d'écrans absents, illisibles ou pas à ce client\u00a0: jamais touché",
    ],
    [
      "même numéro, une ligne sur la campagne Xibo de B",
      ({ xb }) =>
        (e) => [withType(e, null), { ...withType(e, null), campaignId: xb }],
      [],
      "pas une campagne Xibo de cette campagne\u00a0: jamais touché",
    ],
    [
      "même numéro, une ligne de type lisible « commande » (2)",
      () => (e) => [withType(e, null), withType(e, 2)],
      [],
      "type 2, pas « campagne »\u00a0: jamais touché",
    ],
  ])("%s : la ligne au journal donne cette raison, rien n'est touché", async (_t, rows, onScreen, expected) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const xb = await xiboCampaignOf(cb.id);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: onScreen === "B" ? [g(s2)] : [g(s1)] });
    const before = structuredClone(extra);
    rewriteSchedule(onlyEvent(extra.eventId, rows({ xb })));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    const lines = typeWarnings(extra.eventId).map((l) => l.message);
    expect(lines).toEqual([expect.stringContaining(expected)]);
    if (expected.startsWith("pas une campagne")) expect(lines[0]).toContain(`campagne Xibo n° ${xb}, pas une campagne Xibo`);
    // Une seule raison, la vraie : pas le texte fixe d'avant T31d quand la raison est autre.
    if (!expected.startsWith("groupes")) expect(lines[0]).not.toContain("groupes d'écrans absents");
  });
});

describe("T31d — valeurs venues de Xibo tronquées au journal du worker", () => {
  it("ménage, type illisible, campagne Xibo « 000…0n » (20 000 caractères, lue comme la nôtre), écran de A : retiré, numéro de campagne tronqué au journal", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const xc = await xiboCampaignOf(ca.id);
    const extra = addMockEvent({ campaignId: xc, displayGroupIds: [g(s1)] });
    const padded = `${"0".repeat(20_000 - String(xc).length)}${xc}`;
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [{ ...withType(e, null), campaignId: padded }]));
    await resync(ca.id, [s1.id]);
    expect(b.mock.state.events.has(extra.eventId)).toBe(false);
    const [line] = typeWarnings(extra.eventId);
    expect(line).toBeDefined();
    expect(line!.message).toContain(`campagne Xibo n° ${padded.slice(0, 100)}…`);
    expect(line!.message).not.toContain(padded.slice(0, 101));
    expect(line!.message.length).toBeLessThan(500);
  });

  it("passage ENREGISTRÉ, campagne Xibo texte de 20 000 caractères (pas à nous) : oublié sans y toucher, raison tronquée au journal", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const huge = "y".repeat(20_000);
    rewriteSchedule(onlyEvent(row!.xiboEventId, (e) => [{ ...e, campaignId: huge }]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([]);
    const lines = b.logs.filter((l) => l.level === "warn" && l.message.includes(`événement Xibo n° ${row!.xiboEventId} enregistré en base`));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain(`campagne Xibo n° ${huge.slice(0, 100)}…, pas une campagne Xibo de cette campagne`);
    expect(lines[0]!.message).not.toContain(huge.slice(0, 101));
    for (const l of b.logs) expect(l.message.length).toBeLessThan(1000);
  });
});
