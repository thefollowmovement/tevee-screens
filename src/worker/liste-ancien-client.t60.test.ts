// T60 : écran donné à un client désactivé avant que la préparation passe. La
// liste Xibo de l'écran est vidée du contenu de l'ancien client tout de suite,
// sans attendre la réactivation, et rien n'est remis à l'antenne (T32).
// Et tests d'isolation de l'effacement des marques d'envoi (T58a, T58c).
// Vrai worker à deux files, Xibo simulé, faux ffmpeg, aucune date fixe.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { clients, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE, PUBLISH_WAIT_KEY } from "./jobs/publish";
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
/** Appelé au début de chaque fabrication (file vidéo). */
let duringBuild: () => Promise<unknown>;

beforeEach(async () => {
  offset = 0;
  duringBuild = async () => undefined;
  b = await createBench({ publishPollMs: 10, publishInlineWaitMs: 30, publishRecheckMs: 60_000, offlineAfterMinutes: 7 * 24 * 60 }, { collectDelayMs: 0 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t60-"));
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
      tools: async () => {
        await duringBuild();
        return tools;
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

const run = (queue: JobQueue) => runNextJob(b.deps, handlers, { queue });
async function drain(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
const later = () => b.shift((offset += b.deps.config.waitingRecheckMs + 61_000));
/** Laisse passer le délai de reprise d'une tâche en attente, puis vide les files. */
async function recheck() {
  later();
  await drain();
}
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: b.deps.now() });
const online = () => b.mock.control({ type: "displayOnline", displayId: 1 });
const offline = () => b.mock.control({ type: "displayOffline", displayId: 1 });
const state = (ctx = b.ctx.a) => getPublicationState(ctx, b.ids.screen1, data);
/**
 * Reprises jusqu'à la fin de la publication. Le Xibo simulé « télécharge » en
 * temps réel : sur une machine lente, une seule reprise peut arriver trop tôt.
 */
async function publicationDone(ctx = b.ctx.a) {
  for (let i = 0; i < 10; i++) {
    await recheck();
    if ((await state(ctx)).status === "succeeded") return;
    await b.deps.sleep(50);
  }
  expect(await state(ctx)).toMatchObject({ status: "succeeded" });
}
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async () => (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
/** Préparations de l'écran demandées pour ce client, de la plus ancienne à la plus récente. */
const prepares = (clientId: string) =>
  b.handle.db.select().from(jobs)
    .where(and(eq(jobs.type, "prepare_screen"), eq(jobs.clientId, clientId), sql`${jobs.payload} ->> 'screenId' = ${b.ids.screen1}`))
    .orderBy(asc(jobs.createdAt), asc(jobs.id));
const lastPrepare = async (clientId: string) => (await prepares(clientId)).at(-1)!;
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;
/** Widgets de la playlist de l'écran, dans l'ordre. */
async function widgetRows() {
  const { xiboPlaylistId } = await screen();
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === xiboPlaylistId).sort((x, y) => x.displayOrder - y.displayOrder);
}
const shown = async () => (await widgetRows()).map((w) => w.mediaIds[0]);
/** Événements « toujours » qui visent le groupe de l'écran. */
async function alwaysEvents() {
  const { xiboDisplayGroupId } = await screen();
  return (await b.xibo.listScheduleEvents({ displayGroupIds: [xiboDisplayGroupId!] })).filter((e) => Number(e.isAlways) === 1);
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
async function setList(list: readonly Made[], ctx = b.ctx.a, screenId = b.ids.screen1) {
  for (const item of await data.screenItems.list(ctx, screenId)) await removeScreenItem(ctx, item.id, data);
  for (const m of list) await addScreenItem(ctx, screenId, { mediaId: m.id }, data);
}
const publish = async (ctx = b.ctx.a, screenId = b.ids.screen1) => (await requestPublish(ctx, screenId, data)).job.id;
/** Écran attribué à ce client, liste publiée jusqu'au bout. */
async function published(list: readonly Made[], clientId = b.ids.A, ctx = b.ctx.a) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignTo(clientId);
  await drain();
  await setList(list, ctx);
  await publish(ctx);
  await drain();
  await publicationDone(ctx);
  expect(await shown()).toHaveLength(list.length);
}
/** Ajoute à la main, dans Xibo, un élément à la playlist de l'écran. */
async function addByHand(m: Made) {
  await b.xibo.assignMediaToPlaylist((await screen()).xiboPlaylistId!, { mediaIds: [m.xiboMediaId], useDuration: true, duration: 10 });
}
/** Contenu de A à l'antenne, écran donné à B, B désactivé avant le passage de la préparation. */
async function givenToDisabledB() {
  const list = [await make("image"), await make("video")];
  await published(list);
  await assignTo(b.ids.B);
  await setActive(false, b.ids.B);
  expect(await shown()).toEqual(list.map((m) => m.xiboMediaId));
}

describe("T60 : écran donné à un client désactivé avant la préparation", () => {
  it("la liste est vidée sans attendre la réactivation, rien n'est remis à l'antenne ; à la réactivation, jamais rien de A", async () => {
    await givenToDisabledB();
    expect(await alwaysEvents()).toHaveLength(1);
    await drain();
    expect(await shown()).toEqual([]);
    expect(await alwaysEvents()).toEqual([]);
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "succeeded" });

    await setActive(true, b.ids.B);
    await drain();
    expect(await shown()).toEqual([]);
    expect(await alwaysEvents()).toHaveLength(1);
    expect((await state(b.ctx.b)).status).not.toBe("succeeded");
    await expect(data.screens.get(b.ctx.a, b.ids.screen1)).rejects.toBeInstanceOf(NotFoundError);

    const own = await make("image", b.ids.B);
    await setList([own], b.ctx.b);
    await publish(b.ctx.b);
    await publicationDone(b.ctx.b);
    expect(await shown()).toEqual([own.xiboMediaId]);
  });

  it("client déjà désactivé au moment où la tâche existe (état changé sans nouvelle tâche) : pareil", async () => {
    await published([await make("image")]);
    await assignTo(b.ids.B);
    await b.handle.db.update(clients).set({ active: false }).where(eq(clients.id, b.ids.B));
    await drain();
    expect(await shown()).toEqual([]);
    expect(await alwaysEvents()).toEqual([]);
  });

  it("B avait déjà composé sa liste et demandé « Publier » : à la réactivation, sa liste et elle seule", async () => {
    await published([await make("image")]);
    await assignTo(b.ids.B);
    const own = await make("image", b.ids.B);
    await setList([own], b.ctx.b);
    // Demande posée en base : l'interface la refuse pendant la préparation.
    await b.handle.db.insert(jobs).values({ type: "publish", clientId: b.ids.B, payload: { screenId: b.ids.screen1 } });
    await setActive(false, b.ids.B);
    await drain();
    expect(await alwaysEvents()).toEqual([]);
    // T117 : la demande posée avant la désactivation n'envoie plus rien pour B désactivé
    // (avant : sa liste partait dans Xibo) ; « Publier » après la réactivation la met.
    expect(await shown()).toEqual([]);
    await setActive(true, b.ids.B);
    await drain();
    await publish(b.ctx.b);
    await publicationDone(b.ctx.b);
    expect(await shown()).toEqual([own.xiboMediaId]);
  });

  it("écran sans groupe ni mise en page dans Xibo : la liste est vidée quand même", async () => {
    await published([await make("image")]);
    const { xiboDisplayGroupId } = await screen();
    b.mock.state.displayGroups.delete(xiboDisplayGroupId!);
    await b.handle.db.update(screens).set({ xiboDisplayGroupId: null, xiboLayoutId: null, xiboCampaignId: null }).where(eq(screens.id, b.ids.screen1));
    await assignTo(b.ids.B);
    await setActive(false, b.ids.B);
    await drain();
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "succeeded" });
    expect(await shown()).toEqual([]);
  });

  it.each([
    ["à la lecture de la liste", "/api/playlist", "GET"],
    ["au retrait d'un élément", "/api/playlist/widget/*", "DELETE"],
  ])("panne de Xibo %s : écran coupé, jamais de faux succès, la reprise vide la liste", async (_label, url, method) => {
    await givenToDisabledB();
    b.mock.control({ type: "http", path: url, method, status: 500 });
    expect(await run("general")).toBe(true);
    const [failed] = await prepares(b.ids.B);
    expect(failed).toMatchObject({ status: "pending", attempts: 1, error: expect.stringContaining("500") });
    expect(await alwaysEvents()).toEqual([]);
    expect(await shown()).toHaveLength(2);
    b.mock.clearFaults();
    await recheck();
    expect(await job(failed!.id)).toMatchObject({ status: "succeeded" });
    expect(await shown()).toEqual([]);
    expect(await alwaysEvents()).toEqual([]);
  });

  it("retrait toujours refusé par Xibo : tâche en échec, écran coupé ; puis réactivé, rien de A ne repasse à l'antenne", async () => {
    await givenToDisabledB();
    b.mock.control({ type: "http", path: "/api/playlist/widget/*", method: "DELETE", status: 500 });
    for (let i = 0; i < 12; i++) await recheck();
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "failed" });
    expect(await alwaysEvents()).toEqual([]);
    await setActive(true, b.ids.B);
    for (let i = 0; i < 12; i++) await recheck();
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "failed" });
    expect(await alwaysEvents()).toEqual([]);
  });

  it("écran repris à B pendant l'arrêt : la tâche de B ne retire rien de la liste", async () => {
    await givenToDisabledB();
    const original = b.deps.xibo.collectNow.bind(b.deps.xibo);
    b.deps.xibo.collectNow = async (...args) => {
      await original(...args);
      await b.handle.db.update(screens).set({ clientId: b.ids.A }).where(eq(screens.id, b.ids.screen1));
    };
    expect(await run("general")).toBe(true);
    expect((await prepares(b.ids.B))[0]).toMatchObject({ status: "failed" });
    expect(await shown()).toHaveLength(2);
  });
});

