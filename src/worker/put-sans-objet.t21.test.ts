// T21 : le vrai Xibo 4.5.6 répond à `PUT /schedule/{eventId}` sans renvoyer
// l'événement (le Xibo simulé répond `[]`, comme lui). Parcours contre le Xibo
// simulé : une campagne est créée, modifiée (2e passage = PUT), mise en pause
// puis reprise, jusqu'à « à jour sur les écrans » ; une diffusion express dont
// le lancement repasse par PUT ; isolation entre clients préservée.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { AccessDeniedError, createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { listCampaignRows } from "@/server/campaigns/overview";
import { createCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_PRIORITY } from "@/server/express/rules";
import { createExpressBroadcast } from "@/server/express/service";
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
const HOUR = 3_600_000;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const recorded = async (id: string) =>
  b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));
const eventsOf = (xiboCampaignId: number | null) =>
  [...b.mock.state.events.values()].filter((e) => e.campaignId === xiboCampaignId);
const puts = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "PUT" && /^\/api\/schedule\/\d+$/.test(r.path))
    .map((r) => Number(r.path.split("/").pop()));
const openAlerts = async (clientId: string) =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.clientId, clientId))).filter((a) => !a.resolved);

async function runAll(maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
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

/** La campagne est « à jour sur les écrans » : dernière tâche réussie, aucun message sur la page. */
async function expectUpToDate(campaignId: string, jobId: string) {
  const done = await job(jobId);
  expect(done.error).toBeNull();
  expect(done.status).toBe("succeeded");
  const rows = await listCampaignRows(b.ctx.a, NOW, { data, library: [] });
  expect(rows.find((r) => r.id === campaignId)?.sync).toBeNull();
}

describe("T21 — campagne : PUT /schedule sans objet en réponse", () => {
  let s1: typeof screens.$inferSelect;
  let s3: typeof screens.$inferSelect;
  let m1: typeof media.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    m1 = await makeMedia("Promo café", b.ids.A);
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
    mediaIds: [m1.id],
    screenIds: [s1.id, s3.id],
    ...patch,
  });

  it("création, modification (PUT → []), pause, reprise, modification : « à jour sur les écrans » à chaque étape", async () => {
    // 1. Création : POST /schedule (un événement par écran).
    const { campaign, job: created } = await createCampaign(b.ctx.a, form(), { data, now: NOW });
    await runAll();
    await expectUpToDate(campaign.id, created.id);
    const c = await campaignRow(campaign.id);
    const eventIds = eventsOf(c.xiboCampaignId).map((e) => e.eventId).sort();
    expect(eventIds).toHaveLength(2);

    // 2. Modification : les MÊMES événements sont modifiés par PUT (réponse `[]`).
    let from = b.mock.requests().length;
    const { job: updated } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "18:00", endTime: "20:00" }), { data, now: NOW });
    await runAll();
    await expectUpToDate(c.id, updated.id);
    expect(puts(from).sort()).toEqual(eventIds);
    expect(eventsOf(c.xiboCampaignId).map((e) => e.eventId).sort()).toEqual(eventIds);
    for (const e of eventsOf(c.xiboCampaignId)) {
      expect(e).toMatchObject({ fromDt: "2026-12-01 18:00:00", toDt: "2026-12-01 20:00:00" });
    }
    expect((await recorded(c.id)).map((e) => e.xiboEventId).sort()).toEqual(eventIds);

    // 3. Pause : plus aucun événement.
    const { job: paused } = await pauseCampaign(b.ctx.a, c.id, { data, now: NOW });
    await runAll();
    await expectUpToDate(c.id, paused.id);
    expect(eventsOf(c.xiboCampaignId)).toHaveLength(0);

    // 4. Reprise : événements recréés.
    const { job: resumed } = await resumeCampaign(b.ctx.a, c.id, { data, now: NOW });
    await runAll();
    await expectUpToDate(c.id, resumed.id);
    const again = eventsOf(c.xiboCampaignId).map((e) => e.eventId).sort();
    expect(again).toHaveLength(2);

    // 5. Nouvelle modification après la reprise : encore par PUT, toujours à jour.
    from = b.mock.requests().length;
    const { job: last } = await updateCampaign(b.ctx.a, c.id, form({ mode: "rotation" }), { data, now: NOW });
    await runAll();
    await expectUpToDate(c.id, last.id);
    expect(puts(from).sort()).toEqual(again);
    for (const e of eventsOf(c.xiboCampaignId)) expect(e.isPriority).toBe(0);
    expect(await openAlerts(b.ids.A)).toHaveLength(0);
  });

  it.each([
    ["corps vide (204)", 204, ""],
    ["objet sans eventId", 200, '{"message":"Edited"}'],
  ])("modification quand Xibo répond %s : à jour aussi", async (_titre, status, body) => {
    const { campaign } = await createCampaign(b.ctx.a, form(), { data, now: NOW });
    await runAll();
    const c = await campaignRow(campaign.id);
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status, body, contentType: "application/json", afterHandler: true });
    const { job: updated } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "08:00", endTime: "09:00" }), { data, now: NOW });
    await runAll();
    await expectUpToDate(c.id, updated.id);
    for (const e of eventsOf(c.xiboCampaignId)) expect(e).toMatchObject({ fromDt: "2026-12-01 08:00:00", toDt: "2026-12-01 09:00:00" });
  });

  it("Xibo répond avec un AUTRE eventId : la mise à jour échoue (jamais un faux « à jour »)", async () => {
    const { campaign } = await createCampaign(b.ctx.a, form({ screenIds: [s1.id] }), { data, now: NOW });
    await runAll();
    const c = await campaignRow(campaign.id);
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", body: '{"eventId":999999}', contentType: "application/json" });
    const { job: updated } = await updateCampaign(b.ctx.a, c.id, form({ screenIds: [s1.id], startTime: "08:00" }), { data, now: NOW });
    await runAll();
    expect((await job(updated.id)).status).toBe("failed");
    const rows = await listCampaignRows(b.ctx.a, NOW, { data, library: [] });
    expect(rows.find((r) => r.id === c.id)?.sync?.kind).toBe("failed");
  });

  it("isolation : le client B ne voit pas la campagne de A et ne peut pas lancer sa mise à jour", async () => {
    const { campaign } = await createCampaign(b.ctx.a, form(), { data, now: NOW });
    await runAll();
    const c = await campaignRow(campaign.id);
    const before = eventsOf(c.xiboCampaignId).map((e) => ({ ...e }));
    await expect(updateCampaign(b.ctx.b, c.id, form({ startTime: "06:00" }), { data, now: NOW })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(data.jobs.create(b.ctx.b, { type: "sync_campaign", payload: { campaignId: c.id } })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    expect((await listCampaignRows(b.ctx.b, NOW, { data, library: [] })).map((r) => r.id)).not.toContain(c.id);
    // Une tâche de B écrite en base visant la campagne de A ne fait aucun PUT.
    const from = b.mock.requests().length;
    await b.handle.db
      .insert(jobs)
      .values({ clientId: b.ids.B, type: "sync_campaign", createdByRole: "client", payload: { campaignId: c.id } });
    await runAll();
    expect(puts(from)).toEqual([]);
    expect(eventsOf(c.xiboCampaignId)).toEqual(before);
  });
});

