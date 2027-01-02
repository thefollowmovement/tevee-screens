// T166 : petites reprises de la publication pour un client désactivé (T117).
//   (2) client actif à l'envoi, désactivé avant collectNow (pendant la lecture de
//       l'écran) : aucun collectNow, « Envoyée » réussie, arrêt sans alerte ;
//   (3) branche T77a « réactivé pendant ces lectures » : une liste d'images ne
//       passe plus par la file vidéo ; une vidéo y passe avec `requests` gardé ;
//   (4) relecture « liste déjà dans Xibo ? » sans les deux files : jamais de
//       fabrication (ffmpeg) pour rien.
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
/** File de chaque passage d'une publication, dans l'ordre (par tâche ; « aucune » : sans les deux files). */
let passes: Map<string, string[]>;
/** T216 : requêtes vers le Xibo simulé faites pendant les passages des publications (les autres tâches à part). */
let publishLines: string[];

beforeEach(async () => {
  offset = 0;
  passes = new Map();
  publishLines = [];
  b = await createBench({ publishPollMs: 10, publishInlineWaitMs: 30, publishRecheckMs: 60_000, offlineAfterMinutes: 7 * 24 * 60 }, { collectDelayMs: 0 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t166-"));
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
        const start = b.mock.requests().length;
        try {
          return await publish.run(r);
        } finally {
          publishLines.push(...requestLines().slice(start));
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
const state = () => getPublicationState(b.ctx.a, b.ids.screen1, data);
const stepsShown = async () => (await state()).steps.map((s) => s.state);
async function publicationDone() {
  for (let i = 0; i < 10; i++) {
    await recheck();
    if ((await state()).status === "succeeded") return;
    await b.deps.sleep(50);
  }
  expect(await state()).toMatchObject({ status: "succeeded" });
}
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async () => (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;
async function widgetRows() {
  const { xiboPlaylistId } = await screen();
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === xiboPlaylistId).sort((x, y) => x.displayOrder - y.displayOrder);
}
const shown = async () => (await widgetRows()).map((w) => w.mediaIds[0]);
const requestLines = () => b.mock.requests().map((r) => `${r.method} ${r.path}`);
const COLLECT = /action\/collectNow$/;
const CAPTURE = /requestscreenshot/;

interface Made { id: string; xiboMediaId: number }
async function make(type: "image" | "video"): Promise<Made> {
  const mimeType = type === "image" ? "image/png" : "video/mp4";
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name: "Ambiance", type, sizeBytes: 12_000, mimeType, durationMs: type === "video" ? SOURCE_S * 1000 : null })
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

async function readyScreen() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await drain();
}
async function setList(list: readonly Made[]) {
  for (const item of await data.screenItems.list(b.ctx.a, b.ids.screen1)) await removeScreenItem(b.ctx.a, item.id, data);
  for (const m of list) await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: m.id }, data);
}
const publish = async () => (await requestPublish(b.ctx.a, b.ids.screen1, data)).job.id;
const removeByHand = async (index: number) => b.xibo.deleteWidget((await widgetRows())[index]!.widgetId);

/**
 * Comme T77a : liste publiée, republiée écran hors ligne (`clicks` « Publier » : la
 * tâche attend, marque T58a posée), remplacée par `next` sans « Publier », un élément
 * publié retiré à la main dans Xibo, client désactivé ; puis l'écran revient.
 */
async function screenIsBack(next: readonly Made[], clicks = 1) {
  await readyScreen();
  await setList([await make("image")]);
  await publish();
  await drain();
  await publicationDone();
  offline();
  let id = "";
  for (let i = 0; i < clicks; i++) id = await publish();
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

describe("T166 (2) : désactivé entre l'envoi et collectNow", () => {
  /** Désactive (ou fait `action`) une seule fois, à la première lecture de l'écran après un ajout dans la playlist. */
  function atDisplayReadAfterSend(action: () => Promise<unknown>) {
    const orig = b.deps.xibo.listDisplays.bind(b.deps.xibo);
    const state = { done: false };
    vi.spyOn(b.deps.xibo, "listDisplays").mockImplementation(async (filter) => {
      if (!state.done && requestLines().some((line) => /library\/assign/.test(line))) {
        state.done = true;
        await action();
      }
      return orig(filter);
    });
    return state;
  }

  it("aucun collectNow, aucune capture ; « Envoyée » réussie, « Téléchargée » en échec ; arrêt sans alerte", async () => {
    await readyScreen();
    const images = [await make("image"), await make("image")];
    await setList(images);
    const id = await publish();
    const from = b.mock.requests().length;
    const hook = atDisplayReadAfterSend(() => setActive(false));
    expect(await run("general")).toBe(true);
    expect(hook.done).toBe(true);
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(requestLines().slice(from).filter((l) => COLLECT.test(l))).toEqual([]);
    expect(requestLines().slice(from).filter((l) => CAPTURE.test(l))).toEqual([]);
    // La liste est partie entière dans Xibo, et « ce qui est publié » la suit.
    expect(await shown()).toEqual(images.map((i) => i.xiboMediaId));
    expect((await screen()).publishedItems).toMatchObject(images.map((i) => ({ mediaId: i.id })));
    expect(await stepsShown()).toEqual(["done", "failed", "todo"]);
    expect(await state()).toMatchObject({ status: "failed", messageRef: { key: "publication.interrupted" } });
    // La suite (arrêt de l'écran par sa propre tâche, reprises) ne relance pas la publication.
    const runs = passes.get(id)!.length;
    await drain();
    await recheck();
    expect(passes.get(id)).toHaveLength(runs);
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(requestLines().slice(from).filter((l) => CAPTURE.test(l))).toEqual([]);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, id))).toEqual([]);
  });

  it("désactivé pendant l'envoi puis réactivé avant la lecture de l'écran : collectNow part, « Publié »", async () => {
    await readyScreen();
    const image = await make("image");
    await setList([image]);
    const id = await publish();
    const { xiboDisplayGroupId } = await screen();
    const orig = b.deps.xibo.assignMediaToPlaylist.bind(b.deps.xibo);
    vi.spyOn(b.deps.xibo, "assignMediaToPlaylist").mockImplementationOnce(async (playlistId, input) => {
      const result = await orig(playlistId, input);
      await setActive(false);
      return result;
    });
    const from = b.mock.requests().length;
    atDisplayReadAfterSend(() => setActive(true));
    await run("general");
    await drain();
    await publicationDone();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(requestLines().slice(from).filter((l) => COLLECT.test(l)).length).toBeGreaterThanOrEqual(1);
    // T216 : la publication elle-même prévient l'écran exactement une fois (les autres collectNow
    // de cette période viennent de l'arrêt puis de la remise en service de l'écran, tâches à part).
    expect(publishLines.filter((l) => COLLECT.test(l))).toEqual([`POST /api/displaygroup/${xiboDisplayGroupId}/action/collectNow`]);
    expect(await shown()).toEqual([image.xiboMediaId]);
  });
});