describe("T60 : client désactivé qui garde son écran (règle T58c inchangée)", () => {
  it("élément d'un autre client dans sa liste : retiré dès l'arrêt ; sa liste publiée reste, mêmes éléments, aussi après réactivation", async () => {
    const own = [await make("image"), await make("video")];
    await published(own);
    const before = await widgetRows();
    await setList([await make("image")]);
    await addByHand(await make("image", b.ids.B));
    await setActive(false);
    await drain();
    expect(await widgetRows()).toEqual(before);
    expect(await alwaysEvents()).toEqual([]);
    await setActive(true);
    await drain();
    expect(await widgetRows()).toEqual(before);
    expect(await state()).toMatchObject({ status: "succeeded" });
  });

  it("publication en plein téléchargement au moment de l'arrêt : rien n'est renvoyé, elle dit « client désactivé »", async () => {
    await published([await make("image")]);
    const sent = [await make("image"), await make("image")];
    await setList(sent);
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
    const id = await publish();
    await drain();
    expect((await job(id)).payload).toHaveProperty(PUBLISH_WAIT_KEY);
    await setList([await make("image")]);
    await addByHand(await make("image", b.ids.B));
    await setActive(false);
    await drain();
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1, hold: false });
    await recheck();
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(await shown()).toEqual(sent.map((m) => m.xiboMediaId));
  });
});

