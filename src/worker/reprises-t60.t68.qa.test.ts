// QA T68 : cas limites de « jamais Publié avec une liste vide » et de « une seule
// alerte par arrêt bloqué ». Pannes de Xibo pendant la relecture, worker tué,
// écran donné à un autre client, tâches d'arrêt simultanées ou inversées.
// Vrai worker à deux files, Xibo simulé, faux ffmpeg, aucune date fixe.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARE_SCREEN_ALERT, SUSPEND_BLOCKED } from "./jobs/prepare-screen";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE } from "./jobs/publish";
import { type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SOURCE_S = 2;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;
let offset = 0;

beforeEach(async () => {
  offset = 0;
  b = await createBench({ publishPollMs: 10, publishInlineWaitMs: 30, publishRecheckMs: 60_000, offlineAfterMinutes: 7 * 24 * 60 }, { collectDelayMs: 0 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t68qa-"));
  const script = async (name: string, body: string) => {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(file, 0o755);
    return file;
  };
  const tools = {
    ffmpeg: await script("ffmpeg", `for out; do :; done\nprintf video > "$out"`),
    ffprobe: await script(
      "ffprobe",
      `echo '{"streams":[{"codec_type":"video","codec_name":"mpeg4","width":64,"height":48}],"format":{"duration":"${SOURCE_S * REPEATS}"}}'`,
    ),
    canEncodeH264: true,
  };
  handlers = {
    ...JOB_HANDLERS,
    publish: createPublishHandler({
      tools: async () => tools,
      limits: { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 },
    }),
  };
});
afterEach(async () => {
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

const run = (queue: JobQueue) => runNextJob(b.deps, handlers, { queue });
async function drain(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
const later = () => b.shift((offset += b.deps.config.waitingRecheckMs + 61_000));
/** Laisse passer le délai de reprise d'une tâche en attente, puis vide les files. */
async function recheck() {
  later();
  await drain();
}
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: b.deps.now() });
const online = () => b.mock.control({ type: "displayOnline", displayId: 1 });
const offline = () => b.mock.control({ type: "displayOffline", displayId: 1 });
const state = (ctx = b.ctx.a) => getPublicationState(ctx, b.ids.screen1, data);
/**
 * Reprises jusqu'à la fin de la publication. Le Xibo simulé « télécharge » en
 * temps réel : sur une machine lente, une seule reprise peut arriver trop tôt.
 */
async function publicationDone(ctx = b.ctx.a) {
  for (let i = 0; i < 10; i++) {
    await recheck();
    if ((await state(ctx)).status === "succeeded") return;
    await b.deps.sleep(50);
  }
  expect(await state(ctx)).toMatchObject({ status: "succeeded" });
}
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async () => (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
/** Préparations de l'écran demandées pour ce client, de la plus ancienne à la plus récente. */
const prepares = (clientId: string) =>
  b.handle.db.select().from(jobs)
    .where(and(eq(jobs.type, "prepare_screen"), eq(jobs.clientId, clientId), sql`${jobs.payload} ->> 'screenId' = ${b.ids.screen1}`))
    .orderBy(asc(jobs.createdAt), asc(jobs.id));
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;
/** Widgets de la playlist de l'écran, dans l'ordre. */
async function widgetRows() {
  const { xiboPlaylistId } = await screen();
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === xiboPlaylistId).sort((x, y) => x.displayOrder - y.displayOrder);
}
const shown = async () => (await widgetRows()).map((w) => w.mediaIds[0]);
/** Événements « toujours » qui visent le groupe de l'écran. */
async function alwaysEvents() {
  const { xiboDisplayGroupId } = await screen();
  return (await b.xibo.listScheduleEvents({ displayGroupIds: [xiboDisplayGroupId!] })).filter((e) => Number(e.isAlways) === 1);
}

interface Made { id: string; xiboMediaId: number }
async function make(type: "image" | "video", clientId = b.ids.A): Promise<Made> {
  const mimeType = type === "image" ? "image/png" : "video/mp4";
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name: "Ambiance", type, sizeBytes: 12_000, mimeType, durationMs: type === "video" ? SOURCE_S * 1000 : null })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, MAGIC.mp4());
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId, name: xiboMediaName(row!.id), mediaType: type, storedAs: `${xiboMediaId}.bin`, fileName: "x",
    fileSize: 12_000, duration: SOURCE_S, retired: 0, folderId: 1, tags: null, contentType: mimeType, bytes: new Uint8Array([1]), released: 1,
  });
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { id: row!.id, xiboMediaId };
}

