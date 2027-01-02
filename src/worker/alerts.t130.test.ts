// T130 : une diffusion express « annulée » (arrêtée par le commerçant, ou
// client désactivé) dont l'arrêt a raté reçoit une tâche de retrait après
// échec. Quand ce retrait réussit du premier coup, plus rien n'est à faire :
// l'alerte de l'arrêt raté se ferme (même condition que l'essai automatique,
// T53). Une diffusion « en échec » au lancement garde l'alerte du lancement
// (T14j, T89). Jamais l'alerte d'une autre diffusion ni d'un autre client.
// Banc : PGlite + Xibo simulé, worker réel (runner + scheduleExpressCleanups).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, EXPRESS_AFTER_FAILURE_KEY, type DataAccess } from "@/server/auth";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { alerts, expressBroadcasts, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { expressWorkerHelpers } from "@/test-utils/express-worker";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 60 * 60_000;

let b: Bench;
let data: DataAccess;
const visuel = { A: "", B: "" };

const db = () => b.handle.db;
const now = () => b.deps.now();
const { runAll, settle, makeMedia, jobsOf, flashOn } = expressWorkerHelpers(() => b, () => data);

beforeEach(async () => {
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
/** Alertes « tâche en échec » encore ouvertes de la diffusion, chez son client (cible = la tâche). */
const openAlerts = async (id: string) => {
  const { clientId } = await row(id);
  return (await db().select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT)))
    .filter((a) => !a.resolved && a.clientId === clientId && a.details?.broadcastId === id)
    .map((a) => a.targetId)
    .toSorted();
};
/** Xibo refuse de retirer ce passage (jusqu'à `clearFaults`). */
const down = (eventId: number) =>
  b.mock.control({ type: "http", method: "DELETE", path: `/api/schedule/${eventId}`, status: 500, times: 1_000_000 });

/** Diffusion lancée avec succès sur l'écran, pour le client. */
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

/** Arrêt raté (Xibo refuse le retrait) : la tâche d'arrêt échoue et ouvre son alerte. */
async function stopFails(e: { id: string; eventId: number }, stop: () => Promise<unknown>) {
  down(e.eventId);
  await stop();
  await runAll();
  const [, stopJob, ...others] = await jobsOf(e.id);
  expect(others).toEqual([]);
  expect(stopJob).toMatchObject({ status: "failed" });
  expect(stopJob!.payload).not.toHaveProperty(EXPRESS_AFTER_FAILURE_KEY);
  expect(await openAlerts(e.id)).toEqual([stopJob!.id]);
  expect(await row(e.id)).toMatchObject({ status: "cancelled" });
  return stopJob!;
}

/** Tâche de retrait après échec de la diffusion (une seule), réussie au premier essai. */
async function removalSucceededFirstTime(id: string) {
  const removals = (await jobsOf(id)).filter((j) => j.payload[EXPRESS_AFTER_FAILURE_KEY] === true);
  expect(removals).toHaveLength(1);
  // `attempts` compte les essais ratés : 0 = réussi au premier essai.
  expect(removals[0]).toMatchObject({ status: "succeeded", attempts: 0 });
  expect(removals[0]!.payload).not.toHaveProperty("autoRetry");
}

