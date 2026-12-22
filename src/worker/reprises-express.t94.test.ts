// T94 (reprise de T92) : libération d'un écran (tâche sans client) et passage
// express perdu d'une diffusion « en échec » qui vise plusieurs écrans.
// L'écran ne peut pas être libéré tant que le retrait de la diffusion n'a pas
// réussi (règle de T53) ; la libération ne tombe donc jamais sur ce passage.
// Une fois le retrait fait, la libération réussit et l'autre écran garde sa
// diffusion permanente. Un passage d'un autre client bloque toujours, rien
// supprimé. Banc repris de reactivation-express-echec.t92.test.ts.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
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

describe("T94 (1) : libération d'un écran et passage express perdu sur plusieurs écrans", () => {
  it("l'écran ne part pas tant que le retrait n'a pas réussi ; ensuite la libération réussit, l'autre écran garde sa diffusion", async () => {
    await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOn(b.ids.screen1);
    expect(lost!.displayGroupIds.toSorted()).toEqual([await groupOf(b.ids.screen1), await groupOf(b.ids.screen3)].toSorted());
    await flashDown();
    await settle();
    const before = await lastPrepare(b.ids.screen1);

    // Retrait raté : la libération est refusée avant toute tâche (règle de T53), rien n'est touché.
    await expect(unassign(b.ids.screen1)).rejects.toThrow(/diffusion express/i);
    expect((await screenRow(b.ids.screen1)).clientId).toBe(b.ids.A);
    expect((await lastPrepare(b.ids.screen1)).id).toBe(before.id);
    expect((await flashOn(b.ids.screen1)).map((e) => e.eventId)).toEqual([lost!.eventId]);

    // Xibo accepte de nouveau : le retrait automatique enlève le passage des deux écrans.
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect(await flashOn(b.ids.screen1, b.ids.screen3)).toEqual([]);
    const caisse = await alwaysOn(b.ids.screen3);
    expect(caisse).toHaveLength(1);

    // La libération passe et réussit ; l'autre écran, toujours au client, n'est pas touché.
    await unassign(b.ids.screen1);
    await runAll();
    expect(await lastPrepare(b.ids.screen1)).toMatchObject({ status: "succeeded", clientId: null });
    expect(await alwaysOn(b.ids.screen3)).toEqual(caisse);
    expect(await lastPrepare(b.ids.screen3)).toMatchObject({ status: "succeeded", clientId: b.ids.A });
  });

  it("isolation : passage perdu d'un autre client qui vise aussi l'écran libéré → libération bloquée, rien supprimé", async () => {
    await lostLaunch("B", [b.ids.screen2]);
    const [their] = await flashOn(b.ids.screen2);
    // Le même passage de B vise aussi un écran de A (ajout à la main dans Xibo).
    const groupA = await groupOf(b.ids.screen1);
    b.mock.state.events.set(their!.eventId, { ...their!, displayGroupIds: [...their!.displayGroupIds, groupA] });
    await flashDown();
    await settle();
    const theirJobs = await db().select().from(jobs).where(eq(jobs.clientId, b.ids.B));

    await unassign(b.ids.screen1);
    await runAll();
    expect(await lastPrepare(b.ids.screen1)).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED, clientId: null });
    expect(b.mock.state.events.get(their!.eventId)?.displayGroupIds).toEqual([...their!.displayGroupIds, groupA]);
    expect(await db().select().from(jobs).where(eq(jobs.clientId, b.ids.B))).toEqual(theirJobs);
  });
});
