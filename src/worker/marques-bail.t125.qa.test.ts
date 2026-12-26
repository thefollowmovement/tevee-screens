// T125 (QA) : cas limites des marques écrites seulement avec le bail.
// - bail perdu pendant un `withLeaseHeartbeat` long (vérification Xibo) : le
//   renouvellement le voit, le résultat n'est pas écrit, ni alerte ni « en erreur » ;
//   bail renouvelé par le heartbeat pendant ce temps : le résultat est écrit ;
// - deux workers sur la même tâche : l'ancien, reparti après la reprise, n'efface
//   pas la marque du nouveau, n'écrit rien dans Xibo ; le nouveau finit normalement ;
// - tâche close entre-temps (réussie par l'autre worker, ou en échec) : rien n'est
//   écrit, aucun appel Xibo qui modifie l'écran, aucune alerte, aucun « en erreur » ;
// - republication pendant la capture, bail renouvelé par le heartbeat : les marques
//   du second passage sont écrites, la tâche réussit ;
// - publication normale de bout en bout contre le Xibo simulé (file générale).
// Vrai worker (`runNextJob`, file « general » comme en service), Xibo simulé,
// aucune date fixe (horloge du banc décalée seulement en relatif).
import { count, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { xiboMediaName } from "@/server/media/paths";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_WAIT_KEY } from "./jobs/publish";
import { PUBLISH_SENT_KEY } from "./jobs/queues";
import { reconcileHandler } from "./jobs/reconcile";
import { runNextJob, type JobHandler, type JobRun, type JobWriteDb } from "./jobs/runner";
import type { WorkerDeps } from "./deps";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, offlineAfterMinutes: 7 * 24 * 60 });
  data = createDataAccess(b.handle.db);
  await b.handle.db.update(screens).set({ clientId: null });
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  for (let i = 0; i < 40; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  b.mock.control({ type: "displayOnline", displayId: 1 });
  b.logs.length = 0;
});
afterEach(() => b?.close());
afterAll(closeSharedDatabase);

const row = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async () => (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
const alertCount = async () => Number((await b.handle.db.select({ n: count() }).from(alerts))[0]!.n);
const STOLEN = () => new Date(Date.now() + 3_600_000);
/** Au-delà du bail par défaut (10 min) : un autre worker peut reprendre la tâche. */
const PAST_LEASE = () => b.deps.config.jobLeaseMs + 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const linesOf = (id: string) => b.logs.map((l) => l.message).filter((m) => m.startsWith(`Tâche ${id}`));
const noErrorLog = () => expect(b.logs.filter((l) => l.message.includes("en erreur"))).toEqual([]);
/** Appels Xibo qui modifient quelque chose (hors jeton) depuis `since`. */
const xiboWrites = (since: number) =>
  b.mock
    .requests()
    .slice(since)
    .filter((r) => r.method !== "GET" && !r.path.startsWith("/api/authorize"));

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

async function insertJob(type: "publish" | "reconcile", payload: Record<string, unknown> = {}) {
  const [job] = await b.handle.db
    .insert(jobs)
    .values({
      clientId: b.ids.A,
      type,
      payload: { screenId: b.ids.screen1, ...payload },
      createdByRole: type === "publish" ? "client" : "admin",
      requestedByUserId: type === "publish" ? b.ids.userA : b.ids.admin,
    })
    .returning();
  return job!.id;
}

type Hook = (key: string, value: unknown, tx: JobWriteDb | undefined, write: () => Promise<void>) => Promise<void>;

/** Le vrai handler de publication, avec un crochet autour de chaque marque. */
function publishWith(hook: Hook): Record<string, JobHandler> {
  const real = createPublishHandler();
  return {
    ...JOB_HANDLERS,
    publish: {
      verifyUncertain: real.verifyUncertain,
      run: (run) =>
        real.run({
          ...run,
          writePayloadKey: (key: string, value: unknown, tx?: JobWriteDb) =>
            hook(key, value, tx, () => run.writePayloadKey(key, value, tx)),
        } satisfies JobRun),
    },
  };
}

const isKey = (key: string, remove: boolean) => (k: string, v: unknown) => k === key && (v === undefined) === remove;

/** Un widget dans la playlist de l'écran que la liste (vide) ne demande pas : il sera retiré. */
async function extraWidget() {
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name: "Affiche", type: "image", sizeBytes: 10, mimeType: "image/png" })
    .returning();
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(m!.id),
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "x",
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
    released: 1,
  });
  const { xiboPlaylistId } = await screen();
  await b.xibo.assignMediaToPlaylist(xiboPlaylistId!, { mediaIds: [xiboMediaId] });
  return xiboPlaylistId!;
}
const widgetsOf = (playlistId: number) => [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId);

