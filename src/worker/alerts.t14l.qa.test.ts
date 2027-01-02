// QA T14l — fermeture des alertes « tâche en échec » des diffusions express
// (reprise T14j). Cas limites non couverts par le développeur :
// - ancienne alerte (sans details.broadcastId) dont la tâche a été supprimée,
//   ou dont details.jobId est absent / pas une chaîne / désigne une tâche d'un
//   autre client ou d'un autre type : reste ouverte, sans erreur, et les
//   autres alertes se ferment quand même ;
// - ancienne alerte d'un retrait après échec : fermée par une tâche normale
//   réussie de la même diffusion ;
// - un retrait après échec réussi ne ferme que sa propre alerte (ni les
//   anciennes, ni les nouvelles de la même diffusion) ;
// - alerte déjà marquée comme traitée par l'équipe : pas réécrite ;
// - identifiant de diffusion avec apostrophe / guillemets (requête paramétrée) ;
// - tâche réussie sans identifiant de diffusion valide : ne ferme que la sienne.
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

const AFTER_FAILURE = { [EXPRESS_AFTER_FAILURE_KEY]: true };
const alertById = async (id: string) => (await b.handle.db.select().from(alerts).where(eq(alerts.id, id)))[0]!;
const isOpen = async (id: string) => !(await alertById(id)).resolved;
const alertOfJob = async (jobId: string) =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT))).find(
    (a) => a.targetType === "job" && a.targetId === jobId,
  );
const errors = () => b.logs.filter((l) => l.level === "error");

const outcome = (status: "failed" | "succeeded"): JobHandlers => {
  const run = async () => (status === "failed" ? { status, message: "Xibo a répondu 500" } : { status });
  return { sync_campaign: { run }, sync_express: { run } } as JobHandlers;
};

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

async function failedJob(clientId: string, type: "sync_campaign" | "sync_express", payload: Record<string, unknown>) {
  const [job] = await b.handle.db
    .insert(jobs)
    .values({ type, clientId, createdByRole: "client", status: "failed", payload })
    .returning();
  return job!;
}

/** Alerte écrite comme avant T14j : `details` sans broadcastId. `details` remplaçable pour les cas abîmés. */
async function legacyAlert(clientId: string, jobId: string, details?: Record<string, unknown>) {
  const [alert] = await b.handle.db
    .insert(alerts)
    .values({
      clientId,
      type: JOB_FAILED_ALERT,
      level: "warning",
      targetType: "job",
      targetId: jobId,
      details: details ?? { jobId, jobType: "sync_express" },
      message: `[tâche ${jobId}] Tâche « sync_express » en échec : ancienne alerte`,
    })
    .returning();
  return alert!;
}

