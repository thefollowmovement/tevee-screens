// QA T31d (tour 1) — valeurs venues de Xibo tronquées au journal du worker
// (`clip` / `logValue`), vraie raison au journal du ménage pour un passage au
// type illisible jamais touché, et limite (a) de T31b gardée (décision du Chef).
// Cas limites : 100 / 101 caractères, valeurs non-texte, caractères multi-octets,
// sauts de ligne, plusieurs lignes au même numéro avec des raisons différentes,
// champs de campagne et de layout Xibo démesurés. Les DÉCISIONS (retiré, jamais
// touché, oublié, réécrit) doivent rester celles d'avant T31d.
// Contre le Xibo simulé, deux clients : A (écrans 1 et 3), B (écran 2).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE, type XiboCampaign, type XiboClient, type XiboLayout, type XiboScheduleEvent } from "@/server/xibo";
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

const HUGE = "x".repeat(20_000);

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
/** Lignes du journal du worker (ménage) qui parlent de ce numéro d'événement et du type. */
const typeWarnings = (eventId: number) =>
  b.logs.filter((l) => l.level === "warn" && l.message.includes(`événement Xibo n° ${eventId} `) && l.message.includes("eventTypeId"));
/** Lignes « enregistré en base » (ownRecordedEvents) de ce numéro. */
const recordedWarnings = (eventId: number) =>
  b.logs.filter((l) => l.level === "warn" && l.message.includes(`événement Xibo n° ${eventId} enregistré en base`));
const allLogsShort = (max = 1000) => {
  for (const l of b.logs) expect(l.message.length, l.message.slice(0, 200)).toBeLessThan(max);
};

const xiboCampaignsOf = (campaignId: string) =>
  [...b.mock.state.campaigns.values()].filter((c) => !c.isLayoutSpecific && (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)));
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

/** Réponse de GET /schedule modifiée : chaque ligne passe par `change` (0, 1 ou plusieurs lignes). */
function rewriteSchedule(change: (e: Row) => Row[]) {
  const listEvents = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Parameters<XiboClient["listScheduleEvents"]>[0]) => {
    return (await listEvents(f)).flatMap((e) => change(e as unknown as Row)) as unknown as XiboScheduleEvent[];
  });
}

const onlyEvent = (eventId: number, rows: (e: Row) => Row[]) => (e: Row) => (Number(e.eventId) === eventId ? rows(e) : [e]);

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

/** Mise en place commune : campagne de A sur l'écran 1 + passage non enregistré de notre campagne Xibo. */
async function strayOfA(displayGroupIds: (s: { s1: Screen; s2: Screen; s3: Screen }) => number[]) {
  const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
  const xc = await xiboCampaignOf(ca.id);
  const extra = addMockEvent({ campaignId: xc, displayGroupIds: displayGroupIds({ s1, s2, s3 }) });
  return { ca, xc, extra, before: structuredClone(extra) };
}

// =====================================================================================

describe("QA T31d — troncature à exactement 100 / 101 caractères", () => {
  it.each<[string, number, boolean]>([
    ["100 caractères : écrit en entier, sans « … »", 100, false],
    ["101 caractères : 100 caractères suivis de « … »", 101, true],
  ])("passage ENREGISTRÉ, type lisible « 0…02 » de %s ; oublié sans y toucher", async (_t, length, clipped) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const before = structuredClone(b.mock.state.events.get(row!.xiboEventId)!);
    const padded = `${"0".repeat(length - 1)}2`;
    rewriteSchedule(onlyEvent(row!.xiboEventId, (e) => [withType(e, padded)]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    // Décision inchangée : type lisible « 2 » ≠ campagne → oublié, jamais touché dans Xibo.
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([]);
    expect(b.mock.state.events.get(row!.xiboEventId)).toEqual(before);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).not.toContain(row!.xiboEventId);
    const lines = recordedWarnings(row!.xiboEventId).map((l) => l.message);
    expect(lines).toHaveLength(1);
    if (clipped) {
      expect(lines[0]).toContain(`type ${padded.slice(0, 100)}…, pas « campagne »`);
      expect(lines[0]).not.toContain(padded);
    } else {
      expect(lines[0]).toContain(`type ${padded}, pas « campagne »`);
      expect(lines[0]).not.toContain(`${padded}…`);
    }
  });

  it.each<[string, number, boolean]>([
    ["100 caractères : en entier", 100, false],
    ["101 caractères : tronqué", 101, true],
  ])("ménage, type illisible, 2e ligne au même numéro sur une campagne Xibo « yyy… » de %s : jamais touché, raison au journal", async (_t, length, clipped) => {
    const { ca, extra, before } = await strayOfA(({ s1 }) => [g(s1)]);
    const value = "y".repeat(length);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), { ...withType(e, null), campaignId: value }]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    const lines = typeWarnings(extra.eventId).map((l) => l.message);
    expect(lines).toHaveLength(1);
    const shown = clipped ? `${value.slice(0, 100)}…` : value;
    expect(lines[0]).toContain(`campagne Xibo n° ${shown}, pas une campagne Xibo de cette campagne\u00a0: jamais touché.`);
    if (clipped) expect(lines[0]).not.toContain(value);
  });
});