/** Média du client A déjà dans Xibo (simulé et base). */
async function sentImage(name: string) {
  const xiboMediaId = nextId(b.mock.state, "media");
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(m!.id),
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
    released: 1,
  });
  return m!;
}

describe("vérification Xibo : bail pendant un withLeaseHeartbeat long", () => {
  const shortLease = (): WorkerDeps => ({ ...b.deps, config: { ...b.deps.config, jobLeaseMs: 300 } });

  it("bail repris pendant la vérification : le renouvellement le voit, le résultat n'est pas écrit, ni alerte ni « en erreur »", async () => {
    const id = await insertJob("reconcile");
    const before = (await row(id)).payload;
    const alertsBefore = await alertCount();
    // Première lecture Xibo lente : la vérification dure plusieurs renouvellements (toutes les 100 ms).
    b.mock.control({ type: "http", method: "GET", path: "/api/*", delayMs: 600, times: 1 });
    const running = runNextJob(shortLease(), JOB_HANDLERS, { queue: "general" });
    for (let i = 0; i < 100 && (await row(id)).status !== "running"; i++) await sleep(5);
    // Un autre worker reprend la tâche.
    const stolen = STOLEN();
    await b.handle.db.update(jobs).set({ runAfter: stolen }).where(eq(jobs.id, id));
    expect(await running).toBe(true);

    const job = await row(id);
    expect(job.payload).toEqual(before);
    expect(job.status).toBe("running");
    expect(job.runAfter!.getTime()).toBe(stolen.getTime());
    expect(linesOf(id)).toEqual([
      `Tâche ${id}\u00a0: bail perdu (reprise par un autre worker).`,
      `Tâche ${id}\u00a0: reprise par un autre worker, marque « result » non écrite.`,
    ]);
    expect(await alertCount()).toBe(alertsBefore);
    noErrorLog();
  });

  it("bail renouvelé plusieurs fois par le heartbeat pendant la vérification : le résultat est écrit, réussie", async () => {
    const id = await insertJob("reconcile");
    b.mock.control({ type: "http", method: "GET", path: "/api/*", delayMs: 600, times: 1 });
    const claimedLease = { at: 0 };
    const running = runNextJob(shortLease(), JOB_HANDLERS, { queue: "general" });
    for (let i = 0; i < 100 && (await row(id)).status !== "running"; i++) await sleep(5);
    claimedLease.at = (await row(id)).runAfter!.getTime();
    await sleep(350);
    // Renouvelé pendant la lecture lente (sinon le bail de 300 ms serait déjà échu).
    const during = await row(id);
    expect(during.status).toBe("running");
    expect(during.runAfter!.getTime()).toBeGreaterThan(claimedLease.at);
    expect(await running).toBe(true);
    const job = await row(id);
    expect(job.status).toBe("succeeded");
    expect(job.payload.result).toMatchObject({ outcome: "checked" });
    expect(b.logs.filter((l) => l.level === "warn" && l.message.includes(id))).toEqual([]);
  });
});

