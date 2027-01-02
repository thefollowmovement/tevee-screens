// QA T31b — cas limites des numéros d'ÉVÉNEMENTS Xibo enregistrés en base
// (`campaign_xibo_events`) : avant suppression ou réécriture, le worker relit
// le planning et ne touche que ce qui est à nous (numéro exact, type
// « campagne », campagne Xibo de CETTE campagne, groupes d'écrans tous du
// client). Contre le Xibo simulé, deux clients : A (écrans 1 et 3), B (écran 2).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { loadClientScreensState } from "@/server/admin/client-state";
import { setClientActive } from "@/server/admin/management";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, XIBO_EVENT_TYPE, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
import { campaignObjectPrefix } from "./jobs/campaign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { reconcileScreens } from "./reconcile";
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
/** Groupes d'écrans prévenus (collectNow) depuis `from`. */
const collectedGroups = (from: number) =>
  since(from).flatMap((r) => {
    const m = r.method === "POST" ? /^\/api\/displaygroup\/(\d+)\/action\/collectNow$/.exec(r.path) : null;
    return m ? [Number(m[1])] : [];
  });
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

/** Remplace la lecture du planning par le worker (réponse de Xibo modifiée). */
function rewriteSchedule(change: (events: XiboScheduleEvent[]) => unknown[]) {
  const listEvents = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(
    async (f: Parameters<XiboClient["listScheduleEvents"]>[0]) => change(await listEvents(f)) as XiboScheduleEvent[],
  );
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

async function createAndSync(mediaIds: string[], screenIds: string[], ctx = b.ctx.a, patch: Partial<CampaignFormInput> = {}) {
  const { campaign, job: j } = await createCampaign(ctx, form(mediaIds, screenIds, patch), { data, now: NOW });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return campaign;
}

/** Relance la synchro de la campagne (même formulaire, éventuellement modifié). */
async function resync(campaignId: string, screenIds: string[], ctx = b.ctx.a, patch: Partial<CampaignFormInput> = {}) {
  const j = await runService(updateCampaign(ctx, campaignId, form(await data.campaigns.listMedia(ctx, campaignId), screenIds, patch), { data, now: NOW }));
  expect(j.status, j.error ?? "").toBe("succeeded");
  return j;
}

/** Échange COMPLET de deux lignes en base (numéro ET groupe d'écrans), en passant par un numéro temporaire (unicité). */
async function swapRows(r1: { id: string; xiboEventId: number; displayGroupId: number }, r2: { id: string; xiboEventId: number; displayGroupId: number }) {
  await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: -1 }).where(eq(campaignXiboEvents.id, r1.id));
  await b.handle.db
    .update(campaignXiboEvents)
    .set({ xiboEventId: r1.xiboEventId, displayGroupId: r1.displayGroupId })
    .where(eq(campaignXiboEvents.id, r2.id));
  await b.handle.db
    .update(campaignXiboEvents)
    .set({ xiboEventId: r2.xiboEventId, displayGroupId: r2.displayGroupId })
    .where(eq(campaignXiboEvents.id, r1.id));
}

/** Campagne A (écran 1), campagne B (écran 2) ; lignes en base échangées entièrement (numéro et groupe). */
async function fullySwapped() {
  const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
  const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
  const [ea] = await rowsOf(ca.id);
  const [eb] = await rowsOf(cb.id);
  await swapRows(ea!, eb!);
  return {
    ca,
    cb,
    aEventId: ea!.xiboEventId,
    bEventId: eb!.xiboEventId,
    bEvent: structuredClone(b.mock.state.events.get(eb!.xiboEventId)!),
  };
}

// =====================================================================================

