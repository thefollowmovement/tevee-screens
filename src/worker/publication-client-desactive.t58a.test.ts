// T58a : client désactivé pendant qu'une publication passée par la file vidéo
// (T54) attend un écran hors ligne. Sa liste est déjà dans Xibo : la page ne
// doit pas dire « échec d'envoi », et la réconciliation doit comparer de
// nouveau l'écran, comme pour une publication sans version longue. Si la liste
// n'est PAS partie, l'échec d'envoi reste dit. Xibo simulé, aucune date fixe.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE } from "./jobs/publish";
import { PUBLISH_SENT_KEY, PUBLISH_VIDEO_KEY, queueCondition, type JobQueue } from "./jobs/queues";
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
/** Appelé au début de chaque fabrication (file vidéo). */
let duringBuild: () => Promise<unknown>;

beforeEach(async () => {
  offset = 0;
  b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, offlineAfterMinutes: 7 * 24 * 60 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t58a-"));
  const loop = await fakeTools();
  duringBuild = async () => undefined;
  handlers = {
    ...JOB_HANDLERS,
    publish: createPublishHandler({
      tools: async () => {
        await duringBuild();
        return loop;
      },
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

/** Étapes d'une publication dont l'envoi n'a pas été fait. */
const NOT_SENT = [{ state: "failed" }, { state: "todo" }, { state: "todo" }];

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
    expect(await state()).toMatchObject({ status: "failed", messageRef: { key: "publication.interrupted" }, steps: NOT_SENT, canRetry: true });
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
    expect((await job(jobId)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "build", requests: 1 });
    expect((await job(jobId)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
    expect(await run("video")).toBe(true);
    expect((await job(jobId)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
    await setActive(false);
    await drain();
    expect(await widgets()).toEqual([loop]);
    await setActive(true);
    await drain();
    expect(await state()).toMatchObject({ status: "failed", messageRef: { key: "publication.interrupted" }, steps: NOT_SENT });
  });
});

describe("T58a, tour 2 : la liste DEMANDÉE est déjà dans Xibo, mais une version longue reste à fabriquer", () => {
  type Change =
    | "vidéo remplacée sans « Publier »"
    | "« Publier » recliqué, ffmpeg en échec"
    // Tour 3 : la première publication n'est jamais passée par la file vidéo.
    | "vidéo de 30 s remplacée sans « Publier »";
  type When = "avant la reprise" | "juste après le passage dans la file vidéo" | "pendant la fabrication";
  const CHANGES: Change[] = [
    "vidéo remplacée sans « Publier »",
    "« Publier » recliqué, ffmpeg en échec",
    "vidéo de 30 s remplacée sans « Publier »",
  ];
  const WHEN: When[] = ["avant la reprise", "juste après le passage dans la file vidéo", "pendant la fabrication"];

  async function queuesOf(id: string) {
    const found: JobQueue[] = [];
    for (const queue of ["general", "video"] as const) {
      const rows = await b.handle.db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.id, id), queueCondition(queue)));
      if (rows.length > 0) found.push(queue);
    }
    return found;
  }

  /** Liste partie, écran hors ligne, puis changement, puis désactivation au moment `when`. */
  async function stopped(change: Change, when: When) {
    const failing = change.includes("ffmpeg");
    if (failing) await writeFile(path.join(dir, "echec"), "");
    const fixed = change.includes("30 s");
    const { video, item, jobId } = await offlineScreen(fixed ? 30 : null);
    await drain();
    if (fixed) expect((await job(jobId)).payload).not.toHaveProperty(PUBLISH_VIDEO_KEY);
    const published = failing || fixed ? video.xiboMediaId : loopOf(video.id)!;
    expect(await widgets()).toEqual([published]);
    let wanted = video;
    if (failing) await requestPublish(b.ctx.a, b.ids.screen1, data);
    else {
      wanted = await makeVideo();
      await removeScreenItem(b.ctx.a, item.id, data);
      await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: wanted.id }, data);
    }
    if (when === "avant la reprise") await setActive(false);
    else {
      b.shift((offset += b.deps.config.waitingRecheckMs + 1_000));
      expect(await run("general")).toBe(true);
      expect(await queuesOf(jobId)).toEqual(["video"]);
      if (when === "pendant la fabrication") {
        duringBuild = () => setActive(false);
        expect(await run("video")).toBe(true);
        duringBuild = async () => undefined;
      } else await setActive(false);
    }
    return { video, wanted, jobId, published };
  }
  const cases = CHANGES.flatMap((change) => WHEN.map((when) => [change, when] as const));

  it.each(cases)("%s, client désactivé %s : elle attend l'écran, rien n'est fabriqué ni envoyé ; réactivé, la fabrication reprend", async (change, when) => {
    const { wanted, jobId, published } = await stopped(change, when);
    const built = await launches();
    const loop = loopOf(wanted.id);
    for (let i = 0; i < 3; i++) {
      await recheck();
      expect(await state()).toMatchObject({ status: "waiting", messageRef: { key: "publication.waitingOffline" } });
      expect(await queuesOf(jobId)).toEqual(["general"]);
    }
    expect(await launches()).toBe(built);
    expect(loopOf(wanted.id)).toBe(loop);
    expect(await widgets()).toEqual([published]);

    await setActive(true);
    await recheck();
    expect(await launches()).toBe(built + 1);
    expect(await state()).toMatchObject({ status: "waiting", messageRef: { key: "publication.waitingOffline" } });
    const inXibo = change.includes("ffmpeg") ? wanted.xiboMediaId : loopOf(wanted.id);
    expect(inXibo).toBeDefined();
    expect(await widgets()).toEqual([inXibo]);
    online();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "succeeded" });
    expect((await expected())?.publishedItems).toMatchObject([{ xiboMediaId: wanted.xiboMediaId }]);
  });

  it.each(cases)("%s, client désactivé %s, écran revenu pendant ce temps : publiée avec la liste demandée, jamais avec l'autre vidéo", async (change, when) => {
    const { video, jobId, published } = await stopped(change, when);
    const built = await launches();
    online();
    await recheck();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "succeeded" });
    expect(await launches()).toBe(built);
    expect(await widgets()).toEqual([published]);
    expect((await expected())?.publishedItems).toMatchObject([{ xiboMediaId: video.xiboMediaId }]);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, jobId))).toEqual([]);
  });

  it.each(WHEN.slice(0, 2))("autre vidéo remplacée, client désactivé %s, PUIS « Publier » (équipe Tevee) : l'échec est dit", async (when) => {
    const { jobId, published } = await stopped(CHANGES[0]!, when);
    // « Publier » n'est accepté qu'une fois l'arrêt des écrans terminé.
    await recheck();
    await requestPublish(b.ctx.admin, b.ids.screen1, data);
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(await state()).toMatchObject({ status: "failed", messageRef: { key: "publication.interrupted" }, steps: NOT_SENT });
    expect(await widgets()).toEqual([published]);
  });
});

