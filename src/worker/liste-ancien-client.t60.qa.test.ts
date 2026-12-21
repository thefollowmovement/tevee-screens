// QA T60 : essais de casse autour du nettoyage de la liste à l'arrêt d'un client
// désactivé (écran reçu d'un autre client juste avant). Pannes de Xibo à chaque
// requête, écran repris par un troisième client ou libéré, « Relancer l'arrêt »
// après un nettoyage raté, désactivations répétées, publication en attente,
// version longue d'une vidéo, écran hors ligne, campagne et diffusion express.
// Vrai worker à deux files, Xibo simulé, faux ffmpeg, aucune date fixe.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, asc, desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { prepareJobView } from "@/server/admin/prepare-status";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createCampaign } from "@/server/campaigns/service";
import { alerts, clients, jobs, media, restaurants, screens, users } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARE_SCREEN_ALERT, SUSPEND_BLOCKED } from "./jobs/prepare-screen";
import { createPublishHandler, PUBLISH_CLIENT_INACTIVE, PUBLISH_WAIT_KEY } from "./jobs/publish";
import { PUBLISH_SENT_KEY, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SOURCE_S = 2;
const REPEATS = 5;
const DAY = 86_400_000;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;
let offset = 0;
/** Troisième client (aucun écran au départ). */
let C: { id: string; ctx: AccessContext };

beforeEach(async () => {
  offset = 0;
  b = await createBench({ publishPollMs: 10, publishInlineWaitMs: 30, publishRecheckMs: 60_000, offlineAfterMinutes: 7 * 24 * 60 }, { collectDelayMs: 0 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t60-qa-"));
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
  const [row] = await b.handle.db.insert(clients).values({ name: "Fleuriste Rose" }).returning();
  await b.handle.db.insert(restaurants).values({ clientId: row!.id, name: "Fleuriste Rose" });
  const [user] = await b.handle.db
    .insert(users)
    .values({ email: "c@example.com", name: "Gérant C", role: "client", clientId: row!.id })
    .returning();
  C = { id: row!.id, ctx: { userId: user!.id, role: "client", clientId: row!.id } };
});
afterEach(async () => {
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

// --- Actions -------------------------------------------------------------------

const run = (queue: JobQueue) => runNextJob(b.deps, handlers, { queue });
async function drain(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
async function recheck(times = 1) {
  for (let i = 0; i < times; i++) {
    b.shift((offset += b.deps.config.waitingRecheckMs + 61_000));
    await drain();
  }
}
const ctxOf = (id: string): AccessContext => (id === b.ids.A ? b.ctx.a : id === b.ids.B ? b.ctx.b : C.ctx);
const setActive = (clientId: string, active: boolean) => setClientActive(b.ctx.admin, clientId, active, { data, now: b.deps.now() });
const storage = () => ({ data, storageDir: b.deps.config.storageDir });
const assignTo = async (clientId: string, screenId = b.ids.screen1) => {
  await assignScreen(b.ctx.admin, screenId, clientId, "Vitrine", storage());
};
const offline = () => b.mock.control({ type: "displayOffline", displayId: 1 });
const deletesFail = () => b.mock.control({ type: "http", path: "/api/playlist/widget/*", method: "DELETE", status: 500 });

interface Made { id: string; xiboMediaId: number }
async function make(type: "image" | "video", clientId: string): Promise<Made> {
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
async function setList(list: readonly Made[], clientId: string, screenId = b.ids.screen1) {
  const ctx = ctxOf(clientId);
  for (const item of await data.screenItems.list(ctx, screenId)) await removeScreenItem(ctx, item.id, data);
  for (const m of list) await addScreenItem(ctx, screenId, { mediaId: m.id }, data);
}
const publish = async (clientId: string, screenId = b.ids.screen1) => (await requestPublish(ctxOf(clientId), screenId, data)).job.id;
/**
 * Reprises jusqu'à la fin de la publication. Le Xibo simulé « télécharge » en
 * temps réel : sur une machine lente, une seule reprise peut arriver trop tôt.
 */
async function publicationDone(clientId: string, screenId = b.ids.screen1) {
  for (let i = 0; i < 10; i++) {
    await recheck();
    if ((await stateOf(clientId, screenId)).status === "succeeded") return;
    await b.deps.sleep(50);
  }
  expect((await stateOf(clientId, screenId)).status).toBe("succeeded");
}
/** Écran (re)donné à ce client, préparé, liste publiée jusqu'au bout. */
async function published(list: readonly Made[], clientId: string, screenId = b.ids.screen1) {
  await assignTo(clientId, screenId);
  await drain();
  await setList(list, clientId, screenId);
  await publish(clientId, screenId);
  await drain();
  await publicationDone(clientId, screenId);
  expect(await shown(screenId)).toHaveLength(list.length);
}
/** Écran d'abord libre : l'attribution crée bien une préparation complète. */
const unowned = (screenId = b.ids.screen1) => b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
/** Contenu de A dans Xibo, écran donné à B, B désactivé avant la préparation. Renvoie la première tâche à passer. */
async function givenToDisabledB(types: readonly ("image" | "video")[] = ["image", "image"]) {
  await unowned();
  const list: Made[] = [];
  for (const t of types) list.push(await make(t, b.ids.A));
  await published(list, b.ids.A);
  await assignTo(b.ids.B);
  await setActive(b.ids.B, false);
  // Deux tâches : la préparation de l'attribution (devenue un arrêt) et celle de la désactivation.
  const waiting = await b.handle.db.select().from(jobs)
    .where(and(eq(jobs.type, "prepare_screen"), eq(jobs.clientId, b.ids.B), eq(jobs.status, "pending")))
    .orderBy(asc(jobs.createdAt), asc(jobs.id));
  return waiting.find((j) => j.payload.screenId === b.ids.screen1)!.id;
}

// --- Lectures --------------------------------------------------------------------

const stateOf = (clientId: string, screenId = b.ids.screen1) => getPublicationState(ctxOf(clientId), screenId, data);
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id = b.ids.screen1) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const lastPrepare = async (clientId: string | null, screenId = b.ids.screen1) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "prepare_screen")).orderBy(desc(jobs.createdAt), desc(jobs.id))).find(
    (j) => j.clientId === clientId && j.payload.screenId === screenId,
  )!;
async function widgetRows(screenId = b.ids.screen1) {
  const { xiboPlaylistId } = await screen(screenId);
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === xiboPlaylistId).sort((x, y) => x.displayOrder - y.displayOrder);
}
const shown = async (screenId = b.ids.screen1) => (await widgetRows(screenId)).map((w) => w.mediaIds[0]!);
async function events(screenId = b.ids.screen1) {
  const group = (await screen(screenId)).xiboDisplayGroupId!;
  return [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group));
}
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;
/** Suivi affiché sur la fiche du client (équipe Tevee). */
const sheet = async (clientId: string, active = false) =>
  (await loadClientScreensStateWithLinks(b.ctx.admin, { id: clientId, active }, b.deps.now(), { data })).view;
const openAlerts = async (type: string) =>
  b.handle.db.select().from(alerts).where(and(eq(alerts.type, type), eq(alerts.resolved, false)));

// --- Tests ------------------------------------------------------------------------

describe("QA T60 : panne de Xibo à chaque requête de l'arrêt", () => {
  it.each([
    ["erreur 500", { status: 500, times: 1 }, "pending"],
    ["action faite mais réponse perdue", { network: true, afterHandler: true, times: 1 }, "pending"],
    // Jeton refusé même après renouvellement : échec tout de suite (règle du worker) ; la tâche suivante finit.
    ["jeton refusé deux fois de suite", { status: 401, times: 2 }, "failed"],
  ] as const)("%s : jamais « réussi » avec du contenu de A, jamais rien à l'antenne à la fin, la reprise finit le travail", async (_label, fault, status) => {
    let hit = 0;
    for (let skip = 0; ; skip++) {
      expect(skip).toBeLessThan(40);
      const task = await givenToDisabledB();
      b.mock.control({ type: "http", path: "/api/*", ...fault, skip });
      expect(await run("general")).toBe(true);
      b.mock.clearFaults();
      const first = await job(task);
      if (first.status === "succeeded") {
        expect({ skip, shown: await shown(), events: await events() }).toEqual({ skip, shown: [], events: [] });
      } else {
        hit += 1;
        expect({ skip, status: first.status, attempts: first.attempts }).toEqual({ skip, status, attempts: 1 });
        expect(first.error).toBeTruthy();
      }
      await recheck(2);
      if (status === "pending") expect({ skip, status: (await job(task)).status }).toEqual({ skip, status: "succeeded" });
      expect({ skip, status: (await lastPrepare(b.ids.B)).status }).toEqual({ skip, status: "succeeded" });
      expect({ skip, shown: await shown(), events: await events() }).toEqual({ skip, shown: [], events: [] });
      await setActive(b.ids.B, true);
      await drain();
      expect(await shown()).toEqual([]);
      // Plus aucune requête touchée par la panne : tous les points de coupure sont passés.
      if (first.status === "succeeded" && skip >= 8) break;
    }
    expect(hit).toBeGreaterThanOrEqual(5);
  }, 60_000);

  it("jeton expiré juste avant le nettoyage : renouvelé, la liste est vidée du premier coup", async () => {
    const task = await givenToDisabledB();
    const original = b.deps.xibo.collectNow.bind(b.deps.xibo);
    b.deps.xibo.collectNow = async (...args) => {
      await original(...args);
      b.mock.control({ type: "expireTokens" });
    };
    expect(await run("general")).toBe(true);
    expect(await job(task)).toMatchObject({ status: "succeeded", error: null });
    expect(await shown()).toEqual([]);
  });

  it.each([
    ["lecture de la liste", "/api/playlist", "GET"],
    ["retrait d'un élément", "/api/playlist/widget/*", "DELETE"],
  ])("Xibo trop lent (%s) : nouvel essai, puis liste vide", async (_label, url, method) => {
    const task = await givenToDisabledB();
    b.mock.control({ type: "http", path: url, method, delayMs: 1_500, times: 1 });
    expect(await run("general")).toBe(true);
    expect(await job(task)).toMatchObject({ status: "pending", attempts: 1 });
    expect(await events()).toEqual([]);
    await recheck(2);
    expect(await job(task)).toMatchObject({ status: "succeeded" });
    expect(await shown()).toEqual([]);
  });

  it("panne entre deux retraits, B réactivé avant la reprise : écran rallumé seulement une fois la liste vide", async () => {
    await givenToDisabledB();
    b.mock.control({ type: "http", path: "/api/playlist/widget/*", method: "DELETE", status: 500, skip: 1, times: 1 });
    expect(await run("general")).toBe(true);
    expect(await shown()).toHaveLength(1);
    expect(await events()).toEqual([]);
    await setActive(b.ids.B, true);
    const createEvent = b.deps.xibo.createScheduleEvent.bind(b.deps.xibo);
    const listWhenLit: number[][] = [];
    b.deps.xibo.createScheduleEvent = async (...args) => {
      // L'autre écran de B est aussi remis en service : seul celui reçu de A compte ici.
      if (args[0].displayGroupIds.includes((await screen()).xiboDisplayGroupId!)) listWhenLit.push(await shown());
      return createEvent(...args);
    };
    await recheck(2);
    expect(listWhenLit).toEqual([[]]);
    expect(await shown()).toEqual([]);
    expect(await events()).toHaveLength(1);
    expect((await stateOf(b.ids.B)).status).not.toBe("succeeded");
  });

  it("éléments déjà retirés à la main pendant le nettoyage (introuvables) : pas une erreur", async () => {
    await givenToDisabledB();
    const original = b.deps.xibo.deleteWidget.bind(b.deps.xibo);
    b.deps.xibo.deleteWidget = async (id) => {
      b.mock.state.widgets.delete(id);
      return original(id);
    };
    await drain();
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "succeeded" });
    expect(await shown()).toEqual([]);
  });

  it("liste supprimée dans Xibo : rien à vider, aucune liste recréée pendant l'arrêt", async () => {
    await givenToDisabledB();
    b.mock.state.playlists.delete((await screen()).xiboPlaylistId!);
    const count = b.mock.state.playlists.size;
    await drain();
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "succeeded" });
    expect(b.mock.state.playlists.size).toBe(count);
    expect(await events()).toEqual([]);
  });
});