// =====================================================================================

describe("QA T31d — valeurs non-texte venues de Xibo", () => {
  it.each<[string, unknown, string]>([
    // Tour 2 (développeur) : forme JSON tronquée au lieu de « [object Object] » (plus lisible).
    ["objet énorme", { nom: HUGE }, `${JSON.stringify({ nom: HUGE }).slice(0, 100)}…`],
    ["tableau d'un texte énorme", [HUGE], `${HUGE.slice(0, 100)}…`],
    ["tableau de nombres", [1, 2], "1,2"],
    ["nombre énorme (1e308)", 1e308, "1e+308"],
    ["entier non sûr (2^60)", 2 ** 60, String(2 ** 60)],
    ["null", null, "null"],
    ["booléen", true, "true"],
    ["zéro", 0, "0"],
    ["négatif", -5, "-5"],
    ["texte vide", "", ""],
  ])("ménage, type illisible, 2e ligne au même numéro avec campagne Xibo = %s : jamais touché, raison lisible et courte", async (_t, value, shown) => {
    const { ca, extra, before } = await strayOfA(({ s1 }) => [g(s1)]);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), { ...withType(e, null), campaignId: value }]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    const lines = typeWarnings(extra.eventId).map((l) => l.message);
    expect(lines).toEqual([expect.stringContaining(`campagne Xibo n° ${shown}, pas une campagne Xibo de cette campagne\u00a0: jamais touché.`)]);
    expect(lines[0]!.length).toBeLessThan(500);
    allLogsShort();
  });

  it.each<[string, unknown, string]>([
    // Tour 2 (développeur) : forme JSON tronquée au lieu de « [object Object] » (plus lisible).
    ["objet énorme", { nom: HUGE }, `${JSON.stringify({ nom: HUGE }).slice(0, 100)}…`],
    ["tableau d'un texte énorme", [HUGE], `${HUGE.slice(0, 100)}…`],
    ["nombre énorme (1e308)", 1e308, "1e+308"],
    ["null", null, "null"],
  ])("passage ENREGISTRÉ dont la campagne Xibo vaut %s : oublié sans y toucher, raison lisible et courte", async (_t, value, shown) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const before = structuredClone(b.mock.state.events.get(row!.xiboEventId)!);
    rewriteSchedule(onlyEvent(row!.xiboEventId, (e) => [{ ...e, campaignId: value }]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([]);
    expect(b.mock.state.events.get(row!.xiboEventId)).toEqual(before);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).not.toContain(row!.xiboEventId);
    const lines = recordedWarnings(row!.xiboEventId).map((l) => l.message);
    expect(lines).toEqual([expect.stringContaining(`pas à nous (campagne Xibo n° ${shown}, pas une campagne Xibo de cette campagne), oublié sans y toucher.`)]);
    allLogsShort();
  });

  it.each<[string, unknown]>([
    ["objet énorme", { nom: HUGE }],
    ["tableau", [1]],
    ["null", null],
    ["nombre énorme (1e308)", 1e308],
    [`texte « ${XIBO_EVENT_TYPE.campaign}.0 »`, `${XIBO_EVENT_TYPE.campaign}.0`],
  ])("passage ENREGISTRÉ, type %s (illisible), à nous par sa campagne Xibo et son écran : réécrit (comme avant), journal court", async (_t, value) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    rewriteSchedule(onlyEvent(row!.xiboEventId, (e) => [withType(e, value)]));
    const from = mark();
    await resync(ca.id, [s1.id], { startTime: "18:00" });
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([`PUT /api/schedule/${row!.xiboEventId}`]);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([row!.xiboEventId]);
    expect(recordedWarnings(row!.xiboEventId).map((l) => l.message)).toEqual([expect.stringContaining("reconnu à nous")]);
    allLogsShort();
  });

  it.each<[string, unknown]>([
    ["nombre énorme (1e308)", 1e308],
    ["objet", { a: 1 }],
    ["tableau", [XIBO_EVENT_TYPE.campaign]],
    [`texte « 0${XIBO_EVENT_TYPE.campaign} » (espace final)`, `0${XIBO_EVENT_TYPE.campaign} `],
  ])("ménage, type %s (illisible), écran de A seulement : retiré (comme avant), une ligne au journal", async (_t, value) => {
    const { ca, extra } = await strayOfA(({ s1 }) => [g(s1)]);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, value)]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([`DELETE /api/schedule/${extra.eventId}`]);
    expect(typeWarnings(extra.eventId).map((l) => l.message)).toEqual([expect.stringContaining("groupes d'écrans du client\u00a0: retiré.")]);
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
  });
});

