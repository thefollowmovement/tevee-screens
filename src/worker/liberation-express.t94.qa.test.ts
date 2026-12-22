// QA T94 (point 1) : libération d'un écran et diffusions express dont le
// retrait n'a pas réussi : annulée, terminée, passage perdu (tâche de retrait
// encore active ou en échec), l'autre écran de la diffusion. La libération est
// refusée tant que le retrait n'a pas réussi (T53), puis passe ; l'écran resté
// au client garde sa diffusion permanente. Banc repris de
// reprises-express.t94.test.ts.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARATION_BLOCKED } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const HOUR = 60 * MIN;
const STEP = EXPRESS_RETRY_DELAY_MS + 1_000;

let b: Bench;
let data: DataAccess;
let offset = 0;
const visuel = { A: "", B: "" };

const db = () => b.handle.db;
const now = () => b.deps.now();
const advance = (ms: number) => b.shift((offset += ms));

async function runAll() {
  let n = 0;
  while (await runNextJob(b.deps, JOB_HANDLERS)) if (++n > 300) throw new Error("boucle ?");
  return n;
}
async function settle() {
  for (let i = 0; i < 10; i++) {
    const created = await scheduleExpressCleanups(b.deps);
    if ((await runAll()) === 0 && created === 0) return;
  }
  throw new Error("boucle ?");
}

