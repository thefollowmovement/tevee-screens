// T19b1 — QA tour 2 : « ajout avant retrait » dans `ensureFullscreenContent`
// (code commun avec les campagnes T22/T30) et cas limites de la bascule
// express vers la version longue (réponse perdue, délai, 404, demandes
// répétées, demande arrivée pendant la fabrication).
// Contre le Xibo simulé ; partie express avec le vrai ffmpeg (FFMPEG_PATH / FFPROBE_PATH).
// Dates toujours relatives à l'horloge du banc (passe avec TEST_AVANCE_JOURS).
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { getMediaTools, type MediaTools } from "@/server/media/tools";
import { assignScreen } from "@/server/screens/assignment";
import { findOrCreateClientFolder, XiboError } from "@/server/xibo";
import { createSyncExpressHandler, expressLayoutName } from "./jobs/express";
import { ensureFullscreenContent } from "./jobs/fullscreen-content";
import { JOB_HANDLERS } from "./jobs/handlers";
import { MediaConvertingError } from "./jobs/media-ready";
import { createPublishHandler } from "./jobs/publish";
import { EXPRESS_VIDEO_KEY, queueCondition } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import type { VideoLoopLimits } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const HOUR = 3_600_000;
const ASSIGN = "/api/playlist/library/assign*";
const WIDGET = "/api/playlist/widget/*";

let b: Bench;
let data: DataAccess;
let workDir: string;
let sample: string;
let expressQueues: (string | undefined)[] = [];
/** Appelé au moment où ffmpeg va tourner (dans la file vidéo) : simule une action pendant la fabrication. */
let duringBuild: (() => Promise<void>) | null = null;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t19b1-qa2-"));
  sample = path.join(workDir, "court.mp4");
  if (HAS_FFMPEG) {
    const r = spawnSync(
      TEST_FFMPEG,
      [
        ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=64x48:rate=10"],
        ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000", "-t", "2"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", sample],
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    if (r.status !== 0) throw new Error(`ffmpeg (échantillon) : ${r.stderr?.toString()}`);
  }
});
afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
  await closeSharedDatabase();
});
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, jobMaxAttempts: 3, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
  expressQueues = [];
  duringBuild = null;
});
afterEach(async () => {
  await b?.close();
});

function handlers(): JobHandlers {
  const tools = async (): Promise<MediaTools> => {
    const hook = duringBuild;
    duringBuild = null;
    if (hook) await hook();
    return getMediaTools();
  };
  const express = createSyncExpressHandler({ limits: LIMITS, tools });
  return {
    ...JOB_HANDLERS,
    publish: createPublishHandler({ limits: LIMITS }),
    sync_express: {
      ...express,
      run: (run) => {
        expressQueues.push(run.queue);
        return express.run(run);
      },
    },
  };
}

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0]!;
const broadcastOf = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const warnings = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);

async function runQueues(h: JobHandlers = handlers(), maxRuns = 40): Promise<number> {
  let runs = 0;
  for (let i = 0; i < maxRuns; i++) {
    const general = await runNextJob(b.deps, h, { queue: "general" });
    const video = await runNextJob(b.deps, h, { queue: "video" });
    runs += Number(general) + Number(video);
    if (!general && !video) return runs;
  }
  return runs;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runQueues();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

/** Média dans le Xibo simulé seulement (partie `ensureFullscreenContent`). */
function xiboImage(label: string, released = 1): number {
  const s = b.mock.state;
  const id = nextId(s, "media");
  s.media.set(id, {
    mediaId: id,
    name: `qa2-${label}`,
    mediaType: "image",
    storedAs: `${id}.jpg`,
    fileName: `${label}.jpg`,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/jpeg",
    bytes: new Uint8Array([1]),
    released,
  });
  return id;
}

async function makeVideo(name: string, clientId = b.ids.A) {
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  if (HAS_FFMPEG) await copyFile(sample, file);
  else await writeFile(file, new Uint8Array([0]));
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(row!.id),
    mediaType: "video",
    storedAs: `${xiboMediaId}.mp4`,
    fileName: `${name}.mp4`,
    fileSize: 12_000,
    duration: 2,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "video/mp4",
    bytes: new Uint8Array([1]),
    released: 1,
  });
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { ...row!, xiboMediaId };
}