// =====================================================================================

describe("QA T31d — plusieurs lignes au même numéro, raisons différentes", () => {
  it.each<[string, (ctx: { xb: number }) => (e: Row) => Row[], string]>([
    [
      "[à nous, type 2, campagne Xibo de B] → la raison du type (1re non nulle)",
      ({ xb }) =>
        (e) => [withType(e, null), withType(e, 2), { ...withType(e, null), campaignId: xb }],
      "type 2, pas « campagne »\u00a0: jamais touché.",
    ],
    [
      "[à nous, campagne Xibo de B, type 2] → la raison de la campagne Xibo",
      ({ xb }) =>
        (e) => [withType(e, null), { ...withType(e, null), campaignId: xb }, withType(e, 2)],
      "pas une campagne Xibo de cette campagne\u00a0: jamais touché.",
    ],
    [
      "[à nous, écran de B, type 2] → la raison des groupes d'écrans",
      () => (e) => [withType(e, null), { ...withType(e, null), displayGroups: [group(s2)] }, withType(e, 2)],
      "groupes d'écrans absents, illisibles ou pas à ce client\u00a0: jamais touché.",
    ],
    [
      "[campagne Xibo de B, à nous] → la raison de la 1re ligne (en tête : notre campagne Xibo)",
      ({ xb }) =>
        (e) => [{ ...withType(e, null), campaignId: xb }, withType(e, null)],
      "pas une campagne Xibo de cette campagne\u00a0: jamais touché.",
    ],
    [
      "[à nous, groupes absents] → la raison des groupes d'écrans",
      () => (e) => [withType(e, null), { ...withType(e, null), displayGroups: [] }],
      "groupes d'écrans absents, illisibles ou pas à ce client\u00a0: jamais touché.",
    ],
  ])("%s ; décision : jamais touché, une seule ligne au journal", async (_t, rows, expected) => {
    const { ca, xc, extra, before } = await strayOfA(({ s1 }) => [g(s1)]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const xb = await xiboCampaignOf(cb.id);
    const bRow = (await rowsOf(cb.id))[0]!;
    const bEvent = structuredClone(b.mock.state.events.get(bRow.xiboEventId)!);
    rewriteSchedule(onlyEvent(extra.eventId, rows({ xb })));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    expect(b.mock.state.events.get(bRow.xiboEventId)).toEqual(bEvent);
    expect(collectedGroups(from)).not.toContain(g(s2));
    const lines = typeWarnings(extra.eventId).map((l) => l.message);
    expect(lines).toHaveLength(1);
    // En tête : la campagne Xibo de la 1re ligne candidate (la nôtre), puis la vraie raison.
    expect(lines[0]).toContain(`événement Xibo n° ${extra.eventId} (campagne Xibo n° ${xc})`);
    expect(lines[0]).toContain(expected);
    // Jamais deux raisons ni « retiré » dans la même ligne.
    expect(lines[0]).not.toContain("retiré");
    expect(lines[0]!.split("jamais touché")).toHaveLength(2);
  });

  it("[à nous type null, à nous type « abc », à nous type absent] sur les écrans 1 et 3 de A : retiré (une seule ligne, « retiré »)", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const extra = addMockEvent({ campaignId: await xiboCampaignOf(ca.id), displayGroupIds: [g(s1), g(s3)] });
    rewriteSchedule(
      onlyEvent(extra.eventId, (e) => [
        { ...withType(e, null), displayGroups: [group(s1)] },
        { ...withType(e, "abc"), displayGroups: [group(s3)] },
        { ...withType(e, undefined), displayGroups: [group(s1), group(s3)] },
      ]),
    );
    const from = mark();
    await resync(ca.id, [s1.id, s3.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([`DELETE /api/schedule/${extra.eventId}`]);
    const lines = typeWarnings(extra.eventId).map((l) => l.message);
    expect(lines).toEqual([expect.stringContaining("groupes d'écrans du client\u00a0: retiré.")]);
    expect(lines[0]).not.toContain("jamais touché");
  });

  // CORRIGÉ au tour 2 (`logText` ne lève jamais). DÉFAUT d'origine (non bloquant, réponse de Xibo absurde) : `String(valeur)` lève une
  // TypeError pour un objet JSON dont la clé `toString` n'est pas une fonction
  // (`{"toString": 1}`). Avant T31d, le ménage s'arrêtait à la première ligne
  // « pas à nous » (`rows.every`) ; depuis T31d il calcule la raison de TOUTES les
  // lignes (`rows.map(...).find(...)`) : une telle valeur placée APRÈS une ligne
  // déjà « pas à nous » fait maintenant échouer la tâche (réessais sans fin) au
  // lieu de laisser le passage « jamais touché ». Rien n'est touché dans Xibo
  // dans les deux cas (la tâche échoue avant). Avant T31d, la même valeur placée
  // en 2e ligne derrière une ligne à nous faisait déjà échouer la tâche (même
  // `String`). Correctif possible : `logValue` à l'abri des exceptions (try/catch
  // ou `JSON.stringify` comme `rawType`), ou garder l'arrêt à la 1re raison.
  it("[à nous, type 2, campagne Xibo = objet {toString: 1}] : jamais touché ET la tâche réussit (comme avant T31d)", async () => {
    const { ca, extra, before } = await strayOfA(({ s1 }) => [g(s1)]);
    const weird = JSON.parse('{"toString": 1}') as unknown;
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), withType(e, 2), { ...withType(e, null), campaignId: weird }]));
    const from = mark();
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(typeWarnings(extra.eventId).map((l) => l.message)).toEqual([expect.stringContaining("type 2, pas « campagne »\u00a0: jamais touché.")]);
  });

  it("[à nous, type 2, campagne Xibo = objet {toString: 1}] : en tout cas rien n'est touché dans Xibo, rien de B, aucun message de développeur côté commerçant", async () => {
    const { ca, extra, before } = await strayOfA(({ s1 }) => [g(s1)]);
    const weird = JSON.parse('{"toString": 1}') as unknown;
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), withType(e, 2), { ...withType(e, null), campaignId: weird }]));
    const { job: j } = await updateCampaign(b.ctx.a, ca.id, form(await data.campaigns.listMedia(b.ctx.a, ca.id), [s1.id]), { data, now: NOW });
    const from = mark();
    await runAll();
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    expect(collectedGroups(from)).not.toContain(g(s2));
    const done = await job(j.id);
    // Le texte d'erreur éventuel ne doit pas exposer l'exception JavaScript brute.
    expect(done.error ?? "").not.toMatch(/Cannot convert|TypeError|toString|primitive/);
  });
});

