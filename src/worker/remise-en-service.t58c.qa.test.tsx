// QA T58c : remise en service d'un écran (client désactivé puis réactivé, écran
// attribué, libéré, rendu). On cherche un contenu d'un ANCIEN client resté dans
// Xibo, un écran noir à tort, un faux « Publié », et on lit la vraie page du
// commerçant. Vrai worker à deux files, Xibo simulé, faux ffmpeg, aucune date fixe.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, desc, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, ValidationError, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { addScreenItem, discardScreenChanges, getPublicationState, getScreenContent, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import type { XiboWidget } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_WAIT_KEY } from "./jobs/publish";
import { PUBLISH_SENT_KEY, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const session = vi.hoisted(() => ({ handle: undefined as unknown, value: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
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
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => session.handle,
}));
vi.mock("@/server/auth/next", async (importOriginal) => {
  const current = async () => session.value;
  return {
    ...(await importOriginal<typeof import("@/server/auth/next")>()),
    getCurrentSession: current,
    requireSession: current,
    requireClientSpace: current,
  };
});

const SOURCE_S = 2;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;
let offset = 0;
/** Déforme les widgets lus dans Xibo (réponse inattendue du vrai Xibo). */
let alterWidget: ((w: XiboWidget) => XiboWidget) | null = null;
/** Vérification faite juste après chaque tâche. */
let afterRun: () => Promise<void> = async () => undefined;

beforeEach(async () => {
  offset = 0;
  alterWidget = null;
  afterRun = async () => undefined;
  b = await createBench({ publishPollMs: 10, publishInlineWaitMs: 30, publishRecheckMs: 60_000, offlineAfterMinutes: 7 * 24 * 60 }, { collectDelayMs: 0 });
  session.handle = b.handle;
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t58c-qa-"));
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
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignTo("A");
  await drain();
});
afterEach(async () => {
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

// --- Actions -------------------------------------------------------------------

function deps() {
  if (!alterWidget) return b.deps;
  const alter = alterWidget;
  const xibo = new Proxy(b.deps.xibo, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      if (prop !== "listPlaylists") return value.bind(target);
      return async (...args: Parameters<typeof target.listPlaylists>) =>
        (await target.listPlaylists(...args)).map((p) => ({ ...p, widgets: p.widgets?.map(alter) }));
    },
  });
  return { ...b.deps, xibo };
}
async function run(queue: JobQueue) {
  const done = await runNextJob(deps(), handlers, { queue });
  if (done) await afterRun();
  return done;
}
async function drain(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
const later = () => b.shift((offset += b.deps.config.waitingRecheckMs + 61_000));
/**
 * L'écran simulé a fini de télécharger (T75b). Il met 30 ms de temps réel après la
 * demande, quelle que soit la charge de la machine : sans l'attendre, l'unique
 * contrôle qui suit peut arriver trop tôt, et la publication « attend » encore.
 */
const downloaded = () =>
  vi.waitFor(() => expect(b.mock.state.displays.get(1)!.mediaInventoryStatus, "écran à jour").toBe(1), { timeout: 10_000, interval: 5 });
async function recheck() {
  later();
  await drain();
}
type Owner = "A" | "B";
const setActive = (active: boolean, who: Owner = "A") => setClientActive(b.ctx.admin, b.ids[who], active, { data, now: b.deps.now() });
async function offAndOn() {
  for (const active of [false, true]) {
    await setActive(active);
    await drain();
  }
}
const storage = () => ({ data, storageDir: b.deps.config.storageDir });
const assignTo = async (who: Owner) => {
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids[who], "Vitrine", storage());
};
const free = async () => {
  await unassignScreen(b.ctx.admin, b.ids.screen1, storage());
};
const online = () => b.mock.control({ type: "displayOnline", displayId: 1 });
const offline = () => b.mock.control({ type: "displayOffline", displayId: 1 });
const ctxOf = (who: Owner) => (who === "A" ? b.ctx.a : b.ctx.b);
async function setList(list: readonly Made[], who: Owner = "A") {
  for (const item of await data.screenItems.list(ctxOf(who), b.ids.screen1)) await removeScreenItem(ctxOf(who), item.id, data);
  for (const m of list) await addScreenItem(ctxOf(who), b.ids.screen1, { mediaId: m.id }, data);
}
const publish = async (who: Owner = "A") => (await requestPublish(ctxOf(who), b.ids.screen1, data)).job.id;
async function published(list: readonly Made[], who: Owner = "A") {
  await setList(list, who);
  const id = await publish(who);
  await drain();
  await downloaded();
  await recheck();
  expect(await state(who)).toMatchObject({ status: "succeeded" });
  expect(await shown()).toEqual(await expected(list));
  return id;
}

// --- Lectures --------------------------------------------------------------------

const state = (who: Owner = "A") => getPublicationState(ctxOf(who), b.ids.screen1, data);
const pending = async () => (await getScreenContent(b.ctx.a, b.ids.screen1, data)).pendingChanges;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async () => (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
const lastJob = async (type: "prepare_screen" | "publish") =>
  (await b.handle.db.select().from(jobs).where(and(eq(jobs.type, type))).orderBy(desc(jobs.createdAt), desc(jobs.id))).find(
    (j) => j.payload.screenId === b.ids.screen1,
  );
async function widgetRows() {
  const { xiboPlaylistId } = await screen();
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === xiboPlaylistId).sort((x, y) => x.displayOrder - y.displayOrder);
}
const shown = async () => (await widgetRows()).map((w) => w.mediaIds[0]!);
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;
/** Médias Xibo attendus pour une liste : une vidéo seule passe avec sa version longue. */
async function expected(list: readonly { id: string; xiboMediaId: number | null; type: string }[]) {
  if (list.length === 1 && list[0]!.type === "video") return [loopOf(list[0]!.id)];
  return list.map((m) => m.xiboMediaId);
}
async function publishedList() {
  const rows = await b.handle.db.select().from(media);
  return ((await screen()).publishedItems ?? []).map((p) => rows.find((m) => m.id === p.mediaId)!);
}
/** Nom des propriétaires des médias présents dans la playlist Xibo de l'écran. */
async function ownersInXibo(): Promise<string[]> {
  const rows = await b.handle.db.select().from(media);
  const names = new Map(rows.flatMap((m) => [[xiboMediaName(m.id), m.clientId], [xiboLoopMediaName(m.id), m.clientId]]));
  return (await widgetRows()).flatMap((w) => w.mediaIds).map((id) => {
    const owner = names.get(b.mock.state.media.get(id)?.name ?? "");
    return owner === b.ids.A ? "A" : owner === b.ids.B ? "B" : "inconnu";
  });
}

interface Made { id: string; xiboMediaId: number; type: "image" | "video" }
async function make(type: "image" | "video", who: Owner = "A", name = "Ambiance"): Promise<Made> {
  const mimeType = type === "image" ? "image/png" : "video/mp4";
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids[who], name, type, sizeBytes: 12_000, mimeType, durationMs: type === "video" ? SOURCE_S * 1000 : null })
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
  return { id: row!.id, xiboMediaId, type };
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
async function screenPage(locale: "fr" | "en" = "fr") {
  session.value = {
    sessionId: "qa",
    user: { id: b.ctx.a.userId, email: "qa@example.com", name: "QA", role: b.ctx.a.role, locale },
    ctx: b.ctx.a,
    client: { id: b.ids.A, name: "Le Comptoir" },
    actingAs: false,
  };
  const Page = (await import("@/app/(client)/ecrans/[id]/page")).default;
  const html = renderToStaticMarkup(
    (await Page({ params: Promise.resolve({ id: b.ids.screen1 }), searchParams: Promise.resolve({}) } as never)) as ReactElement,
  );
  return decode(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
}

// --- Tests ------------------------------------------------------------------------

describe("QA T58c : aucun contenu d'un ancien client", () => {
  const LISTS: Record<string, () => Promise<Made[]>> = {
    image: async () => [await make("image")],
    "vidéo avec version longue": async () => [await make("video")],
    "plusieurs éléments, dont un en double": async () => {
      const twice = await make("image");
      return [twice, await make("video"), twice];
    },
  };
  const PATHS: Record<string, (() => Promise<void>)[]> = {
    "A → B": [() => assignTo("B")],
    "A → libre → B": [free, () => assignTo("B")],
    "A → B → A": [() => assignTo("B"), () => assignTo("A")],
    "A → libre → A": [free, () => assignTo("A")],
  };
  const cases = Object.keys(LISTS).flatMap((l) => Object.keys(PATHS).flatMap((p) => [true, false].map((each) => [l, p, each] as const)));

  it.each(cases)("%s, %s (tâches faites entre chaque étape : %s) : playlist vide, rien de dit « publié », et rien ne revient ensuite", async (kind, route, each) => {
    await published(await LISTS[kind]!());
    await setList([await make("video")]);
    for (const step of PATHS[route]!) {
      await step();
      if (each) await drain();
    }
    await drain();
    expect(await shown()).toEqual([]);
    expect((await screen()).publishedItems).toBeNull();
    // Relances : préparation refaite, puis client désactivé et réactivé.
    const who = (await screen()).clientId === b.ids.A ? "A" : "B";
    await assignTo(who);
    await drain();
    await setActive(false, who);
    await drain();
    await setActive(true, who);
    await drain();
    await recheck();
    expect(await shown()).toEqual([]);
  });

  it("A désactivé avec une liste publiée, écran donné à B, A réactivé : rien de A, et la liste de B reste", async () => {
    await published([await make("image"), await make("video")]);
    await setList([await make("image")]);
    await setActive(false);
    await drain();
    await assignTo("B");
    await drain();
    expect(await shown()).toEqual([]);
    const mine = [await make("video", "B")];
    await published(mine, "B");
    await setActive(true);
    await drain();
    await recheck();
    expect(await shown()).toEqual(await expected(mine));
    expect(await ownersInXibo()).toEqual(["B"]);
  });

  it("écran donné à B, B désactivé avant que Xibo soit nettoyé : rien de A n'est programmé sur l'écran, et tout part dès que B revient", async () => {
    await published([await make("image"), await make("video")]);
    await setList([await make("image")]);
    await assignTo("B");
    await setActive(false, "B");
    await drain();
    const group = (await screen()).xiboDisplayGroupId!;
    const events = () => [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group));
    expect(events()).toEqual([]);
    // Écran rallumé par la réactivation : au moment où un événement revient, la playlist est déjà vide.
    let leaks = 0;
    const tick = setInterval(() => {
      if (events().length > 0 && [...b.mock.state.widgets.values()].some((w) => w.playlistId === playlistId)) leaks += 1;
    }, 1);
    const playlistId = (await screen()).xiboPlaylistId;
    await setActive(true, "B");
    await drain();
    clearInterval(tick);
    expect(leaks).toBe(0);
    expect(events().length).toBeGreaterThan(0);
    expect(await shown()).toEqual([]);
  });

  it("vieilles tâches de A (préparation, publication réussie) remises de force « à faire » quand l'écran est à B : rien de A, la liste publiée de B reste", async () => {
    await published([await make("video")]);
    await setList([await make("image")]);
    await offAndOn();
    const old = [await lastJob("prepare_screen"), await lastJob("publish")].map((j) => j!.id);
    await assignTo("B");
    await drain();
    const mine = [await make("image", "B"), await make("image", "B")];
    await published(mine, "B");
    await setList([await make("image", "B")], "B");
    for (const id of old) {
      expect((await job(id)).clientId).toBe(b.ids.A);
      await b.handle.db.update(jobs).set({ status: "pending", runAfter: new Date(0), finishedAt: null }).where(eq(jobs.id, id));
    }
    await drain();
    await recheck();
    for (const id of old) expect((await job(id)).status).toBe("failed");
    expect(await shown()).toEqual(await expected(mine));
  });

  it("publication de A en attente, A → B → A sans laisser passer une seule tâche : jamais « Publié » sur un écran vidé", async () => {
    await published([await make("image")]);
    await setList([await make("image")]);
    offline();
    const old = await publish();
    await drain();
    expect(await job(old)).toMatchObject({ status: "waiting" });
    await assignTo("B");
    await assignTo("A");
    online();
    await drain();
    await recheck();
    expect((await job(old)).status).not.toBe("succeeded");
    expect(await shown()).toEqual([]);
    expect((await state()).status).not.toBe("succeeded");
  });

  it("Xibo en panne pendant l'attribution à B (chaque coupure possible) : après le retour, rien de A", async () => {
    for (let skip = 0; skip < 14; skip += 2) {
      await published([await make("image"), await make("image")]);
      await setList([await make("image")]);
      await assignTo("B");
      b.mock.control({ type: "http", path: "/api/*", status: 500, skip, times: 2 });
      await drain();
      b.mock.clearFaults();
      for (let i = 0; i < 4; i++) await recheck();
      expect({ skip, status: (await lastJob("prepare_screen"))!.status, shown: await shown() }).toEqual({ skip, status: "succeeded", shown: [] });
      await assignTo("A");
      await drain();
    }
  });
});