const assignTo = async (clientId: string) => {
  await assignScreen(b.ctx.admin, b.ids.screen1, clientId, "Vitrine", { data, storageDir: b.deps.config.storageDir });
};
async function setList(list: readonly Made[], ctx = b.ctx.a, screenId = b.ids.screen1) {
  for (const item of await data.screenItems.list(ctx, screenId)) await removeScreenItem(ctx, item.id, data);
  for (const m of list) await addScreenItem(ctx, screenId, { mediaId: m.id }, data);
}
const publish = async (ctx = b.ctx.a, screenId = b.ids.screen1) => (await requestPublish(ctx, screenId, data)).job.id;
/** Écran attribué à ce client, liste publiée jusqu'au bout. */
async function published(list: readonly Made[], clientId = b.ids.A, ctx = b.ctx.a) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignTo(clientId);
  await drain();
  await setList(list, ctx);
  await publish(ctx);
  await drain();
  await publicationDone(ctx);
  expect(await shown()).toHaveLength(list.length);
}
const removeByHand = async (index: number) => b.xibo.deleteWidget((await widgetRows())[index]!.widgetId);


const status = async (id: string) => (await job(id)).status;
const openAlerts = async (type: string) => (await b.handle.db.select().from(alerts)).filter((a) => a.type === type && !a.resolved);
/** Tous les éléments de l'instantané publié sont dans la playlist (compte les exemplaires). */
async function snapshotInXibo(): Promise<boolean> {
  const { publishedItems } = await screen();
  const left = await shown();
  for (const p of publishedItems ?? []) {
    const [m] = await b.handle.db.select().from(media).where(eq(media.id, p.mediaId));
    const i = left.findIndex((id) => m !== undefined && (id === m.xiboMediaId || id === m.loopXiboMediaId));
    if (i < 0) return false;
    left.splice(i, 1);
  }
  return true;
}
/** Publiée, republiée hors ligne (attend l'écran), remplacée par une vidéo seule sans « Publier ». */
async function waitingForScreen(list: readonly Made[]) {
  await published(list);
  offline();
  const id = await publish();
  await drain();
  expect(await job(id)).toMatchObject({ status: "waiting" });
  const video = await make("video");
  await setList([video]);
  return { id, video };
}
const stop = async () => {
  await setActive(false);
  await drain();
};

