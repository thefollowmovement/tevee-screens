// QA T54 : cas limites des deux files du worker, contre le Xibo simulé. Complète
// `deux-files.t54.test.ts` (mêmes aides) : pause de campagne et suppression
// pendant une conversion, pannes de Xibo pendant le passage vidéo, contenu
// remplacé, client désactivé puis réactivé, écran hors ligne, worker tué,
// arrêt pendant la synchro, payloads forgés, dossier Xibo unique, pages du
// commerçant. Aucune date fixe ; toute attente porte sur une condition.
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, PUBLISH_REQUESTS_KEY, type DataAccess } from "@/server/auth";
import { createAuthFixture } from "@/server/auth/auth-test-helpers";
import { setClientActive } from "@/server/admin/management";
import { createCampaign, pauseCampaign } from "@/server/campaigns/service";
import { alerts, jobs, media, screens, users, type JobStep } from "@/server/db/schema";
import { deleteMedia } from "@/server/media/delete";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, findOrCreateClientFolder } from "@/server/xibo/client-folder";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { normalizeSpaces } from "@/i18n/spaces";
import { cleanIncomingParts, INCOMING_PART_MAX_AGE_MS } from "./incoming-cleanup";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createUploadMediaHandler } from "./jobs/media";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE, PUBLISH_PREPARING_VIDEO } from "./jobs/publish";
import { PUBLISH_VIDEO_KEY, queueCondition, type JobQueue } from "./jobs/queues";
import { claimNextJob, runNextJob, type JobHandlers } from "./jobs/runner";
import { createWorkerLoop, DEFAULT_WORKER_STEPS, type WorkerSteps } from "./loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const page = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => page.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => page.handle,
}));

const MIN = 60_000;
const SOURCE_S = 2;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;

beforeEach(async () => {
  b = await createBench({ jobPollMs: 5, syncIntervalMs: 30, publishPollMs: 10, publishRecheckMs: 10, publishDownloadTimeoutMs: MIN });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t54-qa-"));
  handlers = fakeHandlers(await fakeTools(SOURCE_S), await fakeTools(SOURCE_S * REPEATS));
  await release();
});
afterEach(async () => {
  await release().catch(() => undefined);
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

/**
 * Faux ffmpeg : écrit sa sortie, note son lancement, puis attend le fichier
 * `go` (vignette : finit tout de suite). Faux ffprobe : vidéo de `seconds` s,
 * dans un codec qui demande une conversion. Fichiers datés à l'heure du test
 * (T38) : avec une date avancée, les nettoyages de la boucle les croiraient vieux.
 */
async function fakeTools(seconds: number): Promise<MediaTools> {
  const script = async (name: string, body: string) => {
    const file = path.join(dir, `${name}-${seconds}`);
    await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(file, 0o755);
    return file;
  };
  const ffmpeg = await script(
    "ffmpeg",
    `for out; do :; done
printf video > "$out"
touch -d '@${Math.floor(Date.now() / 1000)}' "$out"
case "$out" in *.jpg) exit 0;; esac
echo "$out" >> '${dir}/lancements'
while [ ! -f '${dir}/go' ] && [ -d '${dir}' ]; do sleep 0.02; done
[ ! -f '${dir}/echec' ]`,
  );
  const ffprobe = await script(
    "ffprobe",
    `echo '{"streams":[{"codec_type":"video","codec_name":"mpeg4","width":64,"height":48}],"format":{"duration":"${seconds}"}}'`,
  );
  return { ffmpeg, ffprobe, canEncodeH264: true };
}

function fakeHandlers(upload: MediaTools, loop: MediaTools): JobHandlers {
  return {
    ...JOB_HANDLERS,
    upload_media: createUploadMediaHandler({ tools: async () => upload }),
    publish: createPublishHandler({
      tools: async () => loop,
      limits: { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 },
    }),
  };
}

const hold = () => rm(path.join(dir, "go"), { force: true });
const release = () => writeFile(path.join(dir, "go"), "");
/** Conversions lancées (fichier de sortie de chacune), dans l'ordre. */
const launches = async () => (await readFile(path.join(dir, "lancements"), "utf8").catch(() => "")).split("\n").filter(Boolean);

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 10 });
const launched = (count = 1) => until(async () => expect(await launches()).toHaveLength(count));

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const rowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0];
const statuses = async (ids: string[]) =>
  (await Promise.all(ids.map(job))).map((j) => j.status);
