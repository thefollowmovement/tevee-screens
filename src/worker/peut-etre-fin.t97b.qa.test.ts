// QA T97b : affirmations de la doc T95 (point 11, précision T97b) contre le
// Xibo simulé, pour les deux enchaînements qui laissent la marque « passage
// peut-être créé » (panne avant toute création → refus ; réponse perdue →
// panne → refus), quand le retrait après échec échoue lui aussi (Xibo
// injoignable, 503 partout) :
// - nouvel essai 10 minutes après la fin de l'essai raté (pas avant), puis de
//   nouveau 10 minutes après chaque échec ;
// - pendant ce temps « Peut-être en cours » (et « peut-être » au planning),
//   jusqu'à l'heure de fin prévue ;
// - après l'heure de fin prévue, toujours en panne : « N'a pas pu être lancée »
//   (statut, libellé, message exacts, sans jargon), plus rien au planning
//   « maintenant » ; les essais continuent ; Xibo revenu : le retrait réussit,
//   le passage part, l'affichage reste « N'a pas pu être lancée » ;
// - isolation : B ne voit jamais la diffusion de A et n'a aucune tâche dessus ;
//   A ne voit pas celle de B.
// Aucune date fixe : tout est relatif à l'horloge du banc.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { createDataAccess, EXPRESS_AFTER_FAILURE_KEY, type DataAccess } from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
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
const HOURS_6 = 6 * 3_600_000;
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
  createExpressBroadcast(b.ctx.a, { mediaId: visuelA, screenIds: SCREENS_A(), endsAt: new Date(now().getTime() + HOURS_6) }, { data, now: now() });
const launchB = () =>
  createExpressBroadcast(b.ctx.b, { mediaId: visuelB, screenIds: [b.ids.screen2], endsAt: new Date(now().getTime() + HOURS_6) }, { data, now: now() });

/** Écrans où le planning de `ctx` montre la diffusion `id` « maintenant », avec « sûr » ou « peut-être ». */
async function planningNow(ctx: Bench["ctx"]["a"], id: string) {
  const week = await loadPlanningWeek(ctx, {}, now(), data, "fr");
  const out: Record<string, boolean> = {};
  for (const [screenId, entries] of Object.entries(week.nowByScreen)) {
    for (const e of entries) if (e.sourceId === id) out[screenId] = e.sure;
  }
  return out;
}
/**
 * Tâches de la diffusion `id` à lancer après `scheduleExpressCleanups` (celles
 * de B ne comptent pas). Pas un écart de nombre de lignes : un nouvel essai
 * automatique remplace la ligne du précédent.
 */