describe("T68 QA : pannes de Xibo pendant la relecture de la liste", () => {
  const faults = {
    "erreur 500": () => b.mock.control({ type: "http", path: "/api/playlist", method: "GET", status: 500, times: 1 }),
    "réponse perdue": () => b.mock.control({ type: "http", path: "/api/playlist", method: "GET", afterHandler: true, network: true, times: 1 }),
    "réponse trop lente": () => b.mock.control({ type: "http", path: "/api/playlist", method: "GET", delayMs: 1_300, times: 1 }),
    "page HTML": () => b.mock.control({ type: "http", path: "/api/playlist", method: "GET", body: "<html>proxy</html>", times: 1 }),
    "jeton expiré": () => b.mock.control({ type: "expireTokens" }),
  };
  const cases = Object.keys(faults).flatMap((f) => [[f, true], [f, false]] as [keyof typeof faults, boolean][]);

  it.each(cases)("%s, élément retiré à la main : %s", async (fault, removed) => {
    const { id } = await waitingForScreen([await make("image"), await make("image")]);
    await stop();
    if (removed) await removeByHand(0);
    const before = await widgetRows();
    online();
    faults[fault]();
    const from = b.mock.requests().length;
    later();
    expect(await run("general")).toBe(true);
    if (fault !== "jeton expiré") {
      // La panne tombe bien sur la relecture : une seule lecture de la liste, après celle de l'écran.
      const reads = b.mock.requests().slice(from).map((r) => r.path);
      expect(reads.filter((r) => r.startsWith("/api/playlist"))).toHaveLength(1);
      expect(reads.findIndex((r) => r.startsWith("/api/display"))).toBeLessThan(reads.findIndex((r) => r.startsWith("/api/playlist")));
      expect(await job(id)).toMatchObject({ status: "pending", attempts: 1 });
    }
    for (let i = 0; i < 6 && !["failed", "succeeded"].includes(await status(id)); i++) await recheck();
    expect(await job(id)).toMatchObject(removed ? { status: "failed", error: PUBLISH_CLIENT_INACTIVE } : { status: "succeeded" });
    expect(await widgetRows()).toEqual(before);
    expect(await alwaysEvents()).toEqual([]);
    expect(await b.handle.db.select().from(alerts)).toEqual([]);
  });

  it("Xibo en panne jusqu'au bout des essais : échec dit, jamais « Publié »", async () => {
    const { id } = await waitingForScreen([await make("image")]);
    await stop();
    await removeByHand(0);
    online();
    b.mock.control({ type: "http", path: "/api/playlist", method: "GET", status: 500 });
    for (let i = 0; i < 12; i++) await recheck();
    expect(await status(id)).toBe("failed");
    expect(await state()).toMatchObject({ status: "failed" });
  });

  it("playlist entière supprimée dans Xibo : échec dit ; réactivé, « Publier » répare", async () => {
    const { id, video } = await waitingForScreen([await make("image")]);
    await stop();
    const { xiboPlaylistId } = await screen();
    for (const w of await widgetRows()) b.mock.state.widgets.delete(w.widgetId);
    b.mock.state.playlists.delete(xiboPlaylistId!);
    online();
    await recheck();
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    await setActive(true);
    await drain();
    expect(await state()).toMatchObject({ status: "failed" });
    await publish();
    await publicationDone();
    expect(await shown()).toEqual([loopOf(video.id)]);
    expect(await alwaysEvents()).toHaveLength(1);
  });

  it("worker tué pendant la relecture : la reprise dit la vérité, dans les deux cas", async () => {
    for (const removed of [false, true]) {
      const { id } = await waitingForScreen([await make("image")]);
      await stop();
      if (removed) await removeByHand(0);
      online();
      // Tâche laissée « en cours » par un worker mort, bail expiré.
      await b.handle.db.update(jobs).set({ status: "running", runAfter: new Date(b.deps.now().getTime() - 1_000) }).where(eq(jobs.id, id));
      await recheck();
      await recheck();
      expect(await status(id)).toBe(removed ? "failed" : "succeeded");
      expect(await alwaysEvents()).toEqual([]);
      await setActive(true);
      await drain();
    }
  });
});

describe("T68 QA : autres chemins", () => {
  it("réactivé puis désactivé plusieurs fois, écran hors ligne, élément retiré : jamais « Publié » sans la liste", async () => {
    const { id } = await waitingForScreen([await make("image")]);
    await removeByHand(0);
    for (const active of [false, true, false]) await setActive(active);
    await drain();
    await recheck();
    online();
    for (let i = 0; i < 4; i++) await recheck();
    expect(["failed", "succeeded"]).toContain(await status(id));
    if ((await status(id)) === "succeeded") expect(await snapshotInXibo()).toBe(true);
    expect(await alwaysEvents()).toEqual([]);
    for (const active of [true, false, true]) {
      await setActive(active);
      await drain();
    }
    await recheck();
    if ((await state()).status === "succeeded") expect(await snapshotInXibo()).toBe(true);
    expect(await alwaysEvents()).toHaveLength(1);
  });

  it("même image deux fois et une autre : rien ne manque, aucun faux échec, aucun renvoi", async () => {
    const twice = await make("image");
    const { id } = await waitingForScreen([twice, await make("image"), twice]);
    await stop();
    const before = await widgetRows();
    online();
    const from = b.mock.requests().length;
    await recheck();
    expect(await status(id)).toBe("succeeded");
    expect(await widgetRows()).toEqual(before);
    const writes = b.mock.requests().slice(from).filter((r) => r.method !== "GET" && /playlist|library|layout|schedule/.test(r.path));
    expect(writes).toEqual([]);
  });

  it("vidéo seule publiée (version longue) remplacée par une autre : reconnue, aucun faux échec", async () => {
    const first = await make("video");
    const { id } = await waitingForScreen([first]);
    await stop();
    online();
    await recheck();
    expect(await status(id)).toBe("succeeded");
    expect(await shown()).toEqual([loopOf(first.id)]);
  });

  it("client actif : élément retiré à la main, l'envoi normal le remet sans échec", async () => {
    const image = await make("image");
    await published([image, await make("image")]);
    offline();
    const id = await publish();
    await drain();
    await removeByHand(0);
    online();
    await publicationDone();
    expect(await status(id)).toBe("succeeded");
    expect(await shown()).toHaveLength(2);
    expect(await snapshotInXibo()).toBe(true);
  });

  it("écran donné à un autre client pendant l'attente : rien de A ne reste, la publication de A n'est jamais « réussie »", async () => {
    const mine = await make("image");
    const { id } = await waitingForScreen([mine]);
    await removeByHand(0);
    await stop();
    await assignTo(b.ids.B);
    await drain();
    online();
    await recheck();
    expect(await status(id)).toBe("failed");
    expect(await shown()).toEqual([]);
    const other = await make("image", b.ids.B);
    await setList([other], b.ctx.b);
    await publish(b.ctx.b);
    await publicationDone(b.ctx.b);
    expect(await shown()).toEqual([other.xiboMediaId]);
    await expect(state(b.ctx.a)).rejects.toThrow();
    // A réactivé : l'écran de B ne bouge pas.
    await setActive(true);
    await drain();
    expect(await shown()).toEqual([other.xiboMediaId]);
  });
});