describe("QA T58c : la liste publiée survit à la remise en service", () => {
  it.each([
    ["image", ["image"]],
    ["vidéo avec version longue", ["video"]],
    ["trois éléments", ["image", "video", "image"]],
  ] as const)("%s : client désactivé et réactivé trois fois, puis publier ; aucun doublon", async (_label, types) => {
    const first: Made[] = [];
    for (const t of types) first.push(await make(t));
    await published(first);
    const before = await widgetRows();
    const next = [await make("video")];
    await setList(next);
    for (let i = 0; i < 3; i++) {
      await offAndOn();
      expect(await widgetRows()).toEqual(before);
    }
    expect(await state()).toMatchObject({ status: "succeeded" });
    await published(next);
    expect(await pending()).toBe(0);
    expect((await reconcileScreens(b.deps, { screenIds: [b.ids.screen1] })).drifts).toBe(0);
  });

  it.each([
    ["500", { status: 500, times: 2 }],
    ["délai dépassé", { delayMs: 1_500, times: 2 }],
    ["jeton expiré", { status: 401, times: 1 }],
  ] as const)("Xibo en panne (%s) au milieu de la remise en service, puis nouvel essai : la liste publiée est là", async (_label, fault) => {
    const first = [await make("image"), await make("video")];
    await published(first);
    const before = await widgetRows();
    await setList([await make("image")]);
    const skips = "delayMs" in fault ? [4] : [0, 3, 6, 9, 12, 15];
    for (const skip of skips) {
      await setActive(false);
      await drain();
      await setActive(true);
      b.mock.control({ type: "http", path: "/api/*", ...fault, skip });
      await drain();
      b.mock.clearFaults();
      for (let i = 0; i < 4; i++) await recheck();
      const { status, error } = (await lastJob("prepare_screen"))!;
      expect({ skip, status, error }).toEqual({ skip, status: "succeeded", error: null });
      expect(await widgetRows()).toEqual(before);
    }
  });

  it("panne au retrait d'un élément en trop : nouvel essai, l'élément part, la liste publiée reste", async () => {
    const first = [await make("image"), await make("image")];
    await published(first);
    const extra = await make("image");
    await b.deps.xibo.assignMediaToPlaylist((await screen()).xiboPlaylistId!, { mediaIds: [extra.xiboMediaId], useDuration: true, duration: 10 });
    await setList([await make("video")]);
    await setActive(false);
    await drain();
    await setActive(true);
    b.mock.control({ type: "http", path: "/api/playlist/widget/*", method: "DELETE", status: 500, times: 1 });
    await drain();
    for (let i = 0; i < 3; i++) await recheck();
    expect(await shown()).toEqual(await expected(first));
  });

  it("même média publié deux fois, l'un des deux retiré du brouillon : les deux passent encore ; annuler puis republier n'ajoute rien", async () => {
    const twice = await make("image");
    await published([twice, twice]);
    const before = await widgetRows();
    const list = await data.screenItems.list(b.ctx.a, b.ids.screen1);
    await removeScreenItem(b.ctx.a, list[0]!.id, data);
    await offAndOn();
    expect(await widgetRows()).toEqual(before);
    await discardScreenChanges(b.ctx.a, b.ids.screen1, data);
    expect(await pending()).toBe(0);
    await publish();
    await drain();
    await downloaded();
    await recheck();
    expect(await state()).toMatchObject({ status: "succeeded" });
    expect((await widgetRows()).map((w) => w.widgetId)).toEqual(before.map((w) => w.widgetId));
  });

  it("liste vidée sans « Publier » : l'écran garde ce qui est publié ; « Annuler » puis « Publier » : même liste", async () => {
    const first = [await make("video")];
    await published(first);
    const before = await widgetRows();
    await setList([]);
    await offAndOn();
    expect(await widgetRows()).toEqual(before);
    await discardScreenChanges(b.ctx.a, b.ids.screen1, data);
    await published(first);
    expect(await widgetRows()).toHaveLength(1);
  });
});

