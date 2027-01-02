// T216 QA : cas limites de l'écriture de « ce qui est publié » par la relecture en
// lecture seule (client désactivé, sans marque), et de l'union étiquetée de
// `sendForActiveClient`.
//   - passage précédent dont collectNow a échoué (liste entière dans Xibo, tous les
//     widgets connus) : instantané écrit, aucune écriture dans Xibo ;
//   - vidéo seule dont la version longue est déjà faite (deux files, puis sans les
//     deux files) : instantané écrit, ffmpeg jamais relancé ;
//   - écran hors ligne, jeton expiré pendant la relecture : instantané écrit ;
//   - Xibo en panne (500), trop lent, coupure pendant la relecture : rien d'écrit ;
//   - média en cours de suppression, élément retiré sans « Publier » : rien d'écrit ;
//   - écran passé à un autre client pendant la relecture : jamais d'écriture pour
//     lui, ni dans Xibo, ni dans « ce qui est publié » ;
//   - trois « Publier » : la marque garde le compteur lu avant la liste ;
//   - réactivation juste après : rien n'est renvoyé, « Publier » finit « Publié » ;
//   - client actif : envoi normal (images) et passage par la file vidéo inchangés.
// Vrai worker, base PGlite, Xibo simulé, faux ffmpeg qui note chaque lancement.
// Aucune date fixe : l'horloge du banc suit la vraie (TEST_AVANCE_JOURS compris).
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { addScreenItem, getPendingChanges, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE } from "./jobs/publish";
import { PUBLISH_SENT_KEY, PUBLISH_VIDEO_KEY, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SOURCE_S = 2;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;
let offset = 0;
/** Requêtes envoyées à Xibo par chaque publication (tous ses passages ; les autres tâches à part). */
let during: Map<string, string[]>;

beforeEach(async () => {
  offset = 0;
  during = new Map();
  b = await createBench({ publishPollMs: 10, publishInlineWaitMs: 30, publishRecheckMs: 60_000, offlineAfterMinutes: 7 * 24 * 60 }, { collectDelayMs: 0 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t216qa-"));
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
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: b.deps.now() });
const stepsShown = async (ctx: AccessContext = b.ctx.a, screenId = b.ids.screen1) =>
  (await getPublicationState(ctx, screenId, data)).steps.map((s) => s.state);
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id = b.ids.screen1) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
async function shown(screenId = b.ids.screen1) {
  const { xiboPlaylistId } = await screenRow(screenId);
  return [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === xiboPlaylistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]);
}
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;
const requestLines = () => b.mock.requests().map((r) => `${r.method} ${r.path}`);
const ofJob = (id: string, pattern: RegExp, from = 0) => (during.get(id) ?? []).slice(from).filter((l) => pattern.test(l));
/** Toute écriture dans Xibo (le jeton mis à part). */
const WRITE = /^(?!GET |POST \/api\/authorize)/;
const COLLECT = /action\/collectNow$/;
const CAPTURE = /requestscreenshot/;
const ASSIGN = /library\/assign/;
const alertsOf = (id: string) => b.handle.db.select().from(alerts).where(eq(alerts.targetId, id));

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

async function readyScreen(screenId = b.ids.screen1, clientId = b.ids.A, name = "Vitrine") {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await drain();
}
async function setList(list: readonly Made[], ctx: AccessContext = b.ctx.a, screenId = b.ids.screen1) {
  for (const item of await data.screenItems.list(ctx, screenId)) await removeScreenItem(ctx, item.id, data);
  for (const m of list) await addScreenItem(ctx, screenId, { mediaId: m.id }, data);
}
const publish = async (ctx: AccessContext = b.ctx.a, screenId = b.ids.screen1) => (await requestPublish(ctx, screenId, data)).job.id;
async function publishedFully(ctx: AccessContext, screenId: string) {
  const id = await publish(ctx, screenId);
  for (let i = 0; i < 10 && (await job(id)).status !== "succeeded"; i++) {
    later();
    await drain();
    await b.deps.sleep(50);
  }
  expect(await job(id)).toMatchObject({ status: "succeeded" });
  return id;
}

/** Passage précédent où collectNow a échoué : liste entière dans Xibo, widgets connus, aucune marque. */
async function collectFailedPass(id: string, queue: JobQueue = "general") {
  const { xiboDisplayGroupId } = await screenRow();
  b.mock.control({ type: "http", method: "POST", path: `/api/displaygroup/${xiboDisplayGroupId}/action/collectNow`, status: 500, times: 1 });
  expect(await run(queue)).toBe(true);
  expect(await job(id)).toMatchObject({ status: "pending", attempts: 1 });
  expect((await job(id)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
  expect((await job(id)).steps.find((s) => s.key === "sent")?.status).not.toBe("pending");
}
/** Passage précédent : le `lost`-ième ajout passe, mais sa réponse est perdue (widget pas enregistré). */
async function lostPass(id: string, lost: number, queue: JobQueue = "general") {
  const orig = b.deps.xibo.assignMediaToPlaylist.bind(b.deps.xibo);
  let call = 0;
  const spy = vi.spyOn(b.deps.xibo, "assignMediaToPlaylist").mockImplementation(async (...args) => {
    call += 1;
    const result = await orig(...args);
    if (call === lost) throw new XiboUnavailableError("Réponse perdue");
    return result;
  });
  expect(await run(queue)).toBe(true);
  spy.mockRestore();
  expect(await job(id)).toMatchObject({ status: "pending", attempts: 1 });
  expect((await job(id)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
}

/** Écran 1 de A : `old` publiée ; puis trois images demandées (une tâche, compteur 0). Écran 2 de B publié. */
async function decor() {
  await readyScreen();
  await readyScreen(b.ids.screen2, b.ids.B, "Comptoir");
  b.mock.control({ type: "displayOnline", displayId: 2 });
  const ofB = await make("image", b.ids.B);
  await setList([ofB], b.ctx.b, b.ids.screen2);
  await publishedFully(b.ctx.b, b.ids.screen2);
  const old = await make("image");
  await setList([old]);
  await publishedFully(b.ctx.a, b.ids.screen1);
  const next = [await make("image"), await make("image"), await make("image")];
  await setList(next);
  const id = await publish();
  return { old, next, ofB, id };
}

/** Passage de la relecture (client désactivé avant) ; renvoie les requêtes faites pendant ce passage. */
async function deactivatedPass(runIt: () => Promise<boolean> = () => run("general")) {
  later();
  await setActive(false);
  const from = b.mock.requests().length;
  expect(await runIt()).toBe(true);
  return requestLines().slice(from);
}

async function expectSnapshotOf(list: readonly Made[], before: { publishedAt: Date | null }) {
  const after = await screenRow();
  const items = await data.screenItems.list(b.ctx.a, b.ids.screen1);
  expect(after.publishedItems!.map((p) => p.mediaId)).toEqual(list.map((m) => m.id));
  expect(after.publishedItems!.map((p) => p.itemId)).toEqual(items.map((i) => i.id));
  expect(after.publishedAt!.getTime()).toBeGreaterThan(before.publishedAt!.getTime());
  expect(await getPendingChanges(b.ctx.a, b.ids.screen1, data)).toBe(0);
}

describe("T216 QA : la relecture trouve la liste dans Xibo → « ce qui est publié » écrit, rien dans Xibo", () => {
  it("passage précédent dont collectNow a échoué (widgets tous connus) : instantané et marque écrits, aucune écriture, ni collectNow ni capture", async () => {
    const { next, ofB, id } = await decor();
    await collectFailedPass(id);
    expect(await shown()).toEqual(next.map((m) => m.xiboMediaId));
    const before = await screenRow();
    const screenB = await screenRow(b.ids.screen2);
    const lines = await deactivatedPass();
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(lines.filter((l) => WRITE.test(l))).toEqual([]);
    expect(lines.filter((l) => COLLECT.test(l) || CAPTURE.test(l))).toEqual([]);
    expect(await shown()).toEqual(next.map((m) => m.xiboMediaId));
    await expectSnapshotOf(next, before);
    expect((await job(id)).payload).toMatchObject({ [PUBLISH_SENT_KEY]: { requests: null } });
    expect(await stepsShown()).toEqual(["done", "failed", "todo"]);
    expect(await alertsOf(id)).toEqual([]);
    // Rien de B n'a bougé.
    expect(await screenRow(b.ids.screen2)).toEqual(screenB);
    expect(await shown(b.ids.screen2)).toEqual([ofB.xiboMediaId]);
  });

  it("trois « Publier » sur la même tâche : la marque garde le compteur lu avant la liste (2)", async () => {
    const { next, id } = await decor();
    expect(await publish()).toBe(id);
    await collectFailedPass(id);
    expect(await publish()).toBe(id);
    expect((await job(id)).payload.publishRequests).toBe(2);
    const before = await screenRow();
    const lines = await deactivatedPass();
    expect(lines.filter((l) => WRITE.test(l))).toEqual([]);
    await expectSnapshotOf(next, before);
    expect((await job(id)).payload).toMatchObject({ publishRequests: 2, [PUBLISH_SENT_KEY]: { requests: 2 } });
  });

  it("écran hors ligne au moment de la relecture : même résultat (l'écran n'est pas lu), aucun collectNow", async () => {
    const { next, id } = await decor();
    await lostPass(id, next.length);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    const before = await screenRow();
    const lines = await deactivatedPass();
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(lines.filter((l) => WRITE.test(l))).toEqual([]);
    await expectSnapshotOf(next, before);
    expect(await stepsShown()).toEqual(["done", "failed", "todo"]);
  });

  it("jeton expiré pendant la relecture : nouveau jeton, instantané écrit, aucune autre écriture", async () => {
    const { next, id } = await decor();
    await lostPass(id, next.length);
    b.mock.control({ type: "expireTokens" });
    const before = await screenRow();
    const lines = await deactivatedPass();
    expect(lines.some((l) => /^POST \/api\/authorize/.test(l))).toBe(true);
    expect(lines.filter((l) => WRITE.test(l))).toEqual([]);
    await expectSnapshotOf(next, before);
  });

  it("vidéo seule, version longue déjà faite et dans Xibo (deux files) : instantané écrit, ffmpeg jamais relancé", async () => {
    await readyScreen();
    const video = await make("video");
    await setList([video]);
    const id = await publish();
    expect(await run("general")).toBe(true);
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toMatchObject({ step: "build" });
    expect(await run("video")).toBe(true);
    expect(await launches()).toBe(1);
    const loop = loopOf(video.id);
    expect(loop).toBeDefined();
    // De retour dans la file générale, qui envoie la version longue (réponse perdue).
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toMatchObject({ step: "done", mediaId: video.id });
    await lostPass(id, 1, "general");
    expect(await shown()).toEqual([loop]);
    const before = await screenRow();
    const lines = await deactivatedPass();
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(lines.filter((l) => WRITE.test(l))).toEqual([]);
    expect(await launches()).toBe(1);
    expect(await shown()).toEqual([loop]);
    expect((await screenRow()).publishedItems!.map((p) => p.mediaId)).toEqual([video.id]);
    expect((await screenRow()).publishedAt!.getTime()).toBeGreaterThan(before.publishedAt?.getTime() ?? 0);
    expect(await getPendingChanges(b.ctx.a, b.ids.screen1, data)).toBe(0);
    expect(await stepsShown()).toEqual(["done", "failed", "todo"]);
  });

  it("vidéo seule, version longue déjà faite, nouvel essai sans les deux files : instantané écrit sans marque, ffmpeg jamais relancé", async () => {
    await readyScreen();
    const video = await make("video");
    await setList([video]);
    const id = await publish();
    expect(await run("general")).toBe(true);
    expect(await run("video")).toBe(true);
    const loop = loopOf(video.id)!;
    await lostPass(id, 1, "general");
    expect(await shown()).toEqual([loop]);
    const lines = await deactivatedPass(runAny);
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(lines.filter((l) => WRITE.test(l))).toEqual([]);
    expect(await launches()).toBe(1);
    expect((await screenRow()).publishedItems!.map((p) => p.mediaId)).toEqual([video.id]);
    expect((await job(id)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
    expect(await stepsShown()).toEqual(["done", "failed", "todo"]);
  });
});

describe("T216 QA : relecture impossible ou liste différente → rien d'écrit", () => {
  it.each([
    ["Xibo en panne (500) sur la playlist", { status: 500 }],
    ["Xibo trop lent (délai dépassé) sur la playlist", { delayMs: 1_500 }],
    ["coupure réseau sur la playlist", { network: true }],
  ])("%s : « ce qui est publié » inchangé, « Envoyée » en échec, aucune écriture", async (_label, fault) => {
    const { id } = await decor();
    await collectFailedPass(id);
    const before = await screenRow();
    const pending = await getPendingChanges(b.ctx.a, b.ids.screen1, data);
    b.mock.control({ type: "http", method: "GET", path: "/api/playlist", times: 1, ...fault });
    const lines = await deactivatedPass();
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(lines.filter((l) => WRITE.test(l))).toEqual([]);
    const after = await screenRow();
    expect(after.publishedItems).toEqual(before.publishedItems);
    expect(after.publishedAt).toEqual(before.publishedAt);
    expect(await getPendingChanges(b.ctx.a, b.ids.screen1, data)).toBe(pending);
    expect((await job(id)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
    expect(await stepsShown()).toEqual(["failed", "todo", "todo"]);
  });

  it("média de la liste en cours de suppression : rien d'écrit, « Envoyée » en échec", async () => {
    const { next, id } = await decor();
    await collectFailedPass(id);
    await b.handle.db.update(media).set({ deletingAt: b.deps.now() }).where(eq(media.id, next[1]!.id));
    const before = await screenRow();
    const lines = await deactivatedPass();
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(lines.filter((l) => WRITE.test(l))).toEqual([]);
    expect((await screenRow()).publishedItems).toEqual(before.publishedItems);
    expect(await stepsShown()).toEqual(["failed", "todo", "todo"]);
  });

  it("élément retiré sans « Publier » après l'envoi : la liste n'est plus celle de Xibo, rien d'écrit", async () => {
    const { next, id } = await decor();
    await collectFailedPass(id);
    const items = await data.screenItems.list(b.ctx.a, b.ids.screen1);
    await removeScreenItem(b.ctx.a, items[2]!.id, data);
    const before = await screenRow();
    const lines = await deactivatedPass();
    expect(lines.filter((l) => WRITE.test(l))).toEqual([]);
    expect(await shown()).toEqual(next.map((m) => m.xiboMediaId));
    expect((await screenRow()).publishedItems).toEqual(before.publishedItems);
    expect(await stepsShown()).toEqual(["failed", "todo", "todo"]);
  });
});

describe("T216 QA : isolation, écran passé à un autre client pendant la relecture", () => {
  it.each([
    ["widgets tous connus (l'arrêt tombe sur l'écriture de l'instantané)", "collect"],
    ["réponse perdue (l'arrêt tombe sur l'enregistrement du widget)", "lost"],
  ] as const)("%s : tâche arrêtée, rien écrit pour l'autre client, ni dans Xibo ni dans « ce qui est publié »", async (_label, kind) => {
    const { next, id } = await decor();
    if (kind === "collect") await collectFailedPass(id);
    else await lostPass(id, next.length);
    later();
    await setActive(false);
    // Pendant la lecture de la playlist, l'écran passe au client B (liste et instantané remis à zéro).
    const orig = b.deps.xibo.listPlaylists.bind(b.deps.xibo);
    vi.spyOn(b.deps.xibo, "listPlaylists").mockImplementationOnce(async (...args) => {
      const result = await orig(...args);
      await b.handle.db.update(screens).set({ clientId: b.ids.B, publishedItems: null, publishedAt: null, publishedByUserId: null }).where(eq(screens.id, b.ids.screen1));
      return result;
    });
    const from = b.mock.requests().length;
    expect(await run("general")).toBe(true);
    const lines = requestLines().slice(from);
    expect(lines.filter((l) => WRITE.test(l))).toEqual([]);
    expect(await shown()).toEqual(next.map((m) => m.xiboMediaId));
    const row = await screenRow();
    expect(row.clientId).toBe(b.ids.B);
    expect(row.publishedItems).toBeNull();
    expect(row.publishedAt).toBeNull();
    expect(row.publishedByUserId).toBeNull();
    const done = await job(id);
    // Widgets connus : la garde de l'instantané arrête la tâche. Réponse perdue : la garde de
    // l'enregistrement du widget fait échouer la relecture (« Envoyée » en échec, client désactivé).
    expect(done).toMatchObject(
      kind === "collect" ? { status: "failed", error: expect.stringMatching(/plus attribué à ce client/) } : { status: "failed", error: PUBLISH_CLIENT_INACTIVE },
    );
    expect(done.payload).not.toHaveProperty(PUBLISH_SENT_KEY);
  });
});

describe("T216 QA : réactivation juste après la relecture", () => {
  it("rien n'est renvoyé, « Publier » finit « Publié » sans nouvel ajout, un seul collectNow", async () => {
    const { next, id } = await decor();
    await lostPass(id, next.length);
    await deactivatedPass();
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(await getPendingChanges(b.ctx.a, b.ids.screen1, data)).toBe(0);
    await setActive(true);
    later();
    await drain();
    expect(await shown()).toEqual(next.map((m) => m.xiboMediaId));
    expect(await getPendingChanges(b.ctx.a, b.ids.screen1, data)).toBe(0);
    const again = await publishedFully(b.ctx.a, b.ids.screen1);
    expect(again).not.toBe(id);
    expect(ofJob(again, ASSIGN)).toEqual([]);
    expect(ofJob(again, COLLECT)).toHaveLength(1);
    expect(await shown()).toEqual(next.map((m) => m.xiboMediaId));
    expect(await stepsShown()).toEqual(["done", "done", "done"]);
  });
});

describe("T216 QA : client actif, les deux issues de `sendForActiveClient` inchangées", () => {
  it("images (`sent`) : envoyées, un seul collectNow, « Publié », instantané écrit", async () => {
    await readyScreen();
    const list = [await make("image"), await make("image")];
    await setList(list);
    const id = await publishedFully(b.ctx.a, b.ids.screen1);
    expect(ofJob(id, ASSIGN)).toHaveLength(2);
    expect(ofJob(id, COLLECT)).toHaveLength(1);
    expect(await shown()).toEqual(list.map((m) => m.xiboMediaId));
    expect((await screenRow()).publishedItems!.map((p) => p.mediaId)).toEqual(list.map((m) => m.id));
    expect(await stepsShown()).toEqual(["done", "done", "done"]);
  });

  it("vidéo seule (`outcome`) : passage par la file vidéo, rien envoyé avant, version longue publiée", async () => {
    await readyScreen();
    const video = await make("video");
    await setList([video]);
    const id = await publish();
    expect(await run("general")).toBe(true);
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toMatchObject({ step: "build" });
    expect(ofJob(id, WRITE)).toEqual([]);
    for (let i = 0; i < 10 && (await job(id)).status !== "succeeded"; i++) {
      later();
      await drain();
      await b.deps.sleep(50);
    }
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(await launches()).toBe(1);
    expect(await shown()).toEqual([loopOf(video.id)]);
    expect(ofJob(id, COLLECT)).toHaveLength(1);
  });
});
