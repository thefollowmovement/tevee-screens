// T94 (reprise de T86 et T91) : la lecture du planning faite AVANT la
// modification ne dit pas clairement quel visuel l'événement montrait (lignes
// contradictoires). Avant T94, c'était traité comme un changement d'horaire
// seul : si Xibo ignorait le changement de visuel, l'ancien contenu, encore à
// l'écran, était effacé. Maintenant c'est un changement de visuel : seul le
// visuel demandé, relu clairement, autorise le ménage (règle de T91).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { alerts, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import type { XiboClient, XiboScheduleEvent } from "@/server/xibo";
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
let m1: typeof media.$inferSelect;
let m2: typeof media.$inferSelect;
let waits: number[];

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, scheduleRecheckMs: 7 });
  data = createDataAccess(b.handle.db);
  s1 = await prepare(b.ids.screen1, "Vitrine");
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
  startDate: "2026-12-01", endDate: "2026-12-31", mode: "replace", mediaIds: [m1.id], screenIds: [s1.id], ...patch,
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

/**
 * La lecture du planning d'AVANT les modifications (tous types) rend, pour
 * l'événement de la campagne, une ligne de plus qui vise le contenu actuel en
 * base (le visuel demandé) : deux lignes contradictoires, toutes deux à nous.
 * Les relectures d'après (filtrées par type) sont rendues telles quelles.
 */
function contradictoryBefore(id: string) {
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  const seen = { before: 0, second: 0 };
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
    const rows = await list(f);
    // Seconde relecture de T86 / T91 : la seule filtrée par écrans ET par type.
    if (f?.eventTypeId !== undefined && f.displayGroupIds !== undefined) seen.second++;
    if (f?.eventTypeId !== undefined || f?.displayGroupIds === undefined) return rows;
    seen.before++;
    const eventId = await eventOf(id);
    const current = (await rowOf(id)).xiboCampaignId!;
    return rows.flatMap((e) => (e.eventId === eventId && e.campaignId !== current ? [e, { ...e, campaignId: current } as Row] : [e]));
  });
  return seen;
}
/** L'événement vise encore l'ancien contenu, qui est complet. */
function expectOldShown(eventId: number, old: number) {
  expect(b.mock.state.events.get(eventId)).toMatchObject({ campaignId: old });
  const layoutIds = b.mock.state.campaigns.get(old)?.layoutIds ?? [];
  expect(layoutIds.length).toBeGreaterThan(0);
  for (const l of layoutIds) expect(b.mock.state.layouts.has(l)).toBe(true);
}

describe("T94 : visuel d'avant illisible (lignes contradictoires) = visuel changé", () => {
  it("changement de visuel ignoré par Xibo : l'ancien contenu n'est jamais effacé, la tâche finit en échec", async () => {
    const { id, old } = await created();
    const eventId = await eventOf(id);
    ignorePut();
    const seen = contradictoryBefore(id);
    const done = await edit(id, { mediaIds: [m2.id] }, () => expectOldShown(eventId, old));
    // Avant T94 : « à jour » et l'ancienne campagne Xibo effacée alors que l'écran la montrait.
    expect(done).toMatchObject({ status: "failed", attempts: 3, error: CAMPAIGN_MESSAGES.failed });
    expect(seen.before).toBe(3);
    expect(seen.second).toBe(3);
    expectOldShown(eventId, old);
    expect((await rowOf(id)).xiboPreviousCampaigns).toMatchObject([{ xiboCampaignId: old }]);
    expect(await openAlerts()).toHaveLength(1);
  });

  it("changement de visuel pris par Xibo : à jour du premier coup, aucune lecture ni attente de plus, ménage fait", async () => {
    const { id, old } = await created();
    const seen = contradictoryBefore(id);
    const done = await edit(id, { mediaIds: [m2.id] });
    expect(done).toMatchObject({ status: "succeeded", attempts: 0, error: null });
    expect(done.steps.find((s) => s.key === "cleanup")?.status).toBe("succeeded");
    expect(waits).toEqual([]);
    expect(seen).toEqual({ before: 1, second: 0 });
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect((await rowOf(id)).xiboPreviousCampaigns).toEqual([]);
  });

  it("horaire seul, lignes d'avant toutes au visuel demandé : comportement inchangé, aucune lecture ni attente de plus", async () => {
    const { id, old } = await created();
    const seen = contradictoryBefore(id);
    const done = await edit(id, { startTime: "08:00", endTime: "09:00" });
    expect(done).toMatchObject({ status: "succeeded", attempts: 0, error: null });
    expect(done.steps.find((s) => s.key === "cleanup")?.status).toBe("succeeded");
    expect(waits).toEqual([]);
    expect(seen).toEqual({ before: 1, second: 0 });
    expect((await rowOf(id)).xiboCampaignId).toBe(old);
  });
});