describe("T130 : retrait après échec réussi d'une diffusion annulée", () => {
  it("arrêtée par le commerçant, arrêt raté, retrait réussi au premier essai : l'alerte de l'arrêt se ferme", async () => {
    const e = await launch();
    await stopFails(e, () => cancelExpressBroadcast(b.ctx.a, e.id, { data, now: now() }));
    // Panne courte : Xibo revient avant le retrait après échec.
    b.mock.clearFaults();
    await settle();
    await removalSucceededFirstTime(e.id);
    expect(await flashOn([b.ids.screen1])).toEqual([]);
    expect(await row(e.id)).toMatchObject({ status: "cancelled" });
    expect(await openAlerts(e.id)).toEqual([]);
  });

  it("client désactivé, arrêt raté, retrait réussi au premier essai : l'alerte de l'arrêt se ferme", async () => {
    const e = await launch();
    const stopJob = await stopFails(e, () => setClientActive(b.ctx.admin, b.ids.A, false, { data, now: now() }));
    expect(stopJob.payload).toMatchObject({ clientState: "inactive" });
    b.mock.clearFaults();
    await settle();
    await removalSucceededFirstTime(e.id);
    expect(await flashOn([b.ids.screen1])).toEqual([]);
    expect(await row(e.id)).toMatchObject({ status: "cancelled" });
    expect(await openAlerts(e.id)).toEqual([]);
  });

  it("lancement en échec, retrait après échec réussi au premier essai : l'alerte du lancement reste ouverte (T14j, T89)", async () => {
    // Les essais du lancement échouent, mais le dernier a créé le passage dans Xibo (réponse perdue).
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { broadcast, job } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: visuel.A, screenIds: [b.ids.screen1], endsAt: new Date(now().getTime() + 3 * HOUR) },
      { data, now: now() },
    );
    await runAll();
    expect(await row(broadcast.id)).toMatchObject({ status: "failed" });
    expect(await flashOn([b.ids.screen1])).toHaveLength(1);
    expect(await openAlerts(broadcast.id)).toEqual([job.id]);
    await settle();
    await removalSucceededFirstTime(broadcast.id);
    expect(await flashOn([b.ids.screen1])).toEqual([]);
    expect(await row(broadcast.id)).toMatchObject({ status: "failed" });
    expect(await openAlerts(broadcast.id)).toEqual([job.id]);
  });

  it("deux diffusions du même client et un autre client : seule l'alerte de la bonne diffusion se ferme", async () => {
    const [one, two] = [await launch("A", b.ids.screen1), await launch("A", b.ids.screen3)];
    const other = await launch("B");
    const stopOne = await stopFails(one, () => cancelExpressBroadcast(b.ctx.a, one.id, { data, now: now() }));
    const stopTwo = await stopFails(two, () => cancelExpressBroadcast(b.ctx.a, two.id, { data, now: now() }));
    const stopOther = await stopFails(other, () => cancelExpressBroadcast(b.ctx.b, other.id, { data, now: now() }));
    // Alerte forgée chez B qui cite la diffusion de A : jamais fermée par A.
    const [forged] = await db()
      .insert(alerts)
      .values({
        clientId: b.ids.B,
        type: JOB_FAILED_ALERT,
        targetType: "job",
        targetId: `forge-${stopOther.id}`,
        details: { jobId: stopOther.id, jobType: "sync_express", broadcastId: one.id },
        message: "alerte forgée",
      })
      .returning();
    // Seul le passage de la première diffusion peut être retiré.
    b.mock.clearFaults();
    down(two.eventId);
    down(other.eventId);
    await settle();
    await removalSucceededFirstTime(one.id);
    expect(await openAlerts(one.id)).toEqual([]);
    // Les deux autres gardent l'alerte de leur arrêt raté (et ouvrent celle de leur retrait raté).
    expect(await openAlerts(two.id)).toContain(stopTwo.id);
    expect(await openAlerts(other.id)).toContain(stopOther.id);
    expect(await row(two.id)).toMatchObject({ status: "cancelled" });
    expect(await flashOn([b.ids.screen3])).toHaveLength(1);
    expect(await flashOn([b.ids.screen2])).toHaveLength(1);
    const [forgedRow] = await db().select().from(alerts).where(eq(alerts.id, forged!.id));
    expect(forgedRow).toMatchObject({ clientId: b.ids.B, resolved: false });
    // L'alerte de l'arrêt de A, elle, est bien celle qui s'est fermée.
    expect(await db().select().from(alerts).where(eq(alerts.targetId, stopOne.id))).toMatchObject([{ clientId: b.ids.A, resolved: true }]);
  });
});
