// QA T96b (reprise de T95, point 11) : retour à « N'a pas pu être lancée »,
// cas limites contre le Xibo simulé.
// - le retrait après échec tombe d'abord en panne (Xibo injoignable, erreurs
//   503 partout) : la diffusion reste « Peut-être en cours » (vrai : le passage
//   est peut-être encore là), sans jargon, et le planning la montre « peut-être »
//   sur les deux écrans ; pas de nouvel essai avant le délai ; après le délai,
//   le nouvel essai automatique réussit : passage parti, « N'a pas pu être
//   lancée » exact, plus rien au planning « maintenant » ;
// - deux enchaînements : panne avant toute création → refus ; réponse perdue
//   (passage créé) → panne → refus ;
// - isolation : la diffusion de B, lancée normalement sur son écran, n'est ni
//   vue ni touchée (passage intact, « En cours ») ; B ne peut pas arrêter celle
//   de A ; aucune tâche de B sur la diffusion de A.
import { desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { createDataAccess, EXPRESS_AFTER_FAILURE_KEY, type DataAccess } from "@/server/auth";
import { expressBroadcasts, jobs, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { loadPlanningWeek } from "@/server/planning/load";
import { assignScreen } from "@/server/screens/assignment";
import { expressWorkerHelpers } from "@/test-utils/express-worker";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let visuelA = "";
let visuelB = "";
const db = () => b.handle.db;
const now = () => b.deps.now();
const SCREENS_A = () => [b.ids.screen1, b.ids.screen3];
const { runAll, makeMedia, jobsOf, flashOn, seen, hideExpressEvents, expectNoJargon } = expressWorkerHelpers(() => b, () => data);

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

const launchA = () =>
  createExpressBroadcast(b.ctx.a, { mediaId: visuelA, screenIds: SCREENS_A(), endsAt: new Date(now().getTime() + 6 * 3_600_000) }, { data, now: now() });
const launchB = () =>
  createExpressBroadcast(b.ctx.b, { mediaId: visuelB, screenIds: [b.ids.screen2], endsAt: new Date(now().getTime() + 6 * 3_600_000) }, { data, now: now() });

/** Écrans où le planning de `ctx` montre la diffusion `id` « maintenant », avec « sûr » ou « peut-être ». */
async function planningNow(ctx: Bench["ctx"]["a"], id: string) {
  const week = await loadPlanningWeek(ctx, {}, now(), data, "fr");
  const out: Record<string, boolean> = {};
  for (const [screenId, entries] of Object.entries(week.nowByScreen)) {
    for (const e of entries) if (e.sourceId === id) out[screenId] = e.sure;
  }
  return out;
}

const SCENARIOS: [string, number, () => Promise<string>][] = [
  [
    "panne avant toute création → refus",
    0,
    async () => {
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 503, times: 1 });
      const { broadcast } = await launchA();
      expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 1 });
      await runAll();
      return broadcast.id;
    },
  ],
  [
    "réponse perdue (passage créé) → panne → refus",
    1,
    async () => {
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
      const { broadcast } = await launchA();
      expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
      const hidden = hideExpressEvents();
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 503, times: 1 });
      expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 1 });
      await runAll();
      hidden.on = false;
      return broadcast.id;
    },
  ],
];