describe("QA T31b — numéros A↔B échangés (numéro ET groupe d'écrans), Xibo qui ignore les filtres", () => {
  it("synchro de A puis synchro de B : chacun un seul passage sur son seul écran, B garde son événement d'origine, aucun collectNow chez l'autre", async () => {
    const { ca, cb, aEventId, bEventId, bEvent } = await fullySwapped();
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    // B intact, jamais réécrit ni supprimé, son écran jamais prévenu par la tâche de A.
    expect(b.mock.state.events.get(bEventId)).toEqual(bEvent);
    expect(scheduleWritesOn(from, bEventId)).toEqual([]);
    expect(collectedGroups(from)).not.toContain(g(s2));
    // A : un seul passage, neuf, sur l'écran 1 seulement ; aucun passage de A sur l'écran de B.
    const onS1 = campaignEventsOn(ca.id, g(s1));
    expect(onS1).toHaveLength(1);
    expect(onS1[0]!.displayGroupIds).toEqual([g(s1)]);
    expect(onS1[0]!.fromDt).toBe("2026-12-01 18:00:00");
    expect(campaignEventsOn(ca.id, g(s2))).toEqual([]);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([onS1[0]!.eventId]);
    // L'événement d'origine de A (pas enregistré chez A) est retiré par le ménage, jamais deux passages de A.
    expect(b.mock.state.events.has(aEventId)).toBe(false);

    // Synchro de B : sa ligne porte le numéro (supprimé) de A ; son événement d'origine est repris, pas doublé.
    const fromB = mark();
    await resync(cb.id, [s2.id], b.ctx.b, { startTime: "20:00", endTime: "22:00" });
    const onS2 = campaignEventsOn(cb.id, g(s2));
    expect(onS2.map((e) => e.eventId)).toEqual([bEventId]);
    expect(onS2[0]!.fromDt).toBe("2026-12-01 20:00:00");
    expect((await rowsOf(cb.id)).map((r) => r.xiboEventId)).toEqual([bEventId]);
    expect(collectedGroups(fromB)).not.toContain(g(s1));
    // A toujours intact après la synchro de B.
    expect(campaignEventsOn(ca.id, g(s1)).map((e) => e.eventId)).toEqual([onS1[0]!.eventId]);
    expect(anyCampaignEventsOn(g(s1))).toHaveLength(1);
    expect(anyCampaignEventsOn(g(s2))).toHaveLength(1);
  });

  it("suppression de A (filtres ignorés) : rien de B touché, aucune écriture sur l'écran de B ; la campagne B se resynchronise sans doublon", async () => {
    const { ca, cb, bEventId, bEvent } = await fullySwapped();
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();
    const j = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.get(bEventId)).toEqual(bEvent);
    expect(scheduleWritesOn(from, bEventId)).toEqual([]);
    expect(collectedGroups(from)).not.toContain(g(s2));
    expect(anyCampaignEventsOn(g(s1))).toEqual([]);
    expect(warned(`événement Xibo n° ${bEventId} enregistré en base`, "pas à nous")).toBe(true);
    await resync(cb.id, [s2.id], b.ctx.b);
    expect(anyCampaignEventsOn(g(s2)).map((e) => e.eventId)).toEqual([bEventId]);
  });

  it("écran retiré de la campagne A dont la ligne porte le numéro de B (filtres ignorés) : B intact, plus rien de A sur l'écran retiré", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const on3 = (await rowsOf(ca.id)).find((r) => r.displayGroupId === g(s3))!;
    const [eb] = await rowsOf(cb.id);
    // Seul le NUMÉRO est échangé (les groupes enregistrés restent).
    await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: -1 }).where(eq(campaignXiboEvents.id, on3.id));
    await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: on3.xiboEventId }).where(eq(campaignXiboEvents.id, eb!.id));
    await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: eb!.xiboEventId }).where(eq(campaignXiboEvents.id, on3.id));
    const bEvent = structuredClone(b.mock.state.events.get(eb!.xiboEventId)!);
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();
    await resync(ca.id, [s1.id]);
    expect(b.mock.state.events.get(eb!.xiboEventId)).toEqual(bEvent);
    expect(scheduleWritesOn(from, eb!.xiboEventId)).toEqual([]);
    expect(campaignEventsOn(ca.id, g(s3))).toEqual([]);
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    expect((await rowsOf(ca.id)).map((r) => r.displayGroupId)).toEqual([g(s1)]);
  });
});

