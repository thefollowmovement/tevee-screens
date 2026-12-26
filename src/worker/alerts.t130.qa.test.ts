// QA T130 : cas limites de la fermeture de l'alerte d'un arrêt raté quand le
// retrait après échec réussit. Alerte déjà « traitée » ; retrait réussi au
// deuxième essai de la même tâche ; alerte de l'arrêt puis alerte du retrait
// raté ; alertes d'avant T14j (sans `broadcastId`) ; alerte d'un autre type de
// tâche ou d'une autre diffusion ; client désactivé avec deux diffusions dont
// une « en échec » ; réouverture T88 après 24 h d'une diffusion « en échec ».
// Banc : PGlite + Xibo simulé, worker réel (runner + scheduleExpressCleanups).
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createDataAccess, EXPRESS_AFTER_FAILURE_KEY, EXPRESS_AUTO_RETRY_KEY, type DataAccess } from "@/server/auth";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { alerts, expressBroadcasts, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { expressWorkerHelpers } from "@/test-utils/express-worker";
import { EXPRESS_ALERT_REOPEN_AFTER_MS, resolveJobAlerts } from "./alerts";
import { EXPRESS_RETRY_DELAY_MS } from "./jobs/express";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 60 * 60_000;
const STEP = EXPRESS_RETRY_DELAY_MS + 1_000;

let b: Bench;
let data: DataAccess;
let offset = 0;
const visuel = { A: "", B: "" };

const db = () => b.handle.db;
const now = () => b.deps.now();
const advance = (ms: number) => b.shift((offset += ms));
const { runAll, settle, makeMedia, jobsOf, flashOn } = expressWorkerHelpers(() => b, () => data);

beforeEach(async () => {
  offset = 0;
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 });
  data = createDataAccess(db());
  for (const [screenId, clientId, name] of [
    [b.ids.screen1, b.ids.A, "Vitrine"],
    [b.ids.screen3, b.ids.A, "Caisse"],
    [b.ids.screen2, b.ids.B, "Comptoir"],
  ] as const) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  }
  await runAll();
  visuel.A = await makeMedia(b.ids.A, "promo-a");
  visuel.B = await makeMedia(b.ids.B, "promo-b");
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const row = async (id: string) => (await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const alertsOf = async (id: string) =>
  (await db().select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT))).filter((a) => a.details?.broadcastId === id);
/** Cibles (tâches) des alertes express encore ouvertes de la diffusion, chez son client. */
const openAlerts = async (id: string) => {
  const { clientId } = await row(id);
  return (await alertsOf(id))
    .filter((a) => !a.resolved && a.clientId === clientId && a.details?.jobType === "sync_express")
    .map((a) => a.targetId)
    .toSorted();
};
const alertById = async (id: string) => (await db().select().from(alerts).where(eq(alerts.id, id)))[0]!;
/** Xibo refuse de retirer ce passage (`times` refus, par défaut sans fin). */
const down = (eventId: number, times = 1_000_000) =>
  b.mock.control({ type: "http", method: "DELETE", path: `/api/schedule/${eventId}`, status: 500, times });
/** « Marquer comme traitée », à l'heure du banc. */
async function handle(alertId: string) {
  await data.alerts.markHandled(b.ctx.admin, alertId);
  await db().update(alerts).set({ resolvedAt: now() }).where(eq(alerts.id, alertId));
}

async function launch(key: "A" | "B" = "A", screenId = key === "A" ? b.ids.screen1 : b.ids.screen2) {
  const { broadcast } = await createExpressBroadcast(
    key === "A" ? b.ctx.a : b.ctx.b,
    { mediaId: visuel[key], screenIds: [screenId], endsAt: new Date(now().getTime() + 3 * HOUR) },
    { data, now: now() },
  );
  await runAll();
  const r = await row(broadcast.id);
  expect(r.status).toBe("active");
  return { id: broadcast.id, eventId: r.xiboEventId! };
}

/** Arrêt du commerçant raté : renvoie la tâche d'arrêt (en échec, avec son alerte). */
async function cancelFails(e: { id: string; eventId: number }) {
  down(e.eventId);
  await cancelExpressBroadcast(b.ctx.a, e.id, { data, now: now() });
  await runAll();
  const [, stopJob, ...others] = await jobsOf(e.id);
  expect(others).toEqual([]);
  expect(stopJob).toMatchObject({ status: "failed" });
  expect(stopJob!.payload).not.toHaveProperty(EXPRESS_AFTER_FAILURE_KEY);
  expect(await openAlerts(e.id)).toEqual([stopJob!.id]);
  return stopJob!;
}

/** Lancement raté alors que Xibo a créé le passage (réponse perdue) : diffusion « en échec ». */
async function launchFails(screenId: string) {
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
  const { broadcast, job } = await createExpressBroadcast(
    b.ctx.a,
    { mediaId: visuel.A, screenIds: [screenId], endsAt: new Date(now().getTime() + 3 * HOUR) },
    { data, now: now() },
  );
  await runAll();
  b.mock.clearFaults();
  expect(await row(broadcast.id)).toMatchObject({ status: "failed" });
  const left = await flashOn([screenId]);
  expect(left).toHaveLength(1);
  expect(await openAlerts(broadcast.id)).toEqual([job.id]);
  return { id: broadcast.id, launchJobId: job.id, eventId: left[0]!.eventId };
}

