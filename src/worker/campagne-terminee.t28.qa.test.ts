// T28 — QA : parcours complet contre le Xibo simulé. Campagne créée et
// diffusée, mise en pause (événements retirés), date de fin passée, reprise
// refusée → aucune tâche, aucun appel au simulé ; dates corrigées puis
// « Enregistrer et diffuser » (modification + reprise, comme l'action du
// formulaire) → événements de nouveau présents dans le simulé, avec les
// nouvelles dates. Variante : panne passagère du simulé à la remise en place.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, ValidationError, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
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

const ENDED_FR = "Cette campagne est terminée\u00a0: changez ses dates pour la diffuser à nouveau.";
const CREATED_AT = new Date("2026-10-01T10:00:00Z");
const AFTER_END = new Date("2026-10-20T10:00:00Z");

const row = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const allJobs = () => b.handle.db.select().from(jobs);

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, b.ids.A, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string) {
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
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

const eventsOf = (xiboCampaignId: number | null) =>
  [...b.mock.state.events.values()].filter((e) => e.campaignId === xiboCampaignId);

let form: (patch?: Partial<CampaignFormInput>) => CampaignFormInput;
beforeEach(async () => {
  const s1 = await prepare(b.ids.screen1, "Vitrine");
  const s3 = await prepare(b.ids.screen3, "Caisse");
  const m1 = await makeMedia("Promo café");
  form = (patch = {}) => ({
    name: "Soldes d'automne",
    frequency: "daily",
    weekdays: [],
    allDay: false,
    startTime: "17:00",
    endTime: "19:00",
    startDate: "2026-10-05",
    endDate: "2026-10-10",
    mode: "replace",
    mediaIds: [m1.id],
    screenIds: [s1.id, s3.id],
    ...patch,
  });
});

/** Campagne diffusée puis mise en pause : plus aucun événement dans le simulé. */
async function pausedInMock() {
  const { campaign } = await createCampaign(b.ctx.a, form(), { data, now: CREATED_AT });
  await runAll();
  const created = await row(campaign.id);
  expect(eventsOf(created.xiboCampaignId)).toHaveLength(2);
  await pauseCampaign(b.ctx.a, campaign.id, { data, now: CREATED_AT });
  await runAll();
  expect(eventsOf(created.xiboCampaignId)).toHaveLength(0);
  expect((await row(campaign.id)).status).toBe("paused");
  return created;
}

describe("T28 QA — parcours complet contre le Xibo simulé", () => {
  it("fin passée : reprise refusée sans aucun appel ; dates corrigées + « Enregistrer et diffuser » → événements présents", async () => {
    const c = await pausedInMock();
    const jobsBefore = (await allJobs()).length;
    const requestsBefore = b.mock.requests().length;

    // Deux clics « Reprendre » après la fin : refus, rien n'est demandé.
    for (let i = 0; i < 2; i++) {
      const error = await resumeCampaign(b.ctx.a, c.id, { data, now: AFTER_END }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toBe(ENDED_FR);
    }
    await runAll();
    expect((await allJobs()).length).toBe(jobsBefore);
    expect(b.mock.requests().length).toBe(requestsBefore);
    expect(eventsOf(c.xiboCampaignId)).toHaveLength(0);
    expect((await row(c.id)).status).toBe("paused");

    // « Enregistrer et diffuser » avec une fin toujours passée : enregistré, reprise refusée.
    await updateCampaign(b.ctx.a, c.id, form({ name: "Soldes prolongées", endDate: "2026-10-15" }), { data, now: AFTER_END });
    const refused = await resumeCampaign(b.ctx.a, c.id, { data, now: AFTER_END }).catch((e: unknown) => e);
    expect((refused as Error).message).toBe(ENDED_FR);
    await runAll();
    expect(eventsOf(c.xiboCampaignId)).toHaveLength(0);
    expect(await row(c.id)).toMatchObject({ name: "Soldes prolongées", endDate: "2026-10-15", status: "paused" });

    // Dates corrigées : diffusée de nouveau, avec les nouvelles dates.
    await updateCampaign(b.ctx.a, c.id, form({ startDate: "2037-03-01", endDate: "2037-03-31" }), { data, now: AFTER_END });
    await resumeCampaign(b.ctx.a, c.id, { data, now: AFTER_END });
    await runAll();
    const after = await row(c.id);
    expect(after.status).toBe("active");
    const events = eventsOf(after.xiboCampaignId);
    expect(events).toHaveLength(2);
    for (const e of events) {
      expect(e).toMatchObject({ fromDt: "2037-03-01 17:00:00", toDt: "2037-03-01 19:00:00", recurrenceRange: "2037-03-31 23:59:59" });
    }
    const failed = (await allJobs()).filter((j) => j.status !== "succeeded");
    expect(failed).toEqual([]);
  });

  it("panne passagère du simulé (500) à la remise en place après correction : la tâche réessaie, événements présents", async () => {
    const c = await pausedInMock();
    await updateCampaign(b.ctx.a, c.id, form({ startDate: "2037-03-01", endDate: "2037-03-31" }), { data, now: AFTER_END });
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 1 });
    const { job } = await resumeCampaign(b.ctx.a, c.id, { data, now: AFTER_END });
    await runAll();
    const after = await row(c.id);
    expect(after.status).toBe("active");
    expect(eventsOf(after.xiboCampaignId)).toHaveLength(2);
    const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(done!.status).toBe("succeeded");
    // La panne a bien eu lieu : un échec compté, puis la relance a réussi.
    expect(done!.attempts).toBe(1);
  });

  it("un autre client ne peut pas reprendre la campagne terminée de A : « introuvable », aucun appel", async () => {
    const c = await pausedInMock();
    const requestsBefore = b.mock.requests().length;
    const error = await resumeCampaign(b.ctx.b, c.id, { data, now: AFTER_END }).catch((e: unknown) => e);
    expect((error as Error).message).not.toMatch(/termin/i);
    await runAll();
    expect(b.mock.requests().length).toBe(requestsBefore);
    expect((await row(c.id)).status).toBe("paused");
  });
});