const loopsInXibo = (id: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(id));
const widgetMedia = (playlistId: number | null) =>
  [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).map((w) => w.mediaIds[0]);
const calls = (pattern: RegExp, from = 0) =>
  b.mock.requests().slice(from).map((r) => `${r.method} ${r.path}`).filter((line) => pattern.test(line));
const UPLOAD = /^POST \/api\/library$/;
const COLLECT = /collectNow$/;
/** Toute écriture dans Xibo (le jeton mis à part). */
const WRITE = /^(?!GET |POST \/api\/authorize)/;
const run = (queue?: JobQueue) => runNextJob(b.deps, handlers, queue ? { queue } : {});

async function runDue(queue?: JobQueue, maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await run(queue))) return;
  throw new Error("La file de tâches ne se vide pas.");
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runDue();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

/** Média avec son fichier ; `inXibo` : déjà envoyé, sinon l'appelant crée la tâche d'envoi. */
async function makeMedia(type: "video" | "image", clientId: string, inXibo: boolean) {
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
  if (!inXibo) return { ...row!, file };
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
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
  return { ...row!, xiboMediaId, file };
}

async function uploadJob(type: "video" | "image", clientId: string) {
  const m = await makeMedia(type, clientId, false);
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "upload_media", clientId, createdByRole: "client", payload: { mediaId: m.id } })
    .returning();
  return { media: m, jobId: j!.id };
}

/** Écran 1 du client A avec une seule vidéo : sa publication demande une version longue. */
async function loneVideoScreen() {
  const screen = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const video = await makeMedia("video", b.ids.A, true);
  const item = await addScreenItem(b.ctx.a, screen.id, { mediaId: video.id }, data);
  return { screen, video, item };
}

function start(steps: WorkerSteps = DEFAULT_WORKER_STEPS) {
  const loop = createWorkerLoop(b.deps, handlers, steps);
  return { loop, running: loop.run() };
}

/** Publication d'une vidéo seule (client A, écran 1), marquée pour la file vidéo. */
async function marked() {
  const ready = await loneVideoScreen();
  const { job: j } = await requestPublish(b.ctx.a, ready.screen.id, data);
  const from = b.mock.requests().length;
  expect(await run("general")).toBe(true);
  expect(await job(j.id)).toMatchObject({ status: "waiting", payload: { [PUBLISH_VIDEO_KEY]: { step: "build" } } });
  return { ...ready, jobId: j.id, from };
}

