// QA T58a : ce que disent vraiment les pages (page de l'écran, fiche du client)
// quand un client est désactivé au mauvais moment. Vrai worker (deux files),
// vraies pages, base PGlite, Xibo simulé. Seules la session et la navigation
// de Next sont simulées. Aucune date fixe.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, desc, eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { relancerArret } from "@/app/admin/gestion-actions";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, pauseCampaign } from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "@/worker/jobs/express";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { createPublishHandler } from "@/worker/jobs/publish";
import { PUBLISH_SENT_KEY, PUBLISH_VIDEO_KEY, queueCondition, type JobQueue } from "@/worker/jobs/queues";
import { claimNextJob, runNextJob, type JobHandlers } from "@/worker/jobs/runner";
import { readExpected, reconcileScreens } from "@/worker/reconcile";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";

const state = vi.hoisted(() => ({ handle: undefined as unknown, session: undefined as unknown }));
class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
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
  getSystemDatabase: () => state.handle,
}));
vi.mock("@/server/auth/next", async (importOriginal) => {
  const session = async () => state.session;
  return {
    ...(await importOriginal<typeof import("@/server/auth/next")>()),
    getCurrentSession: session,
    requireSession: session,
    requireClientSpace: session,
    requireAdminSpace: session,
  };
});

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const SOURCE_S = 2;
const REPEATS = 5;
const WAITING = "L'écran est hors ligne : la publication reprendra toute seule dès qu'il se reconnecte.";
const NOT_SENT = "Le contenu n'a pas pu être envoyé.";
/** T59 : publication arrêtée par la désactivation, sans alerte (l'échec ne promet plus « l'équipe Tevee est prévenue »). */
const INTERRUPTED = "La publication a été interrompue par une intervention de l'équipe Tevee. Vous pouvez réessayer avec « Publier sur l'écran ».";
const PUBLISHED = "Publié : l'affichage est confirmé par une capture de l'écran.";

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;
let offset = 0;

const db = () => b.handle.db;
const now = () => b.deps.now();
const advance = (ms: number) => b.shift((offset += ms));
const storage = () => ({ data, storageDir: b.deps.config.storageDir });