// =====================================================================================

describe("QA T31d — caractères multi-octets et sauts de ligne", () => {
  it("campagne Xibo « é » × 150 (2e ligne, ménage) : 100 « é » puis « … », jamais touché", async () => {
    const { ca, extra, before } = await strayOfA(({ s1 }) => [g(s1)]);
    const value = "é".repeat(150);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), { ...withType(e, null), campaignId: value }]));
    await resync(ca.id, [s1.id]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    const [line] = typeWarnings(extra.eventId).map((l) => l.message);
    expect(line).toContain(`campagne Xibo n° ${"é".repeat(100)}…, pas une campagne Xibo`);
  });

  it("campagne Xibo en émojis (2e ligne, ménage) : décision inchangée (jamais touché), ligne courte", async () => {
    const { ca, extra, before } = await strayOfA(({ s1 }) => [g(s1)]);
    const value = `a${"😀".repeat(100)}`;
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), { ...withType(e, null), campaignId: value }]));
    await resync(ca.id, [s1.id]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    const lines = typeWarnings(extra.eventId).map((l) => l.message);
    expect(lines).toEqual([expect.stringContaining("jamais touché")]);
    expect(lines[0]!.length).toBeLessThan(500);
  });

  // CORRIGÉ au tour 2 (`truncateGraphemes`). DÉFAUT d'origine (non bloquant, cosmétique) : `clip` coupe à 100 unités UTF-16, pas à
  // 100 caractères : un émoji (2 unités) à cheval sur la limite est coupé en
  // deux et la ligne du journal contient une moitié d'émoji (affichée « � » sur
  // la console). Même comportement que `rawType` avant T31d.
  it("campagne Xibo « a » + 100 émojis : la ligne au journal ne contient pas de demi-caractère", async () => {
    const { ca, extra } = await strayOfA(({ s1 }) => [g(s1)]);
    const value = `a${"😀".repeat(100)}`;
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), { ...withType(e, null), campaignId: value }]));
    await resync(ca.id, [s1.id]);
    const [line] = typeWarnings(extra.eventId).map((l) => l.message);
    expect(line).toBeDefined();
    expect(line).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("type avec saut de ligne (illisible) : `rawType` l'échappe (JSON), une seule ligne au journal", async () => {
    const { ca, extra } = await strayOfA(({ s1 }) => [g(s1)]);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, "1\n2")]));
    await resync(ca.id, [s1.id]);
    const lines = typeWarnings(extra.eventId).map((l) => l.message);
    expect(lines).toEqual([expect.stringContaining(String.raw`"1\n2"`)]);
    expect(lines[0]).not.toContain("\n");
  });

  // CORRIGÉ au tour 2 (caractères de contrôle échappés). DÉFAUT d'origine (non bloquant) : `logValue` écrit la valeur telle quelle (`String`),
  // contrairement à `rawType` (JSON) : un saut de ligne dans une valeur venue de
  // Xibo (ici une campagne Xibo illisible) coupe la ligne du journal du worker en
  // deux, et la 2e ligne peut imiter une ligne du worker (« [worker] … retiré »).
  // Sans effet sur les décisions ni sur les écrans ; seulement la lisibilité du
  // journal pour Mehdi.
  it("campagne Xibo avec saut de ligne (2e ligne, ménage) : la ligne au journal reste sur une seule ligne", async () => {
    const { ca, extra, before } = await strayOfA(({ s1 }) => [g(s1)]);
    const value = "7\n[worker] 2026-12-08T00:00:00.000Z Tâche x (sync_campaign) : événement Xibo n° 1 : retiré";
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), { ...withType(e, null), campaignId: value }]));
    await resync(ca.id, [s1.id]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    const [line] = typeWarnings(extra.eventId).map((l) => l.message);
    expect(line).toBeDefined();
    expect(line).not.toContain("\n");
  });
});