describe("QA T58c : réponses inattendues de Xibo (`mediaIds`)", () => {
  it.each([
    ["absent", () => undefined, false],
    ["vide", () => [], false],
    ["en texte", (ids: number[]) => ids.map(String), true],
    ["avec un deuxième numéro inconnu", (ids: number[]) => [...ids, 999_999], false],
    ["avec le même numéro deux fois", (ids: number[]) => [...ids, ...ids], true],
  ] as const)("numéros du média %s : jamais de plantage ; publication en attente jamais « Publié » pour un écran vidé", async (_label, change, kept) => {
    const first = [await make("image")];
    await published(first);
    offline();
    const id = await publish();
    await drain();
    expect(await job(id)).toMatchObject({ status: "waiting" });
    await setList([await make("video")]);
    alterWidget = (w) => ({ ...w, mediaIds: change(w.mediaIds as number[]) as never });
    await offAndOn();
    alterWidget = null;
    expect((await lastJob("prepare_screen"))!.status).toBe("succeeded");
    expect(await shown()).toEqual(kept ? await expected(first) : []);
    const { payload } = await job(id);
    if (kept) expect(payload).toHaveProperty(PUBLISH_SENT_KEY);
    else expect([PUBLISH_SENT_KEY in payload, PUBLISH_WAIT_KEY in payload]).toEqual([false, false]);
    online();
    await recheck();
    await recheck();
    if ((await state()).status === "succeeded") expect(await shown()).toEqual(await expected(await publishedList()));
    expect(await state()).toMatchObject({ status: "succeeded" });
  });
});

