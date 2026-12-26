// QA T95 (points 10 et 11) : marque « passage peut-être créé » et créations de
// tâches de retrait express, cas limites contre le Xibo simulé.
// - réponse perdue → panne → refus (3 essais) : la marque reste, « passe
//   peut-être » sans jargon ; le retrait automatique retire le passage, puis la
//   diffusion n'est plus « passe peut-être » et la préparation passe ;
// - panne sans création → refus : la marque reste (on ne peut pas savoir) ; le
//   retrait automatique (rien à retirer) la fait tomber pour l'affichage ;
// - réponse perdue → passage revu → réussite : pas de doublon, pas « passe peut-être » ;
// - refus au premier essai (données refusées, ou droits refusés) : marque retirée ;
// - isolation : la diffusion « passe peut-être » de B n'est ni vue ni touchée par A ;
// - point 10 : deux clients, deux diffusions à retirer dans le même passage :
//   deux tâches ; tâche active déjà là : rien créé, aucune erreur, rien effacé.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { expressBroadcasts, jobs, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { expressWorkerHelpers, JARGON } from "@/test-utils/express-worker";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARATION_BLOCKED } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let visuelA = "";
let visuelB = "";
const db = () => b.handle.db;
const now = () => b.deps.now();
const { runAll, settle, makeMedia, jobsOf, lastPrepare, flashOn, seen, hideExpressEvents, expectNoJargon } = expressWorkerHelpers(
  () => b,
  () => data,
);

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 });
  data = createDataAccess(db());
  for (const [screenId, client, name] of [
    [b.ids.screen1, b.ids.A, "Vitrine"],
    [b.ids.screen3, b.ids.A, "Caisse"],
    [b.ids.screen2, b.ids.B, "Comptoir"],
  ] as const) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, client, name, { data, storageDir: b.deps.config.storageDir });
  }
  await runAll();
  visuelA = await makeMedia(b.ids.A, "promo");
  visuelB = await makeMedia(b.ids.B, "baguette");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

const SCREENS_A = () => [b.ids.screen1, b.ids.screen3];
const launchA = () =>
  createExpressBroadcast(b.ctx.a, { mediaId: visuelA, screenIds: SCREENS_A(), endsAt: new Date(now().getTime() + 6 * 3_600_000) }, { data, now: now() });
const launchB = () =>
  createExpressBroadcast(b.ctx.b, { mediaId: visuelB, screenIds: [b.ids.screen2], endsAt: new Date(now().getTime() + 6 * 3_600_000) }, { data, now: now() });

/** Désactive puis réactive A : préparation des écrans de A (reconnaissance des passages perdus, T92/T94). */
async function reactivateA() {
  await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: now() });
  await settle();
  await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: now() });
  await settle();
}