async function cleanupsOfA(id: string) {
  await scheduleExpressCleanups(b.deps);
  return (await jobsOf(id)).filter((j) => j.status === "pending").length;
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

describe("QA T97b — doc T95 point 11 : retrait après échec en panne, jusqu'à l'heure de fin prévue et après", () => {
  it("le délai de nouvel essai écrit dans la doc est bien de 10 minutes", () => {
    expect(EXPRESS_RETRY_DELAY_MS).toBe(10 * 60_000);
  });

  it.each(SCENARIOS)(
    "%s : essais toutes les 10 min, « Peut-être en cours » jusqu'à la fin prévue, puis « N'a pas pu être lancée » ; B isolé",
    async (_t, flashes, scenario) => {
      const { broadcast: bb } = await launchB();
      await runAll();
      expect(await seen(b.ctx.b, bb.id)).toMatchObject({ status: "live" });

      const id = await scenario();
      const [launch] = await jobsOf(id);
      expect(launch).toMatchObject({ status: "failed" });
      expect(launch!.payload.eventMaybe).toBe(true);
      expect(await flashOn(SCREENS_A())).toHaveLength(flashes);
      const uncertain = {
        status: "uncertain",
        statusLabel: translate("fr", "expressStatus.uncertain"),
        message: translate("fr", "express.uncertain"),
      };
      const failed = {
        status: "failed",
        statusLabel: translate("fr", "expressStatus.failed"),
        message: translate("fr", "expressSync.failed"),
        warning: null,
      };
      expect(await seen(b.ctx.a, id)).toMatchObject(uncertain);

      // Xibo injoignable : le retrait après échec échoue.
      b.mock.clearFaults();
      b.mock.control({ type: "http", path: "/api/*", status: 503 });
      expect(await cleanupsOfA(id)).toBe(1);
      await runAll();
      expect((await jobsOf(id)).at(-1)).toMatchObject({ status: "failed" });
      expect(await seen(b.ctx.a, id)).toMatchObject(uncertain);

      // Pas de nouvel essai avant 10 minutes ; un seul après.
      b.shift(EXPRESS_RETRY_DELAY_MS - 60_000);
      expect(await cleanupsOfA(id)).toBe(0);
      b.shift(EXPRESS_RETRY_DELAY_MS + 60_000);
      expect(await cleanupsOfA(id)).toBe(1);
      // Un second passage du worker n'en ajoute pas (toujours une seule tâche à lancer).
      expect(await cleanupsOfA(id)).toBe(1);
      await runAll();
      const second = (await jobsOf(id)).at(-1)!;
      expect(second).toMatchObject({ status: "failed" });
      expect(second.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
      const during = await seen(b.ctx.a, id);
      expect(during).toMatchObject(uncertain);
      expectNoJargon(during);

      // De nouveau 10 minutes après ce nouvel échec (pas avant).
      b.shift(2 * EXPRESS_RETRY_DELAY_MS + 30_000);
      expect(await cleanupsOfA(id)).toBe(0);
      b.shift(2 * EXPRESS_RETRY_DELAY_MS + 120_000);
      expect(await cleanupsOfA(id)).toBe(1);
      await runAll();
      expect((await jobsOf(id)).at(-1)).toMatchObject({ status: "failed" });
      expect(await seen(b.ctx.a, id)).toMatchObject(uncertain);

      // Peu avant l'heure de fin prévue : toujours « Peut-être en cours », « peut-être » au planning.
      b.shift(HOURS_6 - 120_000);
      expect(await seen(b.ctx.a, id)).toMatchObject(uncertain);
      expect(await planningNow(b.ctx.a, id)).toEqual({ [b.ids.screen1]: false, [b.ids.screen3]: false });
      expect(await seen(b.ctx.b, id)).toBeUndefined();
      expect(await planningNow(b.ctx.b, id)).toEqual({});

      // Heure de fin prévue passée, Xibo toujours en panne : « N'a pas pu être lancée ».
      b.shift(HOURS_6 + 60_000);
      const afterEnd = await seen(b.ctx.a, id);
      expect(afterEnd).toMatchObject(failed);
      expectNoJargon(afterEnd);
      expect(await planningNow(b.ctx.a, id)).toEqual({});
      expect(await seen(b.ctx.b, id)).toBeUndefined();
      // Les essais continuent après la fin prévue (le passage peut encore être dans Xibo).
      expect(await cleanupsOfA(id)).toBe(1);
      await runAll();
      expect((await jobsOf(id)).at(-1)).toMatchObject({ status: "failed" });
      expect(await seen(b.ctx.a, id)).toMatchObject(failed);

      // Xibo revenu, 10 minutes plus tard : retrait réussi, passage parti, affichage inchangé.
      b.mock.clearFaults();
      b.shift(HOURS_6 + EXPRESS_RETRY_DELAY_MS + 120_000);
      expect(await cleanupsOfA(id)).toBe(1);
      await runAll();
      const last = (await jobsOf(id)).at(-1)!;
      expect(last).toMatchObject({ status: "succeeded", error: null });
      expect(last.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
      expect(await flashOn(SCREENS_A())).toEqual([]);
      const end = await seen(b.ctx.a, id);
      expect(end).toMatchObject(failed);
      expectNoJargon(end);
      b.shift(HOURS_6 + 3 * EXPRESS_RETRY_DELAY_MS);
      expect(await cleanupsOfA(id)).toBe(0);

      // Isolation : B ne voit jamais la diffusion de A, n'a aucune tâche dessus ; A ne voit pas celle de B.
      expect(await seen(b.ctx.b, id)).toBeUndefined();
      expect(await seen(b.ctx.a, bb.id)).toBeUndefined();
      const bTasks = await db().select().from(jobs).where(eq(jobs.clientId, b.ids.B));
      expect(bTasks.some((j) => j.payload.broadcastId === id)).toBe(false);
      expect((await jobsOf(id)).every((j) => j.clientId === b.ids.A)).toBe(true);
    },
  );
});
