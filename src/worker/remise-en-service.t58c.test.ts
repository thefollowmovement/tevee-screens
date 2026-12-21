// T58c : client désactivé puis réactivé alors que la liste de l'écran a été
// modifiée sans « Publier ». La remise en service garde la liste PUBLIÉE dans
// Xibo (l'écran n'est plus noir), sans jamais rien garder d'un ancien client.
// Vrai worker à deux files, Xibo simulé, faux ffmpeg, aucune date fixe.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { addScreenItem, discardScreenChanges, getPublicationState, getScreenContent, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_WAIT_KEY } from "./jobs/publish";
import { PUBLISH_SENT_KEY, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { readExpected, reconcileScreens } from "./reconcile";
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
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t58c-"));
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
/** Laisse passer le délai de reprise d'une tâche en attente, puis vide les files. */
async function recheck() {
  b.shift((offset += b.deps.config.waitingRecheckMs + 61_000));
  await drain();
}
const setActive = (active: boolean) => setClientActive(b.ctx.admin, b.ids.A, active, { data, now: b.deps.now() });
/** Désactivation puis réactivation du client A, tâches faites. */
async function offAndOn() {
  for (const active of [false, true]) {
    await setActive(active);
    await drain();
  }
}
const online = () => b.mock.control({ type: "displayOnline", displayId: 1 });
const offline = () => b.mock.control({ type: "displayOffline", displayId: 1 });
const state = () => getPublicationState(b.ctx.a, b.ids.screen1, data);
const pending = async () => (await getScreenContent(b.ctx.a, b.ids.screen1, data)).pendingChanges;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async () => (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
const lastPrepare = async () =>
  (
    await b.handle.db.select().from(jobs)
      .where(and(eq(jobs.type, "prepare_screen"), eq(jobs.status, "succeeded")))
      .orderBy(desc(jobs.createdAt), desc(jobs.id))
  )[0];
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;
/** Widgets de la playlist de l'écran, dans l'ordre. */
async function widgetRows() {
  const { xiboPlaylistId } = await screen();
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === xiboPlaylistId).sort((x, y) => x.displayOrder - y.displayOrder);
}
const shown = async () => (await widgetRows()).map((w) => w.mediaIds[0]);
/** Écran vraiment comparé par la réconciliation, contenu compris ; nombre d'écarts vus (lecture seule). */
async function drifts() {
  expect((await readExpected(b.handle.db, b.ids.screen1, b.deps.now()))!.publishedItems).not.toBeNull();
  const result = await reconcileScreens(b.deps, { screenIds: [b.ids.screen1] });
  expect(result).toMatchObject({ checked: 1, failed: 0 });
  return result.drifts;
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
async function setList(list: readonly Made[]) {
  for (const item of await data.screenItems.list(b.ctx.a, b.ids.screen1)) await removeScreenItem(b.ctx.a, item.id, data);
  for (const m of list) await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: m.id }, data);
}
const publish = async () => (await requestPublish(b.ctx.a, b.ids.screen1, data)).job.id;
/** Écran attribué à A, liste publiée jusqu'au bout. */
async function published(list: readonly Made[]) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignTo(b.ids.A);
  await drain();
  await setList(list);
  const id = await publish();
  await drain();
  await recheck();
  expect(await state()).toMatchObject({ status: "succeeded" });
  return id;
}
/** Ajoute à la main, dans Xibo, un élément à la playlist de l'écran. */
async function addByHand(m: Made) {
  await b.deps.xibo.assignMediaToPlaylist((await screen()).xiboPlaylistId!, { mediaIds: [m.xiboMediaId], useDuration: true, duration: 10 });
}

