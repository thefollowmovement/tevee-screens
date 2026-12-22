// T94 (reprise de T92), point 2 : préparation d'un écran. Les anciennes
// diffusions qui n'ont laissé aucun passage inconnu dans Xibo ne prennent plus
// de place dans la limite de 20 ; le plafond reste pour les vraies candidates.
// Banc repris de reactivation-express-echec.t92.test.ts.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { expressBroadcasts, expressBroadcastScreens, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARATION_BLOCKED } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const HOUR = 60 * MIN;

let b: Bench;
let data: DataAccess;
const visuel = { A: "", B: "" };

const db = () => b.handle.db;
const now = () => b.deps.now();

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

/**
 * Diffusion « en échec » ancienne de A sur l'écran, sans rien dans Xibo : sa
 * dernière tâche a échoué (retrait pas encore réussi, par exemple Xibo
 * injoignable). `maybeThenSucceeded` : une tâche avait demandé un passage sans
 * confirmation, puis une tâche a réussi (retrait fait), puis un échec.
 */
async function oldFailed(screenId: string, at: Date, maybeThenSucceeded = false) {
  const [bc] = await db()
    .insert(expressBroadcasts)
    .values({
      clientId: b.ids.A,
      mediaId: visuel.A,
      startsAt: new Date(at.getTime() - 2 * HOUR),
      endsAt: new Date(at.getTime() - HOUR),
      status: "failed",
      createdAt: at,
    })
    .returning();
  await db().insert(expressBroadcastScreens).values({ broadcastId: bc!.id, screenId });
  const job = (status: "failed" | "succeeded", ms: number, extra: Record<string, unknown> = {}) => ({
    type: "sync_express" as const,
    clientId: b.ids.A,
    createdByRole: "system" as const,
    status,
    error: status === "failed" ? EXPRESS_MESSAGES.mediaNotReady : null,
    payload: { broadcastId: bc!.id, syncRequests: 0, ...extra },
    createdAt: new Date(at.getTime() + ms),
    finishedAt: now(),
  });
  const rows = maybeThenSucceeded
    ? [job("failed", 1, { eventMaybe: true }), job("succeeded", 2, { afterFailure: true }), job("failed", 3, { afterFailure: true })]
    : [job("failed", 1), job("failed", 2, { afterFailure: true })];
  await db().insert(jobs).values(rows);
  return bc!.id;
}

const playlistReads = () => b.mock.requests().filter((r) => r.method === "GET" && r.path === "/api/playlist").length;

describe("T94 (2) : préparation, diffusions anciennes sans rien dans Xibo", () => {
  it("25 diffusions plus récentes sans passage dans Xibo + une à réponse perdue : la préparation réussit", async () => {
    const lostId = await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOn(b.ids.screen1);
    await flashDown();
    await settle();
    // 25 diffusions plus récentes que la perdue, dont 5 avec un passage peut-être créé puis retiré.
    for (let i = 0; i < 25; i++) await oldFailed(b.ids.screen1, new Date(now().getTime() + (i + 1) * 1_000), i % 5 === 0);
    expect((await row(lostId)).createdAt.getTime()).toBeLessThan(now().getTime());

    // Préparation relancée pour le même client (« Réessayer ») : avant T94, la
    // perdue sortait des 20 lues et la préparation était bloquée.
    const reads = playlistReads();
    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    const prep = await lastPrepare(b.ids.screen1);
    expect(prep.error).not.toBe(PREPARATION_BLOCKED);
    expect(prep).toMatchObject({ status: "succeeded", clientId: b.ids.A });
    // Le passage perdu est laissé au retrait automatique ; les anciennes ne coûtent aucune lecture.
    expect((await flashOn(b.ids.screen1)).map((e) => e.eventId)).toEqual([lost!.eventId]);
    expect(playlistReads() - reads).toBeLessThanOrEqual(3);
  });

  it("plafond gardé : au-delà de 20 diffusions à passage peut-être resté, blocage sans rien supprimer, lectures bornées", async () => {
    await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOn(b.ids.screen1);
    await flashDown();
    await settle();
    // 25 diffusions plus récentes dont un passage a pu être créé (aucune tâche réussie depuis).
    for (let i = 0; i < 25; i++) {
      const id = await oldFailed(b.ids.screen1, new Date(now().getTime() + (i + 1) * 1_000));
      await db().update(jobs).set({ payload: sql`${jobs.payload} || '{"eventMaybe": true}'::jsonb` }).where(sql`${jobs.payload} ->> 'broadcastId' = ${id}`);
    }
    const reads = playlistReads();
    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    expect(await lastPrepare(b.ids.screen1)).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    expect(b.mock.state.events.get(lost!.eventId)?.displayGroupIds.toSorted()).toEqual(
      [await groupOf(b.ids.screen1), await groupOf(b.ids.screen3)].toSorted(),
    );
    // 20 diffusions lues au plus (une lecture de playlist chacune), plus celles de la préparation elle-même.
    expect(playlistReads() - reads).toBeLessThanOrEqual(20 + 3);
  });
});
