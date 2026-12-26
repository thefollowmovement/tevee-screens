// T118 : une publication qui attend dans la file vidéo la fabrication d'une
// version longue est rendue à la file générale dès qu'une nouvelle demande
// arrive (le commerçant a changé sa liste et republié). Xibo simulé, deux
// clients, faux ffmpeg qui bloque jusqu'à ce que le test le libère. Aucune
// date fixe.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, PUBLISH_REQUESTS_KEY, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { PUBLISH_VIDEO_KEY, queueCondition, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const SOURCE_S = 2;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;
/** Passages lancés en arrière-plan (fabrication bloquée), attendus avant la fin du test. */
let background: Promise<unknown>[];

beforeEach(async () => {
  b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, publishDownloadTimeoutMs: MIN });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t118-"));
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

/** Faux ffmpeg : écrit sa sortie, note son lancement, puis attend le fichier `go`. Faux ffprobe : version longue. */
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
/** Fabrications lancées (fichier de sortie de chacune), dans l'ordre. */
const launches = async () => (await readFile(path.join(dir, "lancements"), "utf8").catch(() => "")).split("\n").filter(Boolean);
const until = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 10 });

const run = (queue?: JobQueue) => runNextJob(b.deps, handlers, queue ? { queue } : {});
/** Passage de la file vidéo laissé tourner pendant que le test continue. */
const runInBackground = () => {
  const pass = run("video");
  background.push(pass);
  return pass;
};
/** Une seule file jusqu'à ce qu'elle n'ait plus rien à faire tout de suite. */
async function runDue(queue?: JobQueue, maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await run(queue))) return;
  throw new Error("La file de tâches ne se vide pas.");
}
/** Fait tourner la file `queue` jusqu'à ce que la tâche réussisse (attente de l'écran comprise). */
const succeedsIn = (queue: JobQueue, id: string) =>
  until(async () => {
    await run(queue);
    expect((await job(id)).status).toBe("succeeded");
  });

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const playlistOf = async (screenId: string) =>
  (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!.xiboPlaylistId;
const widgets = async (screenId: string) => {
  const playlistId = await playlistOf(screenId);
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).map((w) => w.mediaIds[0]);
};
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;

/** Les files où la tâche pourrait être prise : toujours exactement une. */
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

/** Média du client, déjà envoyé dans Xibo. */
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

/** Écran du client avec une seule vidéo, publication demandée puis marquée pour la file vidéo. */
async function markedForVideo(ctx: Bench["ctx"]["a"], screenId: string, clientId: string) {
  const video = await makeMedia("video", clientId);
  const item = await addScreenItem(ctx, screenId, { mediaId: video.id }, data);
  const { job: j } = await requestPublish(ctx, screenId, data);
  expect(await run("general")).toBe(true);
  expect(await job(j.id)).toMatchObject({ status: "waiting", payload: { [PUBLISH_VIDEO_KEY]: { step: "build", requests: null } } });
  expect(await queuesOf(j.id)).toEqual(["video"]);
  return { video, item, jobId: j.id };
}

/** Remplace le seul élément de l'écran 1 (client A) par `mediaId`, puis « Publier ». */
async function replaceAndPublish(itemId: string, mediaId: string, expectedJobId: string) {
  await removeScreenItem(b.ctx.a, itemId, data);
  const item = await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId }, data);
  expect((await requestPublish(b.ctx.a, b.ids.screen1, data)).job.id).toBe(expectedJobId);
  return item;
}

/**
 * Écrans 1 (client A) et 2 (client B) prêts. La publication de B est en
 * fabrication dans la file vidéo (bloquée), celle de A attend derrière.
 */
async function videoQueueBusyWithB() {
  b.mock.control({ type: "displayOnline", displayId: 2 });
  await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  await prepare(b.ids.screen2, b.ids.B, "Comptoir");
  const pubB = await markedForVideo(b.ctx.b, b.ids.screen2, b.ids.B);
  const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
  await hold();
  const busy = runInBackground();
  await until(async () => expect(await launches()).toHaveLength(1));
  expect((await job(pubB.jobId)).status).toBe("running");
  expect((await job(pubA.jobId)).status).toBe("waiting");
  return { pubA, pubB, busy };
}