describe("T58c : liste publiée gardée à la remise en service", () => {
  const LISTS = {
    "une image": async () => [await make("image")],
    "une vidéo seule (version longue)": async () => [await make("video")],
    "trois éléments dont deux fois le même": async () => {
      const twice = await make("image");
      return [twice, await make("video"), twice];
    },
  };
  for (const kind of Object.keys(LISTS) as (keyof typeof LISTS)[]) {
    it.each(["publier", "annuler"] as const)(`${kind}, liste remplacée sans « Publier » : l'écran garde ce qui est publié ; puis %s marche`, async (then) => {
      const first = await LISTS[kind]();
      await published(first);
      const before = await widgetRows();
      expect(before).toHaveLength(first.length);
      if (first.length === 1 && loopOf(first[0]!.id)) expect(before[0]!.mediaIds).toEqual([loopOf(first[0]!.id)]);
      const next = [await make("image"), await make("image")];
      await setList(next);
      await offAndOn();

      // Les mêmes éléments, pas recréés ; la page dit vrai.
      expect(await widgetRows()).toEqual(before);
      expect(await state()).toMatchObject({ status: "succeeded" });
      expect(await pending()).toBeGreaterThan(0);
      expect(await drifts()).toBe(0);

      if (then === "annuler") {
        await discardScreenChanges(b.ctx.a, b.ids.screen1, data);
        expect(await pending()).toBe(0);
        // Éléments remis sans numéro de widget : une autre remise en service ne retire rien non plus.
        await offAndOn();
        expect(await widgetRows()).toEqual(before);
      }
      await publish();
      await recheck();
      expect(await state()).toMatchObject({ status: "succeeded" });
      if (then === "annuler") expect((await widgetRows()).map((w) => w.widgetId)).toEqual(before.map((w) => w.widgetId));
      else expect(await shown()).toEqual(next.map((m) => m.xiboMediaId));
      expect(await pending()).toBe(0);
      expect(await drifts()).toBe(0);
    });
  }

  it("un élément retiré, un élément gardé, un élément ajouté : les deux publiés restent, l'ajouté n'apparaît pas", async () => {
    const [kept, removed] = [await make("image"), await make("image")];
    await published([kept, removed]);
    const list = await data.screenItems.list(b.ctx.a, b.ids.screen1);
    await removeScreenItem(b.ctx.a, list[1]!.id, data);
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: (await make("video")).id }, data);
    await offAndOn();
    expect(await shown()).toEqual([kept.xiboMediaId, removed.xiboMediaId]);
  });

  it("ajouts à la main dans Xibo (autre média du client, ou le média publié une 2e fois) : retirés, la liste publiée reste", async () => {
    const first = await make("image");
    await published([first]);
    const before = await widgetRows();
    await addByHand(first);
    await addByHand(await make("image"));
    expect(await shown()).toHaveLength(3);
    await setList([await make("video")]);
    await offAndOn();
    expect(await widgetRows()).toEqual(before);
  });
});