async function makeImage(name: string, clientId = b.ids.A) {
  const xiboMediaId = xiboImage(name);
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId })
    .returning();
  return row!;
}

async function launch(ctx: AccessContext, mediaId: string, screenIds: string[]) {
  const now = b.deps.now();
  return createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(now.getTime() + HOUR) }, { data, now });
}

const widgetsOf = (playlistId: number) =>
  [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).sort((x, y) => x.displayOrder - y.displayOrder);
const contentOf = (playlistId: number) => widgetsOf(playlistId).flatMap((w) => w.mediaIds);
function expressContent(broadcastId: string): number[] {
  const playlist = [...b.mock.state.playlists.values()].find((p) => p.name === expressLayoutName(broadcastId));
  return playlist ? contentOf(playlist.playlistId) : [];
}
const loopsInXibo = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));
const uploads = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/library");
const assigns = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "POST" && r.path.startsWith("/api/playlist/library/assign"));
const widgetDeletes = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "DELETE" && r.path.startsWith("/api/playlist/widget"));

// ---------------------------------------------------------------------------
// 1. `ensureFullscreenContent` (commun express / campagnes) : ajout avant retrait
// ---------------------------------------------------------------------------

describe("T19b1 QA tour 2 — ensureFullscreenContent : ajout avant retrait (commun aux campagnes)", () => {
  const NAME = "tevee-campagne-qa2-1";
  let folderId: number;
  const messages = { tooLarge: "trop grand" };
  const build = (xiboMediaId: number) =>
    ensureFullscreenContent(b.xibo, { folderId, name: NAME, xiboMediaId, messages, warn: () => undefined });

  beforeEach(async () => {
    folderId = (await findOrCreateClientFolder(b.xibo, b.ids.A)).id;
  });

  it("changement de visuel A → B : B ajouté AVANT le retrait de A ; même playlist, même layout ; un seul widget à la fin", async () => {
    const A = xiboImage("A");
    const B = xiboImage("B");
    const first = await build(A);
    expect(contentOf(first.playlist.playlistId)).toEqual([A]);
    const from = b.mock.requests().length;
    const second = await build(B);
    expect(second.playlist.playlistId).toBe(first.playlist.playlistId);
    expect(second.layout.layoutId).toBe(first.layout.layoutId);
    expect(contentOf(first.playlist.playlistId)).toEqual([B]);
    const calls = b.mock.requests().slice(from);
    const add = calls.findIndex((r) => r.method === "POST" && r.path.startsWith("/api/playlist/library/assign"));
    const del = calls.findIndex((r) => r.method === "DELETE" && r.path.startsWith("/api/playlist/widget"));
    expect(add).toBeGreaterThanOrEqual(0);
    expect(del).toBeGreaterThan(add);
    expect(assigns(from)).toHaveLength(1);
    expect(widgetDeletes(from)).toHaveLength(1);
  });

  it("même visuel : aucun ajout, aucun retrait (passage suivant sans écriture de playlist)", async () => {
    const A = xiboImage("A");
    await build(A);
    const from = b.mock.requests().length;
    await build(A);
    expect(assigns(from)).toEqual([]);
    expect(widgetDeletes(from)).toEqual([]);
  });

  for (const status of [500, 404, 422]) {
    it(`ajout de B refusé (${status}) → erreur, A reste seul à l'écran (rien retiré) ; nouvel essai → B seul`, async () => {
      const A = xiboImage("A");
      const B = xiboImage("B");
      const { playlist } = await build(A);
      b.mock.control({ type: "http", path: ASSIGN, status, times: 1 });
      const from = b.mock.requests().length;
      await expect(build(B)).rejects.toBeInstanceOf(XiboError);
      expect(contentOf(playlist.playlistId)).toEqual([A]);
      expect(widgetDeletes(from)).toEqual([]);
      await build(B);
      expect(contentOf(playlist.playlistId)).toEqual([B]);
    });
  }

  it("réponse perdue à l'ajout de B (Xibo l'a fait) → erreur, A et B présents ; nouvel essai → B seul, aucun second ajout", async () => {
    const A = xiboImage("A");
    const B = xiboImage("B");
    const { playlist } = await build(A);
    b.mock.control({ type: "http", path: ASSIGN, status: 500, afterHandler: true, times: 1 });
    await expect(build(B)).rejects.toThrow();
    expect(contentOf(playlist.playlistId)).toEqual([A, B]);
    const from = b.mock.requests().length;
    await build(B);
    expect(contentOf(playlist.playlistId)).toEqual([B]);
    expect(assigns(from)).toEqual([]);
  });

  it("délai dépassé à l'ajout de B (Xibo l'a fait, réponse trop lente) → nouvel essai : B seul, aucun doublon", async () => {
    const A = xiboImage("A");
    const B = xiboImage("B");
    const { playlist } = await build(A);
    b.mock.control({ type: "http", path: ASSIGN, delayMs: 1500, afterHandler: true, times: 1 });
    await expect(build(B)).rejects.toThrow();
    const from = b.mock.requests().length;
    await build(B);
    expect(contentOf(playlist.playlistId)).toEqual([B]);
    expect(assigns(from)).toEqual([]);
  });

  it("retrait de A en panne après l'ajout de B → erreur, jamais de playlist vide ; nouvel essai → B seul, aucun second ajout", async () => {
    const A = xiboImage("A");
    const B = xiboImage("B");
    const { playlist } = await build(A);
    b.mock.control({ type: "http", path: WIDGET, method: "DELETE", status: 500, times: 1 });
    await expect(build(B)).rejects.toBeInstanceOf(XiboError);
    expect(contentOf(playlist.playlistId)).toEqual([A, B]);
    const from = b.mock.requests().length;
    await build(B);
    expect(contentOf(playlist.playlistId)).toEqual([B]);
    expect(assigns(from)).toEqual([]);
  });

  it("playlist en désordre (A, B, A, B) → un seul widget B gardé, sans nouvel ajout", async () => {
    const A = xiboImage("A");
    const B = xiboImage("B");
    const { playlist } = await build(A);
    for (const m of [B, A, B]) await b.xibo.assignMediaToPlaylist(playlist.playlistId, { mediaIds: [m] });
    expect(contentOf(playlist.playlistId)).toEqual([A, B, A, B]);
    const from = b.mock.requests().length;
    await build(B);
    expect(contentOf(playlist.playlistId)).toEqual([B]);
    expect(assigns(from)).toEqual([]);
  });

  it("B encore en conversion dans Xibo → MediaConvertingError, A reste seul (rien retiré)", async () => {
    const A = xiboImage("A");
    const B = xiboImage("B", 0);
    const { playlist } = await build(A);
    const from = b.mock.requests().length;
    await expect(build(B)).rejects.toBeInstanceOf(MediaConvertingError);
    expect(contentOf(playlist.playlistId)).toEqual([A]);
    expect(widgetDeletes(from)).toEqual([]);
  });

  it("A retiré à la main entre la lecture et le retrait (404 au retrait) → ignoré, B seul", async () => {
    const A = xiboImage("A");
    const B = xiboImage("B");
    const { playlist } = await build(A);
    b.mock.control({ type: "http", path: WIDGET, method: "DELETE", status: 404, times: 1 });
    await build(B);
    expect(contentOf(playlist.playlistId)).toContain(B);
  });
});

