// T51 : « Revérifier » un écran dont une campagne active n'a pas pu être mise
// à jour (dernière tâche en échec) → « vérification partielle », jamais
// « aucun écart » ; les alertes ne s'ouvrent ni ne se ferment à tort.
// Banc : PGlite + Xibo simulé, comme reconcile-job.t13b.qa2.test.ts.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { parseReconcileResult, reconcileCheckView } from "@/server/admin/reconcile-check";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign } from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT } from "./reconcile";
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

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}
const openDrifts = () =>
  b.handle.db
    .select()
    .from(alerts)
    .where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)));

/** Écran préparé de A avec une campagne « toute la journée, tous les jours » envoyée. */
async function campaignOnScreen() {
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
  b.shift(Date.parse("2026-12-10T12:00:00Z") - Date.now());
  const { campaign } = await createCampaign(
    b.ctx.a,
    {
      name: "Happy hour",
      frequency: "daily",
      allDay: false,
      startTime: "17:00",
      endTime: "19:00",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      mode: "replace",
      mediaIds: [promo!.id],
      screenIds: [b.ids.screen1],
    },
    { data, now: new Date("2026-10-01T10:00:00Z") },
  );
  await runAll();
  const ofCampaign = and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaign.id}`);
  const setSync = (status: "failed" | "succeeded") => b.handle.db.update(jobs).set({ status }).where(ofCampaign);
  const [event] = [...b.mock.state.events.values()].filter((e) => e.eventTypeId === 5);
  return { campaign, event: event!, setSync };
}

async function reverify() {
  const { job } = await data.jobs.requestReconcile(b.ctx.admin, b.ids.screen1);
  await runAll();
  const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
  return { result: parseReconcileResult(done!.payload), state: reconcileCheckView(done!, done!.finishedAt!, "fr", { showCampaigns: true }).state };
}

it("dernière mise à jour en échec : partielle ; réussie : « aucun écart »", async () => {
  const { campaign, setSync } = await campaignOnScreen();
  expect(await reverify()).toEqual({ result: { outcome: "checked", drifts: 0 }, state: "clean" });

  // Passage déjà sur l'écran, mais la dernière mise à jour a échoué.
  await setSync("failed");
  expect(await reverify()).toEqual({ result: { outcome: "checked", drifts: 0, partial: true }, state: "partial" });
  // Échec avant tout passage enregistré.
  await b.handle.db.delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
  b.mock.state.events.forEach((e, id) => e.eventTypeId === 5 && b.mock.state.events.delete(id));
  expect(await reverify()).toEqual({ result: { outcome: "checked", drifts: 0, partial: true }, state: "partial" });
  expect(await openDrifts()).toEqual([]);
});

it("alerte « passage absent » : gardée tant que l'échec empêche de vérifier, fermée dès que le passage est retrouvé", async () => {
  const { campaign, event, setSync } = await campaignOnScreen();
  b.mock.state.events.delete(event.eventId);
  expect(await reverify()).toMatchObject({ result: { drifts: 1 }, state: "drifts" });

  // Mise à jour suivante en échec, plus aucun passage enregistré : on ne sait pas, l'alerte reste.
  await setSync("failed");
  const recorded = await b.handle.db
    .delete(campaignXiboEvents)
    .where(eq(campaignXiboEvents.campaignId, campaign.id))
    .returning();
  expect(await reverify()).toMatchObject({ result: { drifts: 1, partial: true }, state: "partial" });
  expect(await openDrifts()).toHaveLength(1);

  // Passage enregistré et présent : l'alerte n'est plus vraie, elle se ferme ; la vérification reste partielle.
  await b.handle.db.insert(campaignXiboEvents).values(recorded);
  b.mock.state.events.set(event.eventId, event);
  expect(await reverify()).toEqual({ result: { outcome: "checked", drifts: 0, partial: true }, state: "partial" });
  expect(await openDrifts()).toEqual([]);
});
