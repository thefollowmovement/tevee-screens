// T09b : tâche sync_campaign contre le Xibo simulé — création, modification
// (mêmes événements), écrans ajoutés/retirés, médias changés, pause/reprise,
// suppression, reprise après interruption, changement d'heure du 25/10/2026.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { AccessDeniedError, createDataAccess, type Campaign, type DataAccess } from "@/server/auth";
import { toXiboSchedule } from "@/server/campaigns";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { assignScreen } from "@/server/screens/assignment";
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
  await b?.close();
});
afterAll(closeSharedDatabase);

const NOW = new Date("2026-10-01T10:00:00Z");
const opts = () => ({ data, now: NOW });
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup/i;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const row = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const recorded = async (id: string) =>
  b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));

async function runAll(maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, b.ids.A, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string, type: "image" | "video" = "image") {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: type,
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: type === "video" ? 30 : 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: type === "video" ? "video/mp4" : "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name, type, sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

const eventsOfCampaign = (xiboCampaignId: number | null) =>
  [...b.mock.state.events.values()].filter((e) => e.campaignId === xiboCampaignId);
const ourCampaigns = (campaignId: string) =>
  [...b.mock.state.campaigns.values()].filter((c) => (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)));
const ourLayouts = (campaignId: string) =>
  [...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(campaignObjectPrefix(campaignId)));
/**
 * T22 : média diffusé par un layout de campagne. Depuis T22 le layout diffuse
 * une playlist dédiée (`type=playlist`) qui contient le média et lui seul.
 */
const mediaOfLayout = (l: { sourceType: string; sourceId: number }) => {
  if (l.sourceType !== "playlist") return undefined;
  const widgets = [...b.mock.state.widgets.values()].filter((w) => w.playlistId === l.sourceId);
  return widgets.length === 1 && widgets[0]!.mediaIds.length === 1 ? widgets[0]!.mediaIds[0] : undefined;
};

interface Setup {
  s1: typeof screens.$inferSelect;
  s3: typeof screens.$inferSelect;
  m1: typeof media.$inferSelect;
  m2: typeof media.$inferSelect;
}
let setup: Setup;
beforeEach(async () => {
  const s1 = await prepare(b.ids.screen1, "Vitrine");
  const s3 = await prepare(b.ids.screen3, "Caisse");
  setup = { s1, s3, m1: await makeMedia("Promo café"), m2: await makeMedia("Croissants", "video") };
});

const form = (patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
  name: "Happy hour",
  frequency: "daily",
  allDay: false,
  startTime: "17:00",
  endTime: "19:00",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
  mediaIds: [setup.m1.id, setup.m2.id],
  screenIds: [setup.s1.id, setup.s3.id],
  ...patch,
});

async function createAndSync(patch: Partial<CampaignFormInput> = {}) {
  const { campaign, job: j } = await createCampaign(b.ctx.a, form(patch), opts());
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await row(campaign.id))!;
}