// =====================================================================================

describe("T31d tour 2 (développeur) — valeurs de Xibo que `String` ne sait pas écrire : jamais d'exception", () => {
  const weirdValues = (): [string, unknown, string][] => {
    const circular: Row = { a: 1 };
    circular.self = circular;
    const bare = Object.create(null) as Row;
    bare.nom = "nu";
    const throwingGetter = {};
    Object.defineProperty(throwingGetter, "boom", { enumerable: true, get: () => { throw new Error("getter"); } });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return [
      ["objet sans prototype", bare, `{"nom":"nu"}`],
      ["objet dont toString n'est pas une fonction", { toString: 1 }, `{"toString":1}`],
      ["objet circulaire", circular, "(valeur illisible)"],
      ["objet dont un getter lève", throwingGetter, "(valeur illisible)"],
      ["objet dont toJSON lève", { toJSON: () => { throw new Error("toJSON"); } }, "(valeur illisible)"],
      ["proxy révoqué", proxy, "(valeur illisible)"],
      ["symbole", Symbol("x\ny"), String.raw`Symbol(x\ny)`],
      ["BigInt", BigInt(12), "12"],
      ["tableau d'un objet dont toString n'est pas une fonction", [{ toString: 1 }], `[{"toString":1}]`],
    ];
  };

  it.each(weirdValues())("ménage, 2e ligne au même numéro avec campagne Xibo = %s : jamais touché, tâche réussie, ligne lisible", async (_t, value, shown) => {
    const { ca, extra, before } = await strayOfA(({ s1 }) => [g(s1)]);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), { ...withType(e, null), campaignId: value }]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    const lines = typeWarnings(extra.eventId).map((l) => l.message);
    expect(lines).toEqual([expect.stringContaining(`campagne Xibo n° ${shown}, pas une campagne Xibo de cette campagne\u00a0: jamais touché.`)]);
    expect(lines[0]).not.toContain("\n");
  });

  it.each(weirdValues())("ménage, type (eventTypeId) = %s sur la seule ligne, à nous : retiré comme avant, tâche réussie, type lisible au journal", async (_t, value, shown) => {
    const { ca, extra } = await strayOfA(({ s1 }) => [g(s1)]);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, value)]));
    await resync(ca.id, [s1.id]);
    expect(b.mock.state.events.has(extra.eventId)).toBe(false);
    const lines = typeWarnings(extra.eventId).map((l) => l.message);
    expect(lines).toEqual([expect.stringContaining(`type d'événement (eventTypeId) ${shown}, groupes d'écrans du client\u00a0: retiré.`)]);
  });
});