describe("T58a, tour 3 : la marque « liste dans Xibo » dit toujours vrai", () => {
  const collectNowFailsOnce = async () => {
    const spy = vi.spyOn(b.deps.xibo, "collectNow").mockRejectedValueOnce(new XiboUnavailableError("Xibo en panne"));
    b.shift((offset += b.deps.config.waitingRecheckMs + 1_000));
    expect(await run("general")).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  };

  it("nouvel envoi sans rien à changer, puis Xibo en panne : la marque reste, la page attend l'écran", async () => {
    const { jobId } = await offlineScreen();
    await drain();
    expect((await job(jobId)).payload[PUBLISH_SENT_KEY]).toEqual({ requests: null });
    online();
    await collectNowFailsOnce();
    expect(await job(jobId)).toMatchObject({ status: "pending", payload: { [PUBLISH_SENT_KEY]: { requests: null } } });
    offline();
    await setActive(false);
    await recheck();
    await setActive(true);
    await recheck();
    expect(await state()).toMatchObject({ status: "waiting", messageRef: { key: "publication.waitingOffline" } });
  });

  it("liste changée : marque effacée en base AVANT la première écriture dans Xibo, remise seulement après un envoi complet", async () => {
    const { video, item, jobId } = await offlineScreen(30);
    await drain();
    await removeScreenItem(b.ctx.a, item.id, data);
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: video.id, durationSeconds: 45 }, data);
    await requestPublish(b.ctx.a, b.ids.screen1, data);
    online();
    const edit = b.deps.xibo.editWidget.bind(b.deps.xibo);
    let atWrite: Record<string, unknown> | undefined;
    const spy = vi.spyOn(b.deps.xibo, "editWidget").mockImplementation(async (...args) => {
      atWrite ??= (await job(jobId)).payload;
      return edit(...args);
    });
    await collectNowFailsOnce();
    spy.mockRestore();
    expect(atWrite).toMatchObject({ publishRequests: 1 });
    expect(atWrite).not.toHaveProperty(PUBLISH_SENT_KEY);
    expect((await job(jobId)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
    offline();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "waiting", payload: { publishRequests: 1, [PUBLISH_SENT_KEY]: { requests: 1 } } });
  });

  it("tâche en base d'avant cette version (sans marque) : close en échec si le client est désactivé, marquée à la reprise sinon", async () => {
    const { jobId } = await offlineScreen();
    await drain();
    const before = { ...(await job(jobId)).payload };
    delete before[PUBLISH_SENT_KEY];
    expect(before).toMatchObject({ [PUBLISH_VIDEO_KEY]: { step: "done" } });
    const old = () => b.handle.db.update(jobs).set({ payload: before }).where(eq(jobs.id, jobId));
    await old();
    const built = await launches();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "waiting", payload: { ...before, [PUBLISH_SENT_KEY]: { requests: null } } });
    expect(await launches()).toBe(built);
    await old();
    await setActive(false);
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
  });
});
