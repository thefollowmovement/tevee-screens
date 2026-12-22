// T95 (point 10) : `scheduleExpressCleanups` et `scheduleExpressRetries` ne
// tolèrent plus qu'un seul refus de la base : celui de l'index de la tâche
// active d'une diffusion express (`jobs_express_active_idx`), comme
// `insertJob(..., { skipIfTaken })` depuis T94. Avant, `onConflictDoNothing()`
// sans cible avalait un conflit sur n'importe quel index unique.
// Dans le schéma, aucun autre index unique ne peut refuser une tâche
// `sync_express` (les autres visent d'autres types de tâches ; la clé est un
// identifiant tiré au hasard) : le test en ajoute un, le temps du test, pour
// montrer qu'un tel refus n'est plus avalé en silence.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, insertExpressJobUnlessActive, type DataAccess } from "@/server/auth";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const OTHER_INDEX = "t95_autre_idx";

let b: Bench;
let data: DataAccess;
let visuel = "";
const db = () => b.handle.db;

async function runAll() {
  let n = 0;
  while (await runNextJob(b.deps, JOB_HANDLERS)) if (++n > 100) throw new Error("boucle ?");
}

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 });
  data = createDataAccess(db());
  await db().update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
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
  await db()?.execute(sql.raw(`drop index if exists ${OTHER_INDEX}`));
  await b?.close();
});
afterAll(closeSharedDatabase);

/** Autre index unique, ajouté le temps du test : une seule tâche `sync_express` par diffusion, terminées comprises. */
const addOtherIndex = () => db().execute(sql.raw(`create unique index ${OTHER_INDEX} on jobs ((payload ->> 'broadcastId')) where type = 'sync_express'`));
const dropOtherIndex = () => db().execute(sql.raw(`drop index ${OTHER_INDEX}`));
const expressJobs = async (broadcastId: string) =>
  db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${broadcastId}`));
const errorText = (e: unknown): string => (e instanceof Error ? `${e.message} ${errorText(e.cause)}` : "");

/** Lancement refusé par Xibo : diffusion « en échec », sa tâche aussi, aucune tâche active. */
async function refusedLaunch() {
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422 });
  const { broadcast } = await createExpressBroadcast(
    b.ctx.a,
    { mediaId: visuel, screenIds: [b.ids.screen1], endsAt: new Date(b.deps.now().getTime() + 6 * 3_600_000) },
    { data, now: b.deps.now() },
  );
  await runAll();
  b.mock.clearFaults();
  const [row] = await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id));
  expect(row).toMatchObject({ status: "failed" });
  expect((await expressJobs(broadcast.id)).map((j) => j.status)).toEqual(["failed"]);
  return broadcast.id;
}

describe("T95 : tâches de retrait express, seul le conflit de la tâche active est toléré", () => {
  it("retrait après échec (scheduleExpressCleanups) : conflit sur un autre index unique → erreur, rien créé ; sans lui → créé", async () => {
    const id = await refusedLaunch();
    await addOtherIndex();
    let caught: unknown;
    try {
      await scheduleExpressCleanups(b.deps);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(errorText(caught)).toMatch(new RegExp(OTHER_INDEX));
    expect(await expressJobs(id)).toHaveLength(1);
    await dropOtherIndex();
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    expect((await expressJobs(id)).map((j) => j.payload.afterFailure)).toContain(true);
  });

  it("nouvel essai automatique (scheduleExpressRetries) : conflit sur un autre index unique → erreur, rien créé ni effacé ; sans lui → créé", async () => {
    const id = await refusedLaunch();
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    // Le retrait après échec a échoué il y a plus de 10 minutes : un nouvel essai est dû.
    const old = new Date(b.deps.now().getTime() - EXPRESS_RETRY_DELAY_MS - 60_000);
    await db()
      .update(jobs)
      .set({ status: "failed", finishedAt: old })
      .where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'afterFailure' = 'true'`, sql`${jobs.payload} ->> 'broadcastId' = ${id}`));
    const before = (await expressJobs(id)).map((j) => j.id).sort();
    expect(before).toHaveLength(2);
    // Autre index unique : une seule tâche « après échec » par diffusion (le nouvel essai en est une).
    await db().execute(
      sql.raw(`create unique index ${OTHER_INDEX} on jobs ((payload ->> 'broadcastId')) where type = 'sync_express' and payload ->> 'afterFailure' = 'true'`),
    );
    let caught: unknown;
    try {
      await scheduleExpressCleanups(b.deps);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(errorText(caught)).toMatch(new RegExp(OTHER_INDEX));
    expect((await expressJobs(id)).map((j) => j.id).sort()).toEqual(before);
    await dropOtherIndex();
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    expect((await expressJobs(id)).filter((j) => j.payload.autoRetry === true && j.status === "pending")).toHaveLength(1);
  });

  it("tâche active déjà là : rien créé, aucune erreur (inchangé)", async () => {
    const id = await refusedLaunch();
    const values = { type: "sync_express" as const, clientId: b.ids.A, createdByRole: "system" as const, payload: { broadcastId: id, syncRequests: 0 } };
    expect(await insertExpressJobUnlessActive(db(), db().insert(jobs).values(values))).toEqual(expect.any(String));
    expect(await insertExpressJobUnlessActive(db(), db().insert(jobs).values(values))).toBeUndefined();
    expect((await expressJobs(id)).filter((j) => j.status === "pending")).toHaveLength(1);
  });
});