// =====================================================================================

describe("QA T31d — champs de campagne et de layout Xibo démesurés (autres lignes du journal)", () => {
  it("campagne Xibo au nom de cette campagne + 20 000 caractères, dossier « 777… » illisible : jamais supprimée, ligne « pas à nous » tronquée", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const prefix = campaignObjectPrefix(ca.id);
    const foreign = 987_654;
    const name = `${prefix}${HUGE}`;
    const folder = "7".repeat(20_000);
    const list = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f: Parameters<XiboClient["listCampaigns"]>[0]) => {
      const rows = await list(f);
      return f?.name === prefix ? [...rows, { campaignId: foreign, campaign: name, isLayoutSpecific: 0, folderId: folder } as unknown as XiboCampaign] : rows;
    });
    const from = mark();
    await resync(ca.id, [s1.id], { mediaIds: [(await makeMedia("Thé", b.ids.A)).id] });
    expect(since(from).filter((r) => r.method === "DELETE" && r.path === `/api/campaign/${foreign}`)).toEqual([]);
    const lines = b.logs.filter((l) => l.message.includes(`campagne Xibo n° ${foreign} (`)).map((l) => l.message);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l).toContain(`${name.slice(0, 100)}…`);
      expect(l).toContain(`dossier ${folder.slice(0, 100)}…`);
      expect(l).toContain("pas à nous, ignorée");
    }
    allLogsShort();
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
  });

  it("campagne Xibo au numéro illisible (texte de 20 000 caractères) au nom de cette campagne : ignorée, numéro tronqué au journal", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const prefix = campaignObjectPrefix(ca.id);
    const list = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f: Parameters<XiboClient["listCampaigns"]>[0]) => {
      const rows = await list(f);
      return f?.name === prefix ? [...rows, { campaignId: HUGE, campaign: `${prefix}zz`, isLayoutSpecific: 0, folderId: 1 } as unknown as XiboCampaign] : rows;
    });
    await resync(ca.id, [s1.id]);
    const lines = b.logs.filter((l) => l.message.includes(`campagne Xibo n° ${HUGE.slice(0, 100)}…`)).map((l) => l.message);
    expect(lines.length).toBeGreaterThan(0);
    allLogsShort();
  });

  it("notre propre campagne Xibo relue avec un dossier « 666… » (20 000 caractères) : traitée comme pas à nous (comme avant), dossier tronqué au journal, l'écran garde un passage", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const prefix = campaignObjectPrefix(ca.id);
    const folder = "6".repeat(20_000);
    const list = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f: Parameters<XiboClient["listCampaigns"]>[0]) => {
      const rows = await list(f);
      // Seulement la recherche par nom exact (findOurXiboCampaign), pas la liste par préfixe.
      return f?.name !== undefined && f.name !== prefix ? rows.map((x) => ({ ...x, folderId: folder }) as unknown as XiboCampaign) : rows;
    });
    await resync(ca.id, [s1.id], { startTime: "18:00" });
    const lines = b.logs.filter((l) => l.message.includes(`dossier ${folder.slice(0, 100)}…`)).map((l) => l.message);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toContain("pas dans le dossier du client");
    allLogsShort();
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
  });

  it("layout au nom de cette campagne + 20 000 caractères, numéro illisible et dossier objet : jamais supprimé, ligne tronquée", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const prefix = campaignObjectPrefix(ca.id);
    const list = b.xibo.listLayouts.bind(b.xibo);
    vi.spyOn(b.xibo, "listLayouts").mockImplementation(async (f: Parameters<XiboClient["listLayouts"]>[0]) => {
      const rows = await list(f);
      return [
        ...rows,
        { layoutId: "l".repeat(20_000), layout: `${prefix}${HUGE}`, folderId: { nom: HUGE } } as unknown as XiboLayout,
        { layoutId: 424_242, layout: `${prefix}autre`, folderId: "9".repeat(20_000) } as unknown as XiboLayout,
      ];
    });
    const from = mark();
    await resync(ca.id, [s1.id], { mediaIds: [(await makeMedia("Thé", b.ids.A)).id] });
    expect(since(from).filter((r) => r.method === "DELETE" && r.path === "/api/layout/424242")).toEqual([]);
    const first = b.logs.filter((l) => l.message.includes(`layout n° ${"l".repeat(100)}…`)).map((l) => l.message);
    expect(first.length).toBeGreaterThan(0);
    for (const l of first) {
      expect(l).toContain(`« ${`${prefix}${HUGE}`.slice(0, 100)}… »`);
      // Tour 2 (développeur) : forme JSON tronquée au lieu de « [object Object] » (plus lisible).
      expect(l).toContain(`dossier ${JSON.stringify({ nom: HUGE }).slice(0, 100)}…`);
      expect(l).toContain("pas à nous, ignoré");
    }
    const second = b.logs.filter((l) => l.message.includes("layout n° 424242 ")).map((l) => l.message);
    expect(second.length).toBeGreaterThan(0);
    for (const l of second) expect(l).toContain(`dossier ${"9".repeat(100)}…`);
    allLogsShort();
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
  });

  it("liste des layouts relue de notre campagne Xibo démesurée (5 000 layouts) : liste rétablie (comme avant), ligne au journal tronquée", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const xc = await xiboCampaignOf(ca.id);
    const wanted = [...b.mock.state.campaigns.get(xc)!.layoutIds];
    const huge = Array.from({ length: 5000 }, (_, i) => 100_000 + i);
    vi.spyOn(b.xibo, "getCampaignLayoutIds").mockResolvedValueOnce(huge);
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(since(from).filter((r) => r.method === "PUT" && r.path === `/api/campaign/${xc}`)).toHaveLength(1);
    expect(b.mock.state.campaigns.get(xc)!.layoutIds).toEqual(wanted);
    const lines = b.logs.filter((l) => l.message.includes(`campagne Xibo n° ${xc}\u00a0: layouts [`)).map((l) => l.message);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`[${huge.join(", ").slice(0, 100)}…]`);
    expect(lines[0]).toContain(`au lieu de [${wanted.join(", ")}]`);
    allLogsShort();
  });
});

