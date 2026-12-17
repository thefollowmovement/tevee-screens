// T13b (tour 2) : si la liste des écrans à vérifier n'a pas pu être lue
// (erreur de base), la tâche « reconcile » ne prétend pas « écran pas prêt » :
// erreur interne (nouvel essai, puis échec avec alerte pour l'équipe Tevee).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseReconcileResult } from "@/server/admin/reconcile-check";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { createDataAccess } from "@/server/auth";
import { alerts, jobs, screens } from "@/server/db/schema";
import { JOB_HANDLERS } from "./jobs/handlers";
import { INTERNAL_ERROR_FINAL, INTERNAL_ERROR_RETRY, runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const stub = vi.hoisted(() => ({ readFailed: false }));
vi.mock("./reconcile", async (importOriginal) => {
  const original = await importOriginal<typeof import("./reconcile")>();
  return {
    ...original,
    reconcileScreens: (async (...args: Parameters<typeof original.reconcileScreens>) => {
      const result = await original.reconcileScreens(...args);
      return stub.readFailed ? { ...result, outcomes: [], readFailed: true as const } : result;
    }) as typeof original.reconcileScreens,
  };
});

let b: Bench;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
});
afterEach(async () => {
  stub.readFailed = false;
  await b?.close();
});
afterAll(closeSharedDatabase);

it("liste des écrans illisible : erreur interne, jamais « pas prêt »", async () => {
  stub.readFailed = true;
  // Écran attribué au client A (pas besoin de préparation : la lecture « échoue »).
  const [screen] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));
  expect(screen!.clientId).toBe(b.ids.A);
  const { job } = await createDataAccess(b.handle.db).jobs.requestReconcile(b.ctx.admin, b.ids.screen1);
  expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
  let row = (await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id)))[0]!;
  expect(row).toMatchObject({ status: "pending", error: INTERNAL_ERROR_RETRY });
  expect(parseReconcileResult(row.payload)).toBeNull();
  for (let i = 0; i < 10 && (await runNextJob(b.deps, JOB_HANDLERS)); i++);
  row = (await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id)))[0]!;
  expect(row).toMatchObject({ status: "failed", error: INTERNAL_ERROR_FINAL });
  expect(parseReconcileResult(row.payload)).toBeNull();
  // Erreur interne : l'équipe Tevee est bien alertée (le message de la tâche le dit).
  const failed = await b.handle.db.select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT));
  expect(failed).toHaveLength(1);
});
