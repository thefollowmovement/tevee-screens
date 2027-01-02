// QA T77a (point 3) : client réactivé pendant la relecture de la liste, avec en plus
// une panne de Xibo, un jeton expiré, un écran repassé à un autre client, une liste
// encore complète. Règle partout : jamais « Publié » sans la vraie liste dans Xibo.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE } from "./jobs/publish";
import { PUBLISH_SENT_KEY, type JobQueue } from "./jobs/queues";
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
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t77a-"));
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

/**
 * Liste publiée, republiée écran hors ligne (la tâche attend), remplacée par une
 * vidéo seule sans « Publier », un élément publié retiré à la main dans Xibo,
 * client désactivé ; puis l'écran revient.
 */
async function screenIsBack() {
  await published([await make("image")]);
  offline();
  const id = await publish();
  await drain();
  expect((await job(id)).payload).toHaveProperty(PUBLISH_SENT_KEY);
  const video = await make("video");
  await setList([video]);
  await removeByHand(0);
  await setActive(false);
  await drain();
  expect(await job(id)).toMatchObject({ status: "waiting" });
  online();
  later();
  return { id, video };
}
/** Le client est réactivé pendant que la publication relit la liste dans Xibo. */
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

/** Reprises jusqu'à la fin ; à chaque pas, « Publié » exige la liste ET l'événement « toujours » dans Xibo. */
async function finish(id: string, expected: () => (number | undefined)[]) {
  for (let i = 0; i < 25; i++) {
    const { status } = await job(id);
    if (status === "succeeded") {
      expect(await shown()).toEqual(expected());
      expect(await alwaysEvents()).toHaveLength(1);
      return;
    }
    expect(status).not.toBe("failed");
    later();
    if (!(await run("video"))) await run("general");
    await b.deps.sleep(20);
  }
  throw new Error("La publication ne finit pas.");
}

it.each(["erreur 500 à l'envoi", "jeton expiré"])("réactivé pendant la relecture, puis %s : la liste finit dans Xibo, jamais « Publié » avant", async (fault) => {
  const { id, video } = await screenIsBack();
  reactivateWhileReading();
  await run("general");
  expect(await job(id)).toMatchObject({ status: "waiting" });
  if (fault === "jeton expiré") b.mock.control({ type: "expireTokens" });
  else b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", status: 500, times: 1 });
  await finish(id, () => [loopOf(video.id)]);
});

it("réactivé pendant la relecture, la liste est changée par le gérant avant la reprise : pas de vidéo fantôme, « Publié » = ce qui est dans Xibo", async () => {
  const { id } = await screenIsBack();
  reactivateWhileReading();
  await run("general");
  const [one, two] = [await make("image"), await make("image")];
  await setList([one, two]);
  await finish(id, () => [one.xiboMediaId, two.xiboMediaId]);
});

it("réactivé pendant la relecture, puis écran passé à un autre client avant la reprise : rien de A n'y est envoyé", async () => {
  const { id, video } = await screenIsBack();
  const original = b.deps.xibo.listPlaylists.bind(b.deps.xibo);
  let refused = false;
  b.deps.xibo.listPlaylists = async (filter) => {
    b.deps.xibo.listPlaylists = original;
    await setActive(true);
    // Tâche en cours sur l'écran : la réattribution est refusée à cet instant.
    refused = await assignTo(b.ids.B).then(() => false, () => true);
    return original(filter);
  };
  await run("general");
  expect(refused).toBe(true);
  expect(await job(id)).toMatchObject({ status: "waiting" });
  await unassignScreen(b.ctx.admin, b.ids.screen1, { data, storageDir: b.deps.config.storageDir });
  await assignTo(b.ids.B);
  for (let i = 0; i < 4; i++) await recheck();
  expect((await job(id)).status).toBe("failed");
  expect((await shown()).filter((m) => m === loopOf(video.id) || m === video.xiboMediaId)).toEqual([]);
  expect((await screen()).clientId).toBe(b.ids.B);
  expect((await screen()).publishedItems ?? []).toEqual([]);
});

it("toujours désactivé : « client désactivé », rien d'envoyé", async () => {
  const { id } = await screenIsBack();
  await drain();
  expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
  expect(await shown()).toEqual([]);
  expect(await alwaysEvents()).toEqual([]);
  expect(await b.handle.db.select().from(alerts)).toEqual([]);
});