describe("deux workers sur la même publication", () => {
  it("l'ancien, reparti après la reprise, n'efface pas l'attente du nouveau et n'écrit rien dans Xibo ; le nouveau finit normalement", async () => {
    const id = await insertJob("publish");
    const oldGate = gate();
    const oldReached = gate();
    const newGate = gate();
    const newMarked = gate();
    // Ancien worker : arrêté juste avant sa première marque (attente effacée au début de l'envoi).
    let oldHeld = false;
    const oldHandlers = publishWith(async (key, value, _tx, write) => {
      if (!oldHeld && isKey(PUBLISH_WAIT_KEY, true)(key, value)) {
        oldHeld = true;
        oldReached.release();
        await oldGate.promise;
      }
      await write();
    });
    // Nouveau worker : arrêté juste après avoir écrit son attente.
    let newHeld = false;
    const newHandlers = publishWith(async (key, value, _tx, write) => {
      await write();
      if (!newHeld && isKey(PUBLISH_WAIT_KEY, false)(key, value)) {
        newHeld = true;
        newMarked.release();
        await newGate.promise;
      }
    });

    const oldRun = runNextJob(b.deps, oldHandlers, { queue: "general" });
    await oldReached.promise;
    b.shift(PAST_LEASE());
    const newRun = runNextJob(b.deps, newHandlers, { queue: "general" });
    await newMarked.promise;
    const newWait = (await row(id)).payload[PUBLISH_WAIT_KEY];
    expect(newWait).toMatchObject({ requests: null });
    const leaseOfNew = (await row(id)).runAfter!.getTime();

    const since = b.mock.requests().length;
    oldGate.release();
    expect(await oldRun).toBe(true);
    // L'ancien n'a rien écrit : ni effacement de l'attente, ni bail, ni appel Xibo.
    const mid = await row(id);
    expect(mid.payload[PUBLISH_WAIT_KEY]).toEqual(newWait);
    expect(mid.status).toBe("running");
    expect(mid.runAfter!.getTime()).toBe(leaseOfNew);
    expect(xiboWrites(since)).toEqual([]);
    expect(linesOf(id)).toEqual([`Tâche ${id}\u00a0: reprise par un autre worker, marque « ${PUBLISH_WAIT_KEY} » non écrite.`]);

    newGate.release();
    expect(await newRun).toBe(true);
    const done = await row(id);
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    expect((await screen()).publishedAt).not.toBeNull();
    expect(await alertCount()).toBe(0);
    expect(linesOf(id)).toHaveLength(1);
    noErrorLog();
  });

  it("tâche réussie par le nouveau pendant que l'ancien attendait sa première écriture Xibo : l'ancien ne retire rien, ne republie rien", async () => {
    const playlistId = await extraWidget();
    const id = await insertJob("publish", { [PUBLISH_SENT_KEY]: { requests: 5 } });
    const oldGate = gate();
    const oldReached = gate();
    let oldHeld = false;
    const oldHandlers = publishWith(async (key, value, _tx, write) => {
      // Marque effacée juste avant la première écriture dans Xibo (retrait du widget en trop).
      if (!oldHeld && isKey(PUBLISH_SENT_KEY, true)(key, value)) {
        oldHeld = true;
        oldReached.release();
        await oldGate.promise;
      }
      await write();
    });
    const oldRun = runNextJob(b.deps, oldHandlers, { queue: "general" });
    await oldReached.promise;
    expect(widgetsOf(playlistId)).toHaveLength(1);

    // Un autre worker reprend la tâche et la termine.
    b.shift(PAST_LEASE());
    expect(await runNextJob(b.deps, JOB_HANDLERS, { queue: "general" })).toBe(true);
    const finished = await row(id);
    expect(finished.status).toBe("succeeded");
    expect(widgetsOf(playlistId)).toHaveLength(0);
    const published = (await screen()).publishedAt!.getTime();
    // Le widget est remis à la main dans Xibo : l'ancien worker ne doit pas le retirer.
    await b.xibo.assignMediaToPlaylist(playlistId, { mediaIds: [[...b.mock.state.media.keys()].at(-1)!] });
    expect(widgetsOf(playlistId)).toHaveLength(1);

    const since = b.mock.requests().length;
    oldGate.release();
    expect(await oldRun).toBe(true);
    expect(xiboWrites(since)).toEqual([]);
    expect(widgetsOf(playlistId)).toHaveLength(1);
    const after = await row(id);
    expect(after).toEqual(finished);
    expect((await screen()).publishedAt!.getTime()).toBe(published);
    expect(linesOf(id)).toEqual([`Tâche ${id}\u00a0: déjà close entre-temps, marque « ${PUBLISH_SENT_KEY} » non écrite.`]);
    expect(await alertCount()).toBe(0);
    noErrorLog();
  });

  it("tâche mise en échec ailleurs juste avant l'attente : rien n'est écrit, pas de capture, son message et ses alertes inchangés", async () => {
    const id = await insertJob("publish");
    const oldGate = gate();
    const oldReached = gate();
    let held = false;
    const handlers = publishWith(async (key, value, _tx, write) => {
      if (!held && isKey(PUBLISH_WAIT_KEY, false)(key, value)) {
        held = true;
        oldReached.release();
        await oldGate.promise;
      }
      await write();
    });
    const running = runNextJob(b.deps, handlers, { queue: "general" });
    await oldReached.promise;
    await b.handle.db
      .update(jobs)
      .set({ status: "failed", error: "Arrêtée par l'équipe Tevee.", runAfter: null })
      .where(eq(jobs.id, id));
    const closed = await row(id);
    const shotsBefore = (await screen()).lastScreenshotAt;
    const since = b.mock.requests().length;
    oldGate.release();
    expect(await running).toBe(true);

    expect(await row(id)).toEqual(closed);
    expect(closed.payload).not.toHaveProperty(PUBLISH_WAIT_KEY);
    expect(xiboWrites(since)).toEqual([]);
    expect((await screen()).lastScreenshotAt).toEqual(shotsBefore);
    expect(linesOf(id)).toEqual([`Tâche ${id}\u00a0: déjà close entre-temps, marque « ${PUBLISH_WAIT_KEY} » non écrite.`]);
    expect(await alertCount()).toBe(0);
    noErrorLog();
  });

  it("bail repris pendant la transaction de l'instantané : ni instantané ni marque, l'autre worker publie ensuite normalement", async () => {
    const img = await sentImage("promo.png");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: img.id }, data);
    const { job } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    let held = false;
    const handlers = publishWith(async (key, value, tx, write) => {
      if (!held && tx && isKey(PUBLISH_SENT_KEY, false)(key, value)) {
        held = true;
        // Reprise dans la même transaction (une écriture hors d'elle attendrait sa fin).
        await tx.update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, job.id));
      }
      await write();
    });
    expect(await runNextJob(b.deps, handlers, { queue: "general" })).toBe(true);
    expect(held).toBe(true);
    const mid = await row(job.id);
    expect(mid.payload).not.toHaveProperty(PUBLISH_SENT_KEY);
    expect(mid.payload).not.toHaveProperty(PUBLISH_WAIT_KEY);
    expect((await screen()).publishedAt).toBeNull();
    expect(await alertCount()).toBe(0);
    noErrorLog();

    // Le bail « volé » échoit : un worker reprend et termine (sans doublon de widget).
    await b.handle.db.update(jobs).set({ runAfter: new Date(Date.now() - 1_000) }).where(eq(jobs.id, job.id));
    expect(await runNextJob(b.deps, JOB_HANDLERS, { queue: "general" })).toBe(true);
    const done = await row(job.id);
    expect(done.status).toBe("succeeded");
    const s = await screen();
    expect(s.publishedAt).not.toBeNull();
    expect(widgetsOf(s.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId]);
    expect(await alertCount()).toBe(0);
  });
});