describe("QA T58c : publication en attente, playlist Xibo différente", () => {
  it.each(["élément retiré", "playlist supprimée", "élément ajouté"] as const)("%s à la main pendant l'attente, puis désactivé, réactivé : « Publié » seulement avec la bonne liste", async (what) => {
    const list = [await make("image"), await make("image")];
    await setList(list);
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
    const id = await publish();
    await drain();
    expect((await job(id)).payload).toHaveProperty(PUBLISH_WAIT_KEY);
    const playlistId = (await screen()).xiboPlaylistId!;
    if (what === "élément retiré") await b.deps.xibo.deleteWidget((await widgetRows())[1]!.widgetId);
    else if (what === "élément ajouté") {
      await b.deps.xibo.assignMediaToPlaylist(playlistId, { mediaIds: [(await make("image")).xiboMediaId], useDuration: true, duration: 10 });
    } else {
      for (const w of await widgetRows()) b.mock.state.widgets.delete(w.widgetId);
      b.mock.state.playlists.delete(playlistId);
    }
    let lies = 0;
    afterRun = async () => {
      if ((await state()).status !== "succeeded") return;
      if (JSON.stringify(await shown()) !== JSON.stringify(list.map((m) => m.xiboMediaId))) lies += 1;
    };
    await offAndOn();
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1, hold: false });
    await recheck();
    await recheck();
    expect(lies).toBe(0);
    expect(await state()).toMatchObject({ status: "succeeded" });
    expect(await shown()).toEqual(await expected(list));
  });
});