/** Les deux files jusqu'à ce qu'il ne reste rien à faire ; nombre de passages borné (pas d'aller-retour sans fin). */
async function drain(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
const incoming = () => readdir(path.join(b.deps.config.storageDir, "media", "incoming")).catch(() => []);
const foldersOf = (clientId: string) => [...b.mock.state.folders.values()].filter((f) => f.text === clientFolderName(clientId));
const libraryFault = (fault: object) => b.mock.control({ type: "http", method: "POST", path: "/api/library", ...fault });
/** Attend qu'une requête de ce genre soit arrivée au Xibo simulé. */
const received = (pattern: RegExp, from: number, count = 1) =>
  until(() => expect(calls(pattern, from).length).toBeGreaterThanOrEqual(count));
const online = (displayId: number) => b.mock.control({ type: "displayOnline", displayId });
const offline = (displayId: number) => b.mock.control({ type: "displayOffline", displayId });

describe("QA T54 — la vraie boucle", () => {
  it("pendant une conversion : campagne créée puis mise en pause, média supprimé, sans attendre", async () => {
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const image = await makeMedia("image", b.ids.A, true);
    const unused = await makeMedia("image", b.ids.A, true);
    await hold();
    const video = await uploadJob("video", b.ids.A);
    const { loop, running } = start();
    const eventsOfCampaign = () =>
      [...b.mock.state.events.values()].filter(
        (e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign && e.displayGroupIds.includes(s3.xiboDisplayGroupId!),
      );
    try {
      await launched();
      const now = b.deps.now();
      const day = (n: number) => new Date(now.getTime() + n * 24 * 60 * MIN).toISOString().slice(0, 10);
      const { campaign, job: created } = await createCampaign(
        b.ctx.a,
        { name: "Midi", frequency: "daily", allDay: true, startTime: null, endTime: null, startDate: day(1), endDate: day(30), mode: "replace", mediaIds: [image.id], screenIds: [s3.id] },
        { data, now },
      );
      await until(async () => expect((await job(created.id)).status).toBe("succeeded"));
      expect(eventsOfCampaign().length).toBeGreaterThan(0);
      const { job: paused } = await pauseCampaign(b.ctx.a, campaign.id, { data, now });
      const deletion = await deleteMedia(b.ctx.a, unused.id, { data, storageDir: b.deps.config.storageDir } as Parameters<typeof deleteMedia>[2]);
      await until(async () => expect(await statuses([paused.id, deletion.id])).toEqual(["succeeded", "succeeded"]));
      expect(eventsOfCampaign()).toEqual([]);
      expect(await job(video.jobId)).toMatchObject({ status: "running", attempts: 0 });
    } finally {
      await release();
      loop.stop();
      await running;
    }
    expect((await job(video.jobId)).status).toBe("succeeded");
  });

  it("`stop()` pendant la synchro avec une vidéo en cours : aucune autre tâche commencée, la vidéo est finie avant « Arrêt propre »", async () => {
    await hold();
    const video = await uploadJob("video", b.ids.A);
    const image = await uploadJob("image", b.ids.B);
    let endSync: () => void = () => undefined;
    const sync = vi.fn(() => new Promise<never>((resolve) => (endSync = () => resolve(undefined as never))));
    const maintain = vi.fn(DEFAULT_WORKER_STEPS.maintain!);
    const { loop, running } = start({ ...DEFAULT_WORKER_STEPS, sync, maintain });
    try {
      // La vidéo avance même si la synchro ne répond pas.
      await launched();
      expect(sync).toHaveBeenCalledOnce();
      loop.stop();
      endSync();
      expect(b.logs.some((l) => l.message.includes("Arrêt propre"))).toBe(false);
      expect((await job(video.jobId)).status).toBe("running");
    } finally {
      await release();
      endSync();
      loop.stop();
      await running;
    }
    expect(maintain).not.toHaveBeenCalled();
    expect(await statuses([video.jobId, image.jobId])).toEqual(["succeeded", "pending"]);
    expect(b.logs.at(-1)!.message).toContain("Arrêt propre");
    expect(await incoming()).toEqual([]);
  });

  it("jeton Xibo expiré et synchro en erreur 500 pendant une fabrication : la publication finit sans essai perdu, un nouveau jeton sert aux deux files", async () => {
    const { screen, video } = await loneVideoScreen();
    await hold();
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    const { loop, running } = start();
    try {
      await launched();
      const from = b.mock.requests().length;
      b.mock.control({ type: "http", path: "/api/display", status: 500, times: 2 });
      await received(/^GET \/api\/display$/, from, 4);
      const image = await uploadJob("image", b.ids.A);
      b.mock.control({ type: "expireTokens" });
      await release();
      await until(async () => expect(await statuses([j.id, image.jobId])).toEqual(["succeeded", "succeeded"]));
    } finally {
      await release();
      loop.stop();
      await running;
    }
    expect((await job(j.id)).attempts).toBe(0);
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
  });

  it("deux clients publient chacun leur vidéo seule : chacun sa version longue, dans son dossier et sur son écran", async () => {
    online(2);
    const mine = await loneVideoScreen();
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const videoB = await makeMedia("video", b.ids.B, true);
    await addScreenItem(b.ctx.b, s2.id, { mediaId: videoB.id }, data);
    const { job: ja } = await requestPublish(b.ctx.a, mine.screen.id, data);
    const { job: jb } = await requestPublish(b.ctx.b, s2.id, data);
    const { loop, running } = start();
    try {
      await until(async () => expect(await statuses([ja.id, jb.id])).toEqual(["succeeded", "succeeded"]));
    } finally {
      loop.stop();
      await running;
    }
    const [loopA] = loopsInXibo(mine.video.id);
    const [loopB] = loopsInXibo(videoB.id);
    expect(widgetMedia(mine.screen.xiboPlaylistId)).toEqual([loopA!.mediaId]);
    expect(widgetMedia(s2.xiboPlaylistId)).toEqual([loopB!.mediaId]);
    expect([loopA!.folderId, loopB!.folderId]).toEqual([foldersOf(b.ids.A)[0]!.id, foldersOf(b.ids.B)[0]!.id]);
    expect(loopA!.folderId).not.toBe(loopB!.folderId);
  });

  it("worker tué en pleine fabrication (marque en base, fichier .part abandonné) : un nouveau worker finit la publication, l'abandon est nettoyé", async () => {
    const { screen, video, jobId } = await marked();
    // Le worker tué : tâche prise, sortie de ffmpeg à moitié écrite, plus personne.
    expect((await claimNextJob(b.deps, "video"))!.id).toBe(jobId);
    const dirIncoming = path.join(b.deps.config.storageDir, "media", "incoming");
    await mkdir(dirIncoming, { recursive: true });
    const part = path.join(dirIncoming, `${crypto.randomUUID()}.part`);
    await writeFile(part, "moitié");
    await utimes(part, b.deps.now(), b.deps.now());
    b.deps.config.offlineAfterMinutes = 24 * 60;
    b.shift(b.deps.config.jobLeaseMs + 1000);
    const { loop, running } = start();
    try {
      await until(async () => expect((await job(jobId)).status).toBe("succeeded"));
    } finally {
      loop.stop();
      await running;
    }
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
    expect(await launches()).toHaveLength(1);
    // L'abandon (trop récent au démarrage) n'a servi à rien d'autre ; il part quand il est assez vieux.
    expect(await incoming()).toEqual([path.basename(part)]);
    const old = new Date(Date.now() - INCOMING_PART_MAX_AGE_MS - 24 * 60 * MIN);
    await utimes(part, old, old);
    expect(await cleanIncomingParts(b.deps)).toEqual({ removed: 1, failed: 0 });
    await expect(access(part)).rejects.toThrow();
  });
});

describe("QA T54 — partition et payloads forgés", () => {
  it("toute tâche, quel que soit son type, son état ou son payload, est dans une file et une seule", async () => {
    const video = await makeMedia("video", b.ids.A, false);
    const step = (value: unknown) => ({ [PUBLISH_VIDEO_KEY]: value });
    const payloads: unknown[] = [
      {},
      [],
      [video.id, "build"],
      "build",
      0,
      false,
      step({ step: "BUILD" }),
      step({ step: ["build"] }),
      step({ step: null }),
      step({ step: { step: "build" } }),
      step([{ step: "build" }]),
      step({ step: "build ", mediaId: video.id }),
      { mediaId: ` ${video.id}` },
      { mediaId: video.id.toUpperCase() },
      { mediaId: [video.id] },
      { mediaId: "' OR true --" },
      { mediaId: "%" },
      { mediaId: "é".repeat(5000) },
    ];
    const past = new Date(b.deps.now().getTime() - MIN);
    let n = 0;
    for (const type of ["upload_media", "publish", "delete_media", "sync_express"] as const) {
      for (const payload of payloads) {
        const status = (["running", "waiting", "pending"] as const)[n % 3]!;
        // Les index uniques portent sur une clé du payload : chaque ligne absente de ces clés est acceptée.
        await b.handle.db.insert(jobs).values({ type, status, runAfter: past, clientId: n % 2 ? b.ids.A : null, payload: payload as Record<string, unknown> }).onConflictDoNothing();
        n += 1;
      }
    }
    const ids = async (queue?: JobQueue) =>
      (await b.handle.db.select({ id: jobs.id }).from(jobs).where(queueCondition(queue))).map((r) => r.id).sort();
    const [all, general, inVideo] = [await ids(), await ids("general"), await ids("video")];
    expect(all.length).toBeGreaterThan(40);
    expect([...general, ...inVideo].sort()).toEqual(all);
    // Aucune de ces formes abîmées n'ouvre la file vidéo.
    expect(inVideo).toEqual([]);
  });

  it("un client forge l'envoi de la vidéo d'un autre : refusé dans la file vidéo, ni conversion ni envoi ; la suite de la file passe", async () => {
    const ofA = await makeMedia("video", b.ids.A, false);
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "upload_media", clientId: b.ids.B, createdByRole: "client", payload: { mediaId: ofA.id } })
      .returning();
    const next = await uploadJob("video", b.ids.B);
    const from = b.mock.requests().length;
    expect(await run("video")).toBe(true);
    expect((await job(forged!.id)).status).toBe("failed");
    expect(await launches()).toEqual([]);
    expect(calls(WRITE, from)).toEqual([]);
    expect((await rowOf(ofA.id))!.xiboMediaId).toBeNull();
    expect(await run("video")).toBe(true);
    expect((await job(next.jobId)).status).toBe("succeeded");
  });

  it("marques forgées (« fini » pour une autre vidéo, champs absents, écran inconnu) : jamais d'aller-retour sans fin", async () => {
    const { screen, video } = await loneVideoScreen();
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    for (const value of [{ step: "done" }, { step: "done", mediaId: crypto.randomUUID(), requests: { a: 1 } }, "done", 7]) {
      await b.handle.db
        .update(jobs)
        .set({ status: "pending", runAfter: null, finishedAt: null, payload: { screenId: screen.id, [PUBLISH_VIDEO_KEY]: value } })
        .where(eq(jobs.id, j.id));
      await drain(12);
      expect((await job(j.id)).status, JSON.stringify(value)).toBe("succeeded");
      expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
    }
    expect(await launches()).toHaveLength(1);
    const [unknown] = await b.handle.db
      .insert(jobs)
      .values({ type: "publish", clientId: b.ids.A, createdByRole: "client", payload: { screenId: crypto.randomUUID(), [PUBLISH_VIDEO_KEY]: { step: "build" } } })
      .returning();
    await drain(3);
    expect((await job(unknown!.id)).status).toBe("failed");
  });
});