/** La publication de B, intacte, finit ensuite avec sa version longue. */
async function bFinishesUntouched(pubB: { jobId: string; video: { id: string } }, busy: Promise<boolean>) {
  expect((await job(pubB.jobId)).payload).not.toHaveProperty(PUBLISH_REQUESTS_KEY);
  await release();
  expect(await busy).toBe(true);
  expect((await job(pubB.jobId)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "done", mediaId: pubB.video.id, requests: null });
  await succeedsIn("general", pubB.jobId);
  expect(await widgets(b.ids.screen2)).toEqual([loopOf(pubB.video.id)]);
}

describe("T118 : une nouvelle demande rend la publication à la file générale", () => {
  it("A remplace sa vidéo par une image et republie : publiée par la file générale avant la fin de la vidéo de B", async () => {
    const { pubA, pubB, busy } = await videoQueueBusyWithB();
    const image = await makeMedia("image", b.ids.A);
    await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    // Aussitôt dans la file générale, sans attendre la file vidéo.
    expect(await queuesOf(pubA.jobId)).toEqual(["general"]);
    // Pendant le passage de la file générale, la tâche en cours ne change pas de file.
    const seen: JobQueue[][] = [];
    const collectNow = b.deps.xibo.collectNow.bind(b.deps.xibo);
    const spy = vi.spyOn(b.deps.xibo, "collectNow").mockImplementation(async (id) => {
      seen.push(await queuesOf(pubA.jobId));
      return collectNow(id);
    });
    await succeedsIn("general", pubA.jobId);
    spy.mockRestore();
    expect(seen).toEqual([["general"]]);
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect((await job(pubA.jobId)).payload).not.toHaveProperty(PUBLISH_VIDEO_KEY);
    // B tourne toujours dans la file vidéo ; rien n'a été fabriqué pour A.
    expect((await job(pubB.jobId)).status).toBe("running");
    expect(await launches()).toHaveLength(1);
    expect(loopOf(pubA.video.id)).toBeUndefined();
    await bFinishesUntouched(pubB, busy);
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(await launches()).toHaveLength(1);
  });

  it("A republie avec une autre vidéo seule : de retour dans la file vidéo avec le nouveau compteur, un seul passage, puis publiée", async () => {
    const { pubA, pubB, busy } = await videoQueueBusyWithB();
    const other = await makeMedia("video", b.ids.A);
    await replaceAndPublish(pubA.item.id, other.id, pubA.jobId);
    expect(await queuesOf(pubA.jobId)).toEqual(["general"]);
    expect(await run("general")).toBe(true);
    expect(await job(pubA.jobId)).toMatchObject({ status: "waiting", payload: { [PUBLISH_VIDEO_KEY]: { step: "build", requests: 1 } } });
    expect(await queuesOf(pubA.jobId)).toEqual(["video"]);
    // Pas d'aller-retour : la file générale ne la reprend plus.
    expect(await run("general")).toBe(false);
    expect(await widgets(b.ids.screen1)).toEqual([]);
    await bFinishesUntouched(pubB, busy);
    // Une seule fabrication pour A, celle de la nouvelle vidéo.
    expect(await run("video")).toBe(true);
    expect(await launches()).toHaveLength(2);
    expect(loopOf(other.id)).toBeDefined();
    expect((await job(pubA.jobId)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "done", mediaId: other.id, requests: 1 });
    await succeedsIn("general", pubA.jobId);
    expect(await run("video")).toBe(false);
    expect(await widgets(b.ids.screen1)).toEqual([loopOf(other.id)]);
    expect(await launches()).toHaveLength(2);
    expect(loopOf(pubA.video.id)).toBeUndefined();
  });

  it("demande arrivée pendant la fabrication de A : la fabrication finit, puis la liste la plus récente est publiée", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const pubA = await markedForVideo(b.ctx.a, b.ids.screen1, b.ids.A);
    await hold();
    const busy = runInBackground();
    await until(async () => expect(await launches()).toHaveLength(1));
    const image = await makeMedia("image", b.ids.A);
    await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    // En cours dans la file vidéo : elle y reste, la file générale ne la prend pas.
    expect(await queuesOf(pubA.jobId)).toEqual(["video"]);
    expect(await run("general")).toBe(false);
    expect((await job(pubA.jobId)).status).toBe("running");
    await release();
    expect(await busy).toBe(true);
    // Compteur lu à la fin de la fabrication : le passage vaut pour la nouvelle demande.
    expect((await job(pubA.jobId)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "done", mediaId: pubA.video.id, requests: 1 });
    expect(await queuesOf(pubA.jobId)).toEqual(["general"]);
    await succeedsIn("general", pubA.jobId);
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(await run("video")).toBe(false);
    expect(await launches()).toHaveLength(1);
  });
});