describe("QA T95 point 11 — enchaînements d'essais", () => {
  it("réponse perdue → panne → refus (3 essais) : marque gardée, « passe peut-être » ; retrait automatique : passage et marque partis", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { broadcast } = await launchA();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const hidden = hideExpressEvents();
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 503, times: 1 });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await jobsOf(broadcast.id))[0]).toMatchObject({ status: "pending", attempts: 2 });
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 1 });
    await runAll();
    hidden.on = false;
    const [job] = await jobsOf(broadcast.id);
    expect(job).toMatchObject({ status: "failed", attempts: 3 });
    expect(job!.payload.eventMaybe).toBe(true);
    // Un seul passage (celui du 1er essai), le refus n'a rien créé.
    expect(await flashOn(SCREENS_A())).toHaveLength(1);
    const v = await seen(b.ctx.a, broadcast.id);
    expect(v).toMatchObject({ status: "uncertain", message: translate("fr", "express.uncertain") });
    expectNoJargon(v);

    // Retrait automatique après échec (Xibo répond normalement) : le passage part.
    b.mock.clearFaults();
    await settle();
    expect(await flashOn(SCREENS_A())).toEqual([]);
    const after = await seen(b.ctx.a, broadcast.id);
    expect(after?.status).not.toBe("uncertain");
    expectNoJargon(after);
    // La marque ne compte plus (tâche réussie depuis) : la préparation des deux écrans passe, rien d'autre touché.
    await reactivateA();
    for (const screenId of SCREENS_A()) expect(await lastPrepare(screenId), screenId).toMatchObject({ status: "succeeded", error: null });
  });

  it("panne avant toute création → refus : marque gardée (on ne peut pas savoir), puis le retrait automatique (rien à retirer) la fait tomber", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 503, times: 1 });
    const { broadcast } = await launchA();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 1 });
    await runAll();
    const [job] = await jobsOf(broadcast.id);
    expect(job).toMatchObject({ status: "failed" });
    expect(job!.payload.eventMaybe).toBe(true);
    expect(await flashOn(SCREENS_A())).toEqual([]);
    expect(await seen(b.ctx.a, broadcast.id)).toMatchObject({ status: "uncertain" });
    b.mock.clearFaults();
    await settle();
    const v = await seen(b.ctx.a, broadcast.id);
    expect(v?.status).toBe("failed");
    expectNoJargon(v);
    await reactivateA();
    for (const screenId of SCREENS_A()) expect(await lastPrepare(screenId), screenId).toMatchObject({ status: "succeeded", error: null });
  });

  it("réponse perdue → passage revu → réussite : aucun doublon, diffusion « en cours » (pas « passe peut-être »)", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { broadcast } = await launchA();
    await runAll();
    const [job] = await jobsOf(broadcast.id);
    expect(job).toMatchObject({ status: "succeeded" });
    const flash = await flashOn(SCREENS_A());
    expect(flash).toHaveLength(1);
    const [row] = await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id));
    expect(row!.xiboEventId).toBe(flash[0]!.eventId);
    const v = await seen(b.ctx.a, broadcast.id);
    expect(v?.status).not.toBe("uncertain");
    expect(v?.status).not.toBe("failed");
    // Annulation : le passage part, plus rien.
    await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: now() });
    await settle();
    expect(await flashOn(SCREENS_A())).toEqual([]);
  });

  it.each([
    ["données refusées (422)", 422],
    ["droits refusés (403)", 403],
  ])("%s dès le premier essai : marque retirée, « en échec » sans jargon, préparation qui passe", async (_t, status) => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status });
    const { broadcast } = await launchA();
    await runAll();
    b.mock.clearFaults();
    const [job] = await jobsOf(broadcast.id);
    expect(job).toMatchObject({ status: "failed", attempts: 1 });
    expect(job!.payload.eventMaybe).toBeUndefined();
    const v = await seen(b.ctx.a, broadcast.id);
    expect(v?.status).toBe("failed");
    expectNoJargon(v);
    await settle();
    expect(await flashOn(SCREENS_A())).toEqual([]);
  });

  it("isolation : la diffusion « passe peut-être » de B n'est ni vue par A, ni touchée par ses retraits et préparations", async () => {
    // B : réponse perdue puis refus avec passage caché → « passe peut-être », passage dans Xibo sur l'écran de B.
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { broadcast: bb } = await launchB();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const hidden = hideExpressEvents();
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 1 });
    await runAll();
    hidden.on = false;
    b.mock.clearFaults();
    expect(await seen(b.ctx.b, bb.id)).toMatchObject({ status: "uncertain" });
    const flashB = await flashOn([b.ids.screen2]);
    expect(flashB).toHaveLength(1);
    // Xibo refuse de retirer le passage de B : il reste, « passe peut-être ».
    b.mock.control({ type: "http", method: "DELETE", path: `/api/schedule/${flashB[0]!.eventId}`, status: 500 });
    const snapshot = JSON.stringify(flashB);

    // A : lancement refusé dès le premier essai, puis retrait, désactivation, réactivation.
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 1 });
    const { broadcast: ba } = await launchA();
    await runAll();
    expect(await seen(b.ctx.a, bb.id)).toBeUndefined();
    expect(await seen(b.ctx.b, ba.id)).toBeUndefined();
    await reactivateA();
    for (const screenId of SCREENS_A()) expect(await lastPrepare(screenId), screenId).toMatchObject({ status: "succeeded" });
    // Le passage de B est intact, sa marque aussi.
    expect(JSON.stringify(await flashOn([b.ids.screen2]))).toBe(snapshot);
    expect((await jobsOf(bb.id))[0]!.payload.eventMaybe).toBe(true);
    expect(await seen(b.ctx.b, bb.id)).toMatchObject({ status: "uncertain" });
    // Tâches de A : jamais sur la diffusion de B.
    const aJobs = await db().select().from(jobs).where(eq(jobs.clientId, b.ids.A));
    expect(aJobs.some((j) => j.payload.broadcastId === bb.id)).toBe(false);
    expect(PREPARATION_BLOCKED).not.toMatch(JARGON);
  });
});