describe("QA T54 — Xibo en panne pendant le passage vidéo", () => {
  it("délai dépassé à l'envoi alors que Xibo a bien reçu le fichier : retrouvé, un seul envoi, une seule version longue", async () => {
    const { screen, video, jobId, from } = await marked();
    libraryFault({ afterHandler: true, network: true, times: 1 });
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(calls(UPLOAD, from)).toHaveLength(1);
    expect(loopsInXibo(video.id)).toHaveLength(1);
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
    expect(await incoming()).toEqual([]);
  });

  it("erreur 500 à la recherche dans la médiathèque : nouvel essai dans la même file, rien sur l'écran, puis la version longue", async () => {
    const { screen, video, jobId, from } = await marked();
    b.mock.control({ type: "http", method: "GET", path: "/api/library", status: 500, times: 1 });
    expect(await run("video")).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1, payload: { [PUBLISH_VIDEO_KEY]: { step: "build" } } });
    expect(calls(WRITE, from)).toEqual([]);
    expect(await run("general")).toBe(false);
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
  });

  it("jeton expiré juste avant l'envoi : renouvelé, aucun essai compté", async () => {
    const { video, jobId } = await marked();
    await hold();
    const pass = run("video");
    await launched();
    b.mock.control({ type: "expireTokens" });
    await release();
    await pass;
    expect(await job(jobId)).toMatchObject({ status: "waiting", attempts: 0, payload: { [PUBLISH_VIDEO_KEY]: { step: "done", mediaId: video.id } } });
    expect(loopsInXibo(video.id)).toHaveLength(1);
  });

  it("worker tué après l'envoi, avant l'enregistrement : la version longue est retrouvée, ffmpeg n'est pas relancé", async () => {
    const { screen, video, jobId } = await marked();
    await run("video");
    const [sent] = loopsInXibo(video.id);
    // Comme si le worker était mort juste après l'envoi : rien d'enregistré, tâche « en cours » au bail expiré.
    await b.handle.db.update(media).set({ loopXiboMediaId: null }).where(eq(media.id, video.id));
    await b.handle.db
      .update(jobs)
      .set({ status: "running", runAfter: new Date(b.deps.now().getTime() - MIN), payload: { screenId: screen.id, [PUBLISH_VIDEO_KEY]: { step: "build" } } })
      .where(eq(jobs.id, jobId));
    expect(await run("general")).toBe(false);
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(await launches()).toHaveLength(1);
    expect(loopsInXibo(video.id)).toHaveLength(1);
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([sent!.mediaId]);
  });
});