describe("T166 (3) : réactivé pendant la relecture de la liste (branche T77a)", () => {
  it("liste d'images : jamais prise par la file vidéo, elle part tout de suite et finit « Publié »", async () => {
    const [one, two] = [await make("image"), await make("image")];
    const id = await screenIsBack([one, two]);
    const calls = reactivateWhileReading();
    expect(await run("general")).toBe(true);
    expect(calls.n).toBe(1);
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toBeUndefined();
    await drain();
    await publicationDone();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(passes.get(id)).not.toContain("video");
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toBeUndefined();
    expect(await shown()).toEqual([one.xiboMediaId, two.xiboMediaId]);
    expect(await launches()).toBe(0);
    expect(await b.handle.db.select().from(alerts)).toEqual([]);
  });

  it("vidéo seule, deux « Publier » : la fabrication garde le compteur (`requests: 1`), le passage suivant est celui de la file vidéo", async () => {
    const video = await make("video");
    const id = await screenIsBack([video], 2);
    expect((await job(id)).payload.publishRequests).toBe(1);
    reactivateWhileReading();
    expect(await run("general")).toBe(true);
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "build", requests: 1 });
    expect((await job(id)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
    expect(await shown()).toEqual([]);
    const before = passes.get(id)!.length;
    await drain();
    expect(passes.get(id)!.slice(before)[0]).toBe("video");
    await publicationDone();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(await shown()).toEqual([loopOf(video.id)]);
    expect(await launches()).toBe(1);
  });
});

describe("T166 (4) : relecture « liste déjà dans Xibo ? » sans les deux files", () => {
  it("vidéo seule pas encore fabriquée : aucune fabrication (ffmpeg jamais lancé), « Envoyée » en échec, rien n'est écrit", async () => {
    const runAny = () => runNextJob(b.deps, handlers);
    await readyScreen();
    const video = await make("video");
    await setList([video]);
    const id = await publish();
    // Premier passage (sans files) : Xibo en panne à la recherche de la version longue, avant toute fabrication.
    vi.spyOn(b.deps.xibo, "listMedia").mockRejectedValueOnce(new XiboUnavailableError("Xibo en panne"));
    expect(await runAny()).toBe(true);
    expect(await job(id)).toMatchObject({ status: "pending", attempts: 1 });
    expect((await job(id)).steps.find((s) => s.key === "sent")?.status).not.toBe("pending");
    expect(await launches()).toBe(0);
    await setActive(false);
    later();
    const from = b.mock.requests().length;
    // Seule la publication est passée avant l'arrêt de l'écran (tâche plus ancienne).
    expect(await runAny()).toBe(true);
    expect(passes.get(id)).toEqual(["aucune", "aucune"]);
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    // La relecture a bien cherché la version longue dans Xibo, sans rien fabriquer ni écrire.
    expect(requestLines().slice(from).some((l) => /^GET \/api\/library/.test(l))).toBe(true);
    expect(requestLines().slice(from).filter((l) => !/^GET |^POST \/api\/authorize/.test(l))).toEqual([]);
    expect(await launches()).toBe(0);
    expect(loopOf(video.id)).toBeUndefined();
    expect(await stepsShown()).toEqual(["failed", "todo", "todo"]);
  });
});