describe("QA T14l — anciennes alertes express (sans details.broadcastId), cas abîmés", () => {
  it("tâche de l'ancienne alerte supprimée : l'alerte reste ouverte, sans erreur ; l'autre ancienne alerte de la diffusion se ferme", async () => {
    const gone = await failedJob(b.ids.A, "sync_express", { broadcastId: "bc-1" });
    const goneAlert = await legacyAlert(b.ids.A, gone.id);
    const kept = await failedJob(b.ids.A, "sync_express", { broadcastId: "bc-1" });
    const keptAlert = await legacyAlert(b.ids.A, kept.id);
    await b.handle.db.delete(jobs).where(eq(jobs.id, gone.id));
    expect(await alertById(goneAlert.id)).toBeDefined();

    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "succeeded");

    expect(await isOpen(goneAlert.id)).toBe(true);
    expect(await isOpen(keptAlert.id)).toBe(false);
    expect(errors()).toEqual([]);
  });

  it("details.jobId absent, numérique, vide ou mal formé : alerte ouverte, aucune erreur SQL, les bonnes alertes se ferment", async () => {
    // Une tâche en échec de la même diffusion par alerte (une seule alerte ouverte par cible).
    const target = async () => (await failedJob(b.ids.A, "sync_express", { broadcastId: "bc-1" })).id;
    const noJobId = await legacyAlert(b.ids.A, await target(), { jobType: "sync_express" });
    const numeric = await legacyAlert(b.ids.A, await target(), { jobId: 123, jobType: "sync_express" });
    const empty = await legacyAlert(b.ids.A, await target(), { jobId: "", jobType: "sync_express" });
    const weird = await legacyAlert(b.ids.A, await target(), { jobId: "x'; DROP TABLE jobs; --", jobType: "sync_express" });
    const job = await target();
    const asObject = await legacyAlert(b.ids.A, await target(), { jobId: { id: job }, jobType: "sync_express" });
    const good = await legacyAlert(b.ids.A, job);

    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "succeeded");

    for (const a of [noJobId, numeric, empty, weird, asObject]) expect(await isOpen(a.id), JSON.stringify(a.details)).toBe(true);
    expect(await isOpen(good.id)).toBe(false);
    expect(errors()).toEqual([]);
    expect((await b.handle.db.select().from(jobs)).length).toBeGreaterThan(0);
  });

  it("details.jobId qui désigne la tâche d'un AUTRE client (même diffusion) : ni la réussite de A ni celle de B ne la ferment", async () => {
    const jobOfB = await failedJob(b.ids.B, "sync_express", { broadcastId: "bc-1" });
    const forged = await legacyAlert(b.ids.A, jobOfB.id, { jobId: jobOfB.id, jobType: "sync_express" });

    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "succeeded");
    expect(await isOpen(forged.id)).toBe(true);
    await runJob(b.ids.B, "sync_express", { broadcastId: "bc-1" }, "succeeded");
    expect(await isOpen(forged.id)).toBe(true);
  });

  it("details.jobId qui désigne une tâche de campagne portant le même identifiant : reste ouverte", async () => {
    const campaignJob = await failedJob(b.ids.A, "sync_campaign", { broadcastId: "bc-1", campaignId: "bc-1" });
    const mismatch = await legacyAlert(b.ids.A, campaignJob.id, { jobId: campaignJob.id, jobType: "sync_express" });
    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "succeeded");
    expect(await isOpen(mismatch.id)).toBe(true);
  });

  it("details.broadcastId à null (JSON) : traitée comme une ancienne alerte, fermée par la même diffusion seulement", async () => {
    const same = await failedJob(b.ids.A, "sync_express", { broadcastId: "bc-1" });
    const other = await failedJob(b.ids.A, "sync_express", { broadcastId: "bc-2" });
    const sameAlert = await legacyAlert(b.ids.A, same.id, { jobId: same.id, jobType: "sync_express", broadcastId: null });
    const otherAlert = await legacyAlert(b.ids.A, other.id, { jobId: other.id, jobType: "sync_express", broadcastId: null });
    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "succeeded");
    expect(await isOpen(sameAlert.id)).toBe(false);
    expect(await isOpen(otherAlert.id)).toBe(true);
  });

  it("alerte récente dont details.broadcastId diffère du payload de sa tâche : c'est details qui compte", async () => {
    const job = await failedJob(b.ids.A, "sync_express", { broadcastId: "bc-1" });
    const alert = await legacyAlert(b.ids.A, job.id, { jobId: job.id, jobType: "sync_express", broadcastId: "bc-2" });
    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "succeeded");
    expect(await isOpen(alert.id)).toBe(true);
    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-2" }, "succeeded");
    expect(await isOpen(alert.id)).toBe(false);
  });

  it("ancienne alerte déjà marquée comme traitée par l'équipe : ni la date ni l'auteur ne changent", async () => {
    const job = await failedJob(b.ids.A, "sync_express", { broadcastId: "bc-1" });
    const alert = await legacyAlert(b.ids.A, job.id);
    const handledAt = new Date("2026-11-01T10:00:00Z");
    await b.handle.db
      .update(alerts)
      .set({ resolved: true, resolvedAt: handledAt, handledByUserId: b.ids.admin })
      .where(eq(alerts.id, alert.id));
    const before = await alertById(alert.id);

    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "succeeded");

    const after = await alertById(alert.id);
    expect(after.resolvedAt).toEqual(handledAt);
    expect(after.handledByUserId).toBe(b.ids.admin);
    expect(after.updatedAt).toEqual(before.updatedAt);
  });
});

