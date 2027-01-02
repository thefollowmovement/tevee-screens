// QA T58a, tour 2 : essais pour casser la marque « liste déjà dans Xibo » d'une
// publication passée par la file vidéo (client désactivé, réactivé, demandes au
// mauvais moment, envoi interrompu). Vrai worker à deux files, Xibo simulé,
// faux ffmpeg. Aucune date fixe.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, discardScreenChanges, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { queueCondition, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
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
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t58a-qa2-"));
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


/** Les deux files où la tâche pourrait être prise : toujours exactement une. */
async function queuesOf(id: string) {
  const found: JobQueue[] = [];
  for (const queue of ["general", "video"] as const) {
    const rows = await b.handle.db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.id, id), queueCondition(queue)));
    if (rows.length > 0) found.push(queue);
  }
  return found;
}
const later = () => b.shift((offset += b.deps.config.waitingRecheckMs + 1_000));
const ffmpegFails = () => writeFile(path.join(dir, "echec"), "");
async function replaceBy(itemId: string, mediaId: string) {
  await removeScreenItem(b.ctx.a, itemId, data);
  return addScreenItem(b.ctx.a, b.ids.screen1, { mediaId }, data);
}
async function makeImage() {
  const { id, xiboMediaId } = await makeVideo();
  await b.handle.db.update(media).set({ type: "image", mimeType: "image/png", durationMs: null }).where(eq(media.id, id));
  Object.assign(b.mock.state.media.get(xiboMediaId)!, { mediaType: "image", contentType: "image/png" });
  return { id, xiboMediaId };
}
/** Exécute `action` une seule fois, juste avant le prochain collectNow envoyé à Xibo. */
function beforeCollectNow(action: () => Promise<unknown>) {
  const collectNow = b.deps.xibo.collectNow.bind(b.deps.xibo);
  let done = false;
  const spy = vi.spyOn(b.deps.xibo, "collectNow").mockImplementation(async (id) => {
    if (!done) {
      done = true;
      await action();
    }
    return collectNow(id);
  });
  return { called: () => done, restore: () => spy.mockRestore() };
}

describe("QA2 T58a : jamais de boucle entre les deux files", () => {
  it.each([false, true])("client désactivé et réactivé plusieurs fois (ffmpeg en échec : %s) : peu de passages, une seule file, puis la vidéo nouvelle est publiée", async (failing) => {
    const { item, jobId } = await offlineScreen();
    await drain();
    if (failing) await ffmpegFails();
    const other = await makeVideo();
    await replaceBy(item.id, other.id);
    for (let i = 0; i < 3; i++) {
      await setActive(false);
      later();
      await drain(12);
      expect(await queuesOf(jobId)).toEqual(["general"]);
      // Réactivé puis désactivé de nouveau pendant la fabrication.
      await setActive(true);
      duringBuild = () => setActive(false);
      later();
      await drain(12);
      duringBuild = async () => undefined;
      expect(await queuesOf(jobId)).toEqual(["general"]);
      expect(await state()).toMatchObject({ status: "waiting", messageRef: { key: "publication.waitingOffline" } });
    }
    await setActive(true);
    online();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "succeeded" });
    const inXibo = failing ? other.xiboMediaId : loopOf(other.id);
    expect(inXibo).toBeDefined();
    expect(await widgets()).toEqual([inXibo]);
    expect(await state()).toMatchObject({ status: "succeeded" });
  });

  it("client ACTIF, ffmpeg en échec, écran hors ligne longtemps : une seule fabrication par demande, aucun aller-retour de plus", async () => {
    await ffmpegFails();
    const { video, jobId } = await offlineScreen();
    await drain();
    expect(await launches()).toBe(1);
    for (let i = 0; i < 4; i++) {
      later();
      expect(await run("video")).toBe(false);
      await drain(3);
    }
    expect(await launches()).toBe(1);
    await requestPublish(b.ctx.a, b.ids.screen1, data);
    await recheck();
    await recheck();
    expect(await launches()).toBe(2);
    online();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "succeeded" });
    expect(await widgets()).toEqual([video.xiboMediaId]);
    expect(await launches()).toBe(2);
  });
});

