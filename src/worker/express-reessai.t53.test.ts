// T53 : le retrait d'une diffusion express qui a échoué est refait tout seul
// par le worker, au plus toutes les 10 minutes, jusqu'à ce qu'il réussisse
// (`scheduleExpressCleanups`). Contre le Xibo simulé, base PGlite, horloge du
// banc partant de la vraie date (règle T38).
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, expressBroadcasts, expressBroadcastScreens, jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { cancelExpressBroadcast } from "@/server/express/service";
import { EXPRESS_RETRY_DELAY_MS, EXPRESS_RETRY_MAX_ACTIVE, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const HOUR = 60 * MIN;

let b: Bench;
let data: DataAccess;
let offset = 0;
let visuel = "";
beforeEach(async () => {
  offset = 0;
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  for (const [id, n] of [[b.ids.screen1, 1], [b.ids.screen2, 2], [b.ids.screen3, 3]] as const) {
    await b.handle.db.update(screens).set({ xiboDisplayGroupId: 900 + n }).where(eq(screens.id, id));
  }
  visuel = (
    await b.handle.db.insert(media).values({ clientId: b.ids.A, name: "Promo", type: "image", sizeBytes: 1, mimeType: "image/png", xiboMediaId: 950 }).returning()
  )[0]!.id;
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const db = () => b.handle.db;
const advance = (ms: number) => b.shift((offset += ms));
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });
const row = async (id: string) => (await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const syncJobs = async (id?: string) =>
  (await db().select().from(jobs).where(eq(jobs.type, "sync_express")).orderBy(jobs.createdAt)).filter((j) => !id || j.payload.broadcastId === id);
const openAlerts = async () => db().select().from(alerts).where(eq(alerts.resolved, false));
async function runAll() {
  let n = 0;
  while (await runNextJob(b.deps, JOB_HANDLERS)) if (++n > 100) throw new Error("boucle ?");
  return n;
}
/** Un tour de la boucle : prévoir, puis exécuter. Renvoie le nombre de tâches créées. */
async function cycle() {
  const created = await scheduleExpressCleanups(b.deps);
  await runAll();
  return created;
}

type Status = typeof expressBroadcasts.$inferSelect.status;
/** Diffusion d'une heure, commencée il y a 30 min (ou finie depuis 30 min avec `over`). */
async function broadcast(status: Status, options: { over?: boolean; event?: number; clientId?: string; screenId?: string } = {}) {
  const now = b.deps.now().getTime();
  const endsAt = new Date(now + (options.over ? -30 : 30) * MIN);
  const [e] = await db()
    .insert(expressBroadcasts)
    .values({ clientId: options.clientId ?? b.ids.A, mediaId: visuel, status, startsAt: new Date(endsAt.getTime() - HOUR), endsAt, xiboEventId: options.event ?? null })
    .returning();
  await db().insert(expressBroadcastScreens).values({ broadcastId: e!.id, screenId: options.screenId ?? b.ids.screen1 });
  return e!.id;
}
const failedJob = async (id: string, options: { afterFailure?: boolean; ago?: number; error?: string; clientId?: string } = {}) => {
  const at = new Date(b.deps.now().getTime() - (options.ago ?? 0));
  await db().insert(jobs).values({
    type: "sync_express",
    clientId: options.clientId ?? b.ids.A,
    status: "failed",
    createdByRole: "system",
    error: options.error ?? "La diffusion n'a pas pu être lancée.",
    payload: { broadcastId: id, syncRequests: 0, ...(options.afterFailure ? { afterFailure: true } : {}) },
    createdAt: at,
    finishedAt: at,
  });
};

describe("T53 : nouvel essai automatique du retrait", () => {
  it("toutes les 10 minutes pendant la panne, une seule alerte, une seule ligne de plus ; au retour : retirée, alerte fermée, plus rien", async () => {
    const id = await broadcast("cancelled", { event: 40 });
    xiboDown();
    // Premier essai immédiat (comme avant), puis la tâche après échec.
    await cycle();
    await cycle();
    const before = await syncJobs(id);
    const firstAlerts = await openAlerts();
    expect(firstAlerts.length).toBeGreaterThan(0);

    for (let i = 0; i < 6; i++) {
      advance(EXPRESS_RETRY_DELAY_MS - 5_000);
      expect(await cycle(), `essai ${i}, trop tôt`).toBe(0);
      advance(6_000);
      expect(await cycle(), `essai ${i}`).toBe(1);
      expect(await cycle(), `essai ${i}, juste après`).toBe(0);
      const now = await syncJobs(id);
      expect(now).toHaveLength(before.length + 1);
      expect(now.at(-1)).toMatchObject({ status: "failed", clientId: b.ids.A, createdByRole: "system", payload: { afterFailure: true, autoRetry: true } });
      expect((await openAlerts()).map((a) => a.id).sort()).toEqual(firstAlerts.map((a) => a.id).sort());
      // Le commerçant voit toujours la même chose et peut toujours réessayer.
      const [seen] = (await expressOverview(b.ctx.a, { data, now: b.deps.now() })).recent;
      expect(seen).toMatchObject({ id, status: "stopping", canCancel: true });
      expect(seen!.message).toBeTruthy();
    }

    b.mock.clearFaults();
    advance(EXPRESS_RETRY_DELAY_MS + 1_000);
    expect(await cycle()).toBe(1);
    expect(await row(id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await syncJobs(id)).at(-1)!.status).toBe("succeeded");
    expect(await openAlerts()).toEqual([]);
    for (let i = 0; i < 3; i++) {
      advance(HOUR);
      expect(await cycle()).toBe(0);
    }
  });

  it("diffusion « en échec » : le retrait réussit, elle reste « en échec » avec le message et l'alerte du lancement", async () => {
    const id = await broadcast("failed");
    await failedJob(id, { ago: 40 * MIN, error: "Le visuel n'est plus disponible." });
    const [launch] = await syncJobs(id);
    await failedJob(id, { ago: 30 * MIN, afterFailure: true, error: "Panne." });
    const cleanup = (await syncJobs(id)).at(-1)!;
    for (const j of [launch!, cleanup]) {
      await db().insert(alerts).values({ clientId: b.ids.A, type: "job_failed", message: "x", targetType: "job", targetId: j.id, details: { jobId: j.id, jobType: "sync_express", broadcastId: id } });
    }
    const view = async () => (await expressOverview(b.ctx.a, { data, now: b.deps.now() })).recent.map(({ status, statusLabel, message, canCancel }) => ({ status, statusLabel, message, canCancel }));
    const seen = await view();
    expect(seen).toMatchObject([{ status: "failed", canCancel: false }]);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    expect(await view()).toEqual(seen);
    await runAll();
    expect((await syncJobs(id)).at(-1)).toMatchObject({ status: "succeeded" });
    expect((await row(id)).status).toBe("failed");
    expect(await view()).toEqual(seen);
    // Comme avant T53 : l'alerte du retrait se ferme, celle du lancement reste à traiter.
    expect((await openAlerts()).map((a) => a.targetId)).toEqual([launch!.id]);
  });

  it("fin passée et retrait échoué, ou tâche interrompue après le retrait : « terminée », tout est débloqué", async () => {
    const stuck = await broadcast("active", { over: true, event: 41 });
    await failedJob(stuck, { ago: 11 * MIN });
    const crashed = await broadcast("ended", { over: true });
    await failedJob(crashed, { ago: 11 * MIN });
    expect(await cycle()).toBe(2);
    expect(await row(stuck)).toMatchObject({ status: "ended", xiboEventId: null });
    expect((await row(crashed)).status).toBe("ended");
    for (const id of [stuck, crashed]) expect((await syncJobs(id)).at(-1)!.status).toBe("succeeded");
  });

  it("jamais pour une diffusion encore à l'antenne, une tâche active, ou l'échec d'une tâche d'un autre client", async () => {
    const live = await broadcast("active", { event: 42 });
    await failedJob(live, { ago: 20 * MIN });
    const foreign = await broadcast("cancelled");
    await failedJob(foreign, { ago: 20 * MIN, clientId: b.ids.B });
    const busy = await broadcast("cancelled");
    await failedJob(busy, { ago: 20 * MIN, afterFailure: true });
    await db().insert(jobs).values({ type: "sync_express", clientId: b.ids.A, status: "waiting", runAfter: new Date(Date.now() + HOUR), payload: { broadcastId: busy }, createdAt: new Date(Date.now() - 30 * MIN) });
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
  });

  it("beaucoup d'anciennes diffusions en échec au démarrage : quelques-unes à la fois, chacune son tour, sans retarder une vraie fin ni un autre client", async () => {
    const total = EXPRESS_RETRY_MAX_ACTIVE * 2 + 2;
    const old: string[] = [];
    for (let i = 0; i < total; i++) {
      const id = await broadcast("failed", { over: true });
      await failedJob(id, { ago: 48 * HOUR - i * MIN, afterFailure: true });
      old.push(id);
    }
    const ending = await broadcast("active", { over: true, event: 43, clientId: b.ids.B, screenId: b.ids.screen2 });
    expect(await scheduleExpressCleanups(b.deps)).toBe(EXPRESS_RETRY_MAX_ACTIVE + 1);
    // Rien de plus tant que ces essais ne sont pas passés.
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    const pending = (await syncJobs()).filter((j) => j.status === "pending").map((j) => j.payload.broadcastId);
    expect(pending.sort()).toEqual([...old.slice(0, EXPRESS_RETRY_MAX_ACTIVE), ending].sort());

    // En panne : les premières échouent, et laissent leur tour aux suivantes.
    xiboDown();
    await runAll();
    for (let i = 0; i < 2; i++) await cycle();
    const tried = new Set((await syncJobs()).filter((j) => j.payload.autoRetry === true).map((j) => j.payload.broadcastId));
    expect(old.filter((id) => !tried.has(id))).toEqual([]);
    expect((await openAlerts()).every((a) => a.clientId === b.ids.B)).toBe(true);

    b.mock.clearFaults();
    for (let i = 0; i < 4; i++) {
      advance(EXPRESS_RETRY_DELAY_MS + 1_000);
      await cycle();
    }
    const last = await Promise.all([...old, ending].map(async (id) => (await syncJobs(id)).at(-1)!.status));
    expect(new Set(last)).toEqual(new Set(["succeeded"]));
    expect(await openAlerts()).toEqual([]);
  });

  it("« Réessayer l'arrêt » pendant un essai automatique : la même tâche devient une vraie demande (essais habituels, alerte si elle échoue)", async () => {
    const id = await broadcast("cancelled", { event: 44 });
    await failedJob(id, { ago: 20 * MIN, afterFailure: true });
    expect(await scheduleExpressCleanups(b.deps)).toBeGreaterThan(0);
    await db().update(jobs).set({ attempts: 2, payload: { broadcastId: id, syncRequests: 0, afterFailure: true, autoRetry: true } }).where(and(eq(jobs.type, "sync_express"), inArray(jobs.status, ["pending"])));
    const { job } = await cancelExpressBroadcast(b.ctx.a, id, { data, now: b.deps.now() });
    expect(job.payload).toEqual({ broadcastId: id, syncRequests: 1 });
    expect(job).toMatchObject({ status: "pending", attempts: 0 });
    xiboDown();
    await runAll();
    expect((await openAlerts()).map((a) => a.targetId)).toEqual([job.id]);
  });

  it("essai automatique déjà en cours : marqueurs retirés, essais inchangés ; simple retrait après échec : rien de retiré", async () => {
    const pending = and(eq(jobs.type, "sync_express"), inArray(jobs.status, ["pending", "running"]));
    for (const [status, markers, expected] of [
      ["running", { afterFailure: true, autoRetry: true }, {}],
      ["pending", { afterFailure: true }, { afterFailure: true }],
    ] as const) {
      const id = await broadcast("cancelled", { event: status === "running" ? 45 : 46 });
      await db().insert(jobs).values({ type: "sync_express", clientId: b.ids.A, status, attempts: 2, createdByRole: "system", payload: { broadcastId: id, syncRequests: 0, ...markers } });
      const { job } = await cancelExpressBroadcast(b.ctx.a, id, { data, now: b.deps.now() });
      expect(job.payload).toEqual({ broadcastId: id, syncRequests: 1, ...expected });
      expect(job).toMatchObject({ status, attempts: 2 });
      await db().delete(jobs).where(pending);
    }
  });

  it("plusieurs boucles en même temps : une seule tâche", async () => {
    const id = await broadcast("failed");
    await failedJob(id, { ago: 20 * MIN, afterFailure: true });
    const counts = await Promise.all(Array.from({ length: 5 }, () => scheduleExpressCleanups(b.deps)));
    expect(counts.reduce((a, n) => a + n, 0)).toBe(1);
    expect((await syncJobs(id)).filter((j) => j.status === "pending")).toHaveLength(1);
  });
});