const removals = async (id: string) => (await jobsOf(id)).filter((j) => j.payload[EXPRESS_AFTER_FAILURE_KEY] === true);

describe("QA T130 : retrait après échec réussi d'une diffusion annulée", () => {
  it("alerte de l'arrêt déjà « traitée » : le retrait réussi ne la touche pas, n'en ouvre aucune, et rien ne revient 24 h après", async () => {
    const e = await launch();
    const stopJob = await cancelFails(e);
    const [stopAlert] = (await alertsOf(e.id)).filter((a) => a.targetId === stopJob.id);
    await handle(stopAlert!.id);
    const handled = await alertById(stopAlert!.id);
    expect(handled).toMatchObject({ resolved: true, handledByUserId: b.ids.admin });
    b.mock.clearFaults();
    advance(60_000);
    await settle();
    const [removal, ...more] = await removals(e.id);
    expect(more).toEqual([]);
    expect(removal).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(await flashOn([b.ids.screen1])).toEqual([]);
    // Ni rouverte, ni réécrite (date de fermeture, auteur) ; pas de nouvelle alerte.
    expect(await alertById(stopAlert!.id)).toEqual(handled);
    expect(await alertsOf(e.id)).toHaveLength(1);
    advance(EXPRESS_ALERT_REOPEN_AFTER_MS + STEP);
    await settle();
    advance(STEP);
    await settle();
    expect(await alertsOf(e.id)).toHaveLength(1);
    expect(await openAlerts(e.id)).toEqual([]);
  });

  it("retrait raté au premier essai puis réussi au deuxième (même tâche) : l'alerte de l'arrêt se ferme", async () => {
    const e = await launch();
    await cancelFails(e);
    b.mock.clearFaults();
    down(e.eventId, 1);
    await settle();
    const [removal, ...more] = await removals(e.id);
    expect(more).toEqual([]);
    expect(removal).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(removal!.payload).not.toHaveProperty(EXPRESS_AUTO_RETRY_KEY);
    expect(await flashOn([b.ids.screen1])).toEqual([]);
    expect(await row(e.id)).toMatchObject({ status: "cancelled" });
    expect(await openAlerts(e.id)).toEqual([]);
  });

  it("alerte de l'arrêt puis alerte du retrait raté, puis l'essai automatique réussit : les deux se ferment", async () => {
    const e = await launch();
    const stopJob = await cancelFails(e);
    await settle();
    const [removal] = await removals(e.id);
    expect(removal).toMatchObject({ status: "failed" });
    expect(await openAlerts(e.id)).toEqual([removal!.id, stopJob.id].toSorted());
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect(await flashOn([b.ids.screen1])).toEqual([]);
    expect(await openAlerts(e.id)).toEqual([]);
  });

  it("deux alertes ouvertes (arrêt, retrait raté), puis un retrait après échec réussi (pas un essai automatique) : les deux se ferment", async () => {
    const e = await launch();
    const stopJob = await cancelFails(e);
    await settle();
    const [removal] = await removals(e.id);
    expect(await openAlerts(e.id)).toEqual([removal!.id, stopJob.id].toSorted());
    // Une autre tâche de retrait après échec de la même diffusion réussit (chemin de T130, sans `autoRetry`).
    await resolveJobAlerts(b.deps, {
      id: randomUUID(),
      type: "sync_express",
      clientId: b.ids.A,
      payload: { broadcastId: e.id, [EXPRESS_AFTER_FAILURE_KEY]: true },
    });
    expect(await openAlerts(e.id)).toEqual([]);
  });

  it("alerte d'avant T14j (sans broadcastId) fermée ; alerte d'un autre type de tâche, d'une autre diffusion ou sans client gardées", async () => {
    const e = await launch();
    const other = await launch("A", b.ids.screen3);
    const stopJob = await cancelFails(e);
    const [launchOther] = await jobsOf(other.id);
    const forge = (clientId: string | null, details: Record<string, unknown>) =>
      db()
        .insert(alerts)
        .values({ clientId, type: JOB_FAILED_ALERT, targetType: "job", targetId: `qa-${randomUUID()}`, details, message: "alerte QA" })
        .returning()
        .then((r) => r[0]!);
    // Avant T14j : pas de broadcastId, la tâche citée est l'arrêt raté.
    const legacy = await forge(b.ids.A, { jobId: stopJob.id, jobType: "sync_express" });
    // Même diffusion citée, autre type de tâche : jamais fermée par un retrait express.
    const campaign = await forge(b.ids.A, { jobId: stopJob.id, jobType: "sync_campaign", campaignId: randomUUID(), broadcastId: e.id });
    // Autre diffusion du même client (même client, même type).
    const sibling = await forge(b.ids.A, { jobId: launchOther!.id, jobType: "sync_express", broadcastId: other.id });
    // Sans client (équipe Tevee), citant la diffusion.
    const noClient = await forge(null, { jobId: stopJob.id, jobType: "sync_express", broadcastId: e.id });
    // Avant T14j, chez l'autre client, qui cite la tâche d'arrêt de A.
    const legacyB = await forge(b.ids.B, { jobId: stopJob.id, jobType: "sync_express" });
    b.mock.clearFaults();
    await settle();
    expect((await removals(e.id))[0]).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(await openAlerts(e.id)).toEqual([]);
    expect(await alertById(legacy.id)).toMatchObject({ resolved: true });
    for (const kept of [campaign, sibling, noClient, legacyB]) expect(await alertById(kept.id)).toMatchObject({ resolved: false });
    expect(await row(other.id)).toMatchObject({ status: "active" });
  });
});

