// T68 : (1) une publication envoyée à un écran hors ligne ne finit jamais
// « réussie » si un élément publié a disparu de Xibo et que le client est
// désactivé ; (2) un écran attribué puis client désactivé aussitôt : une seule
// alerte si l'arrêt est bloqué, et aucun arrêt perdu.
// Vrai worker à deux files, Xibo simulé, faux ffmpeg, aucune date fixe.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { JOB_REPLACED_BY_ASSIGNMENT } from "@/server/auth/job-replaced";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARE_SCREEN_ALERT, SUSPEND_BLOCKED } from "./jobs/prepare-screen";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE } from "./jobs/publish";
import { PUBLISH_SENT_KEY, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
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
  b = await createBench({ publishPollMs: 10, publishInlineWaitMs: 30, publishRecheckMs: 60_000, offlineAfterMinutes: 7 * 24 * 60 }, { collectDelayMs: 0 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t68-"));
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
      tools: async () => tools,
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
const removeByHand = async (index: number) => b.xibo.deleteWidget((await widgetRows())[index]!.widgetId);

describe("T68 : publication envoyée, élément publié disparu de Xibo, client désactivé", () => {
  /** Liste publiée, republiée écran hors ligne (la tâche attend), puis remplacée par une vidéo seule sans « Publier ». */
  async function waitingForScreen(list: readonly Made[]) {
    await published(list);
    offline();
    const id = await publish();
    await drain();
    expect(await job(id)).toMatchObject({ status: "waiting" });
    expect((await job(id)).payload).toHaveProperty(PUBLISH_SENT_KEY);
    const video = await make("video");
    await setList([video]);
    return { id, video };
  }
  const stop = async () => {
    await setActive(false);
    await drain();
  };
  async function expectHonestFailure(id: string, left: number) {
    online();
    await recheck();
    expect(await job(id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(await state()).toMatchObject({ status: "failed", steps: [{ state: "failed" }, { state: "todo" }, { state: "todo" }] });
    expect(await shown()).toHaveLength(left);
    expect(await alwaysEvents()).toEqual([]);
    // Arrêt voulu par l'équipe Tevee : pas d'alerte (T59).
    expect(await b.handle.db.select().from(alerts)).toEqual([]);
  }

  it.each(["avant la désactivation", "après l'arrêt de l'écran"])(
    "élément retiré à la main %s : jamais « Publié » ; après réactivation, la page dit l'échec et « Publier » répare",
    async (when) => {
      const { id, video } = await waitingForScreen([await make("image")]);
      if (when.startsWith("avant")) await removeByHand(0);
      await stop();
      if (when.startsWith("après")) await removeByHand(0);
      await expectHonestFailure(id, 0);

      await setActive(true);
      await drain();
      expect(await state()).toMatchObject({ status: "failed" });
      await publish();
      await publicationDone();
      expect(await shown()).toEqual([loopOf(video.id)]);
      expect(await alwaysEvents()).toHaveLength(1);
    },
  );

  it("liste incomplète (un élément sur deux, même un exemplaire du même média) : jamais « Publié »", async () => {
    const twice = await make("image");
    const { id } = await waitingForScreen([twice, twice]);
    await removeByHand(1);
    await stop();
    await expectHonestFailure(id, 1);
  });

  it("élément remplacé à la main par un média d'un autre client : ne compte pas comme publié", async () => {
    const { id } = await waitingForScreen([await make("image")]);
    await stop();
    await removeByHand(0);
    await addByHand(await make("image", b.ids.B));
    await expectHonestFailure(id, 1);
  });

  it("client réactivé avant le retour de l'écran : l'envoi est refait tout seul", async () => {
    const { id, video } = await waitingForScreen([await make("image")]);
    await removeByHand(0);
    await stop();
    await recheck();
    expect(await job(id)).toMatchObject({ status: "waiting" });
    await setActive(true);
    await drain();
    online();
    await publicationDone();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(await shown()).toEqual([loopOf(video.id)]);
    expect(await alwaysEvents()).toHaveLength(1);
  });

  // T83a : avant, l'écran simulé finissait de télécharger (30 ms) au moment où le worker cessait d'attendre
  // (30 ms). Lu juste avant, réponse traitée juste après : la publication restait en attente, au hasard.
  it("réponse de l'écran traitée en retard juste après l'envoi : la publication finit quand même d'un trait", async () => {
    await published([await make("image")]);
    await setList([await make("image")]);
    const { xibo, config } = b.deps;
    const [collectNow, listDisplays] = [xibo.collectNow.bind(xibo), xibo.listDisplays.bind(xibo)];
    let late = 0;
    let sent = false;
    xibo.collectNow = async (id) => {
      await collectNow(id);
      sent = true;
    };
    xibo.listDisplays = async (filter) => {
      const list = await listDisplays(filter);
      if (sent) {
        sent = false;
        late += 1;
        await b.deps.sleep(config.publishInlineWaitMs + 5);
      }
      return list;
    };
    const id = await publish();
    await drain();
    expect(late).toBe(1);
    expect(await job(id)).toMatchObject({ status: "succeeded" });
  });

  it("rien n'a disparu : la publication se termine comme avant, sans rien renvoyer ; tout revient à la réactivation", async () => {
    const { id } = await waitingForScreen([await make("image"), await make("video")]);
    const before = await widgetRows();
    await stop();
    online();
    await recheck();
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(await widgetRows()).toEqual(before);
    expect(await alwaysEvents()).toEqual([]);
    await setActive(true);
    await drain();
    expect(await widgetRows()).toEqual(before);
    expect(await state()).toMatchObject({ status: "succeeded" });
  });
});

describe("T68 : écran attribué puis client désactivé aussitôt, une seule alerte", () => {
  const openAlerts = async (type: string) =>
    (await b.handle.db.select().from(alerts)).filter((a) => a.type === type && !a.resolved);
  /** L'événement « toujours » de l'écran vise aussi un autre groupe : l'arrêt est bloqué (règle T32). */
  async function blockStop() {
    const { xiboDisplayGroupId } = await screen();
    const other = await b.xibo.createDisplayGroup({ displayGroup: "Autre groupe" });
    const event = [...b.mock.state.events.values()].find((e) => e.displayGroupIds.includes(xiboDisplayGroupId!))!;
    event.displayGroupIds.push(other.displayGroupId);
    return () => {
      event.displayGroupIds = [xiboDisplayGroupId!];
    };
  }
  /** Tous les essais épuisés : la dernière tâche est en échec, et elle seule alerte. */
  async function expectOneAlert(error: string, blocked = true) {
    for (let i = 0; i < 12; i++) await recheck();
    const last = await lastPrepare(b.ids.B);
    expect(last).toMatchObject({ status: "failed", error: expect.stringContaining(error) });
    const failed = await openAlerts("job_failed");
    expect(failed.map((a) => a.targetId)).toEqual([last.id]);
    // Arrêt bloqué : le détail pour l'équipe Tevee s'y ajoute, une seule fois aussi.
    const details = await openAlerts(PREPARE_SCREEN_ALERT);
    expect(details).toHaveLength(blocked ? 1 : 0);
    if (blocked) expect(details[0]!.message).toContain(last.id);
  }
  const retryStop = () => retryClientStop(b.ctx.admin, b.ids.B, { data, now: b.deps.now() });

  it("arrêt bloqué : une seule alerte ; « Relancer l'arrêt » coupe l'écran une fois débloqué et ferme l'alerte", async () => {
    await published([await make("image")]);
    const unblock = await blockStop();
    await assignTo(b.ids.B);
    await setActive(false, b.ids.B);
    await expectOneAlert(SUSPEND_BLOCKED);
    expect(await alwaysEvents()).toHaveLength(1);

    unblock();
    expect(await retryStop()).toMatchObject({ status: "requested" });
    await drain();
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "succeeded" });
    expect(await alwaysEvents()).toEqual([]);
    expect(await shown()).toEqual([]);
    expect(await openAlerts("job_failed")).toEqual([]);
    expect(await retryStop()).toMatchObject({ status: "notNeeded" });
  });

  it("retrait toujours refusé par Xibo (tous les essais épuisés) : une seule alerte, écran coupé", async () => {
    await published([await make("image")]);
    await assignTo(b.ids.B);
    await setActive(false, b.ids.B);
    b.mock.control({ type: "http", path: "/api/playlist/widget/*", method: "DELETE", status: 500 });
    await expectOneAlert("500", false);
    expect(await alwaysEvents()).toEqual([]);
  });

  it("premier arrêt en échec, deuxième réussi : aucune alerte, l'arrêt est fait", async () => {
    await published([await make("image")]);
    const unblock = await blockStop();
    await assignTo(b.ids.B);
    await setActive(false, b.ids.B);
    expect(await run("general")).toBe(true);
    expect((await prepares(b.ids.B))[0]).toMatchObject({ status: "failed", error: SUSPEND_BLOCKED });
    unblock();
    await drain();
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "succeeded" });
    expect(await alwaysEvents()).toEqual([]);
    expect(await shown()).toEqual([]);
    expect(await b.handle.db.select().from(alerts)).toEqual([]);
  });

  it.each([true, false])("désactivation PENDANT la préparation, qui tombe en panne et repasse après l'arrêt (arrêt bloqué : %s)", async (blocked) => {
    await published([await make("image")]);
    const unblock = await blockStop();
    if (!blocked) unblock();
    await assignTo(b.ids.B);
    const original = b.deps.xibo.listDisplays.bind(b.deps.xibo);
    b.deps.xibo.listDisplays = async () => {
      b.deps.xibo.listDisplays = original;
      await setActive(false, b.ids.B);
      throw new XiboUnavailableError("Xibo ne répond pas.");
    };
    expect(await run("general")).toBe(true);
    const [first, stop] = await prepares(b.ids.B);
    expect(first).toMatchObject({ status: "pending", attempts: 1 });
    // Le nouvel essai passe APRÈS la tâche de la désactivation.
    await b.handle.db.update(jobs).set({ runAfter: new Date(b.deps.now().getTime() + 30_000) }).where(eq(jobs.id, first!.id));
    await drain();
    expect(await job(stop!.id)).toMatchObject({ status: blocked ? "failed" : "succeeded" });
    if (blocked) {
      await expectOneAlert(SUSPEND_BLOCKED);
    } else {
      await recheck();
      expect(await job(first!.id)).toMatchObject({ status: "succeeded" });
      expect(await alwaysEvents()).toEqual([]);
      expect(await shown()).toEqual([]);
      expect(await b.handle.db.select().from(alerts)).toEqual([]);
      expect(await retryStop()).toMatchObject({ status: "notNeeded" });
    }
  });

  it("désactivé, réactivé, désactivé sans que le worker passe, arrêt bloqué : une seule alerte", async () => {
    await published([await make("image")]);
    await blockStop();
    await assignTo(b.ids.B);
    for (const active of [false, true, false]) await setActive(active, b.ids.B);
    await expectOneAlert(SUSPEND_BLOCKED);
  });

  // 0 : désactiver, 1 : réactiver, « w » : le worker passe une fois.
  it.each(["010", "0101", "w010", "0w10", "01w0", "0w1w0", "0w1"])(
    "attribution puis « %s » : à la fin, l'écran suit le dernier état du client",
    async (sequence) => {
      await published([await make("image")]);
      await assignTo(b.ids.B);
      let active = true;
      for (const step of sequence) {
        if (step === "w") await run("general");
        else await setActive((active = step === "1"), b.ids.B);
      }
      await drain();
      expect(await alwaysEvents()).toHaveLength(active ? 1 : 0);
      expect(await shown()).toEqual([]);
      expect(await b.handle.db.select().from(alerts)).toEqual([]);
    },
  );

  it("une préparation « plus récente » en base a déjà réussi : l'arrêt bloqué alerte quand même", async () => {
    await published([await make("image")]);
    await assignTo(b.ids.B);
    await drain();
    await blockStop();
    await setActive(false, b.ids.B);
    const [prepared, stop] = await prepares(b.ids.B);
    expect(prepared).toMatchObject({ status: "succeeded" });
    // `created_at` = début de la transaction : l'ordre en base peut être l'inverse de l'ordre réel.
    await b.handle.db.update(jobs).set({ createdAt: new Date(prepared!.createdAt.getTime() - 1_000) }).where(eq(jobs.id, stop!.id));
    await drain();
    expect(await job(stop!.id)).toMatchObject({ status: "failed", error: SUSPEND_BLOCKED });
    expect((await openAlerts("job_failed")).map((a) => a.targetId)).toEqual([stop!.id]);
    expect(await openAlerts(PREPARE_SCREEN_ALERT)).toHaveLength(1);
  });

  it("une tâche plus récente annulée par une attribution (échec sans alerte) ne fait pas taire l'arrêt bloqué", async () => {
    await published([await make("image")]);
    await blockStop();
    await assignTo(b.ids.B);
    await setActive(false, b.ids.B);
    const [first, second] = await prepares(b.ids.B);
    await b.handle.db.update(jobs).set({ status: "failed", error: JOB_REPLACED_BY_ASSIGNMENT, runAfter: null }).where(eq(jobs.id, second!.id));
    await drain();
    expect(await job(first!.id)).toMatchObject({ status: "failed", error: SUSPEND_BLOCKED });
    expect((await openAlerts("job_failed")).map((a) => a.targetId)).toEqual([first!.id]);
    expect(await openAlerts(PREPARE_SCREEN_ALERT)).toHaveLength(1);
  });

  it("isolation : une tâche plus récente d'un autre client, ou d'un autre écran, ne fait pas taire l'alerte", async () => {
    await published([await make("image")]);
    await blockStop();
    await assignTo(b.ids.B);
    await setActive(false, b.ids.B);
    const later = { type: "prepare_screen" as const, createdByRole: "admin" as const, status: "failed" as const, createdAt: new Date(b.deps.now().getTime() + 5_000) };
    await b.handle.db.insert(jobs).values([
      { ...later, clientId: b.ids.A, payload: { screenId: b.ids.screen1 } },
      { ...later, clientId: b.ids.B, payload: { screenId: b.ids.screen2 } },
    ]);
    await expectOneAlert(SUSPEND_BLOCKED);
  });
});