// =====================================================================================

describe("QA T31d — isolation : décisions inchangées", () => {
  it.each<[string, unknown]>([
    ["absent", undefined],
    ["null", null],
    ["« abc »", "abc"],
    ["objet énorme", { nom: HUGE }],
    ["texte de 20 000 caractères", HUGE],
  ])("ménage, notre campagne Xibo sur l'écran de B seulement, type %s : jamais touché, écran de B jamais prévenu, raison « groupes d'écrans »", async (_t, type) => {
    const { ca, extra, before } = await strayOfA(({ s2 }) => [g(s2)]);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, type)]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    expect(collectedGroups(from)).not.toContain(g(s2));
    const lines = typeWarnings(extra.eventId).map((l) => l.message);
    expect(lines).toEqual([expect.stringContaining("groupes d'écrans absents, illisibles ou pas à ce client\u00a0: jamais touché.")]);
    allLogsShort();
  });

  it("ménage, notre campagne Xibo sur les écrans de A ET de B, type null : jamais touché", async () => {
    const { ca, extra, before } = await strayOfA(({ s1, s2 }) => [g(s1), g(s2)]);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null)]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
    expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
    expect(collectedGroups(from)).not.toContain(g(s2));
  });

  it("filtres ignorés, tous les types retirés : passage enregistré de B (campagne Xibo de B, écran de B) jamais touché par A, aucune ligne de A qui le cite au ménage", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const bRow = (await rowsOf(cb.id))[0]!;
    const bEvent = structuredClone(b.mock.state.events.get(bRow.xiboEventId)!);
    b.mock.state.scheduleFiltersIgnored = true;
    rewriteSchedule((e) => [withType(e, null)]);
    const from = mark();
    await resync(ca.id, [s1.id], { startTime: "18:00" });
    expect(scheduleWritesOn(from, bRow.xiboEventId)).toEqual([]);
    expect(b.mock.state.events.get(bRow.xiboEventId)).toEqual(bEvent);
    expect(typeWarnings(bRow.xiboEventId)).toEqual([]);
    expect(collectedGroups(from)).not.toContain(g(s2));
    expect(await rowsOf(cb.id)).toEqual([bRow]);
  });

  it("passage de B au type illisible, campagne Xibo de B écrite « 000…0<n> » (lisible) sur l'écran de B : jamais touché par A", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const xb = await xiboCampaignOf(cb.id);
    const bRow = (await rowsOf(cb.id))[0]!;
    const bEvent = structuredClone(b.mock.state.events.get(bRow.xiboEventId)!);
    b.mock.state.scheduleFiltersIgnored = true;
    const padded = `${"0".repeat(500)}${xb}`;
    rewriteSchedule(onlyEvent(bRow.xiboEventId, (e) => [{ ...withType(e, "abc"), campaignId: padded }]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, bRow.xiboEventId)).toEqual([]);
    expect(b.mock.state.events.get(bRow.xiboEventId)).toEqual(bEvent);
    expect(collectedGroups(from)).not.toContain(g(s2));
  });

  // Limite (a) de T31b, gardée par décision du Chef (docs/decisions.md, T31d) :
  // type « campagne » LISIBLE sur notre campagne Xibo → retiré quels que soient
  // ses écrans, y compris l'écran d'un autre client.
  it.each<[string, unknown, (s: { s1: Screen; s2: Screen; s3: Screen }) => number[]]>([
    ["« campagne » (nombre), écrans de A et de B dans le même passage", XIBO_EVENT_TYPE.campaign, ({ s1, s2 }) => [g(s1), g(s2)]],
    ["« campagne » (texte), écran de B seul", String(XIBO_EVENT_TYPE.campaign), ({ s2 }) => [g(s2)]],
    ["« campagne » écrit « 0…0n » (lisible, 200 caractères), écran de B seul", String(XIBO_EVENT_TYPE.campaign).padStart(200, "0"), ({ s2 }) => [g(s2)]],
  ])("limite (a) gardée : orphelin de notre campagne Xibo, type %s → retiré, sans ligne « eventTypeId », écran de B jamais prévenu", async (_t, type, groups) => {
    const { ca, extra } = await strayOfA(groups);
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, type)]));
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([`DELETE /api/schedule/${extra.eventId}`]);
    expect(b.mock.state.events.has(extra.eventId)).toBe(false);
    expect(typeWarnings(extra.eventId)).toEqual([]);
    expect(collectedGroups(from)).not.toContain(g(s2));
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
  });
});

