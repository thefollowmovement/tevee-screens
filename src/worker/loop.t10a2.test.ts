// T10a2 : la boucle du worker tente toujours au moins une tâche par tour, même
// quand la synchro et ses étapes (entretien, fin des diffusions express)
// durent plus longtemps que l'intervalle de synchro (Xibo lent). Avant la
// correction, les tâches restaient « à faire » indéfiniment dans ce cas
// (cause du test « deux boucles de worker » de alerts-t12.qa.test.ts).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { alerts, expressBroadcasts, jobs, media } from "@/server/db/schema";
import { maintainScreenshotJobs } from "./alerts";
import { scheduleExpressCleanups } from "./jobs/express";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { createWorkerLoop, type WorkerSteps } from "./loop";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const SYNC_INTERVAL_MS = 5;
/** Synchro réelle, ralentie bien au-delà de l'intervalle (comme un Xibo lent). */
const slowSync: typeof syncScreens = async (deps) => {
  const result = await syncScreens(deps);
  await new Promise((r) => setTimeout(r, 4 * SYNC_INTERVAL_MS));
  return result;
};
/** Étapes par défaut de la boucle (dont la fin des diffusions express), synchro lente. */
const slowSteps: WorkerSteps = {
  sync: slowSync,
  runJob: runNextJob,
  maintain: maintainScreenshotJobs,
  expressCleanups: scheduleExpressCleanups,
};

const failingPublish: JobHandlers = { publish: { run: async () => ({ status: "failed", message: "Xibo 500" }) } };

const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;

/** Fait tourner la boucle jusqu'à `done()` (au plus `maxMs`), puis l'arrête proprement. */
async function runLoopUntil(handlers: JobHandlers, done: () => Promise<boolean>, maxMs = 5000) {
  const loop = createWorkerLoop(
    { ...b.deps, config: { ...b.deps.config, syncIntervalMs: SYNC_INTERVAL_MS, jobPollMs: 5 } },
    handlers,
    slowSteps,
  );
  const running = loop.run();
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline && !(await done())) await new Promise((r) => setTimeout(r, 20));
  loop.stop();
  await running;
}

describe("boucle du worker : synchro plus longue que l'intervalle", () => {
  it("une tâche qui échoue définitivement est bien exécutée et ouvre son alerte « tâche en échec » (étape des diffusions express active)", async () => {
    const job = await data.jobs.create(b.ctx.a, { type: "publish", payload: { screenId: b.ids.screen1 } });
    await runLoopUntil(failingPublish, async () => (await jobRow(job.id)).status === "failed");

    expect((await jobRow(job.id)).status).toBe("failed");
    const failed = (await b.handle.db.select().from(alerts)).filter((a) => a.type === JOB_FAILED_ALERT);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ targetId: job.id, clientId: b.ids.A });
  });

  it("diffusion express terminée : la boucle crée UNE tâche de fin et l'exécute, à côté des autres tâches", async () => {
    const [m] = await b.handle.db
      .insert(media)
      .values({ clientId: b.ids.A, name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png" })
      .returning();
    const now = Date.now();
    const [broadcast] = await b.handle.db
      .insert(expressBroadcasts)
      .values({
        clientId: b.ids.A,
        mediaId: m!.id,
        startsAt: new Date(now - 2 * 3_600_000),
        endsAt: new Date(now - 60_000),
        status: "active",
      })
      .returning();
    const publish = await data.jobs.create(b.ctx.a, { type: "publish", payload: { screenId: b.ids.screen1 } });
    const ran: string[] = [];
    const handlers: JobHandlers = {
      ...failingPublish,
      // Handler factice : seule compte ici l'exécution de la tâche par la boucle.
      sync_express: {
        run: async (run) => {
          ran.push(String(run.job.payload.broadcastId));
          return { status: "succeeded" };
        },
      },
    };
    const expressJobs = async () => (await b.handle.db.select().from(jobs)).filter((j) => j.type === "sync_express");
    await runLoopUntil(
      handlers,
      async () => (await jobRow(publish.id)).status === "failed" && ran.length > 0,
    );

    expect((await jobRow(publish.id)).status).toBe("failed");
    const created = await expressJobs();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ clientId: b.ids.A, createdByRole: "system", status: "succeeded" });
    expect(created[0]!.payload.broadcastId).toBe(broadcast!.id);
    expect(ran).toEqual([broadcast!.id]);
  });
});