beforeEach(async () => {
  offset = 0;
  b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, offlineAfterMinutes: 7 * 24 * 60 });
  state.handle = b.handle;
  data = createDataAccess(db());
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t58a-qa-"));
  const tools = await fakeTools();
  handlers = {
    ...JOB_HANDLERS,
    publish: createPublishHandler({
      tools: async () => tools,
      limits: { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 },
    }),
  };
  for (const [screenId, clientId, name] of [
    [b.ids.screen1, b.ids.A, "Vitrine"],
    [b.ids.screen3, b.ids.A, "Caisse"],
    [b.ids.screen2, b.ids.B, "Comptoir"],
  ] as const) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, clientId, name, storage());
  }
  await drain();
});
afterEach(async () => {
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

/** Faux ffmpeg (note son lancement, échoue si le fichier `echec` existe) et faux ffprobe. */
async function fakeTools(): Promise<MediaTools> {
  const script = async (name: string, body: string) => {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(file, 0o755);
    return file;
  };
  return {
    ffmpeg: await script(
      "ffmpeg",
      `for out; do :; done\nprintf video > "$out"\necho "$out" >> '${dir}/lancements'\n[ ! -f '${dir}/echec' ]`,
    ),
    ffprobe: await script(
      "ffprobe",
      `echo '{"streams":[{"codec_type":"video","codec_name":"mpeg4","width":64,"height":48}],"format":{"duration":"${SOURCE_S * REPEATS}"}}'`,
    ),
    canEncodeH264: true,
  };
}
const ffmpegFails = () => writeFile(path.join(dir, "echec"), "");
const launches = async () =>
  (await readFile(path.join(dir, "lancements"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;

const run = (queue: JobQueue) => runNextJob(b.deps, handlers, { queue });
async function drain(maxRuns = 100) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
async function recheck() {
  advance(b.deps.config.waitingRecheckMs + 1_000);
  await drain();
}
/** Ménage des diffusions express compris, jusqu'à ce qu'il n'y ait plus rien à faire tout de suite. */
async function settle() {
  for (let i = 0; i < 10; i++) {
    const created = await scheduleExpressCleanups(b.deps);
    await drain();
    if (created === 0) return;
  }
  throw new Error("boucle ?");
}
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: now() });
const online = () => b.mock.control({ type: "displayOnline", displayId: 1 });
const offline = () => b.mock.control({ type: "displayOffline", displayId: 1 });
const job = async (id: string) => (await db().select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await db().select().from(screens).where(eq(screens.id, id)))[0]!;
/** Ce que Xibo a programmé sur l'écran, quel que soit le type. */
const eventsOf = async (screenId: string) => {
  const group = (await screen(screenId)).xiboDisplayGroupId!;
  return [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group)).map((e) => e.eventId);
};
const listInXibo = async () => {
  const { xiboPlaylistId } = await screen(b.ids.screen1);
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === xiboPlaylistId).map((w) => w.mediaIds[0]!);
};
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;
const openAlerts = () => db().select({ type: alerts.type, message: alerts.message }).from(alerts).where(eq(alerts.targetId, b.ids.screen1));
const queuesOf = async (id: string) => {
  const found: JobQueue[] = [];
  for (const queue of ["general", "video"] as const) {
    if ((await db().select({ id: jobs.id }).from(jobs).where(and(eq(jobs.id, id), queueCondition(queue)))).length > 0) found.push(queue);
  }
  return found;
};

// --- Pages réellement affichées ---------------------------------------------------

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const visible = (html: string) => decode(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
function openSession(ctx: AccessContext, client: { id: string; name: string } | null, locale: "fr" | "en") {
  state.session = {
    sessionId: "qa",
    user: { id: ctx.userId, email: "qa@example.com", name: "QA", role: ctx.role, locale },
    ctx,
    client,
    actingAs: ctx.role === "admin" && client !== null,
  };
}
async function screenPage(locale: "fr" | "en" = "fr") {
  openSession(b.ctx.a, { id: b.ids.A, name: "Le Comptoir" }, locale);
  const Page = (await import("@/app/(client)/ecrans/[id]/page")).default;
  return visible(
    renderToStaticMarkup(
      (await Page({ params: Promise.resolve({ id: b.ids.screen1 }), searchParams: Promise.resolve({}) } as never)) as ReactElement,
    ),
  );
}
async function clientPage(clientId = b.ids.A, locale: "fr" | "en" = "fr") {
  openSession(b.ctx.admin, null, locale);
  const Page = (await import("@/app/admin/clients/[id]/page")).default;
  const html = renderToStaticMarkup(
    (await Page({ params: Promise.resolve({ id: clientId }), searchParams: Promise.resolve({}) } as never)) as ReactElement,
  );
  return { text: visible(html), retryButton: html.includes('data-testid="relancer-arret"') };
}
async function clickRetryStop() {
  openSession(b.ctx.admin, null, "fr");
  const form = new FormData();
  form.set("clientId", b.ids.A);
  return relancerArret(form).then(
    () => "pas de redirection",
    (e: unknown) => {
      if (e instanceof Redirected) return e.url.split("?")[1];
      throw e;
    },
  );
}

// --- Données ------------------------------------------------------------------------

async function makeMedia(type: "video" | "image", clientId = b.ids.A) {
  const [row] = await db()
    .insert(media)
    .values({
      clientId,
      name: type === "video" ? "Ambiance" : "Promo",
      type,
      sizeBytes: 12_000,
      mimeType: type === "video" ? "video/mp4" : "image/png",
      durationMs: type === "video" ? SOURCE_S * 1000 : null,
    })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, type === "video" ? MAGIC.mp4() : new Uint8Array([1]));
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(row!.id),
    mediaType: type,
    storedAs: `${xiboMediaId}.bin`,
    fileName: "x",
    fileSize: 12_000,
    duration: type === "video" ? SOURCE_S : 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: row!.mimeType!,
    bytes: new Uint8Array([1]),
    released: 1,
  });
  await db().update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { id: row!.id, xiboMediaId };
}
/** Écran 1, hors ligne, une seule vidéo ; `durationSeconds` : pas de version longue. */
async function publishOffline(durationSeconds: number | null = null) {
  const video = await makeMedia("video");
  const item = await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: video.id, durationSeconds }, data);
  offline();
  const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
  return { video, item, jobId: j.id };
}
/** Remplace la vidéo de l'écran par un autre média (pas encore demandé). */
async function replaceBy(itemId: string, mediaId: string) {
  await removeScreenItem(b.ctx.a, itemId, data);
  await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId }, data);
}
/** Le worker s'arrête net : la tâche reste « en cours », son bail expire. */
async function killedWhileRunning(id: string) {
  await db().update(jobs).set({ status: "running", runAfter: new Date(now().getTime() - 1_000) }).where(eq(jobs.id, id));
}