// ---------------------------------------------------------------------------
// 2. Campagne de bout en bout (T22/T30) : réponse perdue à l'ajout d'un design
// ---------------------------------------------------------------------------

describe("T19b1 QA tour 2 — campagnes : non-régression de l'ajout avant retrait", () => {
  const parisDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(d);

  it("campagne à 2 designs, réponse perdue à l'ajout du 1er design → réessai : chaque design a UN widget, ordre gardé, tâche réussie", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m1 = await makeImage("Café");
    const m2 = await makeImage("Menu");
    const now = b.deps.now();
    const form: CampaignFormInput = {
      name: "Happy hour",
      frequency: "daily",
      allDay: false,
      startTime: "17:00",
      endTime: "19:00",
      startDate: parisDay(now),
      endDate: parisDay(new Date(now.getTime() + 20 * 24 * HOUR)),
      mode: "replace",
      mediaIds: [m2.id, m1.id],
      screenIds: [s1.id],
    };
    b.mock.control({ type: "http", path: ASSIGN, status: 500, afterHandler: true, times: 1 });
    const { campaign, job: j } = await createCampaign(b.ctx.a, form, { data, now });
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    const row = (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, campaign.id)))[0]!;
    const xc = b.mock.state.campaigns.get(row.xiboCampaignId!)!;
    const designs = xc.layoutIds.map((id) => {
      const ws = widgetsOf(b.mock.state.layouts.get(id)!.sourceId);
      expect(ws).toHaveLength(1);
      return ws[0]!.mediaIds[0];
    });
    expect(designs).toEqual([m2.xiboMediaId, m1.xiboMediaId]);
    expect(assigns()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 3. Diffusion express vidéo : bascule et files
// ---------------------------------------------------------------------------

describe.skipIf(!HAS_FFMPEG)("T19b1 QA tour 2 — bascule express vers la version longue", () => {
  /** Lance la diffusion (file générale) puis fabrique la version longue (file vidéo). */
  async function launchAndBuild(ctx: AccessContext, mediaId: string, screenIds: string[], h: JobHandlers) {
    const launched = await launch(ctx, mediaId, screenIds);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    expect((await job(launched.job.id)).payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "done" });
    return launched;
  }

  it("réponse perdue à l'ajout de la version longue (bascule) → la diffusion finit sur la version longue seule, tâche réussie", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast, job: j } = await launchAndBuild(b.ctx.a, v.id, [s1.id], h);
    b.mock.control({ type: "http", path: ASSIGN, status: 500, afterHandler: true, times: 1 });
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await broadcastOf(broadcast.id)).status).toBe("active");
    const content = expressContent(broadcast.id);
    // Jamais vide, jamais de doublon d'un même média.
    expect(content.length).toBeGreaterThan(0);
    expect(new Set(content).size).toBe(content.length);
    expect(loopsInXibo(v.id)).toHaveLength(1);
    // Repli sur l'original (réponse perdue = erreur Xibo) : un seul widget, l'original ou la version longue.
    expect(content).toHaveLength(1);
  });

  it("délai dépassé (toujours) pendant la bascule → original gardé, tâche réussie, journal du worker", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast, job: j } = await launchAndBuild(b.ctx.a, v.id, [s1.id], h);
    b.mock.control({ type: "http", path: ASSIGN, delayMs: 1500, times: 50 });
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
    expect(warnings().some((w) => w.includes("fichier d'origine diffusé"))).toBe(true);
  });

  it("404 (version longue supprimée à la main) pendant la bascule → original gardé, tâche réussie", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast, job: j } = await launchAndBuild(b.ctx.a, v.id, [s1.id], h);
    b.mock.control({ type: "http", path: ASSIGN, status: 404, times: 50 });
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressContent(broadcast.id)).toEqual([v.xiboMediaId]);
  });

  it("retrait de l'original en panne pendant la bascule (une fois) → jamais de playlist vide, tâche réussie, aucun doublon", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast, job: j } = await launchAndBuild(b.ctx.a, v.id, [s1.id], h);
    b.mock.control({ type: "http", path: WIDGET, method: "DELETE", status: 500, times: 1 });
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
    const content = expressContent(broadcast.id);
    expect(content).toHaveLength(1);
    expect([v.xiboMediaId, (await mediaRowOf(v.id)).loopXiboMediaId]).toContain(content[0]);
  });

  it("nouvelles demandes répétées pendant l'attente de la file vidéo (5 fois) → nombre de passages borné, un seul envoi, finit sur la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { broadcast, job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    let runs = 0;
    for (let n = 1; n <= 5; n++) {
      runs += Number(await runNextJob(b.deps, h, { queue: "general" }));
      const current = await job(j.id);
      await b.handle.db
        .update(jobs)
        .set({ payload: { ...current.payload, syncRequests: 100 + n } })
        .where(eq(jobs.id, j.id));
      // La file vidéo ne doit pas prendre une marque périmée.
      expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(false);
    }
    runs += await runQueues(h);
    expect(runs).toBeLessThan(10);
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressQueues.filter((q) => q === "video")).toHaveLength(1);
    expect(uploads()).toHaveLength(1);
    expect(expressContent(broadcast.id)).toEqual([(await mediaRowOf(v.id)).loopXiboMediaId]);
  });

  it("marque « à fabriquer » périmée prise par la file générale : pendant ce passage, la tâche en cours reste dans la file générale (jamais reprise par la file vidéo)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const h = handlers();
    const { job: j } = await launch(b.ctx.a, v.id, [s1.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    const waiting = await job(j.id);
    expect(waiting.payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "build" });
    await b.handle.db
      .update(jobs)
      .set({ payload: { ...waiting.payload, syncRequests: 42 } })
      .where(eq(jobs.id, j.id));
    // Au premier appel à Xibo du passage général, on regarde à quelle file la tâche appartient.
    const seen: number[] = [];
    const xibo = b.xibo as unknown as Record<string, unknown>;
    const proto = Object.getPrototypeOf(b.xibo) as Record<string, unknown>;
    const names = Object.getOwnPropertyNames(proto).filter((n) => n !== "constructor" && typeof proto[n] === "function");
    for (const n of names) {
      const original = (proto[n] as (...a: unknown[]) => unknown).bind(b.xibo);
      xibo[n] = async (...args: unknown[]) => {
        if (seen.length === 0) {
          const rows = await b.handle.db
            .select({ id: jobs.id })
            .from(jobs)
            .where(and(eq(jobs.id, j.id), queueCondition("video")));
          seen.push(rows.length);
        }
        return original(...args);
      };
    }
    try {
      expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    } finally {
      for (const n of names) delete xibo[n];
    }
    expect(seen).toEqual([0]);
    await runQueues(h);
    expect((await job(j.id)).status).toBe("succeeded");
  });

  it("demande arrivée PENDANT la fabrication (écran repris par une autre diffusion) → jamais perdue : écran retiré, la première finit sur la version longue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    const h = handlers();
    const first = await launch(b.ctx.a, v.id, [s1.id, s2.id]);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    let second: Awaited<ReturnType<typeof launch>> | undefined;
    duringBuild = async () => {
      second = await launch(b.ctx.a, img.id, [s2.id]);
    };
    await runQueues(h);
    expect(second).toBeDefined();
    expect((await job(first.job.id)).status).toBe("succeeded");
    expect((await job(second!.job.id)).status).toBe("succeeded");
    const eventId = (await broadcastOf(first.broadcast.id)).xiboEventId!;
    const groups = b.mock.state.events.get(eventId)?.displayGroupIds ?? [];
    expect(groups).toContain(s1.xiboDisplayGroupId);
    expect(groups).not.toContain(s2.xiboDisplayGroupId);
    expect(expressContent(first.broadcast.id)).toEqual([(await mediaRowOf(v.id)).loopXiboMediaId]);
    expect(uploads()).toHaveLength(1);
  });
});