// =====================================================================================

describe("QA T31b — même client, autre objet : la vérification par groupes d'écrans ne suffit pas", () => {
  it("deux campagnes de A sur le même écran, numéros échangés : la pause de A1 ne supprime pas le passage de A2 (filtres respectés puis ignorés)", async () => {
    const m = await makeMedia("Café", b.ids.A);
    const a1 = await createAndSync([m.id], [s1.id]);
    const a2 = await createAndSync([m.id], [s1.id], b.ctx.a, { name: "Soirée", startTime: "20:00", endTime: "22:00" });
    const [r1] = await rowsOf(a1.id);
    const [r2] = await rowsOf(a2.id);
    await swapRows(r1!, r2!);
    const a2Event = structuredClone(b.mock.state.events.get(r2!.xiboEventId)!);
    const from = mark();
    const paused = await runService(pauseCampaign(b.ctx.a, a1.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.get(r2!.xiboEventId)).toEqual(a2Event);
    expect(scheduleWritesOn(from, r2!.xiboEventId)).toEqual([]);
    expect(campaignEventsOn(a1.id, g(s1))).toEqual([]);
    expect(warned(`événement Xibo n° ${r2!.xiboEventId} enregistré en base`, "pas une campagne Xibo de cette campagne")).toBe(true);

    // Reprise de A1, Xibo qui ignore les filtres : A2 toujours intact, A1 un seul passage.
    b.mock.state.scheduleFiltersIgnored = true;
    const resumed = await runService(resumeCampaign(b.ctx.a, a1.id, { data, now: NOW }));
    expect(resumed.status, resumed.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.get(r2!.xiboEventId)).toEqual(a2Event);
    expect(campaignEventsOn(a1.id, g(s1))).toHaveLength(1);
    // Synchro de A2 : sa ligne porte le numéro (supprimé) de A1 ; il reprend son passage d'origine, sans doublon.
    await resync(a2.id, [s1.id], b.ctx.a, { name: "Soirée", startTime: "20:00", endTime: "22:00" });
    expect(campaignEventsOn(a2.id, g(s1)).map((e) => e.eventId)).toEqual([r2!.xiboEventId]);
    expect(anyCampaignEventsOn(g(s1))).toHaveLength(2);
  });

  it("règle élargie « nom tevee-campagne-<id de A>- » : campagne Xibo à ce nom rangée chez B, événement sur le SEUL écran de B, enregistré chez A → jamais touché (pause, synchro, suppression ; filtres ignorés)", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const s = b.mock.state;
    const ours = xiboCampaignsOf(ca.id)[0]!;
    const namedId = nextId(s, "campaign");
    const folderB = [...s.folders.values()].find((f) => f.text === clientFolderName(b.ids.B))!;
    s.campaigns.set(namedId, { ...structuredClone(ours), campaignId: namedId, name: `${campaignObjectPrefix(ca.id)}chez-b`, folderId: folderB.id });
    const foreignId = nextId(s, "event");
    const template = structuredClone([...s.events.values()].find((e) => e.displayGroupIds.includes(g(s2)) && e.eventTypeId === XIBO_EVENT_TYPE.campaign)!);
    s.events.set(foreignId, { ...template, eventId: foreignId, campaignId: namedId, displayGroupIds: [g(s2)] });
    const foreign = structuredClone(s.events.get(foreignId)!);
    s.scheduleFiltersIgnored = true;
    const from = mark();
    const put = async () =>
      b.handle.db.insert(campaignXiboEvents).values({ campaignId: ca.id, xiboEventId: foreignId, displayGroupId: g(s1) });
    await put();
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    await put();
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    await put();
    expect((await runService(deleteCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(s.events.get(foreignId)).toEqual(foreign);
    expect(scheduleWritesOn(from, foreignId)).toEqual([]);
    expect(collectedGroups(from)).not.toContain(g(s2));
    expect(warned(`événement Xibo n° ${foreignId} enregistré en base`, "groupes d'écrans")).toBe(true);
  });

  it("ligne de la campagne A qui porte le numéro du « toujours » de l'écran de A : ni la pause, ni la synchro, ni la suppression n'y touchent", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const always = [...b.mock.state.events.values()].find(
      (e) => e.eventTypeId === XIBO_EVENT_TYPE.layout && e.campaignId === s1.xiboCampaignId && e.displayGroupIds.includes(g(s1)),
    )!;
    expect(always).toBeDefined();
    const alwaysCopy = structuredClone(always);
    const [row] = await rowsOf(ca.id);
    await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: always.eventId }).where(eq(campaignXiboEvents.id, row!.id));
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    await b.handle.db.insert(campaignXiboEvents).values({ campaignId: ca.id, xiboEventId: always.eventId, displayGroupId: g(s1) });
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    await b.handle.db.insert(campaignXiboEvents).values({ campaignId: ca.id, xiboEventId: always.eventId, displayGroupId: g(s1) });
    expect((await runService(deleteCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(b.mock.state.events.get(always.eventId)).toEqual(alwaysCopy);
    expect(scheduleWritesOn(from, always.eventId)).toEqual([]);
    expect(anyCampaignEventsOn(g(s1))).toEqual([]);
  });
});

// =====================================================================================

describe("QA T31b — client désactivé (T32) avec des numéros croisés", () => {
  it("désactivation de A : le passage de B reste, rien de A à l'écran ; réconciliation sans faux écart ; fiche admin « tout est arrêté »", async () => {
    b.shift(NOW.getTime() - Date.now());
    const { ca, cb, bEventId, bEvent } = await fullySwapped();
    const from = mark();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(b.mock.state.events.get(bEventId)).toEqual(bEvent);
    expect(scheduleWritesOn(from, bEventId)).toEqual([]);
    expect(anyCampaignEventsOn(g(s1))).toEqual([]);
    expect(await rowsOf(ca.id)).toEqual([]);
    // B : sa ligne (numéro de A) reste chez B, sa campagne reste active.
    expect((await campaignRow(cb.id))!.status).toBe("active");

    const result = await reconcileScreens(b.deps);
    for (const s of [s1, s3]) {
      expect(result.outcomes.find((o) => o.screenId === s.id), s.id).toMatchObject({ status: "checked", drifts: 0 });
    }
    const stillShowing = (await b.handle.db.select().from(alerts)).filter(
      (a) => a.type === "reconcile_drift" && (a.details as { kind?: string }).kind === "inactive_client_still_showing",
    );
    expect(stillShowing).toEqual([]);
    // Écran de B : la base de B est fausse (sa ligne porte le numéro de A) → écarts honnêtes,
    // jamais au nom de A ; la synchro de B les répare.
    const bAlerts = (await b.handle.db.select().from(alerts)).filter((a) => a.type === "reconcile_drift" && a.resolved === false);
    expect(bAlerts.every((a) => a.clientId === b.ids.B)).toBe(true);
    await resync(cb.id, [s2.id], b.ctx.b);
    expect(anyCampaignEventsOn(g(s2)).map((e) => e.eventId)).toEqual([bEventId]);
    const again = await reconcileScreens(b.deps);
    for (const s of [s1, s3, s2]) {
      expect(again.outcomes.find((o) => o.screenId === s.id), s.id).toMatchObject({ status: "checked", drifts: 0 });
    }
    const state = await loadClientScreensState(b.ctx.admin, { id: b.ids.A, active: false }, NOW, { data });
    expect(state.kind).toBe("stopped");
  });
});

// =====================================================================================

describe("QA T31b — pannes au milieu et réponses perdues", () => {
  it("pause sur deux écrans : lecture OK, 1er DELETE OK puis 2e DELETE en panne → tâche en réessai, ligne du 2e gardée ; au réessai, retiré", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const rows = await rowsOf(ca.id);
    expect(rows).toHaveLength(2);
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500, skip: 1, times: 1 });
    const { job: j } = await pauseCampaign(b.ctx.a, ca.id, { data });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("pending");
    const left = await rowsOf(ca.id);
    expect(left).toHaveLength(1);
    expect(b.mock.state.events.has(left[0]!.xiboEventId)).toBe(true);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    for (const r of rows) expect(b.mock.state.events.has(r.xiboEventId)).toBe(false);
    expect(await rowsOf(ca.id)).toEqual([]);
    expect(warned("enregistré en base", "pas à nous")).toBe(false);
  });

  it("pause : DELETE appliqué par Xibo mais réponse perdue → au réessai, l'événement est « introuvable », oublié ; tâche réussie, rien d'autre supprimé", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const [row] = await rowsOf(ca.id);
    const before = snapshotEvents().filter((e) => e.eventId !== row!.xiboEventId);
    b.mock.control({ type: "http", path: `/api/schedule/${row!.xiboEventId}`, method: "DELETE", network: true, afterHandler: true, times: 1 });
    const j = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(snapshotEvents()).toEqual(before);
    expect(await rowsOf(ca.id)).toEqual([]);
    expect((await rowsOf(cb.id))).toHaveLength(1);
  });

  it("création : réponse de POST /schedule perdue → au réessai l'événement est repris (pas de doublon), même avec Xibo qui ignore les filtres", async () => {
    const mA = await makeMedia("Café", b.ids.A);
    await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    b.mock.state.scheduleFiltersIgnored = true;
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", network: true, afterHandler: true, times: 1 });
    const ca = await createAndSync([mA.id], [s1.id]);
    const onS1 = campaignEventsOn(ca.id, g(s1));
    expect(onS1).toHaveLength(1);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([onS1[0]!.eventId]);
    expect(anyCampaignEventsOn(g(s2))).toHaveLength(1);
  });

  it("réponse perdue après création ET numéro de cet événement déjà enregistré pour la campagne de B : un neuf est créé, le perdu retiré, un seul passage ; B se répare à sa synchro", async () => {
    const mA = await makeMedia("Café", b.ids.A);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const [rb] = await rowsOf(cb.id);
    const bEventId = rb!.xiboEventId;
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", network: true, afterHandler: true, times: 1 });
    const { campaign: ca, job: j } = await createCampaign(b.ctx.a, form([mA.id], [s1.id]), { data, now: NOW });
    // Premier essai : l'événement est créé dans Xibo, la réponse est perdue.
    for (let i = 0; i < 10 && (await job(j.id)).attempts === 0; i++) await runNextJob(b.deps, JOB_HANDLERS);
    const lost = anyCampaignEventsOn(g(s1));
    expect(lost).toHaveLength(1);
    // Base restaurée : la ligne de B porte (déjà) le numéro de l'événement perdu de A.
    await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: lost[0]!.eventId }).where(eq(campaignXiboEvents.id, rb!.id));
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const onS1 = anyCampaignEventsOn(g(s1));
    expect(onS1).toHaveLength(1);
    expect(onS1[0]!.eventId).not.toBe(lost[0]!.eventId);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([onS1[0]!.eventId]);
    // L'événement de B n'a jamais été touché ; la synchro de B oublie le numéro perdu et reprend le sien.
    expect(b.mock.state.events.has(bEventId)).toBe(true);
    await resync(cb.id, [s2.id], b.ctx.b);
    expect(anyCampaignEventsOn(g(s2)).map((e) => e.eventId)).toEqual([bEventId]);
    expect((await rowsOf(cb.id)).map((r) => r.xiboEventId)).toEqual([bEventId]);
  });
});

