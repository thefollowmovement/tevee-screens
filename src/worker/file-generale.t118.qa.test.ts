// QA T118 : cas limites de la règle « une nouvelle demande rend la publication
// à la file générale ». Xibo simulé, deux clients, faux ffmpeg qui bloque
// jusqu'à ce que le test le libère. Aucune date fixe.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, PUBLISH_REQUESTS_KEY, type AccessContext, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE, PUBLISH_WAIT_KEY } from "./jobs/publish";
import { PUBLISH_SENT_KEY, PUBLISH_VIDEO_KEY, queueCondition, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const SOURCE_S = 2;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;
let background: Promise<unknown>[];

beforeEach(async () => {
  b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, publishInlineWaitMs: 300, publishDownloadTimeoutMs: 10 * MIN });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t118qa-"));
  const loop = await fakeTools();
  handlers = {
    ...JOB_HANDLERS,
    publish: createPublishHandler({
      tools: async () => loop,
      limits: { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 },
    }),
  };
  await release();
  background = [];
});
afterEach(async () => {
  await release().catch(() => undefined);
  await Promise.allSettled(background);
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

async function fakeTools(): Promise<MediaTools> {
  const script = async (name: string, body: string) => {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(file, 0o755);
    return file;
  };
  const ffmpeg = await script(
    "ffmpeg",
    `for out; do :; done
printf video > "$out"
echo "$out" >> '${dir}/lancements'
while [ ! -f '${dir}/go' ] && [ -d '${dir}' ]; do sleep 0.02; done
true`,
  );
  const ffprobe = await script(
    "ffprobe",
    `echo '{"streams":[{"codec_type":"video","codec_name":"mpeg4","width":64,"height":48}],"format":{"duration":"${SOURCE_S * REPEATS}"}}'`,
  );
  return { ffmpeg, ffprobe, canEncodeH264: true };
}

const hold = () => rm(path.join(dir, "go"), { force: true });
const release = () => writeFile(path.join(dir, "go"), "");
const launches = async () => (await readFile(path.join(dir, "lancements"), "utf8").catch(() => "")).split("\n").filter(Boolean);
const until = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 10 });

const run = (queue?: JobQueue) => runNextJob(b.deps, handlers, queue ? { queue } : {});
const runInBackground = () => {
  const pass = run("video");
  background.push(pass);
  return pass;
};
async function runDue(queue?: JobQueue, maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await run(queue))) return;
  throw new Error("La file de tâches ne se vide pas.");
}
const succeedsIn = (queue: JobQueue, id: string) =>
  until(async () => {
    await run(queue);
    expect((await job(id)).status).toBe("succeeded");
  });

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
/** Étapes vues par le commerçant sur la page de l'écran. */
const stepsOf = async (ctx: AccessContext, screenId: string) =>
  (await getPublicationState(ctx, screenId, data)).steps.map((s) => s.state);
const playlistOf = async (screenId: string) =>
  (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!.xiboPlaylistId;
const widgets = async (screenId: string) => {
  const playlistId = await playlistOf(screenId);
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).map((w) => w.mediaIds[0]);
};
const allWidgetMedia = () => [...b.mock.state.widgets.values()].flatMap((w) => w.mediaIds);
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;
const setActive = (active: boolean, clientId: string) => setClientActive(b.ctx.admin, clientId, active, { data, now: b.deps.now() });

async function queuesOf(id: string) {
  const found: JobQueue[] = [];
  for (const queue of ["general", "video"] as const) {
    const rows = await b.handle.db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.id, id), queueCondition(queue)));
    if (rows.length > 0) found.push(queue);
  }
  return found;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runDue();
  expect((await job(j.id)).status).toBe("succeeded");
}

