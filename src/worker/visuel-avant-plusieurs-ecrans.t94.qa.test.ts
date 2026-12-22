// QA T94 (point 6) : `verifyUpdates`, lecture d'avant illisible sur UN SEUL
// des écrans d'une campagne, ancien visuel d'une seule ligne illisible, et
// changement d'horaire seul sur plusieurs écrans (aucune lecture ni attente de
// plus). Banc repris de visuel-avant-illisible.t94.test.ts.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { alerts, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

type Form = Partial<CampaignFormInput>;
type Row = XiboScheduleEvent;
type Filter = Parameters<XiboClient["listScheduleEvents"]>[0];

const NOW = new Date("2026-10-01T10:00:00Z");
let b: Bench;
let data: DataAccess;
let s1: typeof screens.$inferSelect;
let s3: typeof screens.$inferSelect;
let m1: typeof media.$inferSelect;
let m2: typeof media.$inferSelect;
let waits: number[];

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, scheduleRecheckMs: 7 });
  data = createDataAccess(b.handle.db);
  s1 = await prepare(b.ids.screen1, "Vitrine");
  s3 = await prepare(b.ids.screen3, "Caisse");
  m1 = await makeMedia("Promo café");
  m2 = await makeMedia("Menu midi");
  waits = [];
  b.deps.sleep = async (ms) => void waits.push(ms);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runAll(afterEachRun: () => unknown = () => undefined, max = 40) {
  for (let i = 0; i < max; i++) {
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
    await afterEachRun();
  }
  throw new Error("file de tâches jamais vide");
}
async function prepare(screenId: string, name: string, clientId = b.ids.A) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}
async function makeMedia(name: string, clientId = b.ids.A) {
  const id = nextId(b.mock.state, "media");
  b.mock.state.media.set(id, {
    mediaId: id, name: `tevee-media-${name}`, mediaType: "image", storedAs: `${id}.bin`, fileName: name, fileSize: 10,
    duration: 10, retired: 0, folderId: 1, tags: null, contentType: "image/png", bytes: new Uint8Array([1]),
  });
  const values = { clientId, name, type: "image" as const, sizeBytes: 10, mimeType: "image/png", xiboMediaId: id };
  return (await b.handle.db.insert(media).values(values).returning())[0]!;
}

const form = (patch: Form = {}): CampaignFormInput => ({
  name: "Happy hour", frequency: "daily", allDay: false, startTime: "17:00", endTime: "19:00",
  startDate: "2026-12-01", endDate: "2026-12-31", mode: "replace", mediaIds: [m1.id], screenIds: [s1.id, s3.id], ...patch,
});
const rowOf = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const eventOf = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).find(
    (e) => e.displayGroupId === s1.xiboDisplayGroupId,
  )!.xiboEventId;
const openAlerts = async () => (await b.handle.db.select().from(alerts)).filter((a) => !a.resolved && a.type === "job_failed");

async function created() {
  const { campaign: c } = await createCampaign(b.ctx.a, form(), { data, now: NOW });
  await runAll();
  return { id: c.id, old: (await rowOf(c.id)).xiboCampaignId! };
}
async function edit(id: string, patch: Form, afterEachRun?: () => unknown) {
  const { job } = await updateCampaign(b.ctx.a, id, form(patch), { data, now: NOW });
  await runAll(afterEachRun);
  return (await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id)))[0]!;
}
/** Xibo répond `[]` (200) sans appliquer la modification. */
const ignorePut = () => b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", body: "[]", contentType: "application/json" });
const eventOn = async (id: string, screen: typeof screens.$inferSelect) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).find(
    (e) => e.displayGroupId === screen.xiboDisplayGroupId,
  )!.xiboEventId;
/** Xibo répond `[]` (200) sans appliquer la modification de CET événement seulement. */
const ignorePutOf = (eventId: number) =>
  b.mock.control({ type: "http", path: `/api/schedule/${eventId}`, method: "PUT", body: "[]", contentType: "application/json" });

/**
 * Lecture du planning d'AVANT (tous types, filtrée par écrans) : `change`
 * transforme la ligne de l'événement de la campagne sur `screen` (et lui
 * seul). Les relectures d'après (filtrées par type) sont rendues telles quelles.
 */
function beforeOf(id: string, screen: typeof screens.$inferSelect, change: (row: Row, current: number) => Row[]) {
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  const seen = { before: 0, second: 0 };
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
    const rows = await list(f);
    if (f?.eventTypeId !== undefined && f.displayGroupIds !== undefined) seen.second++;
    if (f?.eventTypeId !== undefined || f?.displayGroupIds === undefined) return rows;
    seen.before++;
    const eventId = await eventOn(id, screen);
    const current = (await rowOf(id)).xiboCampaignId!;
    return rows.flatMap((e) => (e.eventId === eventId && e.campaignId !== current ? change(e, current) : [e]));
  });
  return seen;
}
const contradictory = (e: Row, current: number) => [e, { ...e, campaignId: current } as Row];
const illegible = (e: Row) => [{ ...e, campaignId: "illisible" } as unknown as Row];