// =====================================================================================

describe("QA T31b — réponses de Xibo inattendues : jamais de double diffusion", () => {
  it("lignes en double identiques pour notre événement : reconnu, réécrit (PUT), pas recréé", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    rewriteSchedule((events) => events.flatMap((e) => [e, structuredClone(e)]));
    const from = mark();
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([`PUT /api/schedule/${row!.xiboEventId}`]);
    expect(since(from).filter((r) => r.method === "POST" && r.path === "/api/schedule")).toEqual([]);
  });

  it("lignes contradictoires au même numéro (l'une à nous, l'autre vers la campagne Xibo de B) : pas réécrit ; à la fin un seul passage de A sur son écran", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const [row] = await rowsOf(ca.id);
    const bXibo = (await campaignRow(cb.id))!.xiboCampaignId!;
    rewriteSchedule((events) =>
      events.flatMap((e) => (Number(e.eventId) === row!.xiboEventId ? [e, { ...e, campaignId: bXibo }] : [e])),
    );
    const from = mark();
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    expect(since(from).filter((r) => r.method === "PUT" && r.path === `/api/schedule/${row!.xiboEventId}`)).toEqual([]);
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    expect(anyCampaignEventsOn(g(s2))).toHaveLength(1);
  });

  it("displayGroups absent de TOUTES les lignes (forme de Xibo différente) : synchro puis pause, toujours au plus un passage de A, rien chez B", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id, s3.id]);
    const cb = await createAndSync([(await makeMedia("Bière", b.ids.B)).id], [s2.id], b.ctx.b);
    const bEvents = snapshotEvents().filter((e) => e.displayGroupIds.includes(g(s2)));
    rewriteSchedule((events) => events.map((e) => ({ ...e, displayGroups: undefined })));
    await resync(ca.id, [s1.id, s3.id], b.ctx.a, { startTime: "18:00" });
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    expect(campaignEventsOn(ca.id, g(s3))).toHaveLength(1);
    expect(campaignEventsOn(ca.id, g(s1))[0]!.fromDt).toBe("2026-12-01 18:00:00");
    expect(await rowsOf(ca.id)).toHaveLength(2);
    // Une deuxième synchro reste stable (pas d'accumulation).
    await resync(ca.id, [s1.id, s3.id], b.ctx.a, { startTime: "18:00" });
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    expect(campaignEventsOn(ca.id, g(s3))).toHaveLength(1);
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(campaignEventsOn(ca.id, g(s1))).toEqual([]);
    expect(campaignEventsOn(ca.id, g(s3))).toEqual([]);
    expect(snapshotEvents().filter((e) => e.displayGroupIds.includes(g(s2)))).toEqual(bEvents);
    expect(await rowsOf(cb.id)).toHaveLength(1);
  });

  // T31b constatait ici une DOUBLE DIFFUSION (type illisible → événement jugé
  // « pas à nous », un passage neuf créé, l'ancien laissé : le ménage filtrait
  // aussi par type). Décision T31c (`docs/decisions.md`) : un type absent ou
  // illisible ne décide plus ; l'événement est à nous par sa campagne Xibo et
  // ses groupes d'écrans → réécrit (PUT, type remis à « campagne »), un seul
  // passage, ligne au journal du worker signalant le type.
  it("type renvoyé en texte non numérique (« campaign ») : T31c, le même événement est réécrit, un seul passage, type signalé au journal", async () => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    rewriteSchedule((events) => events.map((e) => (Number(e.eventId) === row!.xiboEventId ? { ...e, eventTypeId: "campaign" } : e)));
    const from = mark();
    await resync(ca.id, [s1.id], b.ctx.a, { startTime: "18:00" });
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([`PUT /api/schedule/${row!.xiboEventId}`]);
    expect(since(from).filter((r) => r.method === "POST" && r.path === "/api/schedule")).toEqual([]);
    expect(b.mock.state.events.get(row!.xiboEventId)!.eventTypeId).toBe(XIBO_EVENT_TYPE.campaign);
    expect(warned(`événement Xibo n° ${row!.xiboEventId} enregistré en base`, "eventTypeId", '"campaign"')).toBe(true);
    expect(warned("enregistré en base", "pas à nous")).toBe(false);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([row!.xiboEventId]);
    expect(campaignEventsOn(ca.id, g(s1)).map((e) => e.eventId)).toEqual([row!.xiboEventId]);
    expect(anyCampaignEventsOn(g(s1))).toHaveLength(1);
  });
});