async function makeMedia(type: "video" | "image", clientId: string) {
  const [row] = await b.handle.db
    .insert(media)
    .values({
      clientId,
      name: `${type} de test`,
      type,
      sizeBytes: 12_000,
      mimeType: type === "video" ? "video/mp4" : "image/png",
      durationMs: type === "video" ? SOURCE_S * 1000 : null,
    })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, type === "video" ? MAGIC.mp4() : MAGIC.png());
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(row!.id),
    mediaType: type,
    storedAs: `${xiboMediaId}.bin`,
    fileName: "x",
    fileSize: 12_000,
    duration: SOURCE_S,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: row!.mimeType,
    bytes: new Uint8Array([1]),
    released: 1,
  });
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { id: row!.id, xiboMediaId };
}

/** Écran avec une seule vidéo, publication demandée puis marquée pour la file vidéo (compteur absent). */
async function markedForVideo(ctx: AccessContext, screenId: string, clientId: string) {
  const video = await makeMedia("video", clientId);
  const item = await addScreenItem(ctx, screenId, { mediaId: video.id }, data);
  const { job: j } = await requestPublish(ctx, screenId, data);
  expect(await run("general")).toBe(true);
  expect(await job(j.id)).toMatchObject({ status: "waiting", payload: { [PUBLISH_VIDEO_KEY]: { step: "build", requests: null } } });
  expect(await queuesOf(j.id)).toEqual(["video"]);
  return { video, item, jobId: j.id };
}

/** Remplace le seul élément de l'écran 1 (client A) par `mediaId`, puis « Publier ». Renvoie le nouvel élément. */
async function replaceAndPublish(itemId: string, mediaId: string, expectedJobId: string | null) {
  await removeScreenItem(b.ctx.a, itemId, data);
  const item = await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId }, data);
  const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
  if (expectedJobId !== null) expect(j.id).toBe(expectedJobId);
  return { item, jobId: j.id };
}

/** Collecte les files de la tâche à chaque collectNow du passage (la tâche en cours ne change jamais de file). */
function watchQueuesAtCollect(jobId: string, during?: () => Promise<void>) {
  const seen: JobQueue[][] = [];
  const collectNow = b.deps.xibo.collectNow.bind(b.deps.xibo);
  const spy = vi.spyOn(b.deps.xibo, "collectNow").mockImplementation(async (id) => {
    seen.push(await queuesOf(jobId));
    if (during) await during();
    return collectNow(id);
  });
  return { seen, restore: () => spy.mockRestore() };
}

