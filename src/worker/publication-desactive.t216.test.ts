// T216 : petites reprises de la publication pour un client désactivé (T166).
//   (3) relecture en lecture seule (client désactivé, sans marque) qui trouve la
//       liste demandée dans Xibo : « ce qui est publié » est écrit avec les entrées
//       relues (mêmes médias, même ordre, marque T58a avec le même compteur de
//       demandes), toujours sans aucune écriture dans Xibo ; liste pas dans Xibo →
//       rien n'est écrit ; un autre client du même Xibo n'est ni lu ni écrit ;
//   (4) second test, indépendant de celui de T166, qui rougit si la relecture
//       fabrique une version longue (`findOnly` retiré ou ignoré).
// Vrai worker, base PGlite, Xibo simulé, faux ffmpeg qui note chaque lancement.
// Aucune date fixe : l'horloge du banc suit la vraie (TEST_AVANCE_JOURS compris).
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, NotFoundError, type AccessContext, type DataAccess } from "@/server/auth";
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
/** Nombre de fois où la publication a demandé les outils de fabrication (ffmpeg, ffprobe). */
let toolCalls = 0;

beforeEach(async () => {
  offset = 0;
  toolCalls = 0;
  b = await createBench({ publishPollMs: 10, publishInlineWaitMs: 30, publishRecheckMs: 60_000, offlineAfterMinutes: 7 * 24 * 60 }, { collectDelayMs: 0 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t216-"));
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
  handlers = {
    ...JOB_HANDLERS,
    publish: createPublishHandler({
      tools: async () => {
        toolCalls++;
        return tools;
      },
      limits: { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 },
    }),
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
/** Sans les deux files (tests seulement) : c'est là que `findOnly` compte. */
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
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
async function shown(screenId = b.ids.screen1) {
  const { xiboPlaylistId } = await screenRow(screenId);
  return [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === xiboPlaylistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]);
}
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;
const requestLines = () => b.mock.requests().map((r) => `${r.method} ${r.path}`);
/** Toute écriture dans Xibo (le jeton mis à part). */
const WRITE = /^(?!GET |POST \/api\/authorize)/;
const COLLECT = /action\/collectNow$/;
const CAPTURE = /requestscreenshot/;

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
}

/**
 * Appels au client Xibo (méthode, arguments) faits pendant `during` : ce que la
 * publication a LU (les lectures n'apparaissent dans le journal du Xibo simulé
 * qu'avec le nom des paramètres, pas leur valeur).
 */
async function xiboCalls(during: () => Promise<unknown>) {
  const calls: { name: string; args: unknown[] }[] = [];
  const client = b.deps.xibo as unknown as Record<string, unknown>;
  const proto = Object.getPrototypeOf(client) as object;
  const names = Object.getOwnPropertyNames(proto).filter(
    (name) => name !== "constructor" && typeof Object.getOwnPropertyDescriptor(proto, name)?.value === "function",
  );
  for (const name of names) {
    const method = client[name] as (...args: unknown[]) => unknown;
    client[name] = (...args: unknown[]) => {
      calls.push({ name, args });
      return method.apply(client, args);
    };
  }
  try {
    await during();
  } finally {
    for (const name of names) delete client[name];
  }
  return calls;
}
/** Nombres passés comme identifiants (argument direct, ou clé en `…Id`/`…Ids`) et textes, partout dans les arguments. */
function valuesIn(value: unknown, key = "", out = { ids: new Set<number>(), texts: [] as string[] }) {
  if (typeof value === "number" && (key === "" || /ids?$/i.test(key))) out.ids.add(value);
  else if (typeof value === "string") out.texts.push(value);
  else if (Array.isArray(value)) for (const v of value) valuesIn(v, key, out);
  else if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) valuesIn(v, k, out);
  return out;
}

/**
 * Passage précédent de la tâche (deux files) : les ajouts dans Xibo passent, mais la
 * réponse du `lost`-ième est perdue (après l'ajout) ou, avec `failAt`, Xibo refuse ce
 * n-ième ajout. Aucune marque T58a, l'étape « Envoyée » a commencé.
 */
async function failedPass(id: string, { lost, failAt }: { lost?: number; failAt?: number }) {
  const orig = b.deps.xibo.assignMediaToPlaylist.bind(b.deps.xibo);
  let call = 0;
  const spy = vi.spyOn(b.deps.xibo, "assignMediaToPlaylist").mockImplementation(async (...args) => {
    call += 1;
    if (call === failAt) throw new XiboUnavailableError("Xibo en panne");
    const result = await orig(...args);
    if (call === lost) throw new XiboUnavailableError("Réponse perdue");
    return result;
  });
  expect(await run("general")).toBe(true);
  spy.mockRestore();
  expect(await job(id)).toMatchObject({ status: "pending", attempts: 1 });
  expect((await job(id)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
  expect((await job(id)).steps.find((s) => s.key === "sent")?.status).not.toBe("pending");
}

/**
 * Écran 1 de A : `old` publiée jusqu'au bout ; puis `next` demandée par deux « Publier »
 * (même tâche, compteur de demandes à 1). Écran 2 de B publié avec sa propre image.
 */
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
  expect(await publish()).toBe(id);
  expect((await job(id)).payload.publishRequests).toBe(1);
  return { old, next, ofB, id };
}

describe("T216 (3) : relecture en lecture seule, client désactivé sans marque", () => {
  it("liste trouvée dans Xibo : « ce qui est publié » = cette liste (ordre, compteur), aucune écriture dans Xibo, ni collectNow ni capture", async () => {
    const { next, ofB, id } = await decor();
    const before = await screenRow(b.ids.screen1);
    expect(await getPendingChanges(b.ctx.a, b.ids.screen1, data)).toBeGreaterThan(0);
    // Réponse perdue sur le dernier ajout : toute la liste est dans Xibo, la tâche ne le sait pas.
    await failedPass(id, { lost: next.length });
    expect(await shown()).toEqual(next.map((m) => m.xiboMediaId));
    expect((await screenRow(b.ids.screen1)).publishedItems).toEqual(before.publishedItems);
    const screenB = await screenRow(b.ids.screen2);
    later();
    await setActive(false);
    const from = b.mock.requests().length;
    // Seule la publication passe (plus ancienne que l'arrêt de l'écran).
    const calls = await xiboCalls(async () => expect(await run("general")).toBe(true));
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });

    // Rien n'est écrit dans Xibo : ni liste, ni collectNow, ni capture.
    expect(requestLines().slice(from).filter((l) => WRITE.test(l))).toEqual([]);
    expect(requestLines().slice(from).filter((l) => COLLECT.test(l) || CAPTURE.test(l))).toEqual([]);
    expect(await shown()).toEqual(next.map((m) => m.xiboMediaId));
    // La playlist a bien été relue (celle de l'écran 1, et elle seule).
    const { xiboPlaylistId } = await screenRow(b.ids.screen1);
    expect(calls.filter((c) => c.name === "listPlaylists").map((c) => c.args[0])).toEqual([{ playlistId: xiboPlaylistId, withWidgets: true }]);

    // « Ce qui est publié » suit ce qui est dans Xibo : mêmes médias, même ordre.
    const after = await screenRow(b.ids.screen1);
    const items = await data.screenItems.list(b.ctx.a, b.ids.screen1);
    expect(after.publishedItems).toEqual(items.map((i) => expect.objectContaining({ itemId: i.id, mediaId: i.mediaId })));
    expect(after.publishedItems!.map((p) => p.mediaId)).toEqual(next.map((m) => m.id));
    expect(after.publishedAt!.getTime()).toBeGreaterThan(before.publishedAt!.getTime());
    expect(after.publishedByUserId).toBe(b.ids.userA);
    expect(await getPendingChanges(b.ctx.a, b.ids.screen1, data)).toBe(0);
    // Marque T58a écrite avec le compteur de demandes lu avant la liste.
    expect((await job(id)).payload).toMatchObject({ publishRequests: 1, [PUBLISH_SENT_KEY]: { requests: 1 } });
    expect(await stepsShown()).toEqual(["done", "failed", "todo"]);
    expect(await getPublicationState(b.ctx.a, b.ids.screen1, data)).toMatchObject({
      status: "failed",
      messageRef: { key: "publication.interrupted" },
    });
    expect(await launches()).toBe(0);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, id))).toEqual([]);

    // Isolation : rien de B n'est lu (ni playlist, ni groupe, ni écran, ni média) ni écrit.
    const seen = valuesIn(calls.map((c) => c.args));
    for (const other of [screenB.xiboPlaylistId!, screenB.xiboDisplayGroupId!, screenB.xiboDisplayId, ofB.xiboMediaId]) {
      expect(seen.ids.has(other)).toBe(false);
    }
    expect(seen.texts.filter((t) => t.includes(ofB.id))).toEqual([]);
    expect(await shown(b.ids.screen2)).toEqual([ofB.xiboMediaId]);
    expect(await screenRow(b.ids.screen2)).toEqual(screenB);
    expect(await stepsShown(b.ctx.b, b.ids.screen2)).toEqual(["done", "done", "done"]);
    // Le gérant de B ne voit rien de l'écran ni de la publication de A.
    await expect(getPendingChanges(b.ctx.b, b.ids.screen1, data)).rejects.toThrow(NotFoundError);
    await expect(getPublicationState(b.ctx.b, b.ids.screen1, data)).rejects.toThrow(NotFoundError);
  });

  it("liste pas dans Xibo (à moitié écrite) : « ce qui est publié » inchangé, « Envoyée » en échec, aucune écriture", async () => {
    const { next, id } = await decor();
    await failedPass(id, { failAt: 2 });
    expect(await shown()).toEqual([next[0]!.xiboMediaId]);
    const before = await screenRow(b.ids.screen1);
    const pending = await getPendingChanges(b.ctx.a, b.ids.screen1, data);
    expect(pending).toBeGreaterThan(0);
    later();
    await setActive(false);
    const from = b.mock.requests().length;
    expect(await run("general")).toBe(true);
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(requestLines().slice(from).filter((l) => WRITE.test(l))).toEqual([]);
    expect(await shown()).toEqual([next[0]!.xiboMediaId]);
    const after = await screenRow(b.ids.screen1);
    expect(after.publishedItems).toEqual(before.publishedItems);
    expect(after.publishedAt).toEqual(before.publishedAt);
    expect(await getPendingChanges(b.ctx.a, b.ids.screen1, data)).toBe(pending);
    expect((await job(id)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
    expect(await stepsShown()).toEqual(["failed", "todo", "todo"]);
  });
});