/** L'écran a au moins un événement de campagne (hors « toujours »), et chacun vise un contenu complet. */
function expectScreenNotEmpty(screen: typeof screens.$inferSelect) {
  const rows = [...b.mock.state.events.values()].filter(
    (e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign && e.displayGroupIds.includes(screen.xiboDisplayGroupId!),
  );
  expect(rows.length).toBeGreaterThan(0);
  for (const e of rows) {
    const layoutIds = b.mock.state.campaigns.get(Number(e.campaignId))?.layoutIds ?? [];
    expect(layoutIds.length).toBeGreaterThan(0);
    for (const l of layoutIds) expect(b.mock.state.layouts.has(l)).toBe(true);
  }
}
function expectOldShown(eventId: number, old: number) {
  expect(b.mock.state.events.get(eventId)).toMatchObject({ campaignId: old });
  const layoutIds = b.mock.state.campaigns.get(old)?.layoutIds ?? [];
  expect(layoutIds.length).toBeGreaterThan(0);
  for (const l of layoutIds) expect(b.mock.state.layouts.has(l)).toBe(true);
}

describe("QA T94 (6) : deux écrans, lecture d'avant illisible sur un seul", () => {
  it("contradictoire sur l'écran 1, changement de visuel ignoré par Xibo sur l'écran 1 seulement : ancien contenu jamais effacé", async () => {
    const { id, old } = await created();
    const e1 = await eventOn(id, s1);
    const e3 = await eventOn(id, s3);
    ignorePutOf(e1);
    const seen = beforeOf(id, s1, contradictory);
    const done = await edit(id, { mediaIds: [m2.id] }, () => expectOldShown(e1, old));
    expect(done).toMatchObject({ status: "failed", error: CAMPAIGN_MESSAGES.failed });
    expectOldShown(e1, old);
    // L'écran 3 a bien pris le nouveau visuel.
    expect(b.mock.state.events.get(e3)?.campaignId).not.toBe(old);
    expect(seen.second).toBeGreaterThan(0);
    expect((await rowOf(id)).xiboPreviousCampaigns).toMatchObject([{ xiboCampaignId: old }]);
    expect(await openAlerts()).toHaveLength(1);
  });

  it("contradictoire sur l'écran 3, changement de visuel ignoré sur l'écran 3 : idem (l'ordre des écrans n'y change rien)", async () => {
    const { id, old } = await created();
    const e3 = await eventOn(id, s3);
    ignorePutOf(e3);
    beforeOf(id, s3, contradictory);
    const done = await edit(id, { mediaIds: [m2.id] }, () => expectOldShown(e3, old));
    expect(done).toMatchObject({ status: "failed", error: CAMPAIGN_MESSAGES.failed });
    expectOldShown(e3, old);
  });

  it("contradictoire sur l'écran 1, Xibo prend tout : à jour du premier coup, aucune lecture ni attente de plus, ménage fait", async () => {
    const { id, old } = await created();
    const seen = beforeOf(id, s1, contradictory);
    const done = await edit(id, { mediaIds: [m2.id] });
    expect(done).toMatchObject({ status: "succeeded", attempts: 0, error: null });
    expect(done.steps.find((s) => s.key === "cleanup")?.status).toBe("succeeded");
    expect(waits).toEqual([]);
    expect(seen).toEqual({ before: 1, second: 0 });
    expect(b.mock.state.campaigns.has(old)).toBe(false);
  });

  it("une seule ligne d'avant, visuel illisible, PUT ignoré : l'écran n'est jamais vidé (événement recréé ou ancien gardé)", async () => {
    // Une ligne au visuel illisible n'est pas reconnue comme l'événement enregistré (T31b) : il est
    // recréé au nouveau visuel. Ce qui compte : à chaque étape, l'écran 1 a un événement « campagne »
    // dont le contenu existe encore dans Xibo.
    const { id } = await created();
    ignorePutOf(await eventOn(id, s1));
    beforeOf(id, s1, illegible);
    const done = await edit(id, { mediaIds: [m2.id] }, () => expectScreenNotEmpty(s1));
    expect(done.status).toBe("succeeded");
    expectScreenNotEmpty(s1);
    expectScreenNotEmpty(s3);
  });

  it("horaire seul sur deux écrans, lectures d'avant normales : à jour, aucune lecture ni attente de plus, même visuel", async () => {
    const { id, old } = await created();
    const seen = beforeOf(id, s1, (e) => [e]);
    const done = await edit(id, { startTime: "08:00", endTime: "09:00" });
    expect(done).toMatchObject({ status: "succeeded", attempts: 0, error: null });
    expect(waits).toEqual([]);
    expect(seen).toEqual({ before: 1, second: 0 });
    expect((await rowOf(id)).xiboCampaignId).toBe(old);
    for (const s of [s1, s3]) expect(b.mock.state.events.get(await eventOn(id, s))?.campaignId).toBe(old);
  });

  it("horaire seul ignoré par Xibo sur un écran : toujours prouvé comme avant (T86), visuel jamais touché", async () => {
    const { id, old } = await created();
    const e3 = await eventOn(id, s3);
    ignorePutOf(e3);
    const done = await edit(id, { startTime: "08:00", endTime: "09:00" });
    expect(done).toMatchObject({ status: "failed" });
    expect(b.mock.state.campaigns.has(old)).toBe(true);
    for (const s of [s1, s3]) expect(b.mock.state.events.get(await eventOn(id, s))?.campaignId).toBe(old);
  });
});