describe("QA T118 : demandes successives", () => {
  it("trois demandes rapides avant tout passage (vidéo → image → autre vidéo) : un seul détour, une seule fabrication, pour la dernière vidéo", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    const image = await makeMedia("image", b.ids.A);
    const other = await makeMedia("video", b.ids.A);
    const first = await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    expect(await queuesOf(pubA.jobId)).toEqual(["general"]);
    await replaceAndPublish(first.item.id, other.id, pubA.jobId);
    expect((await job(pubA.jobId)).payload[PUBLISH_REQUESTS_KEY]).toBe(2);
    expect(await queuesOf(pubA.jobId)).toEqual(["general"]);
    // Un seul passage de la file générale : nouvelle marque avec le dernier compteur.
    expect(await run("general")).toBe(true);
    expect(await job(pubA.jobId)).toMatchObject({ status: "waiting", payload: { [PUBLISH_VIDEO_KEY]: { step: "build", requests: 2 } } });
    expect(await run("general")).toBe(false);
    expect(await widgets(b.ids.screen1)).toEqual([]);
    expect(await run("video")).toBe(true);
    expect(await launches()).toHaveLength(1);
    expect(loopOf(other.id)).toBeDefined();
    expect(loopOf(pubA.video.id)).toBeUndefined();
    await succeedsIn("general", pubA.jobId);
    expect(await widgets(b.ids.screen1)).toEqual([loopOf(other.id)]);
    expect(await run("video")).toBe(false);
    expect(await launches()).toHaveLength(1);
  });

  it("vidéo → image (publiée) → la même vidéo de nouveau : nouvelle tâche, un seul passage par la file vidéo, version longue publiée", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    const image = await makeMedia("image", b.ids.A);
    const withImage = await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    await succeedsIn("general", pubA.jobId);
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(await launches()).toEqual([]);
    // De nouveau la vidéo seule : une nouvelle tâche (l'ancienne est close).
    const again = await replaceAndPublish(withImage.item.id, pubA.video.id, null);
    expect(again.jobId).not.toBe(pubA.jobId);
    expect(await run("general")).toBe(true);
    expect(await job(again.jobId)).toMatchObject({ status: "waiting", payload: { [PUBLISH_VIDEO_KEY]: { step: "build", requests: null } } });
    expect(await queuesOf(again.jobId)).toEqual(["video"]);
    expect(await run("video")).toBe(true);
    await succeedsIn("general", again.jobId);
    expect(await widgets(b.ids.screen1)).toEqual([loopOf(pubA.video.id)]);
    expect(await launches()).toHaveLength(1);
    expect(await run("video")).toBe(false);
  });

  it("demande arrivée PENDANT le passage général d'une marque périmée (vidéo seule de nouveau) : retour dans la file vidéo avec ce compteur, puis la vidéo publiée", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    const image = await makeMedia("image", b.ids.A);
    const other = await makeMedia("video", b.ids.A);
    const withImage = await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    let injected = false;
    const watch = watchQueuesAtCollect(pubA.jobId, async () => {
      if (injected) return;
      injected = true;
      await replaceAndPublish(withImage.item.id, other.id, pubA.jobId);
    });
    expect(await run("general")).toBe(true);
    watch.restore();
    // Pendant le passage (marque périmée effacée) : toujours dans la seule file générale.
    expect(watch.seen).toEqual([["general"]]);
    expect(await job(pubA.jobId)).toMatchObject({ status: "waiting", payload: { [PUBLISH_VIDEO_KEY]: { step: "build", requests: 2 } } });
    expect(await queuesOf(pubA.jobId)).toEqual(["video"]);
    expect(await run("general")).toBe(false);
    expect(await run("video")).toBe(true);
    await succeedsIn("general", pubA.jobId);
    expect(await widgets(b.ids.screen1)).toEqual([loopOf(other.id)]);
    expect(await launches()).toHaveLength(1);
    expect(await run("video")).toBe(false);
  });

  it("demande arrivée entre la fin de la fabrication et le passage général (images) : publiée sans nouvelle fabrication", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    expect(await run("video")).toBe(true);
    expect((await job(pubA.jobId)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "done", mediaId: pubA.video.id, requests: null });
    const image = await makeMedia("image", b.ids.A);
    await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    expect(await queuesOf(pubA.jobId)).toEqual(["general"]);
    await succeedsIn("general", pubA.jobId);
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(await launches()).toHaveLength(1);
    expect(await run("video")).toBe(false);
  });
});