describe("QA T130 : diffusions « en échec » inchangées", () => {
  it("client désactivé avec une diffusion en cours et une « en échec » : seule l'alerte de l'arrêt se ferme, celle du lancement reste", async () => {
    const failed = await launchFails(b.ids.screen3);
    const live = await launch("A", b.ids.screen1);
    const otherClient = await launch("B");
    // Le retrait du passage resté de la diffusion « en échec » rate aussi.
    down(failed.eventId);
    await settle();
    const [firstRemoval] = await removals(failed.id);
    expect(firstRemoval).toMatchObject({ status: "failed" });
    expect(await openAlerts(failed.id)).toEqual([firstRemoval!.id, failed.launchJobId].toSorted());
    // Désactivation pendant la panne : l'arrêt de la diffusion en cours rate.
    down(live.eventId);
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: now() });
    await runAll();
    const [, stopLive] = await jobsOf(live.id);
    expect(stopLive).toMatchObject({ status: "failed" });
    expect(await openAlerts(live.id)).toEqual([stopLive!.id]);
    expect(await row(live.id)).toMatchObject({ status: "cancelled" });
    // Xibo revient : retrait après échec de la diffusion annulée réussi au premier essai.
    b.mock.clearFaults();
    await settle();
    const [liveRemoval] = await removals(live.id);
    expect(liveRemoval).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(await openAlerts(live.id)).toEqual([]);
    expect(await flashOn([b.ids.screen1])).toEqual([]);
    // La diffusion « en échec » n'a pas été touchée par la réussite de l'autre.
    expect(await openAlerts(failed.id)).toEqual([firstRemoval!.id, failed.launchJobId].toSorted());
    // « Relancer l'arrêt » (T89) : retrait après échec réussi, l'alerte du lancement reste.
    await retryClientStop(b.ctx.admin, b.ids.A, { data, now: now() });
    await runAll();
    const last = (await removals(failed.id)).at(-1)!;
    expect(last.id).not.toBe(firstRemoval!.id);
    expect(last).toMatchObject({ status: "succeeded" });
    expect(last.payload).not.toHaveProperty(EXPRESS_AUTO_RETRY_KEY);
    expect(await flashOn([b.ids.screen3])).toEqual([]);
    expect(await row(failed.id)).toMatchObject({ status: "failed" });
    expect(await openAlerts(failed.id)).toEqual([failed.launchJobId]);
    // Autre client : rien de changé.
    expect(await row(otherClient.id)).toMatchObject({ status: "active" });
    expect(await openAlerts(otherClient.id)).toEqual([]);
  });

  it("diffusion « en échec » : alertes traitées, retrait toujours refusé, la copie de l'alerte du retrait revient après 24 h (T88), pas celle du lancement", async () => {
    const failed = await launchFails(b.ids.screen1);
    down(failed.eventId);
    await settle();
    const [firstRemoval] = await removals(failed.id);
    expect(await openAlerts(failed.id)).toEqual([firstRemoval!.id, failed.launchJobId].toSorted());
    for (const a of await alertsOf(failed.id)) await handle(a.id);
    expect(await openAlerts(failed.id)).toEqual([]);
    let elapsed = 0;
    while (elapsed <= EXPRESS_ALERT_REOPEN_AFTER_MS) {
      advance(STEP);
      elapsed += STEP;
      await settle();
      if (elapsed < EXPRESS_ALERT_REOPEN_AFTER_MS - STEP) expect(await openAlerts(failed.id)).toEqual([]);
    }
    advance(STEP);
    await settle();
    expect(await openAlerts(failed.id)).toEqual([firstRemoval!.id]);
    // Xibo revient : l'essai automatique réussit et ferme la copie ; le lancement reste traité.
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect(await flashOn([b.ids.screen1])).toEqual([]);
    expect(await openAlerts(failed.id)).toEqual([]);
    expect(await row(failed.id)).toMatchObject({ status: "failed" });
    const launchAlerts = (await alertsOf(failed.id)).filter((a) => a.targetId === failed.launchJobId);
    expect(launchAlerts).toHaveLength(1);
    expect(launchAlerts[0]).toMatchObject({ handledByUserId: b.ids.admin });
  });
});