describe("T68 QA : deux tâches d'arrêt", () => {
  async function blockStop() {
    const { xiboDisplayGroupId } = await screen();
    const other = await b.xibo.createDisplayGroup({ displayGroup: "Autre groupe" });
    const event = [...b.mock.state.events.values()].find((e) => e.displayGroupIds.includes(xiboDisplayGroupId!))!;
    event.displayGroupIds.push(other.displayGroupId);
    return () => {
      event.displayGroupIds = [xiboDisplayGroupId!];
    };
  }
  const assignedThenStopped = async (blocked: boolean) => {
    await published([await make("image")]);
    const unblock = blocked ? await blockStop() : () => undefined;
    await assignTo(b.ids.B);
    await setActive(false, b.ids.B);
    const [first, second] = await prepares(b.ids.B);
    return { unblock, first: first!, second: second! };
  };
  const oneOfEach = async () => {
    expect(await openAlerts("job_failed")).toHaveLength(1);
    expect(await openAlerts(PREPARE_SCREEN_ALERT)).toHaveLength(1);
  };
  const retryStop = () => retryClientStop(b.ctx.admin, b.ids.B, { data, now: b.deps.now() });

  it.each([true, false])("les deux tâches en même temps (bloqué : %s)", async (blocked) => {
    const { first, second } = await assignedThenStopped(blocked);
    await Promise.all([run("general"), run("general")]);
    for (let i = 0; i < 4; i++) await recheck();
    if (blocked) {
      expect([await status(first.id), await status(second.id)]).toEqual(["failed", "failed"]);
      await oneOfEach();
      return;
    }
    expect([await status(first.id), await status(second.id)]).toEqual(["succeeded", "succeeded"]);
    expect(await alwaysEvents()).toEqual([]);
    expect(await shown()).toEqual([]);
    expect(await b.handle.db.select().from(alerts)).toEqual([]);
  });

  it("ordre inversé, la récente bloquée alerte ; l'ancienne réussit ensuite : écran coupé, alerte fermée, relance possible", async () => {
    const { unblock, first, second } = await assignedThenStopped(true);
    await b.handle.db.update(jobs).set({ runAfter: new Date(b.deps.now().getTime() + 30_000) }).where(eq(jobs.id, first.id));
    await drain();
    expect(await job(second.id)).toMatchObject({ status: "failed", error: SUSPEND_BLOCKED });
    await oneOfEach();
    unblock();
    await recheck();
    expect(await status(first.id)).toBe("succeeded");
    expect(await alwaysEvents()).toEqual([]);
    expect(await openAlerts("job_failed")).toEqual([]);
    await retryStop();
    await drain();
    expect(await retryStop()).toMatchObject({ status: "notNeeded" });
  });

  it.each([true, false])("worker tué pendant la première (bloqué : %s) : arrêt fait, ou une seule alerte", async (blocked) => {
    const { first, second } = await assignedThenStopped(blocked);
    await b.handle.db.update(jobs).set({ status: "running", runAfter: new Date(b.deps.now().getTime() + 30_000) }).where(eq(jobs.id, first.id));
    await drain();
    for (let i = 0; i < 4; i++) await recheck();
    const expected = blocked ? "failed" : "succeeded";
    expect([await status(first.id), await status(second.id)]).toEqual([expected, expected]);
    expect(await alwaysEvents()).toHaveLength(blocked ? 1 : 0);
    if (blocked) await oneOfEach();
    else expect(await b.handle.db.select().from(alerts)).toEqual([]);
  });

  it("worker tué à chaque passage des deux tâches : l'arrêt jamais fait a son alerte, puis « Relancer l'arrêt » le fait", async () => {
    const { first, second } = await assignedThenStopped(false);
    const max = b.deps.config.jobMaxAttempts;
    for (const j of [first, second]) {
      await b.handle.db.update(jobs).set({ status: "running", attempts: max, runAfter: new Date(b.deps.now().getTime() - 1_000) }).where(eq(jobs.id, j.id));
    }
    await drain();
    expect([await status(first.id), await status(second.id)]).toEqual(["failed", "failed"]);
    expect((await openAlerts("job_failed")).map((a) => a.targetId)).toEqual([second.id]);
    expect(await retryStop()).toMatchObject({ status: "requested" });
    await drain();
    expect(await alwaysEvents()).toEqual([]);
    expect(await shown()).toEqual([]);
    expect(await openAlerts("job_failed")).toEqual([]);
  });

  it("écran libéré alors que seule la première tâche est passée (bloquée, sans alerte) : la libération alerte à son tour si elle reste bloquée", async () => {
    const { unblock } = await assignedThenStopped(true);
    expect(await run("general")).toBe(true);
    expect(await b.handle.db.select().from(alerts)).toEqual([]);
    await unassignScreen(b.ctx.admin, b.ids.screen1, { data, storageDir: b.deps.config.storageDir });
    for (let i = 0; i < 4; i++) await recheck();
    expect(await alwaysEvents()).toHaveLength(1);
    await oneOfEach();
    unblock();
    await unassignScreen(b.ctx.admin, b.ids.screen1, { data, storageDir: b.deps.config.storageDir });
    await drain();
    // Libération : l'événement de l'écran reste (règle T06a), sa liste est vide.
    expect(await shown()).toEqual([]);
    expect(await openAlerts("job_failed")).toEqual([]);
  });
});