describe("QA T118 : marque périmée et règles voisines", () => {
  it.each([
    ["sans marque « envoyée »", false],
    ["avec une marque « envoyée » d'un ancien compteur (T58a)", true],
  ])("marque périmée + client désactivé (T117), %s : arrêtée dans la file générale, rien écrit dans Xibo, rien fabriqué", async (_name, sentBefore) => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    if (sentBefore) {
      // Marque d'un envoi qui répondait aux demandes d'avant (compteur absent) : la liste demandée ensuite n'est pas dans Xibo.
      const mark = JSON.stringify({ requests: null });
      await b.handle.db
        .update(jobs)
        .set({ payload: sql`${jobs.payload} || jsonb_build_object(${PUBLISH_SENT_KEY}::text, ${mark}::jsonb)` })
        .where(eq(jobs.id, pubA.jobId));
    }
    const image = await makeMedia("image", b.ids.A);
    await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    await setActive(false, b.ids.A);
    expect(await queuesOf(pubA.jobId)).toEqual(["general"]);
    const collect = vi.spyOn(b.deps.xibo, "collectNow");
    expect(await run("general")).toBe(true);
    expect((await job(pubA.jobId)).status).toBe("failed");
    expect(collect).not.toHaveBeenCalled();
    collect.mockRestore();
    expect((await job(pubA.jobId)).error).toBe(PUBLISH_CLIENT_INACTIVE);
    // La liste demandée n'est jamais partie : « Envoyée » en échec pour le commerçant.
    expect(await stepsOf(b.ctx.a, b.ids.screen1)).toEqual(["failed", "todo", "todo"]);
    expect(await widgets(b.ids.screen1)).toEqual([]);
    expect(await launches()).toEqual([]);
    expect(await run("video")).toBe(false);
  });

  it("marque périmée + écran retiré à A puis attribué à B : la publication de A n'écrit rien sur l'écran de B", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    const image = await makeMedia("image", b.ids.A);
    await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    await unassignScreen(b.ctx.admin, b.ids.screen1, { data, storageDir: b.deps.config.storageDir });
    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir 2", { data, storageDir: b.deps.config.storageDir });
    await runDue("general");
    expect((await job(pubA.jobId)).status).toBe("failed");
    // Aucun média de A dans aucune playlist Xibo, rien fabriqué.
    expect(allWidgetMedia()).not.toContain(image.xiboMediaId);
    expect(allWidgetMedia()).not.toContain(pubA.video.xiboMediaId);
    expect(await launches()).toEqual([]);
    expect(await run("video")).toBe(false);
  });

  it("bail expiré pendant le passage général (marque déjà effacée) : la file vidéo ne reprend pas la tâche", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    const image = await makeMedia("image", b.ids.A);
    await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    const takenByVideo: boolean[] = [];
    const watch = watchQueuesAtCollect(pubA.jobId, async () => {
      b.shift(b.deps.config.jobLeaseMs + MIN);
      takenByVideo.push(await run("video"));
      b.shift(0);
    });
    expect(await run("general")).toBe(true);
    watch.restore();
    expect(watch.seen).toEqual([["general"]]);
    expect(takenByVideo).toEqual([false]);
    await succeedsIn("general", pubA.jobId);
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(await launches()).toEqual([]);
  });

  it("worker arrêté juste après la prise d'une marque périmée (avant son effacement) : reprise sans boucle, images publiées, rien fabriqué", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    const image = await makeMedia("image", b.ids.A);
    await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    // Prise par la file générale (« en cours »), puis le processus s'arrête : bail expiré, marque intacte.
    await b.handle.db
      .update(jobs)
      .set({ status: "running", runAfter: new Date(b.deps.now().getTime() - 1_000) })
      .where(eq(jobs.id, pubA.jobId));
    expect((await queuesOf(pubA.jobId)).length).toBe(1);
    await until(async () => {
      await run("general");
      await run("video");
      expect((await job(pubA.jobId)).status).toBe("succeeded");
    });
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(await launches()).toEqual([]);
    expect((await job(pubA.jobId)).payload[PUBLISH_VIDEO_KEY]).not.toMatchObject({ step: "build" });
  });

  it("compteur non numérique (abîmé) : marque égale → file vidéo ; une demande le remet à 1 → file générale, puis un seul passage", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", b.ids.A);
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: video.id }, data);
    const [row] = await b.handle.db
      .insert(jobs)
      .values({
        type: "publish",
        clientId: b.ids.A,
        createdByRole: "client",
        status: "waiting",
        payload: { screenId: b.ids.screen1, [PUBLISH_VIDEO_KEY]: { step: "build", requests: "abc" }, [PUBLISH_REQUESTS_KEY]: "abc" },
      })
      .returning();
    const jobId = row!.id;
    expect(await queuesOf(jobId)).toEqual(["video"]);
    expect((await requestPublish(b.ctx.a, b.ids.screen1, data)).job.id).toBe(jobId);
    expect((await job(jobId)).payload[PUBLISH_REQUESTS_KEY]).toBe(1);
    expect(await queuesOf(jobId)).toEqual(["general"]);
    expect(await run("general")).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "waiting", payload: { [PUBLISH_VIDEO_KEY]: { step: "build", requests: 1 } } });
    expect(await queuesOf(jobId)).toEqual(["video"]);
    expect(await run("general")).toBe(false);
    expect(await run("video")).toBe(true);
    await succeedsIn("general", jobId);
    expect(await widgets(b.ids.screen1)).toEqual([loopOf(video.id)]);
    expect(await launches()).toHaveLength(1);
  });

  it("panne Xibo (500) pendant le passage général d'une marque périmée : nouvel essai dans la file générale, jamais dans la file vidéo", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    const image = await makeMedia("image", b.ids.A);
    await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    const playlistId = await playlistOf(b.ids.screen1);
    b.mock.control({ type: "http", method: "POST", path: `/api/playlist/library/assign/${playlistId}`, status: 500, times: 1 });
    expect(await run("general")).toBe(true);
    const after = await job(pubA.jobId);
    expect(after.status).not.toBe("succeeded");
    expect(after.payload).not.toHaveProperty(PUBLISH_VIDEO_KEY);
    expect(await queuesOf(pubA.jobId)).toEqual(["general"]);
    expect(await run("video")).toBe(false);
    await succeedsIn("general", pubA.jobId);
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(await launches()).toEqual([]);
  });

  it("jeton Xibo expiré pendant le passage général d'une marque périmée : publiée quand même, sans détour par la file vidéo", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    const image = await makeMedia("image", b.ids.A);
    await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    b.mock.control({ type: "expireTokens" });
    await succeedsIn("general", pubA.jobId);
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(await launches()).toEqual([]);
    expect(await run("video")).toBe(false);
  });

  it("fabrication en panne (envoi de la version longue refusé) avec une demande arrivée pendant : la file générale publie les images", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    await hold();
    const busy = runInBackground();
    await until(async () => expect(await launches()).toHaveLength(1));
    const image = await makeMedia("image", b.ids.A);
    await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    expect(await queuesOf(pubA.jobId)).toEqual(["video"]);
    b.mock.control({ type: "http", method: "POST", path: "/api/library", status: 500, times: 1 });
    await release();
    expect(await busy).toBe(true);
    // Quel que soit le sort du passage vidéo, la tâche est dans une seule file.
    expect((await queuesOf(pubA.jobId)).length).toBe(1);
    await until(async () => {
      await run("general");
      expect((await job(pubA.jobId)).status).toBe("succeeded");
    });
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(await launches()).toHaveLength(1);
    expect(await run("video")).toBe(false);
  });

  it("attente « Téléchargée par l'écran » (T50) puis vidéo seule demandée, puis images : marque et attente jamais ensemble, images publiées", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const image = await makeMedia("image", b.ids.A);
    const item = await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
    expect(await run("general")).toBe(true);
    expect(await job(j.id)).toMatchObject({ status: "waiting", payload: { [PUBLISH_WAIT_KEY]: { requests: null } } });
    // Vidéo seule demandée pendant l'attente de l'écran.
    const video = await makeMedia("video", b.ids.A);
    const withVideo = await replaceAndPublish(item.id, video.id, j.id);
    b.shift(MIN);
    await until(async () => {
      await run("general");
      expect((await job(j.id)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "build", requests: 1 });
    });
    expect((await job(j.id)).payload).not.toHaveProperty(PUBLISH_WAIT_KEY);
    expect(await queuesOf(j.id)).toEqual(["video"]);
    // Puis de nouveau une image, avant la fabrication.
    const image2 = await makeMedia("image", b.ids.A);
    await replaceAndPublish(withVideo.item.id, image2.id, j.id);
    expect(await queuesOf(j.id)).toEqual(["general"]);
    expect(await run("general")).toBe(true);
    expect((await job(j.id)).payload).not.toHaveProperty(PUBLISH_VIDEO_KEY);
    expect(await widgets(b.ids.screen1)).toEqual([image2.xiboMediaId]);
    expect(await queuesOf(j.id)).toEqual(["general"]);
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1 });
    await succeedsIn("general", j.id);
    expect(await launches()).toEqual([]);
    expect(await run("video")).toBe(false);
  });
});