describe("bail détenu : comportement inchangé", () => {
  it("publication de bout en bout (file générale) : envoyée, téléchargée, capturée ; marques posées, aucun avertissement", async () => {
    const img = await sentImage("promo.png");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: img.id }, data);
    const { job } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    for (let i = 0; i < 5 && (await row(job.id)).status !== "succeeded"; i++) {
      await runNextJob(b.deps, JOB_HANDLERS, { queue: "general" });
    }
    const done = await row(job.id);
    expect(done.status).toBe("succeeded");
    // Étapes vues par le commerçant (l'étape « confirmée » en base reste « running », comme avant T125).
    expect((await getPublicationState(b.ctx.a, b.ids.screen1, data)).steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(done.payload[PUBLISH_SENT_KEY]).toBeDefined();
    expect(done.payload[PUBLISH_WAIT_KEY]).toBeDefined();
    const s = await screen();
    expect(s.publishedAt).not.toBeNull();
    expect(s.lastScreenshotAt).not.toBeNull();
    expect(widgetsOf(s.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId]);
    expect(b.logs.filter((l) => l.level === "warn")).toEqual([]);
    expect(await alertCount()).toBe(0);
  });

  it("republication demandée pendant la capture, bail renouvelé par le heartbeat : le second passage écrit ses marques et réussit", async () => {
    const img = await sentImage("promo.png");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: img.id }, data);
    const { job } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    // Bail court (renouvelé toutes les 30 ms) ; capture lente (200 ms).
    const deps: WorkerDeps = { ...b.deps, config: { ...b.deps.config, jobLeaseMs: 90 } };
    b.mock.control({ type: "http", method: "PUT", path: "/api/display/requestscreenshot/*", delayMs: 200, times: 1 });
    let again = false;
    let waitsWritten = 0;
    const handlers = publishWith(async (key, value, _tx, write) => {
      await write();
      if (isKey(PUBLISH_WAIT_KEY, false)(key, value)) waitsWritten += 1;
    });
    const running = runNextJob(deps, handlers, { queue: "general" });
    // Pendant la capture du premier passage : le commerçant republie.
    for (let i = 0; i < 400 && !again; i++) {
      const current = await row(job.id);
      if (current.currentStep === "confirmed") {
        await requestPublish(b.ctx.a, b.ids.screen1, data);
        again = true;
      } else await sleep(2);
    }
    expect(again).toBe(true);
    expect(await running).toBe(true);
    const done = await row(job.id);
    expect(done.status).toBe("succeeded");
    expect(waitsWritten).toBe(2);
    expect(done.payload[PUBLISH_WAIT_KEY]).toBeDefined();
    expect(b.logs.filter((l) => l.message.includes("non écrite") || l.message.includes("bail perdu"))).toEqual([]);
    noErrorLog();
  });
});
