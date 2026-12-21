// T88 : « Revérifier » un écran dont une campagne qui ne doit PLUS y passer (en
// pause, terminée, en suppression, retirée de l'écran) a eu sa dernière mise à
// jour en échec : un passage a pu rester → « vérification partielle », jamais
// « aucun écart ». Mise à jour réussie : « aucun écart », comme avant.
// Banc : PGlite + Xibo simulé, comme reconcile-job.t51.test.ts ; aucune date fixe.
import { and, desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadDriftsPage } from "@/server/admin/drifts";
import { parseReconcileResult, reconcileCheckView } from "@/server/admin/reconcile-check";
import { AccessDeniedError, createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, pauseCampaign, updateCampaign } from "@/server/campaigns/service";
import { alerts, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const DAY = 24 * 3_600_000;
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

const db = () => b.handle.db;
const options = () => ({ data, now: b.deps.now() });
async function runAll() {
  let n = 0;
  while (await runNextJob(b.deps, JOB_HANDLERS)) if (++n > 100) throw new Error("boucle ?");
}
const day = (d: number) => new Date(Date.now() + d * DAY).toISOString().slice(0, 10);
const campaignEvents = () => [...b.mock.state.events.values()].filter((e) => e.eventTypeId === 5);
/** Xibo refuse toute suppression : les retraits échouent, le passage reste. */
const refuseDeletes = () => b.mock.control({ type: "http", method: "DELETE", path: "/api/schedule/*", status: 500, times: 100_000 });

/** Écrans 1 et 3 de A préparés, une campagne active envoyée sur les deux. */
async function setup() {
  for (const [id, name] of [[b.ids.screen1, "Vitrine"], [b.ids.screen3, "Caisse"]] as const) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, id));
    await assignScreen(b.ctx.admin, id, b.ids.A, name, { data, storageDir: b.deps.config.storageDir });
  }
  await runAll();
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: "tevee-media-promo",
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "promo.png",
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [promo] = await db().insert(media).values({ clientId: b.ids.A, name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId }).returning();
  const input = {
    name: "Happy hour",
    frequency: "daily" as const,
    allDay: true,
    startTime: null,
    endTime: null,
    startDate: day(-2),
    endDate: day(30),
    mode: "replace" as const,
    mediaIds: [promo!.id],
    screenIds: [b.ids.screen1, b.ids.screen3],
  };
  const { campaign } = await createCampaign(b.ctx.a, input, options());
  await runAll();
  expect(campaignEvents()).toHaveLength(2);
  return { campaign, input };
}

async function reverify(screenId = b.ids.screen1) {
  const { job } = await data.jobs.requestReconcile(b.ctx.admin, screenId);
  await runAll();
  const [done] = await db().select().from(jobs).where(eq(jobs.id, job.id));
  return { result: parseReconcileResult(done!.payload), state: reconcileCheckView(done!, done!.finishedAt!).state };
}
const CLEAN = { result: { outcome: "checked", drifts: 0 }, state: "clean" };
const PARTIAL = { result: { outcome: "checked", drifts: 0, partial: true }, state: "partial" };
const lastSync = async () =>
  (await db().select().from(jobs).where(eq(jobs.type, "sync_campaign")).orderBy(desc(jobs.createdAt)).limit(1))[0]!.status;

it("en pause : retrait en échec (passage encore dans Xibo) → partielle, la page n'annonce pas « aucun écart » ; pause réussie → « aucun écart »", async () => {
  const { campaign } = await setup();
  expect(await reverify()).toEqual(CLEAN);
  refuseDeletes();
  await pauseCampaign(b.ctx.a, campaign.id, options());
  await runAll();
  expect(await lastSync()).toBe("failed");
  expect(campaignEvents()).toHaveLength(2);
  expect(await reverify()).toEqual(PARTIAL);
  expect(await loadDriftsPage(b.ctx.admin, new Date(), { data })).toMatchObject({ incomplete: true, openCount: 0 });
  await expect(loadDriftsPage(b.ctx.a, new Date(), { data })).rejects.toThrow(AccessDeniedError);

  b.mock.clearFaults();
  await pauseCampaign(b.ctx.a, campaign.id, options());
  await runAll();
  expect(await lastSync()).toBe("succeeded");
  expect(campaignEvents()).toEqual([]);
  expect(await reverify()).toEqual(CLEAN);
});

it("en suppression : retrait en échec → partielle ; supprimée pour de bon → « aucun écart »", async () => {
  const { campaign } = await setup();
  refuseDeletes();
  await deleteCampaign(b.ctx.a, campaign.id, options());
  await runAll();
  expect(campaignEvents()).toHaveLength(2);
  expect(await reverify()).toEqual(PARTIAL);
  b.mock.clearFaults();
  await deleteCampaign(b.ctx.a, campaign.id, options());
  await runAll();
  expect(await db().select().from(campaigns)).toEqual([]);
  expect(await reverify()).toEqual(CLEAN);
});

it("retirée de l'écran : mise à jour en échec → partielle sur cet écran, puis « aucun écart » quand elle réussit", async () => {
  const { campaign, input } = await setup();
  refuseDeletes();
  await updateCampaign(b.ctx.a, campaign.id, { ...input, screenIds: [b.ids.screen3] }, options());
  await runAll();
  expect(await lastSync()).toBe("failed");
  expect(campaignEvents()).toHaveLength(2);
  expect(await reverify()).toEqual(PARTIAL);
  b.mock.clearFaults();
  await updateCampaign(b.ctx.a, campaign.id, { ...input, screenIds: [b.ids.screen3] }, options());
  await runAll();
  expect(campaignEvents()).toHaveLength(1);
  expect(await reverify()).toEqual(CLEAN);
  expect(await reverify(b.ids.screen3)).toEqual(CLEAN);
});

it("terminée : dernière mise à jour en échec → partielle ; réussie → « aucun écart »", async () => {
  const { campaign } = await setup();
  await db().update(campaigns).set({ endDate: day(-1) }).where(eq(campaigns.id, campaign.id));
  expect(await reverify()).toEqual(CLEAN);
  await db().update(jobs).set({ status: "failed" }).where(eq(jobs.type, "sync_campaign"));
  expect(await reverify()).toEqual(PARTIAL);
});

it("alerte « passage absent » ouverte avant la pause : elle se ferme, même si la pause échoue (plus rien n'est attendu)", async () => {
  const { campaign } = await setup();
  for (const e of campaignEvents()) b.mock.state.events.delete(e.eventId);
  expect(await reverify()).toMatchObject({ result: { drifts: 1 }, state: "drifts" });
  b.mock.control({ type: "http", method: "GET", path: "/api/schedule", status: 500, times: 100_000 });
  await pauseCampaign(b.ctx.a, campaign.id, options());
  await runAll();
  b.mock.clearFaults();
  expect(await lastSync()).toBe("failed");
  expect(await reverify()).toEqual(PARTIAL);
  expect(await db().select().from(alerts).where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)))).toEqual([]);
});
