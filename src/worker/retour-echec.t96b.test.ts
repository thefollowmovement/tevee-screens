// T96b (reprise de T95, point 11) : une diffusion express affichée « passe
// peut-être » parce que la marque « passage peut-être créé » est restée (essai
// en panne, puis essai refusé) revient bien à « N'a pas pu être lancée » une
// fois le retrait après échec RÉUSSI : c'est le côté passager de « passe
// peut-être ». Contre le Xibo simulé, deux enchaînements :
// - panne avant toute création → refus (rien n'a jamais été créé) ;
// - réponse perdue (passage créé) → panne → refus (le retrait retire le passage).
// Avant le retrait : « Peut-être en cours » ; retrait réussi ; après : statut,
// libellé et message exacts de l'échec, sans jargon. Isolation : l'autre
// client ne voit la diffusion à aucun moment.
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { translate } from "@/i18n";
import { createDataAccess, EXPRESS_AFTER_FAILURE_KEY, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let visuel = "";
const db = () => b.handle.db;
const now = () => b.deps.now();
/** Aucun jargon technique dans un texte montré au commerçant. */
const JARGON = /xibo|\bapi\b|\/api|\bhttp\b|\b[45]\d\d\b|layout|playlist|display ?group|schedule|event/i;
const SCREENS_A = () => [b.ids.screen1, b.ids.screen3];

async function runAll() {
  let n = 0;
  while (await runNextJob(b.deps, JOB_HANDLERS)) if (++n > 300) throw new Error("boucle ?");
  return n;
}

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 });
  data = createDataAccess(db());
  for (const screenId of SCREENS_A()) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  }
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await assignScreen(b.ctx.admin, b.ids.screen3, b.ids.A, "Caisse", { data, storageDir: b.deps.config.storageDir });
  await runAll();
  const id = nextId(b.mock.state, "media");
  b.mock.state.media.set(id, {
    mediaId: id, name: "tevee-media-promo", mediaType: "image", storedAs: `${id}.bin`, fileName: "promo.png", fileSize: 10,
    duration: 10, retired: 0, folderId: 1, tags: null, contentType: "image/png", bytes: new Uint8Array([1]),
  });
  const [row] = await db()
    .insert(media)
    .values({ clientId: b.ids.A, name: "promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: id })
    .returning();
  visuel = row!.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

const launchA = () =>
  createExpressBroadcast(b.ctx.a, { mediaId: visuel, screenIds: SCREENS_A(), endsAt: new Date(now().getTime() + 6 * 3_600_000) }, { data, now: now() });
const jobsOf = async (broadcastId: string) =>
  db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${broadcastId}`)).orderBy(jobs.createdAt, jobs.id);
async function flashOn(ids: string[]) {
  const groups = (await db().select().from(screens).where(inArray(screens.id, ids))).map((s) => s.xiboDisplayGroupId!);
  return [...b.mock.state.events.values()].filter((e) => Number(e.isPriority) > 0 && e.displayGroupIds.some((g) => groups.includes(g)));
}
async function seen(ctx: Bench["ctx"]["a"], id: string) {
  const all = await expressOverview(ctx, { data, now: now(), locale: "fr" });
  return [...all.current, ...all.upcoming, ...all.recent].find((x) => x.id === id);
}
/** Xibo ne montre plus les passages express (relecture « passage perdu ? ») tant que `hidden.on`. */
function hideExpressEvents() {
  const hidden = { on: true };
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (filter) => (hidden.on && filter?.campaignId !== undefined ? [] : list(filter)));
  return hidden;
}

const SCENARIOS: [string, () => Promise<string>][] = [
  [
    "panne avant toute création → refus",
    async () => {
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 503, times: 1 });
      const { broadcast } = await launchA();
      expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 1 });
      await runAll();
      expect(await flashOn(SCREENS_A())).toEqual([]);
      return broadcast.id;
    },
  ],
  [
    "réponse perdue (passage créé) → panne → refus",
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
      expect(await flashOn(SCREENS_A())).toHaveLength(1);
      return broadcast.id;
    },
  ],
];

describe("T96b — retour à « N'a pas pu être lancée » une fois le retrait après échec réussi", () => {
  it.each(SCENARIOS)("%s : « passe peut-être », puis retrait réussi, puis « en échec » exact", async (_t, scenario) => {
    const id = await scenario();
    const [launch, ...others] = await jobsOf(id);
    expect(launch).toMatchObject({ status: "failed" });
    expect(launch!.payload.eventMaybe).toBe(true);
    expect(others).toEqual([]);
    // Avant le retrait : « passe peut-être » (marque gardée, on ne peut pas savoir).
    expect(await seen(b.ctx.a, id)).toMatchObject({
      status: "uncertain",
      statusLabel: translate("fr", "expressStatus.uncertain"),
      message: translate("fr", "express.uncertain"),
    });
    expect(await seen(b.ctx.b, id)).toBeUndefined();

    // Retrait après échec, Xibo répond normalement : il réussit.
    b.mock.clearFaults();
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await runAll();
    const [, cleanup, ...more] = await jobsOf(id);
    expect(more).toEqual([]);
    expect(cleanup).toMatchObject({ status: "succeeded", error: null });
    expect(cleanup!.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
    expect(await flashOn(SCREENS_A())).toEqual([]);

    // Après : « en échec » exact (statut, libellé, message), sans jargon.
    const v = await seen(b.ctx.a, id);
    expect(v).toMatchObject({
      status: "failed",
      statusLabel: translate("fr", "expressStatus.failed"),
      message: translate("fr", "expressSync.failed"),
      warning: null,
    });
    for (const text of [v!.statusLabel, v!.message, v!.warning]) expect(text ?? "").not.toMatch(JARGON);
    expect(await seen(b.ctx.b, id)).toBeUndefined();
    // Plus rien à faire : aucun nouveau retrait, l'affichage reste « en échec ».
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    expect((await seen(b.ctx.a, id))?.status).toBe("failed");
  });
});
