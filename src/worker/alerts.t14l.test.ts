// T14l (reprise T14j) : fermeture des alertes « tâche en échec » des
// diffusions express, deux cas non couverts par le développeur de T14j :
// - anciennes alertes `sync_express` sans `details.broadcastId` (d'avant T14j),
//   rattachées par `details.jobId` → `jobs.payload` ;
// - une tâche `sync_express` normale réussie ferme aussi l'alerte d'un
//   retrait après échec (`afterFailure`) en échec de la même diffusion.
// Tâches exécutées par le vrai runner. Banc : PGlite + Xibo simulé.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { EXPRESS_AFTER_FAILURE_KEY } from "@/server/auth";
import { alerts, jobs } from "@/server/db/schema";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const alertById = async (id: string) => (await b.handle.db.select().from(alerts).where(eq(alerts.id, id)))[0]!;
const alertOfJob = async (jobId: string) =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT))).find(
    (a) => a.targetType === "job" && a.targetId === jobId,
  );

const outcome = (status: "failed" | "succeeded"): JobHandlers => {
  const run = async () => (status === "failed" ? { status, message: "Xibo a répondu 500" } : { status });
  return { sync_campaign: { run }, sync_express: { run } } as JobHandlers;
};

/** Insère une tâche en attente et la fait exécuter par le runner avec le résultat voulu. */
async function runJob(
  clientId: string,
  type: "sync_campaign" | "sync_express",
  payload: Record<string, unknown>,
  status: "failed" | "succeeded",
  createdByRole: "client" | "system" = "client",
) {
  const [job] = await b.handle.db.insert(jobs).values({ type, clientId, createdByRole, payload }).returning();
  expect(await runNextJob(b.deps, outcome(status))).toBe(true);
  const [row] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job!.id));
  expect(row!.status).toBe(status);
  return job!;
}

/** Tâche en échec et son alerte telle qu'écrite avant T14j (details sans broadcastId / campaignId). */
async function legacyFailure(clientId: string, type: "sync_campaign" | "sync_express", payload: Record<string, unknown>) {
  const [job] = await b.handle.db
    .insert(jobs)
    .values({ type, clientId, createdByRole: "client", status: "failed", payload })
    .returning();
  const [alert] = await b.handle.db
    .insert(alerts)
    .values({
      clientId,
      type: JOB_FAILED_ALERT,
      level: "warning",
      targetType: "job",
      targetId: job!.id,
      details: { jobId: job!.id, jobType: type },
      message: `[tâche ${job!.id}] Tâche « ${type} » en échec : ancienne alerte`,
    })
    .returning();
  expect(alert!.details).not.toHaveProperty("broadcastId");
  return alert!;
}

describe("T14l — anciennes alertes de diffusion express (sans details.broadcastId)", () => {
  it("une tâche sync_express réussie de la même diffusion ferme l'ancienne alerte ; autre diffusion, autre client, campagne : restent ouvertes", async () => {
    const same = await legacyFailure(b.ids.A, "sync_express", { broadcastId: "bc-1" });
    const sameBis = await legacyFailure(b.ids.A, "sync_express", { broadcastId: "bc-1" });
    const otherBroadcast = await legacyFailure(b.ids.A, "sync_express", { broadcastId: "bc-2" });
    const otherClient = await legacyFailure(b.ids.B, "sync_express", { broadcastId: "bc-1" });
    const campaign = await legacyFailure(b.ids.A, "sync_campaign", { campaignId: "bc-1" });

    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "succeeded");

    expect(await alertById(same.id)).toMatchObject({ resolved: true, handledByUserId: null });
    expect((await alertById(same.id)).resolvedAt).toBeInstanceOf(Date);
    expect((await alertById(sameBis.id)).resolved).toBe(true);
    for (const a of [otherBroadcast, otherClient, campaign]) expect((await alertById(a.id)).resolved).toBe(false);
  });

  it("la diffusion de l'autre client réussit à son tour : seule son ancienne alerte se ferme", async () => {
    const ofA = await legacyFailure(b.ids.A, "sync_express", { broadcastId: "bc-1" });
    const ofB = await legacyFailure(b.ids.B, "sync_express", { broadcastId: "bc-1" });
    await runJob(b.ids.B, "sync_express", { broadcastId: "bc-1" }, "succeeded");
    expect((await alertById(ofB.id)).resolved).toBe(true);
    expect((await alertById(ofA.id)).resolved).toBe(false);
  });
});

describe("T14l — tâche sync_express normale réussie et alerte d'un retrait après échec", () => {
  it("ferme l'alerte du retrait après échec en échec de la même diffusion (pas celle d'une autre diffusion ni d'un autre client)", async () => {
    const afterFailure = { [EXPRESS_AFTER_FAILURE_KEY]: true };
    const cleanup = await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1", ...afterFailure }, "failed", "system");
    const cleanupOther = await runJob(b.ids.A, "sync_express", { broadcastId: "bc-2", ...afterFailure }, "failed", "system");
    const cleanupB = await runJob(b.ids.B, "sync_express", { broadcastId: "bc-1", ...afterFailure }, "failed", "system");
    expect((await alertOfJob(cleanup.id))!.details).toMatchObject({ jobType: "sync_express", broadcastId: "bc-1" });
    for (const j of [cleanup, cleanupOther, cleanupB]) expect((await alertOfJob(j.id))!.resolved).toBe(false);

    // Tâche normale (sans marqueur afterFailure) de la même diffusion, réussie.
    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "succeeded");

    expect((await alertOfJob(cleanup.id))!.resolved).toBe(true);
    expect((await alertOfJob(cleanupOther.id))!.resolved).toBe(false);
    expect((await alertOfJob(cleanupB.id))!.resolved).toBe(false);
  });
});