describe("sync_campaign contre le Xibo simulé", () => {
  it("création : 2 layouts, 1 campagne Xibo, 1 événement par écran avec les bons horaires", async () => {
    const c = await createAndSync();
    const layouts = ourLayouts(c.id);
    expect(layouts).toHaveLength(2);
    expect(layouts.map(mediaOfLayout).sort()).toEqual([setup.m1.xiboMediaId, setup.m2.xiboMediaId].sort());
    expect(layouts.every((l) => l.publishedStatusId === 1)).toBe(true);
    const [xc] = ourCampaigns(c.id);
    expect(ourCampaigns(c.id)).toHaveLength(1);
    expect(xc!.layoutIds).toEqual(c.xiboLayoutIds);
    expect(c.xiboCampaignId).toBe(xc!.campaignId);
    const events = eventsOfCampaign(c.xiboCampaignId);
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.displayGroupIds).sort()).toEqual(
      [[setup.s1.xiboDisplayGroupId], [setup.s3.xiboDisplayGroupId]].sort(),
    );
    for (const e of events) {
      expect(e).toMatchObject({
        eventTypeId: 5,
        isPriority: 1,
        fromDt: "2026-12-01 17:00:00",
        toDt: "2026-12-01 19:00:00",
        recurrenceType: "Day",
        recurrenceDetail: 1,
        recurrenceRange: "2026-12-31 23:59:59",
        syncTimezone: 0,
      });
    }
    expect((await recorded(c.id)).map((e) => e.xiboEventId).sort()).toEqual(events.map((e) => e.eventId).sort());
  });

  it("modification d'horaire : mêmes événements (PUT), valeurs mises à jour", async () => {
    const c = await createAndSync();
    const before = eventsOfCampaign(c.xiboCampaignId).map((e) => e.eventId).sort();
    await updateCampaign(b.ctx.a, c.id, form({ startTime: "18:00", endTime: "20:00", mode: "rotation" }), opts());
    await runAll();
    const after = eventsOfCampaign(c.xiboCampaignId);
    expect(after.map((e) => e.eventId).sort()).toEqual(before);
    for (const e of after) expect(e).toMatchObject({ fromDt: "2026-12-01 18:00:00", toDt: "2026-12-01 20:00:00", isPriority: 0 });
    expect(ourLayouts(c.id)).toHaveLength(2);
  });

  it("écran retiré puis ajouté : suppression puis création de son seul événement", async () => {
    const c = await createAndSync();
    const keep = eventsOfCampaign(c.xiboCampaignId).find((e) => e.displayGroupIds[0] === setup.s1.xiboDisplayGroupId)!;
    await updateCampaign(b.ctx.a, c.id, form({ screenIds: [setup.s1.id] }), opts());
    await runAll();
    expect(eventsOfCampaign(c.xiboCampaignId).map((e) => e.eventId)).toEqual([keep.eventId]);
    expect(await recorded(c.id)).toHaveLength(1);
    await updateCampaign(b.ctx.a, c.id, form(), opts());
    await runAll();
    const events = eventsOfCampaign(c.xiboCampaignId);
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.eventId)).toContain(keep.eventId);
  });

  it("médias changés : nouveau contenu, événements basculés par PUT, ancien contenu supprimé", async () => {
    const c = await createAndSync();
    const eventIds = eventsOfCampaign(c.xiboCampaignId).map((e) => e.eventId).sort();
    const m3 = await makeMedia("Tarte");
    await updateCampaign(b.ctx.a, c.id, form({ mediaIds: [m3.id] }), opts());
    await runAll();
    const after = (await row(c.id))!;
    expect(after.xiboCampaignId).not.toBe(c.xiboCampaignId);
    expect(b.mock.state.campaigns.has(c.xiboCampaignId!)).toBe(false);
    for (const id of c.xiboLayoutIds) expect(b.mock.state.layouts.has(id)).toBe(false);
    expect(ourCampaigns(c.id)).toHaveLength(1);
    expect(ourLayouts(c.id).map(mediaOfLayout)).toEqual([m3.xiboMediaId]);
    expect(eventsOfCampaign(after.xiboCampaignId).map((e) => e.eventId).sort()).toEqual(eventIds);
  });

  it("pause : événements retirés, campagne et contenu gardés ; reprise : événements recréés", async () => {
    const c = await createAndSync();
    await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(0);
    expect(await recorded(c.id)).toHaveLength(0);
    expect((await row(c.id))?.status).toBe("paused");
    expect(ourCampaigns(c.id)).toHaveLength(1);
    await resumeCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(2);
    expect(ourCampaigns(c.id)).toHaveLength(1);
  });

  it("suppression : événements, campagne Xibo, layouts, puis la ligne en base", async () => {
    const c = await createAndSync();
    const { job: j } = await deleteCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(0);
    expect(ourCampaigns(c.id)).toHaveLength(0);
    expect(ourLayouts(c.id)).toHaveLength(0);
    expect(await row(c.id)).toBeUndefined();
  });

  it("reprise après interruption (réponse perdue à la création d'un événement) : pas de doublon", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { campaign, job: j } = await createCampaign(b.ctx.a, form(), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const c = (await row(campaign.id))!;
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(2);
    expect(await recorded(c.id)).toHaveLength(2);
    expect(ourCampaigns(c.id)).toHaveLength(1);
    expect(ourLayouts(c.id)).toHaveLength(2);
  });

  it("réponse perdue à la création d'un événement puis pause avant la relance : aucun événement ne reste", async () => {
    const c = await createAndSync({ screenIds: [setup.s1.id] });
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    await updateCampaign(b.ctx.a, c.id, form(), opts());
    await runNextJob(b.deps, JOB_HANDLERS);
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(2);
    expect(await recorded(c.id)).toHaveLength(1);
    await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(0);
    expect(await recorded(c.id)).toHaveLength(0);
  });

  it("réponse perdue à la création d'un événement puis écran retiré avant la relance : son événement est supprimé", async () => {
    const c = await createAndSync({ screenIds: [setup.s1.id] });
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    await updateCampaign(b.ctx.a, c.id, form(), opts());
    await runNextJob(b.deps, JOB_HANDLERS);
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(2);
    await updateCampaign(b.ctx.a, c.id, form({ screenIds: [setup.s1.id] }), opts());
    await runAll();
    const events = eventsOfCampaign(c.xiboCampaignId);
    expect(events).toHaveLength(1);
    expect(events[0]!.displayGroupIds).toEqual([setup.s1.xiboDisplayGroupId]);
  });

  it("événement non enregistré sur l'ancien contenu : retiré avant la suppression de l'ancien contenu, sans toucher aux autres", async () => {
    const other = await createAndSync({ name: "Brunch" });
    const c = await createAndSync({ screenIds: [setup.s1.id] });
    const otherEvents = eventsOfCampaign(other.xiboCampaignId).map((e) => e.eventId).sort();
    const always = [...b.mock.state.events.values()].filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.layout).map((e) => e.eventId);
    expect(always.length).toBeGreaterThan(0);
    // Créé dans Xibo mais jamais enregistré chez nous (réponse perdue), sur le contenu actuel.
    const lost = await b.deps.xibo.createScheduleEvent({
      ...toXiboSchedule(c as Campaign),
      eventTypeId: XIBO_EVENT_TYPE.campaign,
      campaignId: c.xiboCampaignId!,
      displayGroupIds: [setup.s3.xiboDisplayGroupId!],
      displayOrder: 0,
    });
    const from = b.mock.requests().length;
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ mediaIds: [setup.m2.id], screenIds: [setup.s1.id] }), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const calls = b.mock.requests().slice(from).map((r) => `${r.method} ${r.path}`);
    const deleteLost = calls.indexOf(`DELETE /api/schedule/${lost.eventId}`);
    expect(deleteLost).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf(`DELETE /api/campaign/${c.xiboCampaignId}`)).toBeGreaterThan(deleteLost);
    expect(b.mock.state.events.has(lost.eventId)).toBe(false);
    // L'autre campagne et les événements « toujours » des écrans n'ont pas bougé.
    expect(eventsOfCampaign(other.xiboCampaignId).map((e) => e.eventId).sort()).toEqual(otherEvents);
    for (const id of always) expect(b.mock.state.events.has(id)).toBe(true);
  });

  it("reprise après interruption (réponse perdue à la création de la campagne Xibo) : pas de doublon", async () => {
    b.mock.control({ type: "http", path: "/api/campaign", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { campaign, job: j } = await createCampaign(b.ctx.a, form(), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(ourCampaigns(campaign.id)).toHaveLength(1);
    expect(ourLayouts(campaign.id)).toHaveLength(2);
  });

  it("échec définitif : message clair pour le commerçant, sans jargon", async () => {
    b.mock.control({ type: "http", path: "/api/campaign", method: "POST", status: 500 });
    const { job: j } = await createCampaign(b.ctx.a, form(), opts());
    await runAll();
    const done = await job(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).not.toMatch(JARGON);
  });

  it("isolation : une tâche d'un autre client visant cette campagne ne touche à rien", async () => {
    const c = await createAndSync();
    await b.handle.db.update(campaigns).set({ deletingAt: new Date() }).where(eq(campaigns.id, c.id));
    // Le client B ne peut pas créer cette tâche lui-même…
    await expect(
      data.jobs.create(b.ctx.b, { type: "sync_campaign", payload: { campaignId: c.id } }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    // … et une tâche de B (écrite en base) visant la campagne de A ne fait rien.
    const [j] = await b.handle.db
      .insert(jobs)
      .values({ clientId: b.ids.B, type: "sync_campaign", createdByRole: "client", payload: { campaignId: c.id } })
      .returning();
    await runAll();
    expect((await job(j!.id)).status).not.toBe("running");
    expect(await row(c.id)).toBeDefined();
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(2);
    expect(ourCampaigns(c.id)).toHaveLength(1);
  });

  it("quotidienne qui traverse le changement d'heure du 25/10/2026 : heures murales envoyées telles quelles", async () => {
    const c = await createAndSync({ startDate: "2026-10-20", endDate: "2026-10-31", startTime: "08:00", endTime: "10:00" });
    for (const e of eventsOfCampaign(c.xiboCampaignId)) {
      expect(e).toMatchObject({
        fromDt: "2026-10-20 08:00:00",
        toDt: "2026-10-20 10:00:00",
        recurrenceType: "Day",
        recurrenceRange: "2026-10-31 23:59:59",
        syncTimezone: 0,
      });
    }
  });
});