describe("T21 — diffusion express : lancement qui repasse par PUT /schedule", () => {
  let s1: typeof screens.$inferSelect;
  let s3: typeof screens.$inferSelect;
  let promo: typeof media.$inferSelect;
  let soldes: typeof media.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    promo = await makeMedia("Promo", b.ids.A);
    soldes = await makeMedia("Soldes", b.ids.A);
  });
  const expressRow = async (id: string) =>
    (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
  const expressEvents = () => [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);

  async function launch(mediaId: string, screenIds: string[], now = new Date(), ctx = b.ctx.a) {
    b.shift(now.getTime() - Date.now());
    return createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(now.getTime() + HOUR) }, { data, now });
  }

  it("réponse perdue à la création : l'événement est repris par PUT (réponse []) ; diffusion « en cours », sans doublon", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const from = b.mock.requests().length;
    const { broadcast, job: j } = await launch(promo.id, [s1.id]);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const saved = await expressRow(broadcast.id);
    expect(saved.status).toBe("active");
    expect(expressEvents().map((e) => e.eventId)).toEqual([saved.xiboEventId]);
    expect(puts(from)).toContain(saved.xiboEventId);
  });

  it("diffusion en cours reprise en partie par une autre : son événement est modifié par PUT (réponse []), les deux restent « en cours »", async () => {
    const t0 = new Date();
    const a = await launch(promo.id, [s1.id, s3.id], t0);
    await runAll();
    const aEventId = (await expressRow(a.broadcast.id)).xiboEventId!;
    const from = b.mock.requests().length;
    const second = await launch(soldes.id, [s3.id], new Date(t0.getTime() + 60_000));
    await runAll();
    expect(puts(from)).toContain(aEventId);
    expect(await expressRow(a.broadcast.id)).toMatchObject({ status: "active", xiboEventId: aEventId });
    expect(b.mock.state.events.get(aEventId)?.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);
    expect((await expressRow(second.broadcast.id)).status).toBe("active");
    for (const r of await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))) {
      expect(r.status).toBe("succeeded");
    }
  });

  it("isolation : le client B ne peut pas lancer une diffusion sur l'écran de A ni avec son média", async () => {
    const comptoirB = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const pain = await makeMedia("Pain", b.ids.B);
    await expect(launch(pain.id, [s1.id], new Date(), b.ctx.b)).rejects.toBeInstanceOf(NotFoundError);
    await expect(launch(promo.id, [comptoirB.id], new Date(), b.ctx.b)).rejects.toBeInstanceOf(NotFoundError);
    expect(expressEvents()).toHaveLength(0);
    expect(await b.handle.db.select().from(expressBroadcasts)).toHaveLength(0);
  });
});