describe("QA T58c : ce que lit le commerçant", () => {
  it.each(["fr", "en"] as const)("cas principal (%s) : « Publié », modifications à publier annoncées, et l'écran montre bien la liste publiée", async (locale) => {
    const first = [await make("image", "A", "Menu du midi")];
    await published(first);
    await setList([await make("video", "A", "Soirée jazz")]);
    const before = await screenPage(locale);
    await offAndOn();
    const after = await screenPage(locale);
    expect(after).toContain(locale === "fr" ? "Publié : l'affichage est confirmé par une capture de l'écran." : "Published");
    expect(after).toContain("Soirée jazz");
    expect(await pending()).toBeGreaterThan(0);
    expect(after).toMatch(locale === "fr" ? /modifications? pas encore publiée/ : /unpublished changes?/);
    expect(after.length).toBeGreaterThan(before.length / 2);
    expect(await shown()).toEqual(await expected(first));
    await publish();
    await recheck();
    expect(await screenPage(locale)).not.toMatch(locale === "fr" ? /modifications? pas encore publiée/ : /unpublished changes?/);
  });
});

/** Suite d'actions tirée au hasard, mais toujours la même pour une graine donnée. */
function randomFrom(seed: number) {
  let s = seed;
  return (n: number) => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}
const SEEDS = Array.from({ length: Number(process.env.QA_GRAINES ?? 6) }, (_, i) => i + 1 + Number(process.env.QA_DEPART ?? 0));