beforeEach(async () => {
  offset = 0;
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
  for (const key of ["A", "B"] as const) {
    const id = nextId(b.mock.state, "media");
    b.mock.state.media.set(id, {
      mediaId: id,
      name: `tevee-media-${key}`,
      mediaType: "image",
      storedAs: `${id}.bin`,
      fileName: "promo.png",
      fileSize: 10,
      duration: 10,
      retired: 0,
      folderId: 1,
      tags: null,
      contentType: "image/png",
      bytes: new Uint8Array([1]),
    });
    const [row] = await db()
      .insert(media)
      .values({ clientId: b.ids[key], name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: id })
      .returning();
    visuel[key] = row!.id;
  }
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const row = async (id: string) => (await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const screenRow = async (screenId: string) => (await db().select().from(screens).where(eq(screens.id, screenId)))[0]!;
const groupOf = async (screenId: string) => (await screenRow(screenId)).xiboDisplayGroupId!;
/** Diffusions express (événements prioritaires) sur ces écrans dans le Xibo simulé. */
async function flashOn(...screenIds: string[]) {
  const rows = await db().select().from(screens).where(inArray(screens.id, screenIds));
  const groups = rows.map((s) => s.xiboDisplayGroupId!);
  return [...b.mock.state.events.values()].filter((e) => Number(e.isPriority) > 0 && e.displayGroupIds.some((g) => groups.includes(g)));
}
/** Événements « toujours » (non prioritaires) de cet écran dans le Xibo simulé. */
async function alwaysOn(screenId: string) {
  const group = await groupOf(screenId);
  return [...b.mock.state.events.values()].filter((e) => Number(e.isPriority) === 0 && e.displayGroupIds.includes(group));
}
/** Xibo refuse de retirer les diffusions express présentes (le reste se retire). */
async function flashDown() {
  for (const e of await flashOn(b.ids.screen1, b.ids.screen3, b.ids.screen2)) {
    b.mock.control({ type: "http", method: "DELETE", path: `/api/schedule/${e.eventId}`, status: 500, times: 1_000_000 });
  }
}
const launch = (key: "A" | "B", screenIds: string[], hours = 6) =>
  createExpressBroadcast(
    key === "A" ? b.ctx.a : b.ctx.b,
    { mediaId: visuel[key], screenIds, endsAt: new Date(now().getTime() + hours * HOUR) },
    { data, now: now() },
  );
/** Lancement en échec définitif dont le dernier essai a créé le passage (réponse perdue). */
async function lostLaunch(key: "A" | "B", screenIds: string[]) {
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
  const { broadcast } = await launch(key, screenIds);
  await runAll();
  expect(await row(broadcast.id)).toMatchObject({ status: "failed", xiboEventId: null });
  return broadcast.id;
}
/** Dernière tâche « prepare_screen » de l'écran (préparation ou libération). */
async function lastPrepare(screenId: string) {
  const [j] = await db()
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "prepare_screen"), sql`${jobs.payload} ->> 'screenId' = ${screenId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  return j!;
}
const unassign = (screenId: string) => unassignScreen(b.ctx.admin, screenId, { data, storageDir: b.deps.config.storageDir });


/** La libération est refusée avant toute tâche, l'écran reste au client, le passage reste. */
async function expectRefused(screenId: string, eventIds: number[]) {
  const before = await lastPrepare(screenId);
  await expect(unassign(screenId)).rejects.toThrow(/diffusion express/i);
  expect((await screenRow(screenId)).clientId).toBe(b.ids.A);
  expect((await lastPrepare(screenId)).id).toBe(before.id);
  expect((await flashOn(screenId)).map((e) => e.eventId).toSorted()).toEqual(eventIds.toSorted());
}
/** Xibo répond de nouveau : le retrait automatique passe ; la libération réussit, l'autre écran garde son « toujours ». */
async function recoverThenRelease(released: string, kept: string) {
  b.mock.clearFaults();
  advance(STEP);
  await settle();
  expect(await flashOn(released, kept)).toEqual([]);
  const always = await alwaysOn(kept);
  expect(always).toHaveLength(1);
  await unassign(released);
  await runAll();
  expect(await lastPrepare(released)).toMatchObject({ status: "succeeded", clientId: null });
  expect((await screenRow(released)).clientId).toBeNull();
  expect(await alwaysOn(kept)).toEqual(always);
  expect((await screenRow(kept)).clientId).toBe(b.ids.A);
}

describe("QA T94 (1) : libération et retrait pas encore réussi", () => {
  it("diffusion annulée par le commerçant dont le retrait échoue : refusée, puis libérée après le retrait", async () => {
    const { broadcast } = await launch("A", [b.ids.screen1, b.ids.screen3]);
    await runAll();
    const live = await flashOn(b.ids.screen1);
    expect(live).toHaveLength(1);
    await flashDown();
    await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: now() });
    await settle();
    expect((await row(broadcast.id)).status).toBe("cancelled");
    await expectRefused(b.ids.screen1, [live[0]!.eventId]);
    await expectRefused(b.ids.screen3, [live[0]!.eventId]);
    await recoverThenRelease(b.ids.screen1, b.ids.screen3);
  });

  it("diffusion terminée (heure de fin passée) dont le retrait échoue : refusée, puis libérée après le retrait", async () => {
    const { broadcast } = await launch("A", [b.ids.screen1, b.ids.screen3], 1);
    await runAll();
    const live = await flashOn(b.ids.screen1);
    expect(live).toHaveLength(1);
    await flashDown();
    advance(2 * HOUR);
    await settle();
    // Fin passée, retrait raté : la diffusion reste « en cours » en base tant que le retrait n'a pas réussi.
    expect((await row(broadcast.id)).endsAt.getTime()).toBeLessThan(now().getTime());
    await expectRefused(b.ids.screen3, [live[0]!.eventId]);
    await recoverThenRelease(b.ids.screen3, b.ids.screen1);
  });

  it("passage perdu : libération de L'AUTRE écran visé refusée aussi, puis libérée après le retrait", async () => {
    await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOn(b.ids.screen3);
    await flashDown();
    await settle();
    await expectRefused(b.ids.screen3, [lost!.eventId]);
    await recoverThenRelease(b.ids.screen3, b.ids.screen1);
  });

  it("passage perdu, nouvel essai du retrait déjà demandé (tâche à faire) : refusée tant qu'il n'a pas réussi", async () => {
    const id = await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOn(b.ids.screen1);
    await flashDown();
    await settle();
    // Le délai d'un nouvel essai est passé : le worker crée la tâche, sans la lancer encore.
    advance(STEP);
    expect(await scheduleExpressCleanups(b.deps)).toBeGreaterThan(0);
    const active = await db()
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${id}`, eq(jobs.status, "pending")));
    expect(active).toHaveLength(1);
    await expectRefused(b.ids.screen1, [lost!.eventId]);
    // Ce nouvel essai échoue encore : toujours refusée.
    await runAll();
    await expectRefused(b.ids.screen1, [lost!.eventId]);
    await recoverThenRelease(b.ids.screen1, b.ids.screen3);
  });

  it("isolation : la diffusion « en échec » d'un autre client sur son propre écran ne bloque pas la libération d'un écran de A", async () => {
    await lostLaunch("B", [b.ids.screen2]);
    await flashDown();
    await settle();
    await unassign(b.ids.screen1);
    await runAll();
    expect(await lastPrepare(b.ids.screen1)).toMatchObject({ status: "succeeded", clientId: null });
    expect(await flashOn(b.ids.screen2)).toHaveLength(1);
  });
});