describe("QA T58a : page de l'écran, client désactivé pendant l'attente de l'écran", () => {
  it.each(["version longue", "ffmpeg en échec", "sans version longue"])(
    "%s : l'écran revient en ligne PENDANT la désactivation → rien ne repasse à l'écran, aucune alerte ; après réactivation la page dit « Publié »",
    async (kind) => {
      if (kind === "ffmpeg en échec") await ffmpegFails();
      const { video, jobId } = await publishOffline(kind === "sans version longue" ? 30 : null);
      await drain();
      expect(await eventsOf(b.ids.screen1)).toHaveLength(1);
      expect(await screenPage()).toContain(WAITING);

      await setActive(false);
      await drain();
      expect(await eventsOf(b.ids.screen1)).toEqual([]);
      online();
      for (let i = 0; i < 3; i++) {
        await recheck();
        expect(await eventsOf(b.ids.screen1)).toEqual([]);
      }
      expect(await job(jobId)).toMatchObject({ status: "succeeded" });
      // La réconciliation compare de nouveau l'écran, coupé, et ne trouve rien à redire.
      const checked = await reconcileScreens(b.deps, { screenIds: [b.ids.screen1] });
      expect(checked).toMatchObject({ checked: 1, drifts: 0, failed: 0 });
      expect(await openAlerts()).toEqual([]);
      expect((await clientPage()).text).toContain("Tout est arrêté");

      await setActive(true);
      await drain();
      expect(await eventsOf(b.ids.screen1)).toHaveLength(1);
      const page = await screenPage();
      expect(page).toContain(PUBLISHED);
      expect(page).not.toContain(NOT_SENT);
      expect(page).not.toContain(INTERRUPTED);
      expect(await listInXibo()).toEqual([kind === "version longue" ? loopOf(video.id) : video.xiboMediaId]);
      expect((await readExpected(db(), b.ids.screen1, now()))?.publishedItems).toMatchObject([{ xiboMediaId: video.xiboMediaId }]);
    },
  );

  it("désactivé puis réactivé, écran toujours hors ligne : « hors ligne… reprendra » (FR et EN), jamais « pas pu être envoyé »", async () => {
    await publishOffline();
    await drain();
    await setActive(false);
    await recheck();
    expect(await screenPage()).toContain(WAITING);
    await setActive(true);
    await recheck();
    expect(await screenPage()).toContain(WAITING);
    expect(await screenPage()).not.toContain(NOT_SENT);
    expect(await screenPage()).not.toContain(INTERRUPTED);
    expect(await screenPage("en")).toContain("The screen is offline: publishing will resume on its own");
  });

  it("nouvelle vidéo demandée après l'envoi, client désactivé avant TOUT nouvel envoi, écran revenu entre-temps : échec dit, rien d'ancien donné pour publié ; republier marche", async () => {
    const { video, item, jobId } = await publishOffline();
    await drain();
    const loop = loopOf(video.id)!;
    const other = await makeMedia("video");
    await replaceBy(item.id, other.id);
    expect((await requestPublish(b.ctx.a, b.ids.screen1, data)).job.id).toBe(jobId);
    await setActive(false);
    online();
    await recheck();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "failed" });
    expect(await listInXibo()).toEqual([loop]);
    expect(await eventsOf(b.ids.screen1)).toEqual([]);
    expect(loopOf(other.id)).toBeUndefined();

    await setActive(true);
    await drain();
    const page = await screenPage();
    expect(page).toContain(INTERRUPTED);
    expect(page).toContain("2 modifications pas encore publiées");
    await requestPublish(b.ctx.a, b.ids.screen1, data);
    await drain();
    expect(await screenPage()).toContain(PUBLISHED);
    expect(await listInXibo()).toEqual([loopOf(other.id)]);
  });

  // T117 : l'image n'est plus envoyée pour un client désactivé (avant : envoyée, tâche en attente
  // de l'écran) ; l'échec est dit, comme pour une vidéo (test précédent), et republier la publie.
  it("nouvelle IMAGE demandée après l'envoi, client désactivé avant le nouvel envoi : rien n'est envoyé, échec dit ; republier marche, « Publié » n'est dit que pour elle", async () => {
    const { video, item, jobId } = await publishOffline();
    await drain();
    const loop = loopOf(video.id)!;
    const image = await makeMedia("image");
    await replaceBy(item.id, image.id);
    await requestPublish(b.ctx.a, b.ids.screen1, data);
    await setActive(false);
    await recheck();
    expect(await listInXibo()).toEqual([loop]);
    expect(await eventsOf(b.ids.screen1)).toEqual([]);
    expect(await job(jobId)).toMatchObject({ status: "failed" });
    await setActive(true);
    online();
    await recheck();
    expect(await screenPage()).toContain(INTERRUPTED);
    await requestPublish(b.ctx.a, b.ids.screen1, data);
    await drain();
    await recheck();
    expect(await screenPage()).toContain(PUBLISHED);
    expect(await listInXibo()).toEqual([image.xiboMediaId]);
    expect((await readExpected(db(), b.ids.screen1, now()))?.publishedItems).toMatchObject([{ xiboMediaId: image.xiboMediaId }]);
  });

  it("demande arrivée PENDANT l'envoi final : son compteur n'est pas écrasé, la nouvelle liste part et la page ne ment pas", async () => {
    const { item, jobId } = await publishOffline();
    await drain();
    online();
    const image = await makeMedia("image");
    const collectNow = b.deps.xibo.collectNow.bind(b.deps.xibo);
    let asked = false;
    const spy = vi.spyOn(b.deps.xibo, "collectNow").mockImplementation(async (id) => {
      if (!asked) {
        asked = true;
        await replaceBy(item.id, image.id);
        await requestPublish(b.ctx.a, b.ids.screen1, data);
      }
      return collectNow(id);
    });
    await recheck();
    await recheck();
    spy.mockRestore();
    expect(asked).toBe(true);
    const done = await job(jobId);
    expect(done).toMatchObject({ status: "succeeded", payload: { publishRequests: 1 } });
    expect(await listInXibo()).toEqual([image.xiboMediaId]);
    expect(await screenPage()).toContain(PUBLISHED);
  });

  it("worker arrêté net après l'envoi (bail expiré), client désactivé : reprise par la file générale seule, sans refabriquer, la page dit toujours « hors ligne »", async () => {
    const { video, jobId } = await publishOffline();
    await drain();
    const built = await launches();
    await killedWhileRunning(jobId);
    await setActive(false);
    expect(await queuesOf(jobId)).toEqual(["general"]);
    expect(await claimNextJob(b.deps, "video")).toBeNull();
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "waiting", payload: { [PUBLISH_VIDEO_KEY]: { step: "done" }, [PUBLISH_SENT_KEY]: { requests: null } } });
    expect(await launches()).toBe(built);
    expect(await listInXibo()).toEqual([loopOf(video.id)]);
    await setActive(true);
    await drain();
    expect(await screenPage()).toContain(WAITING);
  });

  it("worker arrêté net pendant la fabrication d'une 2e vidéo (bail expiré) puis client désactivé : file vidéo seule, l'ancien « envoyé » ne survit pas", async () => {
    const { item, jobId, video } = await publishOffline();
    await drain();
    const loop = loopOf(video.id);
    await replaceBy(item.id, (await makeMedia("video")).id);
    await requestPublish(b.ctx.a, b.ids.screen1, data);
    advance(b.deps.config.waitingRecheckMs + 1_000);
    await run("general");
    expect((await job(jobId)).payload[PUBLISH_VIDEO_KEY]).toEqual({ step: "build", requests: 1 });
    await killedWhileRunning(jobId);
    await setActive(false);
    expect(await queuesOf(jobId)).toEqual(["video"]);
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "failed" });
    expect(await listInXibo()).toEqual([loop]);
    await setActive(true);
    await drain();
    expect(await screenPage()).toContain(INTERRUPTED);
  });

  it.each([
    ["Xibo en panne (500)", { type: "http", path: "/api/*", status: 500, times: 1_000 }],
    ["jeton refusé", { type: "http", path: "/api/authorize/access_token", status: 401, times: 1_000 }],
  ] as const)("%s pendant toute la désactivation : même page avec et sans version longue", async (_name, fault) => {
    const pages: string[] = [];
    for (const durationSeconds of [null, 30]) {
      const { item, jobId } = await publishOffline(durationSeconds);
      await drain();
      await setActive(false);
      await drain();
      b.mock.control(fault);
      online();
      for (let i = 0; i < 6; i++) await recheck();
      b.mock.clearFaults();
      expect(await eventsOf(b.ids.screen1)).toEqual([]);
      await setActive(true);
      await recheck();
      pages.push((await job(jobId)).status, (await screenPage()).match(/(Publié :|Le contenu|L'écran est hors|L'écran n')[^.]*\./)?.[0] ?? "rien");
      // Retour au point de départ pour le second tour.
      await removeScreenItem(b.ctx.a, item.id, data);
      online();
      await requestPublish(b.ctx.a, b.ids.screen1, data);
      await recheck();
    }
    expect(pages.slice(0, 2)).toEqual(pages.slice(2));
  });

  /** Ce que la liste demandée en dernier est devenue : dans Xibo, page vraie, écran comparé à son retour. */
  async function expectStillWaitingThenPublished(jobId: string) {
    await setActive(false);
    await recheck();
    await setActive(true);
    await recheck();
    const page = await screenPage();
    expect({ status: (await job(jobId)).status, page: page.includes(NOT_SENT) ? NOT_SENT : page.includes(INTERRUPTED) ? INTERRUPTED : page.includes(WAITING) ? WAITING : "autre" }).toEqual({
      status: "waiting",
      page: WAITING,
    });
    online();
    await recheck();
    expect(await screenPage()).toContain(PUBLISHED);
    expect((await readExpected(db(), b.ids.screen1, now()))?.publishedItems).not.toBeNull();
  }

  it.each(["ffmpeg en échec", "sans version longue"])(
    "%s : « Publier » recliqué sans rien changer, puis client désactivé → la liste demandée est dans Xibo, la page ne dit pas le contraire",
    async (kind) => {
      await ffmpegFails();
      const { video, jobId } = await publishOffline(kind === "sans version longue" ? 30 : null);
      await drain();
      await requestPublish(b.ctx.a, b.ids.screen1, data);
      expect(await listInXibo()).toEqual([video.xiboMediaId]);
      await expectStillWaitingThenPublished(jobId);
    },
  );

  it.each(["version longue", "sans version longue"])(
    "%s : vidéo remplacée SANS « Publier » après l'envoi, puis client désactivé → la publication demandée est partie, la page ne dit pas le contraire",
    async (kind) => {
      const durationSeconds = kind === "sans version longue" ? 30 : null;
      const { item, jobId } = await publishOffline(durationSeconds);
      await drain();
      const other = await makeMedia("video");
      await removeScreenItem(b.ctx.a, item.id, data);
      await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: other.id, durationSeconds }, data);
      await expectStillWaitingThenPublished(jobId);
    },
  );
});