// Suites d'événements tirées au sort (graine fixe) : à chaque tâche qui passe « réussie »,
// la liste publiée doit être en entier dans Xibo ; client désactivé et files vides : rien à l'antenne.
describe("T68 QA : suites au hasard", () => {
  const SEEDS = Array.from({ length: Number(process.env.T68_SEEDS ?? 12) }, (_, i) => i + 1);
  it.each(SEEDS)("suite %i", async (seed) => {
    let x = seed * 2654435761;
    const rnd = (n: number) => {
      x = (Math.imul(x ^ (x >>> 15), 1597334677) + 0x9e3779b9) | 0;
      return ((x ^ (x >>> 13)) >>> 0) % n;
    };
    const trace: string[] = [];
    await waitingForScreen([await make("image"), await make("image")]);
    let active = true;
    const done = new Set((await b.handle.db.select().from(jobs)).filter((j) => j.status === "succeeded").map((j) => j.id));
    const check = async () => {
      for (const j of await b.handle.db.select().from(jobs).where(eq(jobs.type, "publish"))) {
        if (j.status !== "succeeded" || done.has(j.id)) continue;
        done.add(j.id);
        expect(await snapshotInXibo(), `« Publié » sans la liste (client actif : ${active}) : ${trace.join(", ")}`).toBe(true);
      }
    };
    const steps = async () => {
      later();
      for (let i = 0; i < 40; i++) {
        const ran = (await run("video")) || (await run("general"));
        await check();
        if (!ran) return;
      }
    };
    for (let i = 0; i < 9; i++) {
      const pick = rnd(6);
      if (pick === 0 || pick === 1) {
        trace.push(pick === 0 ? "en ligne" : "hors ligne");
        if (pick === 0) online();
        else offline();
      } else if (pick === 2) {
        active = !active;
        trace.push(active ? "réactivé" : "désactivé");
        await setActive(active);
      } else if (pick === 3 && (await widgetRows()).length > 0) {
        trace.push("retiré à la main");
        await removeByHand(0);
      } else {
        trace.push("worker");
        await steps();
        if (!active) expect(await alwaysEvents(), trace.join(", ")).toEqual([]);
      }
    }
    if (active) await setActive((active = false));
    trace.push("désactivé", "en ligne");
    online();
    for (let i = 0; i < 4; i++) await steps();
    expect(await alwaysEvents(), trace.join(", ")).toEqual([]);
  });
});