describe("QA2 T58a : jamais « Publié » pour une liste demandée mais pas envoyée", () => {
  it.each([true, false])("autre vidéo demandée PILE pendant l'envoi, puis client désactivé (revenu en ligne : %s) : échec dit, l'ancienne vidéo n'est pas donnée pour publiée", async (back) => {
    const { item, jobId, video } = await offlineScreen();
    const other = await makeVideo();
    if (back) {
      await drain();
      online();
      const hook = beforeCollectNow(async () => {
        await replaceBy(item.id, other.id);
        await requestPublish(b.ctx.a, b.ids.screen1, data);
        await setActive(false);
      });
      await recheck();
      hook.restore();
      expect(hook.called()).toBe(true);
    } else {
      // Hors ligne : la demande arrive pendant la lecture de l'état de l'écran, après l'envoi de la liste.
      const listDisplays = b.deps.xibo.listDisplays.bind(b.deps.xibo);
      let asked = false;
      const spy = vi.spyOn(b.deps.xibo, "listDisplays").mockImplementation(async (...args) => {
        if (!asked && (await widgets()).length > 0) {
          asked = true;
          await replaceBy(item.id, other.id);
          await requestPublish(b.ctx.a, b.ids.screen1, data);
          await setActive(false);
        }
        return listDisplays(...args);
      });
      await drain();
      spy.mockRestore();
      expect(asked).toBe(true);
      online();
    }
    await recheck();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed" });
    expect(await widgets()).toEqual([loopOf(video.id)]);
    expect(loopOf(other.id)).toBeUndefined();
    await setActive(true);
    await recheck();
    expect(await state()).toMatchObject({ status: "failed", canRetry: true });
  });

  it("client désactivé, écran qui revient, et « Publier » d'une autre vidéo (équipe Tevee) pendant le réveil de l'écran : échec dit, jamais « Publié »", async () => {
    const { item, jobId, video } = await offlineScreen();
    await drain();
    const second = await makeVideo();
    await replaceBy(item.id, second.id);
    await setActive(false);
    await recheck();
    online();
    const hook = beforeCollectNow(() => requestPublish(b.ctx.admin, b.ids.screen1, data));
    await recheck();
    await recheck();
    hook.restore();
    expect(hook.called()).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "failed" });
    expect(await state()).toMatchObject({ status: "failed" });
    expect(await widgets()).toEqual([loopOf(video.id)]);
  });

  it("« Publier » pendant la fabrication d'une vidéo remplacée sans « Publier », client désactivé au même moment : échec dit, rien d'envoyé", async () => {
    const { item, jobId, video } = await offlineScreen();
    await drain();
    const other = await makeVideo();
    await replaceBy(item.id, other.id);
    duringBuild = async () => {
      await requestPublish(b.ctx.a, b.ids.screen1, data);
      await setActive(false);
    };
    await recheck();
    duringBuild = async () => undefined;
    online();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed" });
    expect(await widgets()).toEqual([loopOf(video.id)]);
    await setActive(true);
    await drain();
    await requestPublish(b.ctx.a, b.ids.screen1, data);
    await recheck();
    expect(await state()).toMatchObject({ status: "succeeded" });
    expect(await widgets()).toEqual([loopOf(other.id)]);
  });

  it.each([true, false])(
    "image envoyée à la place de la vidéo, mais Xibo en panne juste après (collectNow), modification annulée, client désactivé (« Publier » cliqué : %s) : « Publié » seulement si la vidéo est vraiment dans Xibo",
    async (asked) => {
      const { item, jobId, video } = await offlineScreen();
      await drain();
      const before = loopOf(video.id)!;
      expect(await widgets()).toEqual([before]);
      const image = await makeImage();
      await replaceBy(item.id, image.id);
      if (asked) await requestPublish(b.ctx.a, b.ids.screen1, data);
      online();
      const spy = vi.spyOn(b.deps.xibo, "collectNow").mockRejectedValueOnce(new XiboUnavailableError("Xibo en panne"));
      later();
      expect(await run("general")).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
      expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1 });
      expect(await widgets()).toEqual([image.xiboMediaId]);

      await discardScreenChanges(b.ctx.a, b.ids.screen1, data);
      if (asked) await requestPublish(b.ctx.a, b.ids.screen1, data);
      await setActive(false);
      /** La page dit « Publié » alors que la playlist Xibo n'est pas la vidéo demandée. */
      const lie = async (when: string) => {
        const inXibo = await widgets();
        const right = inXibo.length === 1 && [video.xiboMediaId, loopOf(video.id)].includes(inXibo[0]);
        return (await state()).status === "succeeded" && !right ? [`${when} : « Publié », playlist Xibo = [${inXibo.join(", ")}]`] : [];
      };
      await recheck();
      const lies = await lie("client désactivé");
      await setActive(true);
      await recheck();
      expect([...lies, ...(await lie("client réactivé"))]).toEqual([]);
    },
  );
});
