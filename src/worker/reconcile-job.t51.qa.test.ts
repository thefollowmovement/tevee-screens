// QA T51 — « Revérifier » : une mise à jour de campagne en échec ne doit ni
// ouvrir ni fermer une alerte à tort, ni salir la vérification quand la
// campagne n'est plus attendue (pause, terminée) ou qu'une mise à jour plus
// récente a réussi. Deux campagnes sur l'écran : l'échec de l'une ne cache pas
// l'autre. Banc : PGlite + Xibo simulé.
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { parseReconcileResult, reconcileCheckView } from "@/server/admin/reconcile-check";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign } from "@/server/campaigns/service";
import { alerts, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let mediaId = "";
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await runAll();
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: "tevee-media-promo",
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "promo",
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [promo] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  mediaId = promo!.id;
  // Une seule horloge (T38) : worker et base au 10 décembre 2026.
  b.shift(Date.parse("2026-12-10T12:00:00Z") - Date.now());
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runAll(maxRuns = 60) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

/** Campagne envoyée sur l'écran ; `event` : son passage dans le Xibo simulé. */
async function addCampaign(name: string, hours: [string, string]) {
  const known = new Set(b.mock.state.events.keys());
  const { campaign } = await createCampaign(
    b.ctx.a,
    {
      name,
      frequency: "daily",
      allDay: false,
      startTime: hours[0],
      endTime: hours[1],
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      mode: "replace",
      mediaIds: [mediaId],
      screenIds: [b.ids.screen1],
    },
    { data, now: new Date("2026-10-01T10:00:00Z") },
  );
  await runAll();
  const [event] = [...b.mock.state.events.values()].filter((e) => !known.has(e.eventId));
  return { id: campaign.id, event: event! };
}
const syncJobs = (campaignId: string) =>
  b.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`))
    .orderBy(desc(jobs.createdAt));
const failLastSync = async (campaignId: string) => {
  const [last] = await syncJobs(campaignId);
  await b.handle.db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, last!.id));
  return last!;
};
async function reverify() {
  const { job } = await data.jobs.requestReconcile(b.ctx.admin, b.ids.screen1);
  await runAll();
  const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
  return { result: parseReconcileResult(done!.payload), state: reconcileCheckView(done!, done!.finishedAt!, "fr", { showCampaigns: true }).state };
}
const drifts = async () =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, RECONCILE_DRIFT_ALERT)).orderBy(alerts.createdAt)).map((a) => ({
    kind: a.details.kind,
    campaignId: a.details.campaignId,
    resolved: a.resolved,
  }));

const CLEAN = { result: { outcome: "checked", drifts: 0 }, state: "clean" };
const PARTIAL = { result: { outcome: "checked", drifts: 0, partial: true }, state: "partial" };

it("deux campagnes : l'échec de l'une ne cache pas l'absence de l'autre, et l'alerte de l'autre se ferme normalement", async () => {
  const happy = await addCampaign("Happy hour", ["17:00", "19:00"]);
  const midi = await addCampaign("Menu du midi", ["11:00", "14:00"]);
  expect(await reverify()).toEqual(CLEAN);

  await failLastSync(happy.id);
  b.mock.state.events.delete(midi.event.eventId);
  expect(await reverify()).toEqual({ result: { outcome: "checked", drifts: 1, partial: true }, state: "partial" });
  expect(await drifts()).toEqual([{ kind: "campaign_event_missing", campaignId: midi.id, resolved: false }]);
  // Une deuxième vérification n'ouvre pas l'alerte en double.
  await reverify();
  expect(await drifts()).toHaveLength(1);

  b.mock.state.events.set(midi.event.eventId, midi.event);
  expect(await reverify()).toEqual(PARTIAL);
  expect(await drifts()).toEqual([{ kind: "campaign_event_missing", campaignId: midi.id, resolved: true }]);
});

it("événement inconnu sur l'écran pendant un échec de campagne : toujours signalé, puis fermé quand il est retiré", async () => {
  const happy = await addCampaign("Happy hour", ["17:00", "19:00"]);
  await failLastSync(happy.id);
  const eventId = nextId(b.mock.state, "event");
  b.mock.state.events.set(eventId, { ...happy.event, eventId });
  expect(await reverify()).toMatchObject({ result: { drifts: 1, partial: true }, state: "partial" });
  expect((await drifts()).map((d) => [d.kind, d.resolved])).toEqual([["orphan_event", false]]);
  b.mock.state.events.delete(eventId);
  expect(await reverify()).toEqual(PARTIAL);
  expect((await drifts()).map((d) => [d.kind, d.resolved])).toEqual([["orphan_event", true]]);
});

it("mise à jour plus récente réussie : « aucun écart » ; plus récente en échec : partielle", async () => {
  const happy = await addCampaign("Happy hour", ["17:00", "19:00"]);
  const old = await failLastSync(happy.id);
  const again = { clientId: old.clientId, type: old.type, payload: old.payload, createdByRole: old.createdByRole };
  const at = (minutes: number) => new Date(old.createdAt.getTime() + minutes * 60_000);
  await b.handle.db.insert(jobs).values({ ...again, status: "succeeded", createdAt: at(1), finishedAt: at(1) });
  expect(await reverify()).toEqual(CLEAN);
  await b.handle.db.insert(jobs).values({ ...again, status: "failed", createdAt: at(2), finishedAt: at(2) });
  expect(await reverify()).toEqual(PARTIAL);
  expect(await drifts()).toEqual([]);
});

it("campagne en pause ou terminée : un vieil échec ne rend pas la vérification partielle pour toujours", async () => {
  const happy = await addCampaign("Happy hour", ["17:00", "19:00"]);
  await failLastSync(happy.id);
  expect(await reverify()).toEqual(PARTIAL);
  const set = (values: Partial<typeof campaigns.$inferInsert>) =>
    b.handle.db.update(campaigns).set(values).where(eq(campaigns.id, happy.id));
  // T103, décision de Mehdi du 2026-12-24 : en pause ou terminée, une dernière
  // mise à jour en échec rend la vérification partielle, en nommant la campagne
  // (avant : « aucun écart »). Le message part après une mise à jour réussie ou
  // la suppression de la campagne : voir reconcile-job.t103.test.ts.
  const NAMED = { result: { ...PARTIAL.result, campaigns: ["Happy hour"] }, state: "partial" };
  await set({ status: "paused" });
  expect(await reverify()).toEqual(NAMED);
  await set({ status: "active", endDate: "2026-12-09" });
  expect(await reverify()).toEqual(NAMED);
  await set({ endDate: "2026-12-10" });
  // Dernier jour, 13:00 à Paris : le passage de 17:00 est encore attendu.
  expect(await reverify()).toEqual(PARTIAL);
  expect(await drifts()).toEqual([]);
});

it("échec d'une campagne d'un autre client : l'écran du premier client n'est pas concerné", async () => {
  await addCampaign("Happy hour", ["17:00", "19:00"]);
  await b.handle.db
    .insert(jobs)
    .values({ clientId: b.ids.B, type: "sync_campaign", payload: { campaignId: "campagne-de-b" }, status: "failed", createdByRole: "client" });
  expect(await reverify()).toEqual(CLEAN);
});