describe("T216 (4) : la relecture ne fabrique jamais de version longue (`findOnly`)", () => {
  it("vidéo changée après le passage par la file vidéo, client désactivé, nouvel essai sans les deux files : outils jamais demandés, « Envoyée » en échec", async () => {
    await readyScreen();
    const first = await make("video");
    await setList([first]);
    const id = await publish();
    // Passage de la file générale (vidéo à fabriquer), puis passage de la file vidéo.
    expect(await run("general")).toBe(true);
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toMatchObject({ step: "build" });
    expect(await run("video")).toBe(true);
    expect((await job(id)).payload[PUBLISH_VIDEO_KEY]).toMatchObject({ step: "done", mediaId: first.id });
    expect(loopOf(first.id)).toBeDefined();
    const builtTools = toolCalls;
    const built = await launches();
    expect(built).toBe(1);
    // Le gérant remplace la vidéo (sans « Publier ») ; le client est désactivé avant la suite.
    const second = await make("video");
    await setList([second]);
    const { publishedItems } = await screenRow(b.ids.screen1);
    await setActive(false);
    later();
    const from = b.mock.requests().length;
    // Nouvel essai sans les deux files (la publication, plus ancienne, passe avant l'arrêt de l'écran).
    expect(await runAny()).toBe(true);
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    // Relue dans Xibo (recherche de la version longue de la nouvelle vidéo), rien fabriqué ni écrit.
    expect(requestLines().slice(from).some((l) => /^GET \/api\/library/.test(l))).toBe(true);
    expect(requestLines().slice(from).filter((l) => WRITE.test(l))).toEqual([]);
    expect(toolCalls).toBe(builtTools);
    expect(await launches()).toBe(built);
    expect(loopOf(second.id)).toBeUndefined();
    expect((await screenRow(b.ids.screen1)).publishedItems).toEqual(publishedItems);
    expect(await stepsShown()).toEqual(["failed", "todo", "todo"]);
  });
});