describe("T118 : ancienne marque « à fabriquer » sans compteur (écrite avant la mise à jour)", () => {
  /** Publication de l'écran 1 (une seule vidéo) avec la marque d'avant T118 et `counter` comme compteur. */
  async function oldMark(counter?: number) {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const video = await makeMedia("video", b.ids.A);
    const item = await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: video.id }, data);
    const [row] = await b.handle.db
      .insert(jobs)
      .values({
        type: "publish",
        clientId: b.ids.A,
        createdByRole: "client",
        status: "waiting",
        payload: {
          screenId: b.ids.screen1,
          [PUBLISH_VIDEO_KEY]: { step: "build" },
          ...(counter !== undefined && { [PUBLISH_REQUESTS_KEY]: counter }),
        },
      })
      .returning();
    return { video, item, jobId: row!.id };
  }

  it("aucune demande depuis (compteur absent) : file vidéo, comme avant", async () => {
    const { video, jobId } = await oldMark();
    expect(await queuesOf(jobId)).toEqual(["video"]);
    expect(await run("general")).toBe(false);
    expect(await run("video")).toBe(true);
    expect((await job(jobId)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "done", mediaId: video.id, requests: null });
    await succeedsIn("general", jobId);
    expect(await widgets(b.ids.screen1)).toEqual([loopOf(video.id)]);
    expect(await launches()).toHaveLength(1);
  });

  it("une demande depuis (compteur présent), toujours une vidéo seule : un seul détour par la file générale, nouvelle marque à jour, un seul passage", async () => {
    const { video, jobId } = await oldMark(2);
    expect(await queuesOf(jobId)).toEqual(["general"]);
    expect(await run("general")).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "waiting", payload: { [PUBLISH_VIDEO_KEY]: { step: "build", requests: 2 } } });
    expect(await queuesOf(jobId)).toEqual(["video"]);
    expect(await run("general")).toBe(false);
    expect(await widgets(b.ids.screen1)).toEqual([]);
    expect(await run("video")).toBe(true);
    await succeedsIn("general", jobId);
    expect(await run("video")).toBe(false);
    expect(await widgets(b.ids.screen1)).toEqual([loopOf(video.id)]);
    expect(await launches()).toHaveLength(1);
  });

  it("une demande depuis, la vidéo remplacée par une image : publiée tout de suite par la file générale, rien fabriqué", async () => {
    const { item, jobId } = await oldMark(1);
    const image = await makeMedia("image", b.ids.A);
    await removeScreenItem(b.ctx.a, item.id, data);
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id }, data);
    expect(await queuesOf(jobId)).toEqual(["general"]);
    await succeedsIn("general", jobId);
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
    expect(await run("video")).toBe(false);
    expect(await launches()).toEqual([]);
  });
});

