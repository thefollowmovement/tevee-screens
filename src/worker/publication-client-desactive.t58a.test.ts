// T58a : client désactivé pendant qu'une publication passée par la file vidéo
// (T54) attend un écran hors ligne. Sa liste est déjà dans Xibo : la page ne
// doit pas dire « échec d'envoi », et la réconciliation doit comparer de
// nouveau l'écran, comme pour une publication sans version longue. Si la liste
// n'est PAS partie, l'échec d'envoi reste dit. Xibo simulé, aucune date fixe.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE } from "./jobs/publish";
import { PUBLISH_VIDEO_KEY, queueCondition, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { readExpected } from "./reconcile";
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
  b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, offlineAfterMinutes: 7 * 24 * 60 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t58a-"));
  const loop = await fakeTools();
  handlers = {
    ...JOB_HANDLERS,
    publish: createPublishHandler({
      tools: async () => loop,
      limits: { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 },
    }),
  };
});
afterEach(async () => {
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

/** Faux ffmpeg (note son lancement, échoue si le fichier `echec` existe) et faux ffprobe. */
async function fakeTools(): Promise<MediaTools> {
  const script = async (name: string, body: string) => {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(file, 0o755);
    return file;
  };
  const ffmpeg = await script("ffmpeg", `for out; do :; done\nprintf video > "$out"\necho "$out" >> '${dir}/lancements'\n[ ! -f '${dir}/echec' ]`);
  const ffprobe = await script(
    "ffprobe",
    `echo '{"streams":[{"codec_type":"video","codec_name":"mpeg4","width":64,"height":48}],"format":{"duration":"${SOURCE_S * REPEATS}"}}'`,
  );
  return { ffmpeg, ffprobe, canEncodeH264: true };
}
const launches = async () => (await readFile(path.join(dir, "lancements"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;

const run = (queue: JobQueue) => runNextJob(b.deps, handlers, { queue });
/** Les deux files jusqu'à ce qu'il ne reste rien à faire tout de suite. */
async function drain(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
/** Laisse passer le délai de reprise d'une tâche en attente, puis vide les files. */
async function recheck() {
  b.shift((offset += b.deps.config.waitingRecheckMs + 1_000));
  await drain();
}
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const setActive = (active: boolean) => setClientActive(b.ctx.admin, b.ids.A, active, { data, now: b.deps.now() });
const online = () => b.mock.control({ type: "displayOnline", displayId: 1 });
const offline = () => b.mock.control({ type: "displayOffline", displayId: 1 });
const state = () => getPublicationState(b.ctx.a, b.ids.screen1, data);
const expected = () => readExpected(b.handle.db, b.ids.screen1, b.deps.now());
const widgets = async () => {
  const [screen] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === screen!.xiboPlaylistId).map((w) => w.mediaIds[0]!);
};
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;

async function makeVideo() {
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name: "Ambiance", type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: SOURCE_S * 1000 })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, MAGIC.mp4());
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(row!.id),
    mediaType: "video",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "x",
    fileSize: 12_000,
    duration: SOURCE_S,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "video/mp4",
    bytes: new Uint8Array([1]),
    released: 1,
  });
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { id: row!.id, xiboMediaId };
}

/** Écran 1 du client A, hors ligne, avec une seule vidéo ; `durationSeconds` : pas de version longue. */
async function offlineScreen(durationSeconds: number | null = null) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await drain();
  const video = await makeVideo();
  const item = await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: video.id, durationSeconds }, data);
  offline();
  const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
  return { video, item, jobId: j.id };
}

type Kind = "version longue" | "original (ffmpeg en échec)" | "sans version longue";

describe("T58a : publication déjà dans Xibo, écran hors ligne, client désactivé puis réactivé", () => {
  it.each<Kind>(["version longue", "original (ffmpeg en échec)", "sans version longue"])(
    "%s : « en attente de l'écran », puis publiée et comparée de nouveau par la réconciliation",
    async (kind) => {
      if (kind.startsWith("original")) await writeFile(path.join(dir, "echec"), "");
      const { video, jobId } = await offlineScreen(kind === "sans version longue" ? 30 : null);
      await drain();
      const before = await state();
      expect(before).toMatchObject({ status: "waiting", messageRef: { key: "publication.waitingOffline" } });
      const inXibo = kind === "version longue" ? loopOf(video.id) : video.xiboMediaId;
      expect(await widgets()).toEqual([inXibo]);
      const built = await launches();

      await setActive(false);
      await recheck();
      await recheck();
      expect(await state()).toEqual(before);
      await setActive(true);
      await recheck();
      expect(await state()).toEqual(before);
      expect(await widgets()).toEqual([inXibo]);
      // Reprises sans nouvelle fabrication, et jamais dans la file vidéo.
      expect(await launches()).toBe(built);
      const inVideo = await b.handle.db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.id, jobId), queueCondition("video")));
      expect(inVideo).toEqual([]);

      online();
      await recheck();
      expect(await job(jobId)).toMatchObject({ status: "succeeded" });
      expect((await expected())?.publishedItems).toMatchObject([{ xiboMediaId: video.xiboMediaId }]);
      expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, jobId))).toEqual([]);
    },
  );

  it("panne de Xibo pendant une reprise, puis désactivation : toujours pas d'« échec d'envoi »", async () => {
    const { jobId } = await offlineScreen();
    await drain();
    b.mock.control({ type: "http", path: "/api/playlist", status: 500, times: 1 });
    b.shift((offset += b.deps.config.waitingRecheckMs + 1_000));
    await run("general");
    expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1 });
    await setActive(false);
    await recheck();
    await setActive(true);
    await recheck();
    expect(await state()).toMatchObject({ status: "waiting", messageRef: { key: "publication.waitingOffline" } });
  });
});

describe("T58a : liste PAS partie dans Xibo au moment de la désactivation", () => {
  it.each([0, 1])("client désactivé après %i passage dans la file vidéo : l'échec d'envoi est dit, rien n'est comparé", async (passes) => {
    const { jobId } = await offlineScreen();
    expect(await run("general")).toBe(true);
    if (passes === 1) expect(await run("video")).toBe(true);
    await setActive(false);
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    await setActive(true);
    await drain();
    expect(await state()).toMatchObject({ status: "failed", messageRef: { key: "publication.failed.sent" }, canRetry: true });
    expect(await widgets()).toEqual([]);
    expect((await expected())?.publishedItems).toBeNull();
  });

  it("première liste partie, puis une autre vidéo demandée et pas encore envoyée : l'échec est dit pour cette demande", async () => {
    const { video, item, jobId } = await offlineScreen();
    await drain();
    const loop = loopOf(video.id);
    const other = await makeVideo();
    await removeScreenItem(b.ctx.a, item.id, data);
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: other.id }, data);
    expect((await requestPublish(b.ctx.a, b.ids.screen1, data)).job.id).toBe(jobId);
    b.shift((offset += b.deps.config.waitingRecheckMs + 1_000));
    expect(await run("general")).toBe(true);
    expect((await job(jobId)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "build" });
    expect(await run("video")).toBe(true);
    expect((await job(jobId)).payload[PUBLISH_VIDEO_KEY]).not.toHaveProperty("sent");
    await setActive(false);
    await drain();
    expect(await widgets()).toEqual([loop]);
    await setActive(true);
    await drain();
    expect(await state()).toMatchObject({ status: "failed", messageRef: { key: "publication.failed.sent" } });
  });
});