describe("QA T60 : « Relancer l'arrêt » après un nettoyage raté", () => {
  const retry = () => retryClientStop(b.ctx.admin, b.ids.B, { data, now: b.deps.now() });

  it("échec définitif : fiche « incomplet » ; relance pendant la panne : encore incomplet ; Xibo revenu : arrêté, liste vide, client toujours désactivé", async () => {
    await givenToDisabledB();
    deletesFail();
    await recheck(12);
    const failed = await lastPrepare(b.ids.B);
    expect(failed.status).toBe("failed");
    expect(prepareJobView(failed, "fr", { clientActive: false })).toMatchObject({ kind: "suspend", state: "failed" });
    expect(await sheet(b.ids.B)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(await events()).toEqual([]);

    await retry();
    expect(await sheet(b.ids.B)).toMatchObject({ kind: "stopping", canRetryStop: false });
    await recheck(12);
    expect(await sheet(b.ids.B)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(await shown()).toHaveLength(2);

    b.mock.clearFaults();
    await retry();
    await drain();
    const done = await lastPrepare(b.ids.B);
    expect(done.status).toBe("succeeded");
    expect(prepareJobView(done, "fr", { clientActive: false })).toMatchObject({ kind: "suspend", state: "succeeded" });
    expect(await sheet(b.ids.B)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await openAlerts("job_failed")).toEqual([]);
    expect(await shown()).toEqual([]);
    expect(await events()).toEqual([]);
    expect(await retry()).toEqual({ status: "notNeeded" });
  });

  it("échec définitif puis écran donné à C : la fiche de B finit « arrêté », C n'a rien de A", async () => {
    await givenToDisabledB();
    deletesFail();
    await recheck(12);
    expect((await sheet(b.ids.B)).kind).toBe("stopFailed");
    b.mock.clearFaults();
    await assignTo(C.id);
    await drain();
    expect((await sheet(b.ids.B)).kind).not.toBe("stopFailed");
    expect(await shown()).toEqual([]);
    expect(await events()).toHaveLength(1);
    expect(await retry()).toEqual({ status: "notNeeded" });
    expect(await events()).toHaveLength(1);
  });

  it("diffusion permanente partagée avec un autre écran : rien de retiré, alerte ; corrigée à la main puis relancée : liste vide", async () => {
    await givenToDisabledB();
    const [always] = await events();
    const before = [...always!.displayGroupIds];
    always!.displayGroupIds.push(9_999);
    await drain();
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "failed", error: SUSPEND_BLOCKED });
    expect(await openAlerts(PREPARE_SCREEN_ALERT)).not.toEqual([]);
    expect(await sheet(b.ids.B)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(await shown()).toHaveLength(2);
    (await events())[0]!.displayGroupIds = before;
    await retry();
    await drain();
    expect(await sheet(b.ids.B)).toMatchObject({ kind: "stopped" });
    expect(await shown()).toEqual([]);
    expect(await events()).toEqual([]);
  });
});

describe("QA T60 : écran qui change de main pendant l'arrêt", () => {
  it("nettoyage à moitié fait, écran donné à C qui publie ; B réactivé puis redésactivé : la liste de C ne bouge pas", async () => {
    const half = await givenToDisabledB();
    b.mock.control({ type: "http", path: "/api/playlist/widget/*", method: "DELETE", status: 500, skip: 1, times: 1 });
    await run("general");
    expect((await job(half)).status).toBe("pending");
    await published([await make("image", C.id), await make("image", C.id)], C.id);
    const mine = await widgetRows();
    const [always] = await events();
    for (const active of [true, false, true, false]) {
      await setActive(b.ids.B, active);
      await recheck();
    }
    // Vieille tâche de B remise de force « à faire », B désactivé : « pas concerné ».
    await b.handle.db.update(jobs).set({ status: "pending", runAfter: new Date(0), finishedAt: null }).where(eq(jobs.id, half));
    await drain();
    expect((await job(half)).status).toBe("succeeded");
    expect(await widgetRows()).toEqual(mine);
    expect((await events()).map((e) => e.eventId)).toEqual([always!.eventId]);
    expect((await stateOf(C.id)).status).toBe("succeeded");
  });

  it("écran passé à C entre deux retraits : la tâche de B s'arrête net, le reste est l'affaire de C", async () => {
    const task = await givenToDisabledB(["image", "image", "image"]);
    const original = b.deps.xibo.deleteWidget.bind(b.deps.xibo);
    let calls = 0;
    b.deps.xibo.deleteWidget = async (...args) => {
      await original(...args);
      if ((calls += 1) === 1) await b.handle.db.update(screens).set({ clientId: C.id }).where(eq(screens.id, b.ids.screen1));
    };
    expect(await run("general")).toBe(true);
    expect(calls).toBe(1);
    expect(await job(task)).toMatchObject({ status: "failed" });
    expect(await shown()).toHaveLength(2);
  });

  it("écran libéré avant le passage de l'arrêt, puis B réactivé : liste vide, rien de B ni de A ne revient", async () => {
    await givenToDisabledB();
    await unassignScreen(b.ctx.admin, b.ids.screen1, storage());
    await drain();
    expect(await lastPrepare(null)).toMatchObject({ status: "succeeded" });
    expect(await shown()).toEqual([]);
    // Écran libéré : sa diffusion permanente (liste vide) est gardée pour la prochaine attribution.
    const kept = await events();
    expect((await sheet(b.ids.B)).kind).not.toBe("stopFailed");
    await setActive(b.ids.B, true);
    await drain();
    expect(await shown()).toEqual([]);
    expect(await events()).toEqual(kept);
  });

  it("un autre écran de B, déjà publié : sa liste reste, seul l'écran reçu de A est vidé", async () => {
    await unowned(b.ids.screen2);
    await assignTo(b.ids.B, b.ids.screen2);
    await drain();
    await setList([await make("image", b.ids.B), await make("video", b.ids.B)], b.ids.B, b.ids.screen2);
    b.mock.control({ type: "displayOnline", displayId: 2 });
    await publish(b.ids.B, b.ids.screen2);
    await publicationDone(b.ids.B, b.ids.screen2);
    const before = await widgetRows(b.ids.screen2);
    expect(before).toHaveLength(2);
    await givenToDisabledB();
    await drain();
    expect(await shown()).toEqual([]);
    expect(await widgetRows(b.ids.screen2)).toEqual(before);
    expect(await events(b.ids.screen2)).toEqual([]);
    expect(await sheet(b.ids.B)).toMatchObject({ kind: "stopped" });
  });
});

describe("QA T60 : désactivations répétées", () => {
  const PLANS = ["0", "010", "01010", "0.1.0", "0.10", "01.0", "0.1.0.1.0"];
  it.each(PLANS.flatMap((p) => [p, `${p}1`]))("B : %s (0 = désactivé, 1 = réactivé, point = tâches faites) : rien de A, à l'antenne seulement si actif", async (plan) => {
    await unowned();
    await published([await make("video", b.ids.A)], b.ids.A);
    await assignTo(b.ids.B);
    for (const step of plan) {
      if (step !== ".") await setActive(b.ids.B, step === "1");
      else {
        await drain();
        expect(await shown()).toEqual([]);
      }
    }
    await drain();
    expect(await shown()).toEqual([]);
    expect(await events()).toHaveLength(plan.endsWith("1") ? 1 : 0);
    expect((await stateOf(b.ids.B)).status).not.toBe("succeeded");
  });
});

describe("QA T60 : le client désactivé garde sa propre liste", () => {
  it("vidéo en version longue, liste changée sans « Publier », contenu étranger glissé dans Xibo : seule la version longue reste, même après réactivation", async () => {
    await unowned();
    const video = await make("video", b.ids.A);
    await published([video], b.ids.A);
    const before = await widgetRows();
    expect(before.map((w) => w.mediaIds)).toEqual([[loopOf(video.id)]]);
    await setList([await make("video", b.ids.A), await make("image", b.ids.A)], b.ids.A);
    const foreign = await make("image", b.ids.B);
    await b.xibo.assignMediaToPlaylist((await screen()).xiboPlaylistId!, { mediaIds: [foreign.xiboMediaId], useDuration: true, duration: 10 });
    for (let i = 0; i < 3; i++) {
      await setActive(b.ids.A, false);
      await drain();
      expect(await widgetRows()).toEqual(before);
      expect(await events()).toEqual([]);
      await setActive(b.ids.A, true);
      await drain();
      expect(await widgetRows()).toEqual(before);
      expect(await events()).toHaveLength(1);
    }
    expect((await stateOf(b.ids.A)).status).toBe("succeeded");
  });

  it("écran hors ligne : liste vidée, synchronisation sautée, aucune demande envoyée à l'écran", async () => {
    await givenToDisabledB();
    offline();
    let collects = 0;
    b.deps.xibo.collectNow = async () => {
      collects += 1;
    };
    await drain();
    const done = await lastPrepare(b.ids.B);
    expect(done.status).toBe("succeeded");
    expect(done.steps.map((s) => s.status)).toEqual(["succeeded", "skipped"]);
    expect(collects).toBe(0);
    expect(await shown()).toEqual([]);
    expect(await events()).toEqual([]);
  });

  /** B a publié `list`, l'écran n'a pas fini de télécharger. */
  async function waitingB(list: readonly Made[]) {
    await unowned();
    await published([await make("image", b.ids.A)], b.ids.A);
    await assignTo(b.ids.B);
    await drain();
    await setList(list, b.ids.B);
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
    const id = await publish(b.ids.B);
    await drain();
    expect((await job(id)).payload).toHaveProperty(PUBLISH_WAIT_KEY);
    expect((await job(id)).payload).toHaveProperty(PUBLISH_SENT_KEY);
    return id;
  }
  /** Fait passer les préparations (ou arrêts) demandées, avant le réveil de la publication. */
  async function runPrepare() {
    for (let i = 0; i < 5 && (await lastPrepare(b.ids.B)).status === "pending"; i++) await run("general");
  }
  const downloaded = () => b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1, hold: false });

  it.each([
    ["rien touché", false],
    ["un élément envoyé retiré à la main pendant l'arrêt", true],
  ])("publication de B en plein téléchargement, arrêt puis réactivation avant son réveil (%s) : « Publié » seulement avec toute la liste", async (_label, removed) => {
    const list = [await make("image", b.ids.B), await make("image", b.ids.B)];
    const id = await waitingB(list);
    await setActive(b.ids.B, false);
    await runPrepare();
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "succeeded" });
    expect((await job(id)).payload).toHaveProperty(PUBLISH_SENT_KEY);
    if (removed) await b.xibo.deleteWidget((await widgetRows())[0]!.widgetId);
    await setActive(b.ids.B, true);
    await runPrepare();
    const { payload } = await job(id);
    expect(PUBLISH_SENT_KEY in payload).toBe(!removed);
    expect(PUBLISH_WAIT_KEY in payload).toBe(!removed);
    downloaded();
    await publicationDone(b.ids.B);
    expect(await job(id)).toMatchObject({ status: "succeeded" });
    expect(await shown()).toEqual(list.map((m) => m.xiboMediaId));
  });

  it("publication de B en attente, écran repris par C pendant l'arrêt : elle ne dit jamais « Publié », C n'a rien de B", async () => {
    const id = await waitingB([await make("image", b.ids.B)]);
    await setActive(b.ids.B, false);
    await assignTo(C.id);
    downloaded();
    await recheck(2);
    expect((await job(id)).status).toBe("failed");
    expect(await shown()).toEqual([]);
    expect((await stateOf(C.id)).status).not.toBe("succeeded");
  });

  it("publication de B en attente et arrêt raté d'abord (liste illisible) : elle dit « client désactivé », sa liste reste", async () => {
    const list = [await make("image", b.ids.B)];
    const id = await waitingB(list);
    await setActive(b.ids.B, false);
    b.mock.control({ type: "http", path: "/api/playlist", method: "GET", status: 500, times: 2 });
    downloaded();
    await recheck(4);
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "succeeded" });
    const { status, error } = await job(id);
    // Liste déjà partie et écran à jour, ou client désactivé : jamais un renvoi.
    expect(["succeeded", "failed"]).toContain(status);
    if (status === "failed") expect(error).toBe(PUBLISH_CLIENT_INACTIVE);
    expect(await shown()).toEqual(list.map((m) => m.xiboMediaId));
    expect(await events()).toEqual([]);
  });
});

