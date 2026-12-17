// T19a — tests QA (cas limites) : vidéo seule en boucle (liste de base d'un écran).
// Contre le Xibo simulé, avec le vrai ffmpeg (FFMPEG_PATH / FFPROBE_PATH).
// Xibo en panne (500, délai) pendant l'envoi de la version longue ; écran
// réattribué pendant la fabrication ; fichier d'origine absent ; vidéo sans son
// ou au son plus long que l'image ; republication sans changement (aucune
// écriture) ; écran hors ligne ; vidéo du même nom chez un autre client ;
// ménage refusé par Xibo (version longue encore affichée) ; textes visibles du
// commerçant ; conversion Xibo qui ne finit jamais.
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG, TEST_FFPROBE } from "@/server/media/test-samples";
import { detectMediaTools, probeMedia } from "@/server/media/tools";
import { addScreenItem, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, createXiboClient } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { loopRepeats, type VideoLoopLimits, type VideoLoopOptions } from "./jobs/video-loop";
import { reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Limites réduites : vidéo de 2 s → 5 répétitions (10 s). */
const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const SOURCE_MS = 2000;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let workDir: string;
const samples = { avecSon: "", sansSon: "", sonPlusLong: "" };
let frozen: Date | null = null;

function ffmpeg(args: string[]) {
  const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
  if (r.status !== 0) throw new Error(`ffmpeg (échantillon) : ${r.stderr?.toString()}`);
}

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t19a-qa-"));
  samples.avecSon = path.join(workDir, "avec-son.mp4");
  samples.sansSon = path.join(workDir, "sans-son.mp4");
  samples.sonPlusLong = path.join(workDir, "son-plus-long.mp4");
  if (!HAS_FFMPEG) return;
  const video = ["-f", "lavfi", "-i", "testsrc=size=64x48:rate=10"];
  const x264 = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart"];
  ffmpeg([...video, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000", "-t", "2", ...x264, "-c:a", "aac", samples.avecSon]);
  ffmpeg([...video, "-t", "2", ...x264, samples.sansSon]);
  // Image 2 s, son 3 s : durée du fichier = 3 s.
  ffmpeg([
    ...["-f", "lavfi", "-t", "2", "-i", "testsrc=size=64x48:rate=10"],
    ...["-f", "lavfi", "-t", "3", "-i", "sine=frequency=440:sample_rate=8000"],
    ...x264,
    "-c:a",
    "aac",
    samples.sonPlusLong,
  ]);
});
afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
  await closeSharedDatabase();
});

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
  frozen = null;
  const realNow = b.deps.now;
  b.deps.now = () => frozen ?? realNow();
});
afterEach(async () => {
  await b?.close();
});

function handlers(options: VideoLoopOptions = {}): JobHandlers {
  return { ...JOB_HANDLERS, publish: createPublishHandler({ limits: LIMITS, ...options }) };
}

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0];
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;

async function runAll(h: JobHandlers = handlers(), maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, h))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return screenRow(screenId);
}