describe("QA T95 point 10 — créations de tâches de retrait express", () => {
  /** Lancement refusé (aucun passage, diffusion « en échec »). */
  async function refused(launch: () => ReturnType<typeof launchA>) {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422 });
    const { broadcast } = await launch();
    await runAll();
    b.mock.clearFaults();
    return broadcast.id;
  }

  it("deux clients, deux diffusions à retirer dans le même passage : une tâche chacune, au bon client", async () => {
    const a = await refused(launchA);
    const bb = await refused(launchB);
    expect(await scheduleExpressCleanups(b.deps)).toBe(2);
    const ja = (await jobsOf(a)).filter((j) => j.status === "pending");
    const jb = (await jobsOf(bb)).filter((j) => j.status === "pending");
    expect(ja.map((j) => j.clientId)).toEqual([b.ids.A]);
    expect(jb.map((j) => j.clientId)).toEqual([b.ids.B]);
    // Passage suivant : tâches actives déjà là → rien créé, aucune erreur.
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    expect((await jobsOf(a)).filter((j) => j.status === "pending")).toHaveLength(1);
    await runAll();
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
  });

  /**
   * Course : une tâche active de la diffusion est créée ailleurs (même instant) entre la
   * sélection et l'insertion de `scheduleExpressCleanups` : juste avant sa première insertion.
   */
  function raceBeforeFirstInsert(broadcastId: string) {
    const race = { done: false };
    const handle = db();
    const execute = handle.execute.bind(handle);
    vi.spyOn(handle, "execute").mockImplementation((async (query: Parameters<typeof handle.execute>[0]) => {
      if (!race.done && (new Error().stack ?? "").includes("insertExpressJobUnlessActive")) {
        race.done = true;
        await handle
          .insert(jobs)
          .values({ type: "sync_express", clientId: b.ids.A, createdByRole: "system", payload: { broadcastId, syncRequests: 0 } });
      }
      return execute(query);
    }) as unknown as typeof handle.execute);
    return race;
  }

  it("course avec une tâche active créée au même instant (retrait après échec) : rien créé en plus, aucune erreur", async () => {
    const id = await refused(launchA);
    const race = raceBeforeFirstInsert(id);
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    expect(race.done).toBe(true);
    vi.restoreAllMocks();
    expect((await jobsOf(id)).filter((j) => j.status === "pending")).toHaveLength(1);
  });

  it("course avec une tâche active créée au même instant (nouvel essai automatique) : rien créé, ancien essai gardé, aucune erreur", async () => {
    const id = await refused(launchA);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    const old = new Date(now().getTime() - EXPRESS_RETRY_DELAY_MS - 60_000);
    await db()
      .update(jobs)
      .set({ status: "failed", finishedAt: old })
      .where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'afterFailure' = 'true'`, sql`${jobs.payload} ->> 'broadcastId' = ${id}`));
    const before = (await jobsOf(id)).map((j) => j.id);
    const race = raceBeforeFirstInsert(id);
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    expect(race.done).toBe(true);
    vi.restoreAllMocks();
    const after = await jobsOf(id);
    for (const j of before) expect(after.map((x) => x.id)).toContain(j);
    expect(after.filter((j) => j.status === "pending")).toHaveLength(1);
  });

  it("nouvel essai automatique alors qu'une tâche active existe déjà : rien créé, rien effacé, aucune erreur", async () => {
    const id = await refused(launchA);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    const old = new Date(now().getTime() - EXPRESS_RETRY_DELAY_MS - 60_000);
    await db()
      .update(jobs)
      .set({ status: "failed", finishedAt: old })
      .where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'afterFailure' = 'true'`, sql`${jobs.payload} ->> 'broadcastId' = ${id}`));
    // Premier nouvel essai automatique créé, puis en échec il y a longtemps.
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await db()
      .update(jobs)
      .set({ status: "failed", finishedAt: old })
      .where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'autoRetry' = 'true'`, sql`${jobs.payload} ->> 'broadcastId' = ${id}`));
    // Une tâche active de la diffusion apparaît (créée ailleurs au même instant), plus récente.
    const [active] = await db()
      .insert(jobs)
      .values({ type: "sync_express", clientId: b.ids.A, createdByRole: "system", payload: { broadcastId: id, syncRequests: 0 } })
      .returning();
    const before = (await jobsOf(id)).map((j) => j.id).sort();
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    expect((await jobsOf(id)).map((j) => j.id).sort()).toEqual(before);
    expect(active).toBeDefined();
  });
});