describe("T118 : partition des deux files", () => {
  it("chaque publication est dans exactement une file, avec ou sans compteur, marque récente ou ancienne, en cours ou non", async () => {
    const build = (requests?: unknown) => ({ [PUBLISH_VIDEO_KEY]: requests === undefined ? { step: "build" } : { step: "build", requests } });
    const counter = (value: unknown) => ({ [PUBLISH_REQUESTS_KEY]: value });
    type Status = "pending" | "waiting" | "running";
    const cases: [JobQueue, Status, Record<string, unknown>][] = [
      ["video", "waiting", build(null)],
      ["video", "pending", { ...build(null), ...counter(null) }],
      ["video", "waiting", { ...build(3), ...counter(3) }],
      ["general", "waiting", { ...build(3), ...counter(4) }],
      ["video", "running", { ...build(3), ...counter(4) }],
      ["general", "pending", { ...build(null), ...counter(1) }],
      ["general", "waiting", build(1)],
      ["video", "running", build(1)],
      ["general", "waiting", { ...build("3"), ...counter(3) }],
      ["general", "waiting", build({ n: 1 })],
      // Marque d'avant T118, sans `requests`.
      ["video", "waiting", build()],
      ["video", "pending", { ...build(), ...counter(null) }],
      ["general", "waiting", { ...build(), ...counter(1) }],
      ["video", "running", { ...build(), ...counter(1) }],
      // Autres marques : jamais dans la file vidéo.
      ["general", "waiting", { [PUBLISH_VIDEO_KEY]: { step: "done", mediaId: "m", requests: 1 }, ...counter(1) }],
      ["general", "running", { [PUBLISH_VIDEO_KEY]: { step: "done", mediaId: "m", requests: null } }],
      ["general", "running", { [PUBLISH_VIDEO_KEY]: "build" }],
      ["general", "waiting", { [PUBLISH_VIDEO_KEY]: { requests: 1 }, ...counter(1) }],
      ["general", "waiting", { [PUBLISH_VIDEO_KEY]: null, ...counter(null) }],
      ["general", "pending", {}],
      ["general", "running", counter(2)],
    ];
    const expected: Record<JobQueue, string[]> = { general: [], video: [] };
    const ids: string[] = [];
    for (const [queue, status, payload] of cases) {
      const [row] = await b.handle.db
        .insert(jobs)
        .values({ type: "publish", clientId: b.ids.A, createdByRole: "client", status, payload: { screenId: crypto.randomUUID(), ...payload } })
        .returning();
      expected[queue].push(row!.id);
      ids.push(row!.id);
    }
    for (const queue of ["general", "video"] as const) {
      const rows = await b.handle.db
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(inArray(jobs.id, ids), queueCondition(queue)));
      expect(rows.map((r) => r.id).sort(), queue).toEqual([...expected[queue]].sort());
    }
    // Aucune tâche dans les deux files, ni dans aucune.
    for (const id of ids) expect((await queuesOf(id)).length, id).toBe(1);
  });
});

describe("T118 : isolation", () => {
  it("A ne peut pas republier l'écran de B : la publication de B reste dans la file vidéo, intacte", async () => {
    const { pubA, pubB, busy } = await videoQueueBusyWithB();
    // Libérée puis rebloquée : B finit sa fabrication et attend dans la file générale ;
    // une 2e publication de B, marquée, attend la file vidéo derrière A.
    await release();
    await busy;
    await succeedsIn("general", pubB.jobId);
    await hold();
    const otherB = await makeMedia("video", b.ids.B);
    const bItems = await data.screenItems.list(b.ctx.b, b.ids.screen2);
    await removeScreenItem(b.ctx.b, bItems[0]!.id, data);
    await addScreenItem(b.ctx.b, b.ids.screen2, { mediaId: otherB.id }, data);
    const { job: next } = await requestPublish(b.ctx.b, b.ids.screen2, data);
    expect(await run("general")).toBe(true);
    const before = await job(next.id);
    expect(before.payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "build", requests: null });
    // La demande de A sur l'écran de B est refusée par la garde, sans toucher au compteur de B.
    await expect(requestPublish(b.ctx.a, b.ids.screen2, data)).rejects.toThrow();
    expect((await job(next.id)).payload).toEqual(before.payload);
    expect(await queuesOf(next.id)).toEqual(["video"]);
    // La nouvelle demande de A ne déplace que sa propre tâche.
    const image = await makeMedia("image", b.ids.A);
    await replaceAndPublish(pubA.item.id, image.id, pubA.jobId);
    expect(await queuesOf(pubA.jobId)).toEqual(["general"]);
    expect(await queuesOf(next.id)).toEqual(["video"]);
    await succeedsIn("general", pubA.jobId);
    expect((await job(next.id)).payload).toEqual(before.payload);
    expect(await widgets(b.ids.screen2)).toEqual([loopOf(pubB.video.id)]);
    await release();
    expect(await run("video")).toBe(true);
    await succeedsIn("general", next.id);
    expect(await widgets(b.ids.screen2)).toEqual([loopOf(otherB.id)]);
    expect(await widgets(b.ids.screen1)).toEqual([image.xiboMediaId]);
  });
});