describe("QA T54 — contenu, client ou écran changé pendant le passage", () => {
  it("vidéo remplacée par une autre vidéo seule : un passage par vidéo, la nouvelle est publiée, la version longue de l'ancienne est retirée", async () => {
    const { screen, video, item, jobId } = await marked();
    await hold();
    const pass = run("video");
    await launched();
    const other = await makeMedia("video", b.ids.A, true);
    await removeScreenItem(b.ctx.a, item.id, data);
    await addScreenItem(b.ctx.a, screen.id, { mediaId: other.id }, data);
    await requestPublish(b.ctx.a, screen.id, data);
    await release();
    await pass;
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(await launches()).toHaveLength(2);
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(other.id)[0]!.mediaId]);
    expect(loopsInXibo(video.id)).toEqual([]);
    expect((await rowOf(video.id))!.loopXiboMediaId).toBeNull();
  });

  it("ffmpeg toujours en échec et trois demandes pendant le passage : l'original, sans relancer ffmpeg pour ces demandes", async () => {
    const { screen, video, jobId } = await marked();
    await writeFile(path.join(dir, "echec"), "");
    await hold();
    const pass = run("video");
    await launched();
    for (let i = 0; i < 3; i++) expect((await requestPublish(b.ctx.a, screen.id, data)).job.id).toBe(jobId);
    await release();
    await pass;
    await drain(10);
    expect(await job(jobId)).toMatchObject({ status: "succeeded", attempts: 0, payload: { [PUBLISH_REQUESTS_KEY]: 3 } });
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([video.xiboMediaId]);
    expect(await launches()).toHaveLength(1);
    expect(await incoming()).toEqual([]);
  });

  it("ffmpeg en échec, puis nouvelle demande alors que l'original attend l'écran hors ligne : la fabrication est retentée pour cette demande", async () => {
    const { screen, video, jobId } = await marked();
    await writeFile(path.join(dir, "echec"), "");
    offline(1);
    await drain();
    expect((await job(jobId)).status).toBe("waiting");
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([video.xiboMediaId]);
    // Sans nouvelle demande, une reprise ne relance pas ffmpeg.
    b.shift(b.deps.config.waitingRecheckMs + 1000);
    await drain();
    expect(await launches()).toHaveLength(1);
    await rm(path.join(dir, "echec"));
    expect((await requestPublish(b.ctx.a, screen.id, data)).job.id).toBe(jobId);
    online(1);
    b.deps.config.offlineAfterMinutes = 24 * 60;
    b.shift(2 * (b.deps.config.waitingRecheckMs + 1000));
    await drain();
    expect((await job(jobId)).status).toBe("succeeded");
    expect(await launches()).toHaveLength(2);
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
  });

  it("client désactivé pendant l'envoi lui-même : rien sur l'écran, publication arrêtée sans alerte ; réactivé, une nouvelle demande reprend la version déjà envoyée", async () => {
    const { screen, video, jobId, from } = await marked();
    libraryFault({ delayMs: 400, times: 1 });
    const pass = run("video");
    await received(UPLOAD, from);
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
    await pass;
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([]);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, jobId))).toEqual([]);

    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: b.deps.now() });
    await drain();
    const { job: next } = await requestPublish(b.ctx.a, screen.id, data);
    await drain();
    expect((await job(next.id)).status).toBe("succeeded");
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
    expect(calls(UPLOAD, from)).toHaveLength(1);
  });

  it("client désactivé puis réactivé pendant la fabrication : la publication finit normalement", async () => {
    const { screen, video, jobId } = await marked();
    await hold();
    const pass = run("video");
    await launched();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
    await runDue("general");
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: b.deps.now() });
    await runDue("general");
    await release();
    await pass;
    await drain();
    expect((await job(jobId)).status).toBe("succeeded");
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
  });

  it("écran hors ligne pendant le passage : contenu envoyé, « hors ligne » affiché, puis fini au retour sans nouvelle fabrication", async () => {
    const { screen, video, jobId, from } = await marked();
    await hold();
    const pass = run("video");
    await launched();
    offline(1);
    await release();
    await pass;
    expect(await run("general")).toBe(true);
    expect((await job(jobId)).status).toBe("waiting");
    expect(await getPublicationState(b.ctx.a, screen.id, data)).toMatchObject({ status: "waiting", messageRef: { key: "publication.waitingOffline" } });
    expect(widgetMedia(screen.xiboPlaylistId)).toEqual([loopsInXibo(video.id)[0]!.mediaId]);
    expect(calls(COLLECT, from)).toEqual([]);
    online(1);
    b.deps.config.offlineAfterMinutes = 24 * 60;
    b.shift(b.deps.config.waitingRecheckMs + 1000);
    await drain();
    expect((await job(jobId)).status).toBe("succeeded");
    expect(await launches()).toHaveLength(1);
    expect(calls(UPLOAD, from)).toHaveLength(1);
  });
});