describe("QA T96b — retrait après échec en panne d'abord, puis réussi", () => {
  it.each(SCENARIOS)(
    "%s : « Peut-être en cours » pendant la panne du retrait, puis « N'a pas pu être lancée » après le nouvel essai réussi ; B intact",
    async (_t, flashes, scenario) => {
      // B : diffusion normale, en cours sur son écran, avant tout le reste.
      const { broadcast: bb } = await launchB();
      await runAll();
      expect(await seen(b.ctx.b, bb.id)).toMatchObject({ status: "live" });
      const flashB = JSON.stringify(await flashOn([b.ids.screen2]));
      expect(JSON.parse(flashB)).toHaveLength(1);
      const bJobs = (await jobsOf(bb.id)).length;

      const id = await scenario();
      expect(await flashOn(SCREENS_A())).toHaveLength(flashes);
      const [launch] = await jobsOf(id);
      expect(launch).toMatchObject({ status: "failed" });
      expect(launch!.payload.eventMaybe).toBe(true);
      const uncertain = {
        status: "uncertain",
        statusLabel: translate("fr", "expressStatus.uncertain"),
        message: translate("fr", "express.uncertain"),
      };
      expect(await seen(b.ctx.a, id)).toMatchObject(uncertain);

      // Retrait après échec : Xibo injoignable (503 partout), tous ses essais échouent.
      b.mock.clearFaults();
      b.mock.control({ type: "http", path: "/api/*", status: 503 });
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      await runAll();
      const [, firstCleanup, ...more] = await jobsOf(id);
      expect(more).toEqual([]);
      expect(firstCleanup).toMatchObject({ status: "failed" });
      expect(firstCleanup!.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
      // Toujours « Peut-être en cours » : rien n'a pu être vérifié ni retiré.
      const during = await seen(b.ctx.a, id);
      expect(during).toMatchObject(uncertain);
      expectNoJargon(during);
      expect(await planningNow(b.ctx.a, id)).toEqual({ [b.ids.screen1]: false, [b.ids.screen3]: false });
      expect(await flashOn(SCREENS_A())).toHaveLength(flashes);
      // Pas de nouvel essai avant le délai (pas de rafale contre un Xibo en panne).
      expect(await scheduleExpressCleanups(b.deps)).toBe(0);

      // Isolation pendant la panne : B ne voit rien, ne peut pas arrêter la diffusion de A.
      expect(await seen(b.ctx.b, id)).toBeUndefined();
      expect(await planningNow(b.ctx.b, id)).toEqual({});
      await expect(cancelExpressBroadcast(b.ctx.b, id, { data, now: now() })).rejects.toThrow();
      expect(await jobsOf(id)).toHaveLength(2);

      // Xibo revient ; après le délai, nouvel essai automatique : il réussit.
      b.mock.clearFaults();
      b.shift(EXPRESS_RETRY_DELAY_MS + 60_000);
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      await runAll();
      const all = await jobsOf(id);
      expect(all[0]).toMatchObject({ id: launch!.id, status: "failed" });
      const last = all.at(-1)!;
      expect(last).toMatchObject({ status: "succeeded", error: null });
      expect(last.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
      expect(await flashOn(SCREENS_A())).toEqual([]);

      const after = await seen(b.ctx.a, id);
      expect(after).toMatchObject({
        status: "failed",
        statusLabel: translate("fr", "expressStatus.failed"),
        message: translate("fr", "expressSync.failed"),
        warning: null,
      });
      expectNoJargon(after);
      expect(await planningNow(b.ctx.a, id)).toEqual({});
      expect((await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]).toMatchObject({ status: "failed", xiboEventId: null });
      // Plus rien à faire.
      expect(await scheduleExpressCleanups(b.deps)).toBe(0);
      b.shift(2 * EXPRESS_RETRY_DELAY_MS + 60_000);
      expect(await scheduleExpressCleanups(b.deps)).toBe(0);
      expect((await seen(b.ctx.a, id))?.status).toBe("failed");

      // B : intact du début à la fin.
      expect(JSON.stringify(await flashOn([b.ids.screen2]))).toBe(flashB);
      expect(await seen(b.ctx.b, bb.id)).toMatchObject({ status: "live" });
      expect(await seen(b.ctx.a, bb.id)).toBeUndefined();
      expect(await jobsOf(bb.id)).toHaveLength(bJobs);
      const bTasks = await db().select().from(jobs).where(eq(jobs.clientId, b.ids.B)).orderBy(desc(jobs.createdAt));
      expect(bTasks.some((j) => j.payload.broadcastId === id)).toBe(false);
    },
  );
});