describe("T58c : jamais rien d'un ancien client", () => {
  it("écran attribué à B, préparation relancée, puis rendu à A : rien de l'ancienne liste publiée", async () => {
    await published([await make("image"), await make("video")]);
    await setList([await make("video")]);
    expect(await shown()).toHaveLength(2);

    await assignTo(b.ids.B);
    expect(await screen()).toMatchObject({ publishedItems: null, publishedAt: null });
    await drain();
    expect(await shown()).toEqual([]);
    await assignTo(b.ids.B);
    await drain();
    expect((await lastPrepare())!.clientId).toBe(b.ids.B);
    expect(await shown()).toEqual([]);
    await expect(data.screens.get(b.ctx.a, b.ids.screen1)).rejects.toBeInstanceOf(NotFoundError);

    await assignTo(b.ids.A);
    await drain();
    expect(await screen()).toMatchObject({ publishedItems: null });
    expect(await shown()).toEqual([]);
  });

  it("écran libéré, même avec une liste modifiée sans « Publier » : playlist vide, et vide aussi chez le client suivant", async () => {
    await published([await make("video")]);
    await setList([await make("image")]);
    await unassignScreen(b.ctx.admin, b.ids.screen1, { data, storageDir: b.deps.config.storageDir });
    expect(await screen()).toMatchObject({ clientId: null, publishedItems: null });
    await drain();
    expect(await shown()).toEqual([]);
    await assignTo(b.ids.B);
    await drain();
    expect(await shown()).toEqual([]);
  });

  it("publication de A encore en attente au changement de client, même remise de force « à faire » : rien de A chez B", async () => {
    await published([await make("image")]);
    await setList([await make("image")]);
    offline();
    const old = await publish();
    await drain();
    expect(await job(old)).toMatchObject({ status: "waiting" });
    await assignTo(b.ids.B);
    online();
    await b.handle.db.update(jobs).set({ status: "pending", runAfter: new Date(0), finishedAt: null }).where(eq(jobs.id, old));
    await drain();
    await recheck();
    expect(await job(old)).toMatchObject({ status: "failed" });
    expect(await screen()).toMatchObject({ clientId: b.ids.B, publishedItems: null });
    expect(await shown()).toEqual([]);
    await assignTo(b.ids.B);
    await drain();
    expect(await shown()).toEqual([]);
  });

  it.each(["B", null] as const)("défense en profondeur : liste publiée de A restée par erreur en base, écran passé à %s : tout est retiré", async (to) => {
    const list = [await make("image"), await make("video")];
    await published(list);
    const { publishedItems } = await screen();
    expect(publishedItems).toHaveLength(2);
    if (to === "B") await assignTo(b.ids.B);
    else await unassignScreen(b.ctx.admin, b.ids.screen1, { data, storageDir: b.deps.config.storageDir });
    await b.handle.db.update(screens).set({ publishedItems }).where(eq(screens.id, b.ids.screen1));
    await drain();
    expect(await lastPrepare()).toMatchObject({ clientId: to === "B" ? b.ids.B : null });
    expect(await shown()).toEqual([]);
  });

  it("élément d'un autre client glissé à la main dans la playlist de A : retiré à la remise en service", async () => {
    const first = await make("image");
    await published([first]);
    await addByHand(await make("image", b.ids.B));
    await offAndOn();
    expect(await shown()).toEqual([first.xiboMediaId]);
  });
});

describe("T58c : playlist Xibo modifiée à la main pendant l'attente, jamais de faux « Publié »", () => {
  const removeByHand = async () => b.deps.xibo.deleteWidget((await widgetRows())[0]!.widgetId);

  it("élément publié retiré à la main, client désactivé de nouveau avant la reprise : échec dit ; republier répare", async () => {
    const first = await make("image");
    await published([first]);
    offline();
    const id = await publish();
    await drain();
    expect((await job(id)).payload).toHaveProperty(PUBLISH_SENT_KEY);
    const video = await make("video");
    await setList([video]);
    await removeByHand();
    await offAndOn();
    expect((await job(id)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
    await setActive(false);
    online();
    await recheck();
    await recheck();
    expect(await state()).toMatchObject({ status: "failed", canRetry: true });
    await setActive(true);
    await drain();
    await publish();
    await recheck();
    expect(await state()).toMatchObject({ status: "succeeded" });
    expect(await shown()).toEqual([loopOf(video.id)]);
  });

  it("rien n'a bougé dans Xibo : la marque est gardée", async () => {
    await published([await make("image")]);
    offline();
    const id = await publish();
    await drain();
    await setList([await make("video")]);
    await offAndOn();
    expect((await job(id)).payload).toHaveProperty(PUBLISH_SENT_KEY);
  });

  it("écran en plein téléchargement, élément retiré à la main : la liste est renvoyée avant de dire « Publié »", async () => {
    const list = [await make("image"), await make("image")];
    await published([await make("image")]);
    await setList(list);
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
    const id = await publish();
    await drain();
    expect((await job(id)).payload).toHaveProperty(PUBLISH_WAIT_KEY);
    await removeByHand();
    await offAndOn();
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1, hold: false });
    await recheck();
    expect(await state()).toMatchObject({ status: "succeeded" });
    expect(await shown()).toEqual(list.map((m) => m.xiboMediaId));
  });
});