describe("QA T118 : ordre de prise et isolation", () => {
  it("A rendue à la file générale passe selon l'heure de sa mise en attente : B, demandée avant, passe d'abord ; une publication demandée après passe ensuite", async () => {
    b.mock.control({ type: "displayOnline", displayId: 2 });
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    await prepare(b.ids.screen3, b.ids.A, "Caisse");
    let t = 0;
    const tick = () => b.shift((t += 1_000));
    // Écran 2 (B) : publication d'une image demandée AVANT la mise en attente de A.
    const imageB = await makeMedia("image", b.ids.B);
    await addScreenItem(b.ctx.b, b.ids.screen2, { mediaId: imageB.id }, data);
    tick();
    const { job: before } = await requestPublish(b.ctx.b, b.ids.screen2, data);
    tick();
    // A : vidéo seule, marquée par un passage direct (sans prendre B).
    const video = await makeMedia("video", b.ids.A);
    const itemA = await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: video.id }, data);
    const { job: jA } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    // B, plus ancienne, passe la première dans la file générale.
    tick();
    expect(await run("general")).toBe(true);
    expect((await job(before.id)).status).not.toBe("pending");
    expect((await job(jA.id)).status).toBe("pending");
    tick();
    expect(await run("general")).toBe(true);
    expect((await job(jA.id)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "build", requests: null });
    tick();
    const imageA = await makeMedia("image", b.ids.A);
    await replaceAndPublish(itemA.id, imageA.id, jA.id);
    tick();
    // Une autre publication de A (écran 3), demandée après : A (mise en attente plus tôt) passe d'abord.
    const imageA3 = await makeMedia("image", b.ids.A);
    await addScreenItem(b.ctx.a, b.ids.screen3, { mediaId: imageA3.id }, data);
    const { job: later } = await requestPublish(b.ctx.a, b.ids.screen3, data);
    tick();
    expect(await run("general")).toBe(true);
    // C'est A qui a été prise : sa liste est publiée, la publication plus récente attend encore.
    expect(await widgets(b.ids.screen1)).toEqual([imageA.xiboMediaId]);
    expect((await job(jA.id)).payload).not.toHaveProperty(PUBLISH_VIDEO_KEY);
    expect((await job(later.id)).status).toBe("pending");
    expect(await launches()).toEqual([]);
  });

  it("une demande de B sur son propre écran ne déplace jamais la publication marquée de A (et inversement)", async () => {
    b.mock.control({ type: "displayOnline", displayId: 2 });
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    const pubB = await markedForVideo(b.ctx.b, b.ids.screen2, b.ids.B);
    const beforeA = (await job(pubA.jobId)).payload;
    // B republie son écran : seule la tâche de B change de file.
    expect((await requestPublish(b.ctx.b, b.ids.screen2, data)).job.id).toBe(pubB.jobId);
    expect(await queuesOf(pubB.jobId)).toEqual(["general"]);
    expect(await queuesOf(pubA.jobId)).toEqual(["video"]);
    expect((await job(pubA.jobId)).payload).toEqual(beforeA);
    // A tente de republier l'écran de B : refusé, rien ne bouge.
    const beforeB = (await job(pubB.jobId)).payload;
    await expect(requestPublish(b.ctx.a, b.ids.screen2, data)).rejects.toThrow();
    expect((await job(pubB.jobId)).payload).toEqual(beforeB);
    expect(await queuesOf(pubA.jobId)).toEqual(["video"]);
    // B : un seul détour (vidéo seule toujours), marque à jour ; A intacte.
    expect(await run("general")).toBe(true);
    expect((await job(pubB.jobId)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "build", requests: 1 });
    expect((await job(pubA.jobId)).payload).toEqual(beforeA);
    await runDue("video");
    await succeedsIn("general", pubA.jobId);
    await succeedsIn("general", pubB.jobId);
    expect(await widgets(b.ids.screen1)).toEqual([loopOf(pubA.video.id)]);
    expect(await widgets(b.ids.screen2)).toEqual([loopOf(pubB.video.id)]);
    expect(await launches()).toHaveLength(2);
  });
});