describe("QA T58a : fiche du client désactivé, jamais de faux « Tout est arrêté »", () => {
  const down = (p: string, method: string | undefined = "DELETE") =>
    b.mock.control({ type: "http", method, path: p, status: 500, times: 1_000_000 });
  async function launch(ctx = b.ctx.a, screenId = b.ids.screen1, clientId = b.ids.A) {
    const visuel = await makeMedia("image", clientId);
    const { broadcast } = await createExpressBroadcast(
      ctx,
      { mediaId: visuel.id, screenIds: [screenId], endsAt: new Date(now().getTime() + HOUR) },
      { data, now: now() },
    );
    await drain();
    const [row] = await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id));
    return { id: broadcast.id, eventId: row!.xiboEventId };
  }
  async function campaign(name: string) {
    const visuel = await makeMedia("image");
    const day = (d: number) => new Date(now().getTime() + d * DAY).toISOString().slice(0, 10);
    const { campaign: c } = await createCampaign(
      b.ctx.a,
      { name, frequency: "daily", allDay: true, startTime: null, endTime: null, startDate: day(-1), endDate: day(30), mode: "replace", mediaIds: [visuel.id], screenIds: [b.ids.screen1] },
      { data, now: now() },
    );
    await drain();
    const [event] = await db().select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, c.id));
    return { id: c.id, eventId: event!.xiboEventId };
  }
  /** La fiche ne dit « Tout est arrêté » que si Xibo n'a plus rien de programmé sur les écrans du client. */
  async function truth(clientId = b.ids.A, screenIds = [b.ids.screen1, b.ids.screen3]) {
    const { text, retryButton } = await clientPage(clientId);
    const left = (await Promise.all(screenIds.map(eventsOf))).flat();
    if (left.length > 0) expect(text).not.toContain("Tout est arrêté");
    const says = text.includes("Tout est arrêté") ? "arrêté" : text.includes("Arrêt incomplet") ? "incomplet" : "en cours";
    expect(retryButton).toBe(says === "incomplet");
    return { says, left };
  }
  const lastExpressJob = async (id: string) =>
    (
      await db()
        .select()
        .from(jobs)
        .where(sql`${jobs.payload} ->> 'broadcastId' = ${id}`)
        .orderBy(desc(jobs.createdAt), desc(jobs.id))
        .limit(1)
    )[0]!;

  it("essai automatique prévu, en cours, worker arrêté au milieu, raté, puis réussi : le texte affiché et le bouton suivent la vérité, « Relancer » n'a ensuite rien à faire", async () => {
    const { id, eventId } = await launch();
    down(`/api/schedule/${eventId}`);
    await setActive(false);
    await settle();
    expect(await truth()).toMatchObject({ says: "incomplet", left: [eventId] });

    advance(EXPRESS_RETRY_DELAY_MS + 1_000);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    expect((await lastExpressJob(id)).status).toBe("pending");
    expect((await truth()).says).toBe("incomplet");
    // Pris par un worker qui s'arrête net : toujours incomplet, puis bail expiré.
    expect((await claimNextJob(b.deps, "general"))?.payload.broadcastId).toBe(id);
    expect((await truth()).says).toBe("incomplet");
    advance(b.deps.config.jobLeaseMs + 1_000);
    await drain();
    expect(await lastExpressJob(id)).toMatchObject({ status: "failed" });
    expect(await truth()).toMatchObject({ says: "incomplet", left: [eventId] });

    b.mock.clearFaults();
    advance(EXPRESS_RETRY_DELAY_MS + 1_000);
    await settle();
    expect(await truth()).toEqual({ says: "arrêté", left: [] });
    expect((await clientPage(b.ids.A, "en")).text).not.toContain("Incomplete");
    expect(await clickRetryStop()).toBe("erreur=arret-inutile");
    for (const s of [b.ids.screen1, b.ids.screen3]) await unassignScreen(b.ctx.admin, s, storage());
    await drain();
    expect((await clientPage()).text).toContain("Tout est arrêté");
    expect((await clientPage()).retryButton).toBe(false);
  });

  it.each([
    ["panne complète de Xibo (500)", { path: "/api/*", status: 500 }],
    ["retraits refusés (500)", { path: "/api/schedule/*", method: "DELETE", status: 500 }],
    ["lecture du planning en panne", { path: "/api/schedule*", method: "GET", status: 500 }],
    ["jeton refusé", { path: "/api/authorize/access_token", status: 401 }],
    ["réponses perdues", { path: "/api/*", network: true }],
  ])("%s, campagne + diffusion express : à chaque étape la fiche reste vraie, et l'arrêt finit", async (_name, fault) => {
    await campaign("Midi");
    await launch();
    b.mock.control({ type: "http", times: 1_000_000, ...fault });
    await setActive(false);
    for (let i = 0; i < 3; i++) {
      await settle();
      await truth();
      advance(EXPRESS_RETRY_DELAY_MS + 1_000);
    }
    b.mock.clearFaults();
    await settle();
    const before = await truth();
    if (before.says === "incomplet") {
      expect(await clickRetryStop()).toBe("client=arret-relance");
      expect((await truth()).says).toBe("en cours");
      await settle();
    }
    expect(await truth()).toEqual({ says: "arrêté", left: [] });
  });

  it("événement créé dont la réponse s'est perdue (inconnu de notre base), arrêt raté : incomplet tant qu'il est dans Xibo", async () => {
    b.mock.control({ type: "http", method: "POST", path: "/api/schedule", afterHandler: true, network: true, times: 1 });
    const visuel = await makeMedia("image");
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: visuel.id, screenIds: [b.ids.screen1], endsAt: new Date(now().getTime() + HOUR) },
      { data, now: now() },
    );
    await run("general");
    const [row] = await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id));
    expect(row!.xiboEventId).toBeNull();
    const lost = Math.max(...(await eventsOf(b.ids.screen1)));
    down(`/api/schedule/${lost}`);
    await setActive(false);
    await settle();
    expect(await truth()).toMatchObject({ says: "incomplet", left: [lost] });
    b.mock.clearFaults();
    advance(EXPRESS_RETRY_DELAY_MS + 1_000);
    await settle();
    expect(await truth()).toEqual({ says: "arrêté", left: [] });
  });

  it("désactivé, réactivé puis désactivé de nouveau en panne : une remise en route réussie ne passe jamais pour un arrêt", async () => {
    const c = await campaign("Midi");
    down(`/api/schedule/${c.eventId}`);
    await setActive(false);
    await settle();
    expect((await truth()).says).toBe("incomplet");
    b.mock.clearFaults();
    await setActive(true);
    await settle();
    expect((await clientPage()).text).not.toContain("Arrêt incomplet");
    down("/api/schedule/*");
    await setActive(false);
    await settle();
    expect((await truth()).says).toBe("incomplet");
    expect(await eventsOf(b.ids.screen1)).not.toEqual([]);
  });

  it("campagne dont l'arrêt a raté, mise en pause par l'équipe Tevee : incomplet si la pause rate aussi, arrêté quand elle réussit", async () => {
    const c = await campaign("Midi");
    down(`/api/schedule/${c.eventId}`);
    await setActive(false);
    await settle();
    await pauseCampaign(b.ctx.admin, c.id, { data, now: now() });
    expect((await truth()).says).toBe("incomplet");
    await settle();
    expect(await truth()).toMatchObject({ says: "incomplet", left: [c.eventId] });
    b.mock.clearFaults();
    await deleteCampaign(b.ctx.admin, c.id, { data });
    expect((await truth()).says).toBe("incomplet");
    await settle();
    expect(await truth()).toEqual({ says: "arrêté", left: [] });
  });

  it("autre client : son essai réussi ne change pas la fiche de A, et un gérant ne lit pas ce suivi", async () => {
    const a = await launch();
    const other = await launch(b.ctx.b, b.ids.screen2, b.ids.B);
    for (const e of [a, other]) down(`/api/schedule/${e.eventId}`);
    await setActive(false);
    await setActive(false, b.ids.B);
    await settle();
    b.mock.clearFaults();
    down(`/api/schedule/${a.eventId}`);
    advance(EXPRESS_RETRY_DELAY_MS + 1_000);
    await settle();
    expect((await truth(b.ids.B, [b.ids.screen2])).says).toBe("arrêté");
    expect(await truth()).toMatchObject({ says: "incomplet", left: [a.eventId] });
    for (const ctx of [b.ctx.a, b.ctx.b, { ...b.ctx.admin, clientId: b.ids.A }]) {
      await expect(data.clients.screensState(ctx, b.ids.A, now())).rejects.toThrow();
    }
  });
});