// =====================================================================================

describe("QA T31b — changement de designs (T31) et changement d'heure", () => {
  it("changement de designs : le même événement est réécrit vers la nouvelle campagne Xibo (PUT, pas de POST, pas de DELETE), ancienne campagne Xibo retirée", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const ca = await createAndSync([m1.id], [s1.id]);
    const [row] = await rowsOf(ca.id);
    const oldXibo = (await campaignRow(ca.id))!.xiboCampaignId!;
    const from = mark();
    const j = await runService(updateCampaign(b.ctx.a, ca.id, form([m1.id, m2.id], [s1.id]), { data, now: NOW }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    const newXibo = (await campaignRow(ca.id))!.xiboCampaignId!;
    expect(newXibo).not.toBe(oldXibo);
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([`PUT /api/schedule/${row!.xiboEventId}`]);
    expect(since(from).filter((r) => r.method === "POST" && r.path === "/api/schedule")).toEqual([]);
    expect(b.mock.state.events.get(row!.xiboEventId)!.campaignId).toBe(newXibo);
    expect(b.mock.state.campaigns.has(oldXibo)).toBe(false);
    expect(anyCampaignEventsOn(g(s1))).toHaveLength(1);
    expect(warned("enregistré en base", "pas à nous")).toBe(false);
    expect(warned("enregistré en base", "introuvable")).toBe(false);
  });

  it.each<[string, Partial<CampaignFormInput>, { fromDt: string; toDt: string }]>([
    [
      "tous les jours 01:00–04:00 autour du 25 octobre 2026 (heure en double comprise)",
      { frequency: "daily", startDate: "2026-10-24", endDate: "2026-10-26", startTime: "01:00", endTime: "04:00" },
      { fromDt: "2026-10-24 01:00:00", toDt: "2026-10-24 04:00:00" },
    ],
    [
      "une fois le 25 octobre 2026, 02:30–03:30",
      { frequency: "once", startDate: "2026-10-25", endDate: "2026-10-25", startTime: "02:30", endTime: "03:30" },
      { fromDt: "2026-10-25 02:30:00", toDt: "2026-10-25 03:30:00" },
    ],
    [
      "une fois du 24 au 26 octobre 2026, toute la journée",
      { frequency: "once", startDate: "2026-10-24", endDate: "2026-10-26", allDay: true, startTime: null, endTime: null },
      { fromDt: "2026-10-24 00:00:00", toDt: "2026-10-27 00:00:00" },
    ],
  ])("changement d'heure d'octobre (%s) : la réécriture de notre événement garde les mêmes dates", async (_t, patch, expected) => {
    const ca = await createAndSync([(await makeMedia("Café", b.ids.A)).id], [s1.id], b.ctx.a, patch);
    const [row] = await rowsOf(ca.id);
    const before = structuredClone(b.mock.state.events.get(row!.xiboEventId)!);
    expect({ fromDt: before.fromDt, toDt: before.toDt }).toEqual(expected);
    const from = mark();
    // Nom changé seulement : la synchro réécrit (PUT) le même événement.
    await resync(ca.id, [s1.id], b.ctx.a, { ...patch, name: "Nuit d'octobre" });
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([`PUT /api/schedule/${row!.xiboEventId}`]);
    expect(b.mock.state.events.get(row!.xiboEventId)).toEqual(before);
    expect(anyCampaignEventsOn(g(s1))).toHaveLength(1);
  });
});
