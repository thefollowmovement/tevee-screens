// T166 QA : cas limites de la publication pour un client désactivé (reprises T117).
//   - publication ordinaire d'un client actif inchangée (images, vidéo seule) ;
//   - désactivations / réactivations répétées pendant l'envoi ;
//   - isolation : un AUTRE client désactivé n'arrête pas celui-ci ;
//   - deux écrans du même client ;
//   - branche T77a « réactivé pendant la relecture » : liste mêlée images + vidéo,
//     vidéo seule dont la version longue existe déjà, liste vide, Xibo en panne,
//     nouvelle désactivation pendant le renvoi ou pendant la file vidéo ;
//   - relecture « liste déjà dans Xibo ? » sans les deux files, version longue existante ;
//   - jamais de faux « Publié », nombre de passages borné.
// Vrai worker, base PGlite, Xibo simulé, faux ffmpeg qui note chaque lancement.
// Aucune date fixe : l'horloge du banc suit la vraie (TEST_AVANCE_JOURS compris).
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE } from "./jobs/publish";
import { PUBLISH_SENT_KEY, PUBLISH_VIDEO_KEY, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SOURCE_S = 2;
const REPEATS = 5;
/** Borne large du nombre de passages d'une publication (deux files, attente de l'écran comprises). */
const MAX_PASSES = 8;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;
let offset = 0;
/** File de chaque passage d'une publication, dans l'ordre (par tâche ; « aucune » : sans les deux files). */
let passes: Map<string, string[]>;
/** Requêtes envoyées à Xibo par chaque publication (tous ses passages). */
let during: Map<string, string[]>;

beforeEach(async () => {
  offset = 0;
  passes = new Map();
  during = new Map();
  b = await createBench({ publishPollMs: 10, publishInlineWaitMs: 30, publishRecheckMs: 60_000, offlineAfterMinutes: 7 * 24 * 60 }, { collectDelayMs: 0 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t166qa-"));
  const script = async (name: string, body: string) => {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(file, 0o755);
    return file;
  };
  const tools = {
    ffmpeg: await script("ffmpeg", `for out; do :; done\nprintf video > "$out"\necho "$out" >> '${dir}/lancements'`),
    ffprobe: await script(
      "ffprobe",
      `echo '{"streams":[{"codec_type":"video","codec_name":"mpeg4","width":64,"height":48}],"format":{"duration":"${SOURCE_S * REPEATS}"}}'`,
    ),
    canEncodeH264: true,
  };
  const publish = createPublishHandler({
    tools: async () => tools,
    limits: { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 },
  });
  handlers = {
    ...JOB_HANDLERS,
    publish: {
      ...publish,
      async run(r) {
        const seen = passes.get(r.job.id) ?? [];
        seen.push(r.queue ?? "aucune");
        passes.set(r.job.id, seen);
        const from = b.mock.requests().length;
            try {
          return await publish.run(r);
        } finally {
          during.set(r.job.id, [...(during.get(r.job.id) ?? []), ...requestLines().slice(from)]);
        }
      },
    },
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

const launches = async () => (await readFile(path.join(dir, "lancements"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
const run = (queue: JobQueue) => runNextJob(b.deps, handlers, { queue });
const runAny = () => runNextJob(b.deps, handlers);
async function drain(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
const later = () => b.shift((offset += b.deps.config.waitingRecheckMs + 61_000));
async function recheck() {
  later();
  await drain();
}
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: b.deps.now() });
const online = () => b.mock.control({ type: "displayOnline", displayId: 1 });
const offline = () => b.mock.control({ type: "displayOffline", displayId: 1 });
const state = (screenId = b.ids.screen1) => getPublicationState(b.ctx.a, screenId, data);
const stepsShown = async (screenId = b.ids.screen1) => (await state(screenId)).steps.map((s) => s.state);
async function publicationDone() {
  for (let i = 0; i < 10; i++) {
    await recheck();
    if ((await state()).status === "succeeded") return;
    await b.deps.sleep(50);
  }
  expect(await state()).toMatchObject({ status: "succeeded" });
}
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id = b.ids.screen1) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;
async function widgetRows(screenId = b.ids.screen1) {
  const { xiboPlaylistId } = await screenRow(screenId);
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === xiboPlaylistId).sort((x, y) => x.displayOrder - y.displayOrder);
}
const shown = async (screenId = b.ids.screen1) => (await widgetRows(screenId)).map((w) => w.mediaIds[0]);
const requestLines = () => b.mock.requests().map((r) => `${r.method} ${r.path}`);
/** Requêtes de la publication `id` qui correspondent à `pattern` (les tâches d'arrêt ou de préparation de l'écran à part). */
const ofJob = (id: string, pattern: RegExp, from = 0) => (during.get(id) ?? []).slice(from).filter((l) => pattern.test(l));
const COLLECT = /action\/collectNow$/;
const CAPTURE = /requestscreenshot/;
const ASSIGN = /library\/assign/;
const WRITES = /^(POST|PUT|DELETE) (?!\/api\/authorize)/;
const alertsOf = (id: string) => b.handle.db.select().from(alerts).where(eq(alerts.targetId, id));

interface Made { id: string; xiboMediaId: number }
async function make(type: "image" | "video", clientId = b.ids.A): Promise<Made> {
  const mimeType = type === "image" ? "image/png" : "video/mp4";
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name: type === "image" ? "Affiche" : "Ambiance", type, sizeBytes: 12_000, mimeType, durationMs: type === "video" ? SOURCE_S * 1000 : null })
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

async function readyScreen(screenId = b.ids.screen1, name = "Vitrine") {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, b.ids.A, name, { data, storageDir: b.deps.config.storageDir });
  await drain();
}
async function setList(list: readonly Made[], screenId = b.ids.screen1) {
  for (const item of await data.screenItems.list(b.ctx.a, screenId)) await removeScreenItem(b.ctx.a, item.id, data);
  for (const m of list) await addScreenItem(b.ctx.a, screenId, { mediaId: m.id }, data);
}
const publish = async (screenId = b.ids.screen1) => (await requestPublish(b.ctx.a, screenId, data)).job.id;
const removeByHand = async (index: number) => b.xibo.deleteWidget((await widgetRows())[index]!.widgetId);

/**
 * Comme T77a : `first` publiée, republiée écran hors ligne (la tâche attend, marque
 * T58a posée), remplacée par `next` sans « Publier », un élément publié retiré à la
 * main dans Xibo, client désactivé ; puis l'écran revient.
 */
async function screenIsBack(next: readonly Made[], first?: readonly Made[]) {
  await readyScreen();
  await setList(first ?? [await make("image")]);
  await publish();
  await drain();
  await publicationDone();
  offline();
  const id = await publish();
  await drain();
  expect((await job(id)).payload).toHaveProperty(PUBLISH_SENT_KEY);
  await setList(next);
  await removeByHand(0);
  await setActive(false);
  await drain();
  expect(await job(id)).toMatchObject({ status: "waiting" });
  online();
  later();
  return id;
}
/** Le client est réactivé pendant que la publication relit la liste dans Xibo (une seule fois). */
function reactivateWhileReading() {
  const original = b.deps.xibo.listPlaylists.bind(b.deps.xibo);
  const calls = { n: 0 };
  b.deps.xibo.listPlaylists = async (filter) => {
    b.deps.xibo.listPlaylists = original;
    calls.n++;
    await setActive(true);
    return original(filter);
  };
  return calls;
}
/** `actions[i]` est fait juste après le i-ème ajout réussi dans une playlist. */
function afterAssigns(actions: (() => Promise<unknown>)[]) {
  const orig = b.deps.xibo.assignMediaToPlaylist.bind(b.deps.xibo);
  let n = 0;
  vi.spyOn(b.deps.xibo, "assignMediaToPlaylist").mockImplementation(async (playlistId, input) => {
    const result = await orig(playlistId, input);
    const action = actions[n++];
    if (action) await action();
    return result;
  });
}
/** `action` une seule fois, à la première lecture de l'écran après un ajout dans une playlist. */
function atDisplayReadAfterSend(action: () => Promise<unknown>) {
  const orig = b.deps.xibo.listDisplays.bind(b.deps.xibo);
  const st = { done: false };
  vi.spyOn(b.deps.xibo, "listDisplays").mockImplementation(async (filter) => {
    if (!st.done && requestLines().some((line) => ASSIGN.test(line))) {
      st.done = true;
      await action();
    }
    return orig(filter);
  });
  return st;
}

describe("T166 QA : client actif, publication ordinaire inchangée", () => {
  it("liste d'images : jamais par la file vidéo, un seul collectNow, une capture, trois étapes faites", async () => {
    await readyScreen();
    const images = [await make("image"), await make("image")];
    await setList(images);
    const id = await publish();
    await drain();
    await publicationDone();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(passes.get(id)).not.toContain("video");
    expect(passes.get(id)!.length).toBeLessThanOrEqual(MAX_PASSES);
    expect(ofJob(id, COLLECT)).toHaveLength(1);
    expect(ofJob(id, CAPTURE)).toHaveLength(1);
    // Ordre : envoi, puis collectNow, puis capture.
    const lines = during.get(id)!;
    const lastAssign = lines.map((l) => ASSIGN.test(l)).lastIndexOf(true);
    const collect = lines.findIndex((l) => COLLECT.test(l));
    expect(lastAssign).toBeGreaterThanOrEqual(0);
    expect(collect).toBeGreaterThan(lastAssign);
    expect(lines.findIndex((l) => CAPTURE.test(l))).toBeGreaterThan(collect);
    expect(await stepsShown()).toEqual(["done", "done", "done"]);
    expect(await shown()).toEqual(images.map((i) => i.xiboMediaId));
    expect((await screenRow()).publishedItems).toMatchObject(images.map((i) => ({ mediaId: i.id })));
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toBeUndefined();
    expect(await launches()).toBe(0);
    expect(await alertsOf(id)).toEqual([]);
  });

  it("vidéo seule : file générale, file vidéo (une fabrication), file générale ; un seul collectNow, une capture", async () => {
    await readyScreen();
    const video = await make("video");
    await setList([video]);
    const id = await publish();
    await drain();
    await publicationDone();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(passes.get(id)!.slice(0, 3)).toEqual(["general", "video", "general"]);
    expect(passes.get(id)!.filter((q) => q === "video")).toHaveLength(1);
    expect(await launches()).toBe(1);
    expect(ofJob(id, COLLECT)).toHaveLength(1);
    expect(ofJob(id, CAPTURE)).toHaveLength(1);
    expect(await shown()).toEqual([loopOf(video.id)]);
    expect(await stepsShown()).toEqual(["done", "done", "done"]);
  });
});

describe("T166 QA : désactivations répétées pendant l'envoi", () => {
  it("désactivé, réactivé, puis désactivé avant la lecture de l'écran : aucun collectNow, « Envoyée » réussie, jamais « Publié »", async () => {
    await readyScreen();
    const images = [await make("image"), await make("image"), await make("image")];
    await setList(images);
    const id = await publish();
    afterAssigns([() => setActive(false), () => setActive(true)]);
    const hook = atDisplayReadAfterSend(() => setActive(false));
    expect(await run("general")).toBe(true);
    expect(hook.done).toBe(true);
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(ofJob(id, COLLECT)).toEqual([]);
    expect(ofJob(id, CAPTURE)).toEqual([]);
    expect(await shown()).toEqual(images.map((i) => i.xiboMediaId));
    expect(await stepsShown()).toEqual(["done", "failed", "todo"]);
    const runs = passes.get(id)!.length;
    await drain();
    await recheck();
    expect(passes.get(id)).toHaveLength(runs);
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(ofJob(id, COLLECT)).toEqual([]);
    expect(ofJob(id, CAPTURE)).toEqual([]);
    expect(await alertsOf(id)).toEqual([]);
  });

  it("désactivé puis réactivé deux fois, actif à la lecture de l'écran : un seul collectNow, « Publié »", async () => {
    await readyScreen();
    const images = [await make("image"), await make("image")];
    await setList(images);
    const id = await publish();
    afterAssigns([() => setActive(false), () => setActive(true)]);
    atDisplayReadAfterSend(async () => {
      await setActive(false);
      await setActive(true);
    });
    await run("general");
    await drain();
    await publicationDone();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(ofJob(id, COLLECT)).toHaveLength(1);
    expect(ofJob(id, CAPTURE)).toHaveLength(1);
    expect(await shown()).toEqual(images.map((i) => i.xiboMediaId));
    expect(passes.get(id)!.length).toBeLessThanOrEqual(MAX_PASSES);
  });
});

describe("T166 QA : isolation et plusieurs écrans", () => {
  it("un AUTRE client désactivé pendant l'envoi n'arrête pas celui-ci : collectNow, capture, « Publié »", async () => {
    await readyScreen();
    const image = await make("image");
    await setList([image]);
    const id = await publish();
    const hook = atDisplayReadAfterSend(() => setActive(false, b.ids.B));
    await run("general");
    expect(hook.done).toBe(true);
    await drain();
    await publicationDone();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    const { xiboDisplayGroupId } = await screenRow();
    expect(ofJob(id, COLLECT).filter((l) => l.includes(`/${xiboDisplayGroupId}/`))).toHaveLength(1);
    expect(ofJob(id, CAPTURE).length).toBeGreaterThanOrEqual(1);
    expect(await shown()).toEqual([image.xiboMediaId]);
    expect(await alertsOf(id)).toEqual([]);
  });

  it("deux écrans du même client, désactivé pendant le premier envoi : aucun collectNow, l'autre écran n'est pas écrit", async () => {
    await readyScreen(b.ids.screen1, "Vitrine");
    await readyScreen(b.ids.screen3, "Caisse");
    b.mock.control({ type: "mediaInventoryStatus", displayId: 3, status: 1 });
    const [one, two] = [await make("image"), await make("image")];
    await setList([one]);
    await setList([two], b.ids.screen3);
    const id1 = await publish(b.ids.screen1);
    const id3 = await publish(b.ids.screen3);
    const hook = atDisplayReadAfterSend(() => setActive(false));
    await drain();
    await recheck();
    expect(hook.done).toBe(true);
    for (const id of [id1, id3]) expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect([...ofJob(id1, COLLECT), ...ofJob(id3, COLLECT)]).toEqual([]);
    expect([...ofJob(id1, CAPTURE), ...ofJob(id3, CAPTURE)]).toEqual([]);
    // Un seul écran a reçu sa liste (celui dont l'envoi était en cours), l'autre rien.
    const sent = [await shown(b.ids.screen1), await shown(b.ids.screen3)];
    const steps = [await stepsShown(b.ids.screen1), await stepsShown(b.ids.screen3)];
    const firstWasOne = sent[0]!.length === 1;
    expect(sent).toEqual(firstWasOne ? [[one.xiboMediaId], []] : [[], [two.xiboMediaId]]);
    expect(steps).toEqual(firstWasOne ? [["done", "failed", "todo"], ["failed", "todo", "todo"]] : [["failed", "todo", "todo"], ["done", "failed", "todo"]]);
    for (const id of [id1, id3]) {
      expect(passes.get(id)!.length).toBeLessThanOrEqual(2);
      expect(await alertsOf(id)).toEqual([]);
    }
  });
});

describe("T166 QA : réactivé pendant la relecture de la liste (branche T77a)", () => {
  it("liste mêlant images et vidéo : jamais par la file vidéo, aucune fabrication, « Publié » avec la liste entière", async () => {
    const list = [await make("image"), await make("video"), await make("image")];
    const id = await screenIsBack(list);
    const before = passes.get(id)!.length;
    const calls = reactivateWhileReading();
    expect(await run("general")).toBe(true);
    expect(calls.n).toBe(1);
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toBeUndefined();
    await drain();
    await publicationDone();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(passes.get(id)!.slice(before)).not.toContain("video");
    expect(passes.get(id)!.length - before).toBeLessThanOrEqual(MAX_PASSES);
    expect(await shown()).toEqual(list.map((m) => m.xiboMediaId));
    expect(await launches()).toBe(0);
    expect(ofJob(id, COLLECT)).toHaveLength(1);
    expect(await b.handle.db.select().from(alerts)).toEqual([]);
  });

  it("vidéo seule dont la version longue existe déjà : envoyée tout de suite, sans file vidéo ni nouvelle fabrication", async () => {
    const video = await make("video");
    const id = await screenIsBack([video], [video]);
    const loop = loopOf(video.id);
    expect(loop).toBeDefined();
    expect(await launches()).toBe(1);
    const before = passes.get(id)!.length;
    reactivateWhileReading();
    expect(await run("general")).toBe(true);
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toBeUndefined();
    await drain();
    await publicationDone();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(passes.get(id)!.slice(before)).not.toContain("video");
    expect(await shown()).toEqual([loop]);
    expect(await launches()).toBe(1);
    expect(ofJob(id, COLLECT)).toHaveLength(1);
  });

  it("liste devenue vide : jamais par la file vidéo, la playlist Xibo suit la liste demandée, nombre de passages borné", async () => {
    const id = await screenIsBack([]);
    const before = passes.get(id)!.length;
    reactivateWhileReading();
    expect(await run("general")).toBe(true);
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toBeUndefined();
    await drain();
    await recheck();
    expect(passes.get(id)!.slice(before)).not.toContain("video");
    expect(passes.get(id)!.length - before).toBeLessThanOrEqual(MAX_PASSES);
    expect(await shown()).toEqual([]);
    expect(await launches()).toBe(0);
    // « Publié » avec exactement la liste demandée (vide), comme une publication ordinaire.
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect((await screenRow()).publishedItems).toEqual([]);
    expect(ofJob(id, COLLECT)).toHaveLength(1);
  });

  it("réactivé puis désactivé pendant le renvoi : aucun collectNow, « Envoyée » réussie, jamais « Publié », plus de passage", async () => {
    const [one, two] = [await make("image"), await make("image")];
    const id = await screenIsBack([one, two]);
    reactivateWhileReading();
    afterAssigns([() => setActive(false)]);
    expect(await run("general")).toBe(true);
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(ofJob(id, COLLECT)).toEqual([]);
    expect(ofJob(id, CAPTURE)).toEqual([]);
    expect(await shown()).toEqual([one.xiboMediaId, two.xiboMediaId]);
    expect(await stepsShown()).toEqual(["done", "failed", "todo"]);
    const runs = passes.get(id)!.length;
    await drain();
    await recheck();
    expect(passes.get(id)).toHaveLength(runs);
    expect(await job(id)).toMatchObject({ status: "failed" });
    expect(await alertsOf(id)).toEqual([]);
  });

  it("réactivé, Xibo en panne au renvoi : nouvel essai (pas « Publié »), puis « Publié » sans file vidéo", async () => {
    const image = await make("image");
    const id = await screenIsBack([image]);
    const before = passes.get(id)!.length;
    const { xiboPlaylistId } = await screenRow();
    b.mock.control({ type: "http", method: "POST", path: `/api/playlist/library/assign/${xiboPlaylistId}`, status: 500, times: 1 });
    reactivateWhileReading();
    expect(await run("general")).toBe(true);
    const afterFailure = await job(id);
    expect(afterFailure.status).not.toBe("succeeded");
    expect(afterFailure.status).not.toBe("failed");
    expect(afterFailure.payload[PUBLISH_VIDEO_KEY]).toBeUndefined();
    await drain();
    await publicationDone();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(passes.get(id)!.slice(before)).not.toContain("video");
    expect(passes.get(id)!.length - before).toBeLessThanOrEqual(MAX_PASSES);
    expect(await shown()).toEqual([image.xiboMediaId]);
  });

  it("vidéo à fabriquer, désactivé pendant la file vidéo : arrêt « client désactivé », rien d'écrit sur l'écran, aucun collectNow", async () => {
    const video = await make("video");
    const id = await screenIsBack([video]);
    reactivateWhileReading();
    expect(await run("general")).toBe(true);
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toMatchObject({ step: "build" });
    const orig = b.deps.xibo.uploadMedia.bind(b.deps.xibo);
    vi.spyOn(b.deps.xibo, "uploadMedia").mockImplementationOnce(async (...args: Parameters<typeof orig>) => {
      const result = await orig(...args);
      await setActive(false);
      return result;
    });
    await drain();
    await recheck();
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(ofJob(id, ASSIGN)).toEqual([]);
    expect(ofJob(id, COLLECT)).toEqual([]);
    expect(ofJob(id, CAPTURE)).toEqual([]);
    expect(await launches()).toBeLessThanOrEqual(1);
    expect(passes.get(id)!.filter((q) => q === "video").length).toBeLessThanOrEqual(1);
    expect(passes.get(id)!.length).toBeLessThanOrEqual(MAX_PASSES);
    const runs = passes.get(id)!.length;
    await recheck();
    expect(passes.get(id)).toHaveLength(runs);
  });
});

describe("T166 QA : relecture sans les deux files, version longue déjà dans Xibo", () => {
  it("liste déjà dans Xibo (collectNow perdu), client désactivé : « Envoyée » réussie, rien d'écrit, aucune nouvelle fabrication", async () => {
    await readyScreen();
    const video = await make("video");
    await setList([video]);
    const first = await publish();
    for (let i = 0; i < 10 && (await job(first)).status !== "succeeded"; i++) {
      later();
      await runAny();
    }
    expect(await job(first)).toMatchObject({ status: "succeeded" });
    expect(await launches()).toBe(1);
    const loop = loopOf(video.id);
    expect(await shown()).toEqual([loop]);
    const { xiboDisplayGroupId } = await screenRow();
    // « Publier » recliqué : la liste est déjà dans Xibo, collectNow échoue.
    const id = await publish();
    b.mock.control({ type: "http", method: "POST", path: `/api/displaygroup/${xiboDisplayGroupId}/action/collectNow`, status: 500, times: 1 });
    expect(await runAny()).toBe(true);
    expect((await job(id)).status).toBe("pending");
    expect((await job(id)).steps.find((s) => s.key === "sent")?.status).not.toBe("pending");
    await setActive(false);
    later();
    const from = during.get(id)!.length;
    expect(await runAny()).toBe(true);
    expect(passes.get(id)).toEqual(["aucune", "aucune"]);
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(ofJob(id, WRITES, from)).toEqual([]);
    expect(await launches()).toBe(1);
    expect(await shown()).toEqual([loop]);
    expect(await stepsShown()).toEqual(["done", "failed", "todo"]);
  });
});