/** Vidéo du client, déjà envoyée à Xibo (fichier d'origine sur disque). */
async function makeVideo(
  name: string,
  clientId = b.ids.A,
  over: { durationMs?: number | null; sizeBytes?: number; sample?: string | null } = {},
) {
  const [row] = await b.handle.db
    .insert(media)
    .values({
      clientId,
      name,
      type: "video",
      sizeBytes: over.sizeBytes ?? 12_000,
      mimeType: "video/mp4",
      durationMs: over.durationMs === undefined ? SOURCE_MS : over.durationMs,
    })
    .returning();
  const sample = over.sample === undefined ? samples.avecSon : over.sample;
  if (sample !== null) {
    const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
    await mkdir(path.dirname(file), { recursive: true });
    await copyFile(sample, file);
  }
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
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-image-${xiboMediaId}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.jpg`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/jpeg",
    bytes: new Uint8Array([1]),
    released: 1,
  });
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId })
    .returning();
  return row!;
}

/** Publie l'écran et fait tourner le worker jusqu'à la fin (ou l'attente). */
async function publish(screenId: string, ctx = b.ctx.a, h: JobHandlers = handlers(), between?: () => Promise<void>) {
  const { job: j } = await requestPublish(ctx, screenId, data);
  for (let i = 0; i < 15; i++) {
    const status = (await job(j.id)).status;
    if (status === "succeeded" || status === "failed" || status === "waiting") break;
    await runNextJob(b.deps, h);
    if (between) await between();
  }
  return job(j.id);
}

const widgetMedia = (playlistId: number | null) =>
  [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === playlistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]);
const loopsInXibo = (mediaId: string) =>
  [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));
const uploads = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "POST" && r.path === "/api/library");
/**
 * Écritures envoyées à Xibo, hors jeton, « collectNow » et demande de capture
 * (envoyés à chaque publication réussie d'un écran en ligne, avant T19a aussi).
 */
const writes = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter(
      (r) =>
        r.method !== "GET" &&
        !r.path.includes("access_token") &&
        !r.path.endsWith("/action/collectNow") &&
        !r.path.startsWith("/api/display/requestscreenshot/"),
    );
const warnings = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);
const incomingFiles = async () => readdir(path.join(b.deps.config.storageDir, "media", "incoming")).catch(() => []);

/** Tout ce que le commerçant peut lire d'une tâche (message d'erreur, étapes). */
async function visibleText(jobId: string): Promise<string> {
  const j = await job(jobId);
  return JSON.stringify({ error: j.error, steps: j.steps, currentStep: j.currentStep });
}
const INTERNAL_WORDS = /boucle|version longue|tevee-media|répét/i;

async function probeLoop(id: number) {
  const m = b.mock.state.media.get(id)!;
  const file = path.join(workDir, `loop-${id}-${Date.now()}.mp4`);
  await writeFile(file, m.bytes);
  return probeMedia(TEST_FFPROBE, file, "video");
}

function hasAudio(file: string): boolean {
  const r = spawnSync(TEST_FFPROBE, ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file]);
  return r.stdout.toString().trim() !== "";
}

describe("T19a QA — longueur (bornes)", () => {
  it("juste sous 5 min → 2 répétitions ; 5 min pile → rien ; taille au ras de la limite", () => {
    const mb = 1_000_000;
    expect(loopRepeats({ durationMs: 299_999, sizeBytes: mb })).toBe(2);
    expect(loopRepeats({ durationMs: 300_000, sizeBytes: mb })).toBeNull();
    expect(loopRepeats({ durationMs: 300_001, sizeBytes: mb })).toBeNull();
    // 300 Mo / 2 pile → N = 2 ; 1 octet de plus → N = 1 → rien.
    expect(loopRepeats({ durationMs: 10_000, sizeBytes: 150_000_000 })).toBe(2);
    expect(loopRepeats({ durationMs: 10_000, sizeBytes: 150_000_001 })).toBeNull();
    // Arrondi (pas plancher) sur la durée : 600 / 240,000 = 2,5 → 3 ; 600 / 240,001 → 2.
    expect(loopRepeats({ durationMs: 240_000, sizeBytes: mb })).toBe(3);
    expect(loopRepeats({ durationMs: 240_001, sizeBytes: mb })).toBe(2);
    // Taille inconnue (0) : seule la durée compte ; durée négative ou NaN : rien.
    expect(loopRepeats({ durationMs: 10_000, sizeBytes: 0 })).toBe(60);
    expect(loopRepeats({ durationMs: -5, sizeBytes: mb })).toBeNull();
    expect(loopRepeats({ durationMs: Number.NaN, sizeBytes: mb })).toBeNull();
    // Le résultat n'excède jamais 300 Mo ni ~10 min.
    for (const [d, s] of [
      [1_000, 7 * mb],
      [3_333, 1],
      [59_000, 99 * mb],
      [120_000, 40 * mb],
    ] as const) {
      const n = loopRepeats({ durationMs: d, sizeBytes: s });
      if (n === null) continue;
      expect(n * s).toBeLessThanOrEqual(300 * mb);
      expect(n * d).toBeLessThanOrEqual(600_000 + d / 2);
    }
  });
});

describe.skipIf(!HAS_FFMPEG)("T19a QA — pannes de Xibo pendant l'envoi de la version longue", () => {
  it("Xibo en erreur 500 une fois pendant l'envoi → nouvel essai, version longue publiée, pas de doublon ni de fichier temporaire", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, times: 1 });
    const done = await publish(s1.id);
    expect(done.status).toBe("succeeded");
    expect(loopsInXibo(v.id)).toHaveLength(1);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loopsInXibo(v.id)[0]!.mediaId]);
    expect(await incomingFiles()).toEqual([]);
    expect(await visibleText(done.id)).not.toMatch(INTERNAL_WORDS);
  });

  it("Xibo lent : la réponse arrive après le délai du client, Xibo crée le fichier en retard → retrouvé par son nom au nouvel essai, pas de doublon", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    // Client Xibo au délai d'envoi très court.
    b.deps.xibo = createXiboClient({
      url: b.mock.url,
      clientId: "exemple",
      clientSecret: MOCK_XIBO_CLIENT_SECRET,
      retries: 0,
      retryBaseDelayMs: 0,
      timeoutMs: 1000,
      uploadTimeoutMs: 200,
    });
    b.mock.control({ type: "http", path: "/api/library", method: "POST", delayMs: 600, times: 1 });
    const before = b.mock.requests().length;
    // Entre deux essais, on laisse à Xibo le temps de finir l'envoi en retard.
    const done = await publish(s1.id, b.ctx.a, handlers(), () => new Promise((r) => setTimeout(r, 800)));
    expect(done.status).toBe("succeeded");
    expect(loopsInXibo(v.id)).toHaveLength(1);
    expect(uploads(before)).toHaveLength(1);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loopsInXibo(v.id)[0]!.mediaId]);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loopsInXibo(v.id)[0]!.mediaId);
    expect(await incomingFiles()).toEqual([]);
  });

  it("Xibo toujours en erreur 500 sur l'envoi : au dernier essai, original publié ; aucun fichier temporaire, aucun mot interne dans le message", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500 });
    const done = await publish(s1.id);
    // Règle changée au tour 2 (décision du Chef, docs/decisions.md T19a) : nouvel essai,
    // puis, au dernier essai, l'original est publié (jamais de publication bloquée).
    expect(done.status).toBe("succeeded");
    expect(loopsInXibo(v.id)).toEqual([]);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
    expect(await incomingFiles()).toEqual([]);
    expect(await visibleText(done.id)).not.toMatch(INTERNAL_WORDS);
  });

  it("Xibo lent sur la vérification de la version longue enregistrée (GET /library 503) → nouvel essai, réutilisée, aucun nouvel envoi", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = loopsInXibo(v.id)[0]!.mediaId;
    const before = b.mock.requests().length;
    b.mock.control({ type: "http", path: "/api/library", method: "GET", status: 503, times: 1 });
    const again = await publish(s1.id);
    expect(again.status).toBe("succeeded");
    expect(uploads(before)).toEqual([]);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop]);
  });
});

describe.skipIf(!HAS_FFMPEG)("T19a QA — garde de l'écran, fichiers, formats", () => {
  it("écran réattribué à un autre client pendant la fabrication de la version longue → aucune écriture Xibo, rien dans la liste, pas de fichier temporaire", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    const before = b.mock.requests().length;
    const real = await detectMediaTools();
    const done = await publish(
      s1.id,
      b.ctx.a,
      handlers({
        tools: async () => {
          // Réattribution pendant la fabrication (juste avant ffmpeg).
          await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, s1.id));
          return real;
        },
      }),
    );
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/n'est plus attribué/);
    expect(writes(before)).toEqual([]);
    expect(loopsInXibo(v.id)).toEqual([]);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([]);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
    expect(await incomingFiles()).toEqual([]);
  });

  it("fichier d'origine absent du disque → original publié, publication réussie, noté au journal", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo", b.ids.A, { sample: null });
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    const done = await publish(s1.id);
    expect(done.status).toBe("succeeded");
    expect(done.attempts).toBe(0);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
    expect(uploads()).toEqual([]);
    expect(warnings().some((m) => m.includes("introuvable"))).toBe(true);
  });

  it("vidéo sans piste audio → version longue sans audio, durée ≈ N × durée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("muet", b.ids.A, { sample: samples.sansSon });
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const [loop] = loopsInXibo(v.id);
    expect(loop).toBeDefined();
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop!.mediaId]);
    const file = path.join(workDir, `muet-${loop!.mediaId}.mp4`);
    await writeFile(file, loop!.bytes);
    expect(hasAudio(file)).toBe(false);
    const ms = (await probeMedia(TEST_FFPROBE, file, "video")).durationMs!;
    expect(Math.abs(ms - REPEATS * SOURCE_MS)).toBeLessThanOrEqual(REPEATS * SOURCE_MS * 0.05);
  });

  it("vidéo avec audio → la version longue garde le son", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("son");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const [loop] = loopsInXibo(v.id);
    const file = path.join(workDir, `son-${loop!.mediaId}.mp4`);
    await writeFile(file, loop!.bytes);
    expect(hasAudio(file)).toBe(true);
  });

  it("son plus long que l'image → publication réussie (version longue cohérente ou original), aucun fichier temporaire", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const d = (await probeMedia(TEST_FFPROBE, samples.sonPlusLong, "video")).durationMs!;
    const v = await makeVideo("decale", b.ids.A, { sample: samples.sonPlusLong, durationMs: d });
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    const done = await publish(s1.id);
    expect(done.status).toBe("succeeded");
    const loops = loopsInXibo(v.id);
    if (loops.length === 1) {
      const n = loopRepeats({ durationMs: d, sizeBytes: 12_000 }, LIMITS)!;
      const ms = (await probeLoop(loops[0]!.mediaId)).durationMs!;
      expect(Math.abs(ms - n * d)).toBeLessThanOrEqual(n * d * 0.05);
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loops[0]!.mediaId]);
    } else {
      expect(loops).toEqual([]);
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
    }
    expect(await incomingFiles()).toEqual([]);
  });
});

describe.skipIf(!HAS_FFMPEG)("T19a QA — republication, hors ligne, plusieurs écrans", () => {
  it("republication sans changement (période qui traverse le changement d'heure) → aucune écriture Xibo, aucun envoi", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    // Du samedi 27 mars 2027 23:30 au dimanche 28 mars 03:30 (heure de Paris), passage à l'heure d'été.
    await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: v.id, fromAt: new Date("2027-03-27T22:30:00Z"), toAt: new Date("2027-03-28T01:30:00Z") },
      data,
    );
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = loopsInXibo(v.id)[0]!.mediaId;
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop]);
    const before = b.mock.requests().length;
    for (let i = 0; i < 2; i++) expect((await publish(s1.id)).status).toBe("succeeded");
    expect(writes(before)).toEqual([]);
    expect(loopsInXibo(v.id)).toHaveLength(1);
  });

  it("écran hors ligne → contenu (version longue) envoyé, publication en attente, instantané = élément d'origine, pas d'écart à la réconciliation", async () => {
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const v = await makeVideo("promo-b", b.ids.B);
    const item = await addScreenItem(b.ctx.b, s2.id, { mediaId: v.id }, data);
    b.mock.control({ type: "displayOffline", displayId: 2 });
    const done = await publish(s2.id, b.ctx.b);
    expect(done.status).toBe("waiting");
    expect(await visibleText(done.id)).not.toMatch(INTERNAL_WORDS);
    const [loop] = loopsInXibo(v.id);
    expect(widgetMedia(s2.xiboPlaylistId)).toEqual([loop!.mediaId]);
    const row = await screenRow(s2.id);
    expect(row.publishedItems).toEqual([expect.objectContaining({ itemId: item.id, mediaId: v.id })]);
    const result = await reconcileScreens(b.deps, { screenIds: [s2.id] });
    expect(result).toMatchObject({ checked: 1, drifts: 0 });
  });

  it("écran 3 demande la vidéo seule (jamais publié) pendant que l'écran 1 passe à 2 éléments → version longue gardée, puis réutilisée par l'écran 3 sans nouvel envoi", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = loopsInXibo(v.id)[0]!.mediaId;
    await addScreenItem(b.ctx.a, s3.id, { mediaId: v.id }, data);
    const img = await makeImage("menu.jpg");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(b.mock.state.media.has(loop)).toBe(true);
    const before = b.mock.requests().length;
    expect((await publish(s3.id)).status).toBe("succeeded");
    expect(uploads(before)).toEqual([]);
    expect(widgetMedia(s3.xiboPlaylistId)).toEqual([loop]);
  });

  it("ménage refusé par Xibo (version longue encore affichée sur un écran dont l'instantané n'a pas été écrit) → publication réussie, version longue gardée et toujours connue en base", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const v = await makeVideo("promo");
    const img = await makeImage("menu.jpg");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = loopsInXibo(v.id)[0]!.mediaId;

    // Écran 3 : la version longue est posée dans sa liste, mais « collectNow » échoue → instantané non écrit.
    await addScreenItem(b.ctx.a, s3.id, { mediaId: v.id }, data);
    b.mock.control({ type: "http", path: `/api/displaygroup/${s3.xiboDisplayGroupId}/action/collectNow`, method: "POST", status: 500 });
    const failed = await publish(s3.id);
    expect(failed.status).toBe("failed");
    expect(widgetMedia(s3.xiboPlaylistId)).toEqual([loop]);
    expect((await screenRow(s3.id)).publishedItems ?? []).toEqual([]);
    // Le commerçant change ensuite la liste de l'écran 3 (pas encore republiée).
    await addScreenItem(b.ctx.a, s3.id, { mediaId: img.id }, data);

    // L'écran 1 passe à 2 éléments : le ménage tente de retirer la version longue, Xibo refuse (encore utilisée).
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect(widgetMedia(s3.xiboPlaylistId)).toEqual([loop]);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop);

    // L'écran 3 est republié (Xibo réparé) : la version longue quitte sa liste et est enfin retirée.
    b.mock.clearFaults();
    const s3done = await publish(s3.id);
    expect(["succeeded", "waiting"]).toContain(s3done.status);
    expect(widgetMedia(s3.xiboPlaylistId)).toEqual([v.xiboMediaId, img.xiboMediaId]);
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
  });

  it("vidéo seule retirée de la liste, liste vide publiée → version longue retirée de Xibo", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = loopsInXibo(v.id)[0]!.mediaId;
    await removeScreenItem(b.ctx.a, item.id, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([]);
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
    // Le média d'origine reste dans Xibo (seule la version longue est retirée).
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(true);
  });
});

describe.skipIf(!HAS_FFMPEG)("T19a QA — isolation", () => {
  it("deux clients, vidéos du même nom : deux versions longues distinctes, chacune dans le dossier de son client ; le ménage de B ne touche pas celle de A", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    // Écran 2 en ligne : chaque demande de publication est traitée tout de suite.
    b.mock.control({ type: "displayOnline", displayId: 2 });
    const va = await makeVideo("promo", b.ids.A);
    const vb = await makeVideo("promo", b.ids.B);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: va.id }, data);
    await addScreenItem(b.ctx.b, s2.id, { mediaId: vb.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect(["succeeded", "waiting"]).toContain((await publish(s2.id, b.ctx.b)).status);
    const [la] = loopsInXibo(va.id);
    const [lb] = loopsInXibo(vb.id);
    expect(la!.mediaId).not.toBe(lb!.mediaId);
    const folder = (c: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(c))!.id;
    expect(la!.folderId).toBe(folder(b.ids.A));
    expect(lb!.folderId).toBe(folder(b.ids.B));
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([la!.mediaId]);
    expect(widgetMedia(s2.xiboPlaylistId)).toEqual([lb!.mediaId]);

    // B passe à 2 éléments : seule SA version longue est retirée.
    const img = await makeImage("menu.jpg", b.ids.B);
    await addScreenItem(b.ctx.b, s2.id, { mediaId: img.id }, data);
    expect(["succeeded", "waiting"]).toContain((await publish(s2.id, b.ctx.b)).status);
    expect(b.mock.state.media.has(lb!.mediaId)).toBe(false);
    expect(b.mock.state.media.has(la!.mediaId)).toBe(true);
    expect((await mediaRowOf(va.id))!.loopXiboMediaId).toBe(la!.mediaId);

    // B supprime sa vidéo (retirée de la liste et republiée d'abord) : rien chez A.
    const items = await data.screenItems.list(b.ctx.b, s2.id);
    await removeScreenItem(b.ctx.b, items.find((i) => i.mediaId === vb.id)!.id, data);
    expect(["succeeded", "waiting"]).toContain((await publish(s2.id, b.ctx.b)).status);
    const del = await data.media.requestDeletion(b.ctx.b, vb.id);
    await runAll();
    expect((await job(del.job!.id)).status).toBe("succeeded");
    expect(b.mock.state.media.has(la!.mediaId)).toBe(true);
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([la!.mediaId]);
  });

  it("la version longue d'un client est invisible de l'autre : B ne peut ni lire ni supprimer la vidéo de A", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const va = await makeVideo("promo", b.ids.A);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: va.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    await expect(data.media.get(b.ctx.b, va.id)).rejects.toThrow();
    await expect(data.media.requestDeletion(b.ctx.b, va.id)).rejects.toThrow();
    expect((await data.media.list(b.ctx.b)).map((m) => m.id)).not.toContain(va.id);
    expect(loopsInXibo(va.id)).toHaveLength(1);
  });
});

describe.skipIf(!HAS_FFMPEG)("T19a QA — suppression de l'original", () => {
  it("version longue déjà supprimée à la main dans Xibo → la suppression de l'original réussit quand même", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = loopsInXibo(v.id)[0]!.mediaId;
    // Retirée de la liste (republiée avec un ménage en panne), puis supprimée à la main dans Xibo.
    await removeScreenItem(b.ctx.a, item.id, data);
    b.mock.control({ type: "http", path: `/api/library/${loop}`, method: "DELETE", status: 503, times: 1 });
    expect((await publish(s1.id)).status).toBe("succeeded");
    expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop);
    b.mock.state.media.delete(loop);

    const del = await data.media.requestDeletion(b.ctx.a, v.id);
    await runAll();
    expect((await job(del.job!.id)).status).toBe("succeeded");
    expect(await mediaRowOf(v.id)).toBeUndefined();
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(false);
  });

  it("copie en trop de la version longue (envoi doublé) → supprimée avec l'original", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const loop = loopsInXibo(v.id)[0]!;
    // Copie au même nom (réponse perdue d'un ancien envoi).
    const copy = nextId(b.mock.state, "media");
    b.mock.state.media.set(copy, { ...loop, mediaId: copy, storedAs: `${copy}.mp4` });
    await removeScreenItem(b.ctx.a, item.id, data);
    b.mock.control({ type: "http", path: `/api/library/${loop.mediaId}`, method: "DELETE", status: 503, times: 1 });
    expect((await publish(s1.id)).status).toBe("succeeded");

    const del = await data.media.requestDeletion(b.ctx.a, v.id);
    await runAll();
    expect((await job(del.job!.id)).status).toBe("succeeded");
    expect(loopsInXibo(v.id)).toEqual([]);
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(false);
  });
});

describe.skipIf(!HAS_FFMPEG)("T19a QA — conversion Xibo (T20)", () => {
  it("version longue en conversion : attente, message d'attente sans mot interne ; prête → publiée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    b.mock.control({ type: "mediaConversion", ms: 3_600_000 });
    const t0 = new Date();
    frozen = t0;
    const waiting = await publish(s1.id);
    expect(waiting.status).toBe("waiting");
    expect(await visibleText(waiting.id)).not.toMatch(INTERNAL_WORDS);
    const [loop] = loopsInXibo(v.id);
    b.mock.control({ type: "mediaReleased", mediaId: loop!.mediaId, released: 1 });
    frozen = new Date(t0.getTime() + 60_000);
    for (let i = 0; i < 10 && (await job(waiting.id)).status !== "succeeded"; i++) await runNextJob(b.deps, handlers());
    expect((await job(waiting.id)).status).toBe("succeeded");
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop!.mediaId]);
  });

  // BUG corrigé au tour 2 (était en it.fails) : si Xibo ne termine jamais la conversion de la
  // version longue (tâche de fond du CMS arrêtée, fichier qu'il ne sait pas traiter…),
  // l'écran ne peut PLUS être publié tant que sa liste est cette vidéo seule : chaque
  // publication attend 15 min puis échoue avec « Le média « promo » n'a pas pu être
  // préparé à temps », alors que la vidéo d'origine est prête et que, sans T19a, la
  // publication réussirait. Contraire à « publication jamais bloquée » (critère 3) et
  // à « commerçant : rien ne change » (critère 4). Attendu : repli sur l'original.
  it("version longue jamais prête dans Xibo (conversion bloquée) → la publication ne doit pas rester bloquée : l'original est publié", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    b.mock.control({ type: "mediaConversion", ms: 365 * 24 * 3_600_000 });
    // (Tour 2, réglage du banc, pas une assertion) Le temps figé avance d'un jour ; le Xibo
    // simulé date l'écran à l'heure réelle : sans ce seuil, l'écran paraîtrait hors ligne
    // et la publication resterait « en attente » de sa reconnexion.
    b.deps.config.offlineAfterMinutes = 3 * 24 * 60;
    const t0 = new Date();
    frozen = t0;
    const first = await publish(s1.id);
    expect(first.status).toBe("waiting");
    const finish = async (id: string) => {
      for (let i = 0; i < 10; i++) {
        const s = (await job(id)).status;
        if (s === "succeeded" || s === "failed") break;
        // Au-delà de la limite d'attente de T20 (15 min).
        frozen = new Date(frozen!.getTime() + b.deps.config.mediaConversionWaitMs + 60_000);
        await runNextJob(b.deps, handlers());
      }
      return job(id);
    };
    await finish(first.id);
    // Nouvelle publication le lendemain : l'écran doit pouvoir être publié (au moins avec l'original).
    frozen = new Date(t0.getTime() + 24 * 3_600_000);
    const next = await finish((await publish(s1.id)).id);
    // Avant le tour 2 : « failed » (« Le média « promo » n'a pas pu être préparé à temps… ») et liste vide.
    expect(next.status).toBe("succeeded");
    expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
  });
});