// =====================================================================================

describe("QA T31d — rien de nouveau côté commerçant", () => {
  it("après un passage plein de valeurs bizarres (ménage et passage enregistré), ni la tâche ni la campagne ne contiennent de texte du journal du worker", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const xb = await xiboCampaignOf(cb.id);
    const xc = await xiboCampaignOf(ca.id);
    const recorded = (await rowsOf(ca.id)).find((r) => r.displayGroupId === g(s3))!;
    const strayA = addMockEvent({ campaignId: xc, displayGroupIds: [g(s1)] });
    const strayB = addMockEvent({ campaignId: xc, displayGroupIds: [g(s2)] });
    const strayMixed = addMockEvent({ campaignId: xc, displayGroupIds: [g(s1)] });
    const MARK = "MARQUEUR-XIBO-QA";
    rewriteSchedule((e) => {
      const id = Number(e.eventId);
      if (id === strayA.eventId) return [withType(e, { nom: MARK })];
      if (id === strayB.eventId) return [withType(e, `${MARK}${HUGE}`)];
      if (id === strayMixed.eventId) return [withType(e, null), { ...withType(e, null), campaignId: xb }, withType(e, `00${MARK}`)];
      if (id === recorded.xiboEventId) return [{ ...e, campaignId: `${MARK}${HUGE}` }];
      return [e];
    });
    const j = await resync(ca.id, [s1.id, s3.id]);
    // Décisions : strayA retiré, strayB et strayMixed jamais touchés, passage enregistré de l'écran 3 oublié (un neuf créé).
    expect(b.mock.state.events.has(strayA.eventId)).toBe(false);
    expect(b.mock.state.events.has(strayB.eventId)).toBe(true);
    expect(b.mock.state.events.has(strayMixed.eventId)).toBe(true);
    expect(b.mock.state.events.has(recorded.xiboEventId)).toBe(true);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).not.toContain(recorded.xiboEventId);
    // Le journal du worker parle bien de ces valeurs (tronquées)…
    expect(b.logs.some((l) => l.message.includes(MARK))).toBe(true);
    allLogsShort();
    // … mais rien n'en sort vers le commerçant : tâche (erreur, étapes) et campagne.
    expect(j.error).toBeNull();
    const visible = JSON.stringify({
      jobs: await b.handle.db.select().from(jobs),
      campaigns: await b.handle.db.select().from(campaigns),
      campagne: await data.campaigns.get(b.ctx.a, ca.id),
    });
    for (const text of [MARK, "jamais touché", "eventTypeId", "oublié sans y toucher", "pas une campagne Xibo"]) {
      expect(visible).not.toContain(text);
    }
  });
});