describe("QA T58c : changements de client, d'état et pannes au hasard (graines fixes)", () => {
  it.each(SEEDS)("graine %i : après chaque préparation réussie, rien d'un autre client ; « Publié » seulement avec la bonne liste", async (seed) => {
    const pick = randomFrom(seed);
    const pool = {
      A: [await make("image"), await make("video"), await make("image"), await make("video")],
      B: [await make("image", "B"), await make("video", "B"), await make("image", "B")],
    };
    const trace: string[] = [];
    const owner = async (): Promise<Owner | null> => {
      const { clientId } = await screen();
      return clientId === b.ids.A ? "A" : clientId === b.ids.B ? "B" : null;
    };
    /** Refus métier lisible (écran en préparation, client désactivé…) : l'action n'a pas lieu. */
    const attempt = async (action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        trace.push("(refusé)");
      }
    };
    const seen = new Set<string>();
    afterRun = async () => {
      const who = await owner();
      const prepared = await lastJob("prepare_screen");
      // Client désactivé aussi (T60) : sa tâche d'arrêt retire ce qui reste d'un ancien client.
      if (prepared?.status === "succeeded" && prepared.clientId === (await screen()).clientId) {
        expect((await ownersInXibo()).filter((o) => o !== who), trace.join(" > ")).toEqual([]);
      }
      if (!who) return;
      const [latest] = await data.jobs.latestPerScreen(ctxOf(who), "publish", [b.ids.screen1]);
      if (latest?.status !== "succeeded" || seen.has(latest.id)) return;
      seen.add(latest.id);
      const list = await publishedList();
      const inXibo = await shown();
      const ok = [await expected(list), list.map((m) => m.xiboMediaId)].some((l) => JSON.stringify(l) === JSON.stringify(inXibo));
      expect({ ok, inXibo }, `Xibo ≠ publié : ${trace.join(" > ")}`).toMatchObject({ ok: true });
    };
    const ACTIONS: Record<string, () => Promise<unknown> | void> = {
      "écran à A": () => attempt(() => assignTo("A")),
      "écran à B": () => attempt(() => assignTo("B")),
      "écran libre": () => attempt(free),
      liste: async () => {
        const who = await owner();
        if (who) await setList(Array.from({ length: 1 + pick(3) }, () => pool[who][pick(pool[who].length)]!), who);
      },
      annuler: async () => {
        const who = await owner();
        if (who) await attempt(() => discardScreenChanges(ctxOf(who), b.ids.screen1, data));
      },
      publier: async () => {
        const who = await owner();
        if (who) await attempt(() => publish(who));
      },
      "publier ": () => ACTIONS.publier!(),
      "A désactivé": () => setActive(false),
      "A réactivé": () => setActive(true),
      "B désactivé": () => setActive(false, "B"),
      "B réactivé": () => setActive(true, "B"),
      "hors ligne": offline,
      "en ligne": online,
      panne: () => b.mock.control({ type: "http", path: "/api/*", status: 500, skip: pick(12), times: 1 + pick(6) }),
      "fin de panne": () => b.mock.clearFaults(),
      "une seule tâche": async () => {
        later();
        await run(pick(2) === 0 ? "general" : "video");
      },
      reprise: recheck,
      "reprise ": recheck,
      "reprise  ": recheck,
    };
    const names = Object.keys(ACTIONS);
    for (let i = 0; i < 40; i++) {
      const name = names[pick(names.length)]!;
      trace.push(name.trim());
      await ACTIONS[name]!();
    }
    // Tout rétabli : le dernier client publie, sa liste et elle seule est dans Xibo.
    b.mock.clearFaults();
    online();
    for (const who of ["A", "B"] as const) await setActive(true, who);
    for (let i = 0; i < 6; i++) await recheck();
    const last: Owner = (await owner()) ?? "B";
    await assignTo(last);
    await drain();
    expect((await ownersInXibo()).filter((o) => o !== last), trace.join(" > ")).toEqual([]);
    await published([pool[last][0]!, pool[last][1]!], last);
    expect(await ownersInXibo()).toEqual([last, last]);
  });
});
