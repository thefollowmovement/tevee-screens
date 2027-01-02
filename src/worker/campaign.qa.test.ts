// QA T09b : cas limites de sync_campaign contre le Xibo simulé (enchaînements rapides,
// pannes au milieu, campagne en pause, copie, suppression jamais synchronisée).
//
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  duplicateCampaign,
  deleteCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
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

const xiboCounts = () => ({
  events: b.mock.state.events.size,
  campaigns: b.mock.state.campaigns.size,
  layouts: b.mock.state.layouts.size,
});
const syncJobsOf = (campaignId: string) =>
  b.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`));

describe("QA T09b — enchaînements rapides", () => {
  it("modification pendant que la tâche tourne : la tâche recommence avec l'état le plus récent", async () => {
    const c = await createAndSync();
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "18:00" }), opts());
    // La tâche est ralentie pendant l'envoi des horaires ; une nouvelle modification arrive.
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", delayMs: 150, times: 1 });
    const running = runNextJob(b.deps, JOB_HANDLERS);
    await new Promise((r) => setTimeout(r, 60));
    const { job: j2 } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "16:00", endTime: "20:00" }), opts());
    expect(j2.id).toBe(j.id);
    await running;
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const events = eventsOfCampaign(c.xiboCampaignId);
    expect(events).toHaveLength(2);
    for (const e of events) expect(e).toMatchObject({ fromDt: "2026-12-01 16:00:00", toDt: "2026-12-01 20:00:00" });
    expect(await syncJobsOf(c.id)).toHaveLength(2); // création + une seule tâche pour les 2 modifications
  });

  it("pause puis reprise avant que la tâche passe : une seule tâche, événements toujours là, sans doublon", async () => {
    const c = await createAndSync();
    const before = eventsOfCampaign(c.xiboCampaignId).map((e) => e.eventId).sort();
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    const { job: r } = await resumeCampaign(b.ctx.a, c.id, opts());
    expect(r!.id).toBe(p!.id);
    await runAll();
    expect((await job(p!.id)).status).toBe("succeeded");
    const after = eventsOfCampaign(c.xiboCampaignId).map((e) => e.eventId).sort();
    expect(after).toEqual(before); // mis à jour, pas recréés
    expect(await recorded(c.id)).toHaveLength(2);
    expect(ourCampaigns(c.id)).toHaveLength(1);
    expect(ourLayouts(c.id)).toHaveLength(2);
  });

  it("suppression demandée pendant une synchronisation : tout est retiré, la ligne disparaît", async () => {
    const c = await createAndSync();
    await updateCampaign(b.ctx.a, c.id, form({ mediaIds: [setup.m2.id] }), opts());
    b.mock.control({ type: "http", path: "/api/layout/fullscreen", method: "POST", delayMs: 150, times: 1 });
    const running = runNextJob(b.deps, JOB_HANDLERS);
    await new Promise((r) => setTimeout(r, 60));
    const { job: d } = await deleteCampaign(b.ctx.a, c.id, opts());
    await running;
    await runAll();
    expect((await job(d.id)).status).toBe("succeeded");
    expect(await row(c.id)).toBeUndefined();
    expect(ourCampaigns(c.id)).toHaveLength(0);
    expect(ourLayouts(c.id)).toHaveLength(0);
    expect([...b.mock.state.events.values()].filter((e) => e.eventTypeId === 5 && e.campaignId !== null && !b.mock.state.campaigns.has(e.campaignId))).toHaveLength(0);
  });

  it("suppression d'une campagne jamais synchronisée : rien n'est créé dans Xibo, la ligne disparaît", async () => {
    const before = xiboCounts();
    const { campaign } = await createCampaign(b.ctx.a, form(), opts());
    const { job: d } = await deleteCampaign(b.ctx.a, campaign.id, opts());
    await runAll();
    expect((await job(d.id)).status).toBe("succeeded");
    expect(await row(campaign.id)).toBeUndefined();
    expect(xiboCounts()).toEqual(before);
  });
});

describe("QA T09b — campagne en pause et copie", () => {
  it("modifier une campagne en pause n'envoie rien aux écrans", async () => {
    const c = await createAndSync();
    await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    const before = xiboCounts();
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ mediaIds: [setup.m2.id], screenIds: [setup.s1.id] }), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(xiboCounts()).toEqual(before);
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(0);
  });

  it("copie puis reprise de la copie : contenu et événements propres à la copie, l'original intact", async () => {
    const c = await createAndSync();
    const originalEvents = eventsOfCampaign(c.xiboCampaignId).map((e) => e.eventId).sort();
    const before = xiboCounts();
    const copy = await duplicateCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect(xiboCounts()).toEqual(before); // la copie (en pause) ne crée rien
    const { job: r } = await resumeCampaign(b.ctx.a, copy.id, opts());
    await runAll();
    expect((await job(r!.id)).status).toBe("succeeded");
    const cp = (await row(copy.id))!;
    expect(cp.xiboCampaignId).not.toBe(c.xiboCampaignId);
    expect(ourCampaigns(copy.id)).toHaveLength(1);
    expect(ourLayouts(copy.id)).toHaveLength(2);
    expect(eventsOfCampaign(cp.xiboCampaignId)).toHaveLength(2);
    expect(eventsOfCampaign(c.xiboCampaignId).map((e) => e.eventId).sort()).toEqual(originalEvents);
    // Supprimer la copie ne touche pas l'original (préfixes distincts).
    await deleteCampaign(b.ctx.a, copy.id, opts());
    await runAll();
    expect(eventsOfCampaign(c.xiboCampaignId).map((e) => e.eventId).sort()).toEqual(originalEvents);
    expect(ourLayouts(c.id)).toHaveLength(2);
  });
});

describe("QA T09b — médias changés pendant la pause", () => {
  it("médias changés en pause puis reprise : nouveau contenu, ancien supprimé, un événement par écran", async () => {
    const c = await createAndSync();
    await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    await updateCampaign(b.ctx.a, c.id, form({ mediaIds: [setup.m2.id] }), opts());
    await runAll();
    const { job: r } = await resumeCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(r!.id)).status).toBe("succeeded");
    const fresh = (await row(c.id))!;
    expect(fresh.xiboCampaignId).not.toBe(c.xiboCampaignId);
    expect(ourCampaigns(c.id)).toHaveLength(1);
    expect(ourLayouts(c.id)).toHaveLength(1);
    expect(eventsOfCampaign(fresh.xiboCampaignId)).toHaveLength(2);
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(0);
  });
});

describe("QA T09b — pannes au milieu", () => {
  it("500 sur la 2e création d'événement puis relance : 1 événement par écran, aucun doublon", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, skip: 1, times: 1 });
    const { campaign, job: j } = await createCampaign(b.ctx.a, form(), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const c = (await row(campaign.id))!;
    const events = eventsOfCampaign(c.xiboCampaignId);
    expect(events).toHaveLength(2);
    expect(new Set(events.map((e) => e.displayGroupIds[0])).size).toBe(2);
    expect(await recorded(c.id)).toHaveLength(2);
  });

  it("réponse perdue à la suppression d'un événement (pause) : relance sans erreur", async () => {
    const c = await createAndSync();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500, afterHandler: true, times: 1 });
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(p!.id)).status).toBe("succeeded");
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(0);
    expect(await recorded(c.id)).toHaveLength(0);
  });

  it("jeton expiré au milieu de la synchronisation : la tâche aboutit", async () => {
    const c = await createAndSync();
    b.mock.control({ type: "expireTokens" });
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "18:00" }), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    for (const e of eventsOfCampaign(c.xiboCampaignId)) expect(e.fromDt).toBe("2026-12-01 18:00:00");
  });

  it("campagne Xibo supprimée à la main (ses événements avec) : la synchro suivante reconstruit tout", async () => {
    const c = await createAndSync();
    b.mock.state.campaigns.delete(c.xiboCampaignId!);
    for (const e of [...b.mock.state.events.values()]) if (e.campaignId === c.xiboCampaignId) b.mock.state.events.delete(e.eventId);
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "18:00" }), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const fresh = (await row(c.id))!;
    expect(ourCampaigns(c.id)).toHaveLength(1);
    expect(eventsOfCampaign(fresh.xiboCampaignId)).toHaveLength(2);
    expect(await recorded(c.id)).toHaveLength(2);
  });

  it("Xibo injoignable pendant la suppression : la campagne reste « en cours de suppression », sans jargon, et se termine à la relance", async () => {
    const c = await createAndSync();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 503 });
    const { job: d } = await deleteCampaign(b.ctx.a, c.id, opts());
    await runAll();
    const failed = await job(d.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).not.toMatch(JARGON);
    expect((await row(c.id))?.deletingAt).not.toBeNull();
    await expect(updateCampaign(b.ctx.a, c.id, form(), opts())).rejects.toThrow();
    b.mock.clearFaults();
    const { job: again } = await deleteCampaign(b.ctx.a, c.id, opts());
    expect(again.id).not.toBe(d.id);
    await runAll();
    expect((await job(again.id)).status).toBe("succeeded");
    expect(await row(c.id)).toBeUndefined();
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(0);
  });
});

describe("QA T09b — médias et écrans plus prêts", () => {
  it("média dont l'envoi a été annulé en base (xiboMediaId perdu) : refus clair, sans jargon, rien de retiré", async () => {
    const c = await createAndSync();
    await b.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, setup.m2.id));
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "18:00" }), opts()).catch(async () => {
      // Le service refuse déjà (média pas prêt) : on force une synchro pour vérifier le worker.
      return { job: await data.jobs.create(b.ctx.admin, { type: "sync_campaign", clientId: b.ids.A, payload: { campaignId: c.id, syncRequests: 0 } }) };
    });
    await runAll();
    const done = await job(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).not.toMatch(JARGON);
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(2);
  });
});

describe("QA T09b — dates limites envoyées à Xibo", () => {
  it("jusqu'à minuit (24:00) : fin au lendemain 00:00, tous les jours", async () => {
    const c = await createAndSync({ startTime: "22:00", endTime: "24:00" });
    for (const e of eventsOfCampaign(c.xiboCampaignId)) {
      expect(e).toMatchObject({ fromDt: "2026-12-01 22:00:00", toDt: "2026-12-02 00:00:00", recurrenceType: "Day" });
    }
  });

  it("certains jours (lundi, dimanche) sans fin : premier passage le dimanche suivant, sans date de fin", async () => {
    const c = await createAndSync({ frequency: "weekdays", weekdays: [1, 7], endDate: null } as Partial<CampaignFormInput>);
    for (const e of eventsOfCampaign(c.xiboCampaignId)) {
      expect(e).toMatchObject({ fromDt: "2026-12-06 17:00:00", toDt: "2026-12-06 19:00:00", recurrenceType: "Week", recurrenceRepeatsOn: "1,7" });
      expect(e.recurrenceRange ?? null).toBeNull();
    }
  });

  it("heure inexistante (28/03/2027 02:00) ou ambiguë (nuit du 25/10/2026) : refus clair, rien dans Xibo", async () => {
    const before = xiboCounts();
    await expect(
      createCampaign(b.ctx.a, form({ frequency: "once", startDate: "2027-03-28", endDate: "2027-03-28", startTime: "02:00", endTime: "03:30" }), opts()),
    ).rejects.toThrow(/n'existe pas/);
    await expect(
      createCampaign(b.ctx.a, form({ startDate: "2026-10-24", endDate: "2026-10-26", startTime: "02:00", endTime: "03:00" }), opts()),
    ).rejects.toThrow(/02:00/);
    await runAll();
    expect(xiboCounts()).toEqual(before);
  });
});

describe("QA T09b — écran retiré puis réattribué à un autre client", () => {
  it("l'événement de A disparaît de l'écran passé chez B, même si la synchro de A a échoué", async () => {
    const c = await createAndSync();
    const group = setup.s3.xiboDisplayGroupId!;
    // Retrait de l'écran « Caisse », mais Xibo refuse les suppressions : la synchro échoue.
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500 });
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ screenIds: [setup.s1.id] }), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    b.mock.clearFaults();
    // L'admin attribue l'écran au client B.
    const { job: p } = await assignScreen(b.ctx.admin, setup.s3.id, b.ids.B, "Caisse B", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    expect((await job(p.id)).status).toBe("succeeded");
    const onB = [...b.mock.state.events.values()].filter((e) => e.campaignId === c.xiboCampaignId && e.displayGroupIds.includes(group));
    expect(onB).toHaveLength(0);
  });
});