describe("QA T54 — un seul dossier Xibo par client", () => {
  it("les deux files envoient en même temps pour un client sans dossier : un seul dossier, les deux fichiers dedans", async () => {
    const video = await uploadJob("video", b.ids.A);
    const image = await uploadJob("image", b.ids.A);
    expect(foldersOf(b.ids.A)).toEqual([]);
    // Création lente : les deux files la demandent avant qu'elle soit finie.
    b.mock.control({ type: "http", method: "GET", path: "/api/folders", delayMs: 100, times: 2 });
    b.mock.control({ type: "http", method: "POST", path: "/api/folders", delayMs: 100, times: 2 });
    await Promise.all([run("video"), run("general")]);
    expect(await statuses([video.jobId, image.jobId])).toEqual(["succeeded", "succeeded"]);
    const folders = foldersOf(b.ids.A);
    expect(folders).toHaveLength(1);
    const sent = [...b.mock.state.media.values()].filter((m) => [video.media.id, image.media.id].some((id) => m.name === xiboMediaName(id)));
    expect(sent.map((m) => m.folderId)).toEqual([folders[0]!.id, folders[0]!.id]);
  });

  it("après plusieurs échecs (délai, coupure, 500), l'exclusion n'est pas bloquée ; un client lent n'en retient pas un autre", async () => {
    for (const fault of [{ delayMs: 1500 }, { network: true }, { status: 500 }]) {
      b.mock.control({ type: "http", path: "/api/folders", times: 2, ...fault });
      const both = await Promise.allSettled([findOrCreateClientFolder(b.xibo, b.ids.A), findOrCreateClientFolder(b.xibo, b.ids.A)]);
      expect(both.map((r) => r.status), JSON.stringify(fault)).toEqual(["rejected", "rejected"]);
    }
    const folder = await findOrCreateClientFolder(b.xibo, b.ids.A);
    expect(foldersOf(b.ids.A).map((f) => f.id)).toEqual([folder.id]);

    // Le premier (client A) attend Xibo ; le deuxième (client B) passe pendant ce temps.
    let answer: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (answer = resolve));
    const listFolders = vi.fn(async (...args: Parameters<typeof b.xibo.listFolders>) => {
      await gate;
      return b.xibo.listFolders(...args);
    });
    const slow = findOrCreateClientFolder(Object.assign(Object.create(b.xibo) as typeof b.xibo, { listFolders }), b.ids.A);
    await until(() => expect(listFolders).toHaveBeenCalledOnce());
    await findOrCreateClientFolder(b.xibo, b.ids.B);
    answer();
    expect((await slow).id).toBe(folder.id);
    expect([foldersOf(b.ids.A).length, foldersOf(b.ids.B).length]).toEqual([1, 1]);
  });
});