describe("QA T60 : campagne et diffusion express du client désactivé", () => {
  it("leurs contenus dans Xibo ne sont pas touchés par le nettoyage de la liste ; réactivé, la campagne revient, l'express non, la liste publiée est là", async () => {
    await unowned();
    await published([await make("image", b.ids.A)], b.ids.A);
    const now = b.deps.now();
    const day = (ms: number) => new Date(now.getTime() + ms).toISOString().slice(0, 10);
    const promo = await make("image", b.ids.A);
    await createCampaign(
      b.ctx.a,
      { name: "Happy hour", frequency: "daily", allDay: true, startTime: null, endTime: null, startDate: day(-2 * DAY), endDate: day(30 * DAY), mode: "replace", mediaIds: [promo.id], screenIds: [b.ids.screen1] },
      { data, now },
    );
    await drain();
    await createExpressBroadcast(b.ctx.a, { mediaId: promo.id, screenIds: [b.ids.screen1], endsAt: new Date(now.getTime() + DAY / 2) }, { data, now });
    await drain();
    expect(await events()).toHaveLength(3);
    const own = await widgetRows();
    await setList([await make("image", b.ids.A)], b.ids.A);

    const removed: number[] = [];
    const original = b.deps.xibo.deleteWidget.bind(b.deps.xibo);
    b.deps.xibo.deleteWidget = async (id) => {
      removed.push(id);
      return original(id);
    };
    await setActive(b.ids.A, false);
    await recheck();
    expect(await events()).toEqual([]);
    expect(await widgetRows()).toEqual(own);
    await setActive(b.ids.A, true);
    await recheck();
    expect(removed).toEqual([]);
    expect(await widgetRows()).toEqual(own);
    expect((await events()).map((e) => e.isPriority > 0 ? "priorité" : "normal")).toHaveLength(2);
  });
});