describe("T58c : l'effacement des marques d'envoi ne touche que l'écran et le client concernés", () => {
  const marks = { [PUBLISH_SENT_KEY]: { requests: null }, [PUBLISH_WAIT_KEY]: { since: "2020-01-01T00:00:00.000Z", requests: null } };
  /** Tâche de publication posée en base, en attente, reprise bien plus tard. */
  async function waitingPublish(clientId: string, screenId: string) {
    const [row] = await b.handle.db
      .insert(jobs)
      .values({ type: "publish", clientId, status: "waiting", payload: { screenId, ...marks }, runAfter: new Date(b.deps.now().getTime() + 3_600_000_000) })
      .returning();
    return row!.id;
  }

  /** Préparation de l'écran pour A, posée en base et exécutée. */
  async function prepareForA() {
    await b.handle.db.insert(jobs).values({ type: "prepare_screen", clientId: b.ids.A, createdByRole: "admin", payload: { screenId: b.ids.screen1 } });
    await run("general");
    expect(await lastPrepare(b.ids.A)).toMatchObject({ status: "succeeded" });
  }

  it("préparation de l'écran pour A : une tâche de B qui nomme cet écran garde ses marques", async () => {
    await published([await make("image")]);
    const foreign = await waitingPublish(b.ids.B, b.ids.screen1);
    await b.xibo.deleteWidget((await widgetRows())[0]!.widgetId);
    await prepareForA();
    expect((await job(foreign)).payload).toMatchObject(marks);
  });

  it.each(["préparation de l'écran", "nouvel envoi"])("%s : un autre écran du même client et l'écran d'un autre client gardent leurs marques", async (by) => {
    await published([await make("image")]);
    offline();
    const own = await publish();
    await drain();
    expect((await job(own)).payload).toHaveProperty(PUBLISH_SENT_KEY);
    const others = [await waitingPublish(b.ids.A, b.ids.screen3), await waitingPublish(b.ids.B, b.ids.screen2)];

    const cleared: unknown[] = [];
    if (by === "nouvel envoi") {
      await setList([await make("image")]);
      await publish();
      later();
      const original = b.deps.xibo.deleteWidget.bind(b.deps.xibo);
      b.deps.xibo.deleteWidget = async (...args) => {
        cleared.push((await job(own)).payload);
        return original(...args);
      };
      await run("general");
    } else {
      await b.xibo.deleteWidget((await widgetRows())[0]!.widgetId);
      await prepareForA();
      cleared.push((await job(own)).payload);
    }
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).not.toHaveProperty(PUBLISH_SENT_KEY);
    for (const id of others) expect((await job(id)).payload).toMatchObject(marks);
  });

  it.each([true, false])("marques effacées pendant un passage dans la file vidéo (client encore actif au retour : %s) : jamais un faux « Publié »", async (active) => {
    await published([await make("image")]);
    const video = await make("video");
    offline();
    const id = await publish();
    await drain();
    expect((await job(id)).payload).toHaveProperty(PUBLISH_SENT_KEY);
    await setList([video]);
    // Pendant la fabrication : élément publié retiré à la main, puis arrêt et remise en service.
    let builds = 0;
    duringBuild = async () => {
      if ((await job(id)).payload[PUBLISH_VIDEO_KEY] === undefined || (builds += 1) > 1) return;
      expect(await job(id)).toMatchObject({ status: "running", payload: { [PUBLISH_VIDEO_KEY]: { step: "build" } } });
      expect((await job(id)).payload).toHaveProperty(PUBLISH_SENT_KEY);
      await b.xibo.deleteWidget((await widgetRows())[0]!.widgetId);
      for (const on of [false, true]) {
        await setActive(on);
        while (await run("general"));
      }
      expect((await job(id)).payload).toMatchObject({ [PUBLISH_VIDEO_KEY]: { step: "build" } });
      expect((await job(id)).payload).not.toHaveProperty(PUBLISH_SENT_KEY);
      if (!active) await setActive(false);
    };
    online();
    await recheck();
    await recheck();
    expect(builds).toBeGreaterThan(0);
    if (active) {
      await publicationDone();
      expect(await shown()).toEqual([loopOf(video.id)]);
    } else {
      expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
      expect(await shown()).toEqual([]);
    }
  });
});
