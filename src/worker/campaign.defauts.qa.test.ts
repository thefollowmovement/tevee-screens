// QA T09b — défauts D1 et D2 (reproduction de la QA, corrigés au tour 2) : cas limites de sync_campaign contre le Xibo simulé (enchaînements rapides,
// pannes au milieu, campagne en pause, copie, suppression jamais synchronisée).
//
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  pauseCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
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

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const row = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];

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

describe("QA T09b — défauts", () => {
  it("D1 : pause dont la synchro a échoué, puis nouveau clic sur Pause quand Xibo répond : les passages doivent être retirés", async () => {
    const c = await createAndSync();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 503 });
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    const failed = await job(p!.id);
    console.log("MESSAGE ECHEC:", failed.status, failed.error);
    expect(failed.status).toBe("failed");
    b.mock.clearFaults();
    const again = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    // Attendu : une nouvelle tâche (ou une relance) qui retire les passages. Obtenu : job null, campagne toujours diffusée.
    expect(again.job).not.toBeNull();
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(0);
  });

  it("D2 : le message d'un échec DÉFINITIF ne doit pas annoncer « Nouvel essai automatique »", async () => {
    b.mock.control({ type: "http", path: "/api/campaign", method: "POST", status: 500 });
    const { job: j } = await createCampaign(b.ctx.a, form(), opts());
    await runAll();
    const done = await job(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).not.toMatch(/nouvel essai automatique/i);
  });
});
