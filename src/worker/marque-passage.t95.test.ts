// T95 (point 11) : la marque « passage peut-être créé » (T72, `eventMaybe`)
// n'est retirée que si l'on est sûr qu'aucune demande de CETTE tâche n'a pu
// créer de passage : Xibo refuse la création, et aucun essai précédent de la
// tâche n'avait posé la marque. Si un essai précédent l'avait posée (panne,
// réponse perdue), un refus ensuite ne prouve rien pour ce passage-là : la
// marque reste. Cas visé : Xibo qui se contredit (passage créé mais réponse
// perdue, puis invisible à la relecture, puis refus) ; avant T95, la marque
// tombait et la préparation de deux écrans était bloquée (« l'équipe Tevee
// doit intervenir »), alors que le passage était bien à ce client.
// Limite gardée (docs/decisions.md, T95) : un refus de Xibo alors qu'il a créé
// le passage dans la même demande n'est pas reconnu.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { translate } from "@/i18n";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARATION_BLOCKED } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let visuel = "";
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
  for (const [screenId, name] of [
    [b.ids.screen1, "Vitrine"],
    [b.ids.screen3, "Caisse"],
  ] as const) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, b.ids.A, name, { data, storageDir: b.deps.config.storageDir });
  }
  await runAll();
  const id = nextId(b.mock.state, "media");
  b.mock.state.media.set(id, {
    mediaId: id, name: "tevee-media-promo", mediaType: "image", storedAs: `${id}.bin`, fileName: "promo.png", fileSize: 10,
    duration: 10, retired: 0, folderId: 1, tags: null, contentType: "image/png", bytes: new Uint8Array([1]),
  });
  const [row] = await db()
    .insert(media)
    .values({ clientId: b.ids.A, name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: id })
    .returning();
  visuel = row!.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

const SCREENS = () => [b.ids.screen1, b.ids.screen3];
async function flashOfA() {
  const rows = await db().select().from(screens).where(inArray(screens.id, SCREENS()));
  const groups = rows.map((s) => s.xiboDisplayGroupId!);
  return [...b.mock.state.events.values()].filter((e) => Number(e.isPriority) > 0 && e.displayGroupIds.some((g) => groups.includes(g)));
}
/** Xibo refuse de retirer les passages express présents. */
async function flashDown() {
  for (const e of await flashOfA()) b.mock.control({ type: "http", method: "DELETE", path: `/api/schedule/${e.eventId}`, status: 500, times: 1_000_000 });
}
async function seen(id: string) {
  const all = await expressOverview(b.ctx.a, { data, now: now(), locale: "fr" });
  return [...all.current, ...all.upcoming, ...all.recent].find((x) => x.id === id);
}
const launchJob = async (broadcastId: string) =>
  (await db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${broadcastId}`)).orderBy(jobs.createdAt))[0]!;
async function lastPrepare(screenId: string) {
  const [j] = await db()
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "prepare_screen"), sql`${jobs.payload} ->> 'screenId' = ${screenId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  return j!;
}
const launch = () =>
  createExpressBroadcast(b.ctx.a, { mediaId: visuel, screenIds: SCREENS(), endsAt: new Date(now().getTime() + 6 * 3_600_000) }, { data, now: now() });

/** Xibo ne montre plus les passages express (relecture « passage perdu ? ») tant que `hidden.on`. */
function hideExpressEvents() {
  const hidden = { on: true };
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (filter) => (hidden.on && filter?.campaignId !== undefined ? [] : list(filter)));
  return hidden;
}

describe("T95 : marque « passage peut-être créé », retirée seulement si l'on est sûr", () => {
  it("réponse perdue (passage créé), puis passage invisible et création refusée : la marque reste ; « passe peut-être » ; la préparation de deux écrans passe", async () => {
    // Premier essai : Xibo crée le passage, mais la réponse se perd.
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { broadcast } = await launch();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await launchJob(broadcast.id)).payload.eventMaybe).toBe(true);
    // Essai suivant : Xibo ne montre pas le passage, puis refuse d'en créer un.
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 1 });
    const hidden = hideExpressEvents();
    await runAll();
    hidden.on = false;
    const job = await launchJob(broadcast.id);
    expect(job).toMatchObject({ status: "failed" });
    expect(job.attempts).toBeGreaterThanOrEqual(2);
    // Le passage existe bien dans Xibo (créé au premier essai), sur les deux écrans.
    const [lost] = await flashOfA();
    expect(lost).toBeDefined();
    expect(job.payload.eventMaybe).toBe(true);
    expect(await seen(broadcast.id)).toMatchObject({ status: "uncertain", message: translate("fr", "express.uncertain") });

    // Client désactivé puis réactivé alors que Xibo refuse encore de retirer le passage (cas de T92).
    b.mock.clearFaults();
    await flashDown();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: now() });
    await settle();
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: now() });
    await settle();
    for (const screenId of SCREENS()) {
      const prep = await lastPrepare(screenId);
      expect(prep.payload.clientState).toBe("active");
      expect(prep.error).not.toBe(PREPARATION_BLOCKED);
      expect(prep).toMatchObject({ status: "succeeded" });
    }
    expect((await flashOfA()).map((e) => e.eventId)).toEqual([lost!.eventId]);
  });

  it("création refusée dès le premier essai : la marque est retirée, « en échec » (inchangé)", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 1 });
    const { broadcast } = await launch();
    await runAll();
    const job = await launchJob(broadcast.id);
    expect(job).toMatchObject({ status: "failed" });
    expect(job.payload.eventMaybe).toBeUndefined();
    expect(await flashOfA()).toEqual([]);
    expect(await seen(broadcast.id)).toMatchObject({ status: "failed" });
  });
});