describe("QA T54 — ce que voit le commerçant", () => {
  it("pages des écrans, en français et en anglais, entre les deux files et pendant la fabrication : « en cours », aucun message interne", async () => {
    const { jobId } = await marked();
    const between = await job(jobId);
    await hold();
    const pass = run("video");
    await launched();
    const building = await job(jobId);
    await release();
    await pass;
    const back = await job(jobId);
    expect([between.status, building.status, back.status]).toEqual(["waiting", "running", "waiting"]);
    expect([between.error, back.error]).toEqual([PUBLISH_PREPARING_VIDEO, PUBLISH_PREPARING_VIDEO]);

    const f = await createAuthFixture();
    try {
      page.handle = f.handle;
      const { db } = f.handle;
      const now = new Date();
      const [s] = await db
        .insert(screens)
        .values({ name: "Vitrine", clientId: f.ids.A, xiboDisplayId: 1, xiboPlaylistId: 5, xiboDisplayGroupId: 6, online: true, mediaStatus: "up_to_date", lastSeenAt: now })
        .returning();
      await db.insert(jobs).values({ clientId: f.ids.A, type: "prepare_screen", payload: { screenId: s!.id }, status: "succeeded", createdAt: new Date(now.getTime() - MIN) });
      const { default: Editor } = await import("@/app/(client)/ecrans/[id]/page");
      const { default: List } = await import("@/app/(client)/ecrans/page");
      const props = (params: object) => ({ params: Promise.resolve(params), searchParams: Promise.resolve({}) }) as never;
      page.headers = await f.login("a");
      for (const row of [between, building, back]) {
        await db.delete(jobs).where(eq(jobs.type, "publish"));
        await db.insert(jobs).values({
          clientId: f.ids.A,
          type: "publish",
          payload: { ...row.payload, screenId: s!.id },
          status: row.status,
          steps: row.steps as JobStep[],
          currentStep: row.currentStep,
          error: row.error,
          startedAt: now,
          runAfter: now,
        });
        for (const [locale, text] of [["fr", "Publication en cours…"], ["en", "Publishing…"]] as const) {
          await db.update(users).set({ locale }).where(eq(users.id, f.ids.userA));
          const editor = renderToStaticMarkup((await Editor(props({ id: s!.id }))) as ReactElement);
          expect([...editor.matchAll(/data-testid="etape-publication" data-etat="([a-z_]+)"/g)].map((m) => m[1])).toEqual(["in_progress", "todo", "todo"]);
          expect(/data-testid="message-publication"[^>]*>([^<]+)</.exec(editor)?.[1]).toBe(text);
          const list = renderToStaticMarkup((await List(props({}))) as ReactElement);
          expect(list).toContain("Vitrine");
          for (const html of [editor, list]) {
            // T102a : texte de la tâche, avec l'une ou l'autre espace (ancien texte en base ou texte actuel).
            expect(normalizeSpaces(html)).not.toContain(normalizeSpaces(PUBLISH_PREPARING_VIDEO));
            expect(normalizeSpaces(html)).not.toContain("en préparation : la publication continue");
            expect(html.replace(/<[^>]+>/g, " ")).not.toMatch(/xibo|playlist|ffmpeg|publishVideo|version longue/i);
          }
        }
      }
    } finally {
      await f.close();
    }
  });
});