describe("QA T14l — retrait après échec et anciennes alertes", () => {
  it("ancienne alerte d'un retrait après échec (payload afterFailure, details sans broadcastId) : fermée par une tâche normale réussie de la même diffusion", async () => {
    const cleanup = await failedJob(b.ids.A, "sync_express", { broadcastId: "bc-1", ...AFTER_FAILURE });
    const cleanupOther = await failedJob(b.ids.A, "sync_express", { broadcastId: "bc-2", ...AFTER_FAILURE });
    const a1 = await legacyAlert(b.ids.A, cleanup.id);
    const a2 = await legacyAlert(b.ids.A, cleanupOther.id);
    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "succeeded");
    expect(await isOpen(a1.id)).toBe(false);
    expect(await isOpen(a2.id)).toBe(true);
  });

  it("un retrait après échec réussi ne ferme que sa propre alerte : ni les anciennes ni les nouvelles de la même diffusion", async () => {
    const launch = await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "failed");
    const oldJob = await failedJob(b.ids.A, "sync_express", { broadcastId: "bc-1" });
    const oldAlert = await legacyAlert(b.ids.A, oldJob.id);
    // Le retrait après échec échoue d'abord (alerte), puis est relancé à la main et réussit.
    const cleanup = await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1", ...AFTER_FAILURE }, "failed", "system");
    expect((await alertOfJob(cleanup.id))!.resolved).toBe(false);
    await b.handle.db.update(jobs).set({ status: "pending", runAfter: null }).where(eq(jobs.id, cleanup.id));
    expect(await runNextJob(b.deps, outcome("succeeded"))).toBe(true);

    expect((await alertOfJob(cleanup.id))!.resolved).toBe(true);
    expect((await alertOfJob(launch.id))!.resolved).toBe(false);
    expect(await isOpen(oldAlert.id)).toBe(true);
  });
});

describe("QA T14l — identifiants de diffusion particuliers", () => {
  it("identifiant avec apostrophe, guillemets et barre oblique inverse : seules les alertes de cette diffusion se ferment", async () => {
    const tricky = `bc-'"\\-1`;
    const j1 = await failedJob(b.ids.A, "sync_express", { broadcastId: tricky });
    const j2 = await failedJob(b.ids.A, "sync_express", { broadcastId: "bc-1" });
    const legacy1 = await legacyAlert(b.ids.A, j1.id);
    const legacy2 = await legacyAlert(b.ids.A, j2.id);
    const fresh = await runJob(b.ids.A, "sync_express", { broadcastId: tricky }, "failed");
    await runJob(b.ids.A, "sync_express", { broadcastId: tricky }, "succeeded");
    expect(await isOpen(legacy1.id)).toBe(false);
    expect((await alertOfJob(fresh.id))!.resolved).toBe(true);
    expect(await isOpen(legacy2.id)).toBe(true);
    expect(errors()).toEqual([]);
  });

  it("tâche réussie sans identifiant de diffusion valide (vide, absent, trop long) : ne ferme aucune ancienne alerte", async () => {
    const empty = await failedJob(b.ids.A, "sync_express", { broadcastId: "" });
    const missing = await failedJob(b.ids.A, "sync_express", {});
    const long = "b".repeat(129);
    const tooLong = await failedJob(b.ids.A, "sync_express", { broadcastId: long });
    const alertsBefore = [await legacyAlert(b.ids.A, empty.id), await legacyAlert(b.ids.A, missing.id), await legacyAlert(b.ids.A, tooLong.id)];
    await runJob(b.ids.A, "sync_express", { broadcastId: "" }, "succeeded");
    await runJob(b.ids.A, "sync_express", {}, "succeeded");
    await runJob(b.ids.A, "sync_express", { broadcastId: long }, "succeeded");
    for (const a of alertsBefore) expect(await isOpen(a.id)).toBe(true);
    expect(errors()).toEqual([]);
  });
});
