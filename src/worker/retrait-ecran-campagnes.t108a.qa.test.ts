// T108a QA : parcours complet contre le Xibo simulé (base PGlite, worker réel).
// Campagne terminée → retrait de l'écran → tâche de libération → attribution à
// B ; puis suppression de la campagne par A : la tâche ne plante pas et retire
// ses passages. Dates fixes, horloge du banc décalée (règle T38).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, ScreenInCampaignsError, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignScreens, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
/** Jeudi 10 décembre 2026, 11:00 à Paris. */
const NOW = new Date("2026-12-10T10:00:00Z");
/** Dimanche 20 décembre 2026 : la campagne (fin le 12) est terminée. */
const LATER = new Date("2026-12-20T10:00:00Z");

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  at(NOW);
});
afterEach(async () => {
  vi.useRealTimers();
  await b?.close();
});
afterAll(closeSharedDatabase);

/** La garde lit `new Date()` : on fige `Date` (et le banc suit sans décalage). */
function at(date: Date) {
  vi.useFakeTimers({ toFake: ["Date"], now: date });
  b.shift(0);
}

type ScreenRow = typeof screens.$inferSelect;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const storage = () => ({ data, storageDir: b.deps.config.storageDir });

async function runAll(maxRuns = 150) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
  throw new Error("trop de tâches : boucle ?");
}

const campaignEventsOn = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId) && e.eventTypeId === XIBO_EVENT_TYPE.campaign);
const failedJobs = async () => (await b.handle.db.select().from(jobs)).filter((j) => j.status === "failed");

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, storage());
  await runAll();
  return screenRow(screenId);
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

const form = (mediaId: string, screenIds: string[], patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
  name: "Noël <b>&</b>",
  frequency: "daily",
  allDay: true,
  startTime: null,
  endTime: null,
  startDate: "2026-12-01",
  endDate: "2026-12-12",
  mode: "replace",
  mediaIds: [mediaId],
  screenIds,
  ...patch,
});

let s1: ScreenRow;
let s3: ScreenRow;
let mA: typeof media.$inferSelect;
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  mA = await makeMedia("Promo", b.ids.A);
});

describe("T108a QA : parcours contre le Xibo simulé", () => {
  it("campagne encore en cours : retrait refusé et nommé ; terminée : retrait, libération, attribution à B, puis suppression par A sans plantage", async () => {
    const { campaign } = await createCampaign(b.ctx.a, form(mA.id, [s1.id, s3.id]), { data, now: NOW });
    await runAll();
    expect(campaignEventsOn(s1.xiboDisplayGroupId!)).toHaveLength(1);

    // En cours : refus qui la nomme.
    const refused = await unassignScreen(b.ctx.admin, s1.id, storage()).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(ScreenInCampaignsError);
    expect((refused as Error).message).toContain("Noël <b>&</b>");

    // Terminée : retrait accepté, tâche de libération, puis attribution à B.
    at(LATER);
    await unassignScreen(b.ctx.admin, s1.id, storage());
    await runAll();
    const links = await b.handle.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, campaign.id));
    expect(links.map((l) => l.screenId)).toEqual([s3.id]);
    await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Comptoir B", storage());
    await runAll();
    const moved = await screenRow(s1.id);
    expect(moved.clientId).toBe(b.ids.B);
    expect(await failedJobs()).toEqual([]);

    // B ne voit jamais la campagne de A.
    const listB = await data.campaigns.list(b.ctx.b);
    expect(JSON.stringify(listB)).not.toContain("Noël");

    // A supprime sa campagne terminée : la tâche ne plante pas et retire ses passages enregistrés.
    await deleteCampaign(b.ctx.a, campaign.id, { data, now: LATER });
    await runAll();
    expect(await failedJobs()).toEqual([]);
    expect(await b.handle.db.select().from(campaigns).where(eq(campaigns.id, campaign.id))).toEqual([]);
    expect(await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id))).toEqual([]);
    expect(campaignEventsOn(s3.xiboDisplayGroupId!)).toEqual([]);
    // Aucun passage de la campagne de A ne reste sur l'écran désormais chez B.
    if (moved.xiboDisplayGroupId !== null) {
      const xiboIdsOfA = new Set([campaign.xiboCampaignId].filter((x): x is number => x !== null && x !== undefined));
      expect(campaignEventsOn(moved.xiboDisplayGroupId).filter((e) => e.campaignId !== null && xiboIdsOfA.has(e.campaignId))).toEqual([]);
    }
  }, 60_000);

  it("campagne en suppression, Xibo en panne : le retrait reste refusé tant que le passage est enregistré ; Xibo revenu, la suppression passe et l'écran part", async () => {
    const { campaign } = await createCampaign(b.ctx.a, form(mA.id, [s1.id, s3.id], { endDate: "2027-01-31" }), { data, now: NOW });
    await runAll();
    b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });
    await deleteCampaign(b.ctx.a, campaign.id, { data, now: NOW });
    await runNextJob(b.deps, JOB_HANDLERS);
    const refused = await unassignScreen(b.ctx.admin, s1.id, storage()).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(ScreenInCampaignsError);
    expect((await screenRow(s1.id)).clientId).toBe(b.ids.A);

    b.mock.clearFaults();
    await runAll();
    expect(campaignEventsOn(s1.xiboDisplayGroupId!)).toEqual([]);
    await unassignScreen(b.ctx.admin, s1.id, storage());
    await runAll();
    expect((await screenRow(s1.id)).clientId).toBeNull();
  }, 60_000);
});
