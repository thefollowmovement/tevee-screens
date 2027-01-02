// T14za : lignes du journal du worker écrites par la version longue d'une vidéo
// seule (`video-loop.ts`) — version longue refusée par Xibo, échec après
// plusieurs essais, ménage — et fin de la sortie d'erreur de ffmpeg. Message
// piégé : une seule ligne, échappée, bornée ; la publication réussit comme
// avant. Contre le Xibo simulé, avec le vrai ffmpeg (FFMPEG_PATH / FFPROBE_PATH).
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { detectMediaTools, type MediaTools } from "@/server/media/tools";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError, XiboValidationError, type XiboClient } from "@/server/xibo";
import { NBSP } from "@/test-utils/espaces";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import type { VideoLoopLimits, VideoLoopOptions } from "./jobs/video-loop";
import { LOG_ERROR_MAX_LENGTH } from "./log-text";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Limites réduites : vidéo de 2 s → 5 répétitions (10 s). */
const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const TRAP = `Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e${"z".repeat(1000)}`;
const TRAP_LOGGED = String.raw`Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e`;

function expectSafe(line: string) {
  expect(line, JSON.stringify(line.slice(0, 300))).not.toMatch(UNSAFE);
  expect(line).not.toContain("z".repeat(LOG_ERROR_MAX_LENGTH));
  expect(line.length).toBeLessThan(250 + LOG_ERROR_MAX_LENGTH + 1);
  expect(line).toMatch(/…/);
}

let b: Bench;
let data: DataAccess;
let workDir: string;
let sample: string;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t14za-"));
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
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});

function handlers(options: VideoLoopOptions = {}): JobHandlers {
  return { ...JOB_HANDLERS, publish: createPublishHandler({ limits: LIMITS, ...options }) };
}
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const warnings = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);
const loopsInXibo = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));

/** Client Xibo dont les méthodes choisies échouent ; les autres passent au vrai client (simulé). */
function failing(xibo: XiboClient, methods: string[], error: () => Error): XiboClient {
  return new Proxy(xibo, {
    get(target, key) {
      if (methods.includes(String(key))) {
        return async () => {
          throw error();
        };
      }
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

async function runAll(h: JobHandlers = handlers(), maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, h))) return;
}

async function prepare(screenId: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

/** Vidéo du client A, déjà envoyée à Xibo (fichier d'origine sur disque). */
async function makeVideo(name: string) {
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name, type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await copyFile(sample, file);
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

async function publish(screenId: string, h: JobHandlers = handlers()) {
  const { job: j } = await requestPublish(b.ctx.a, screenId, data);
  for (let i = 0; i < 15; i++) {
    const status = (await job(j.id)).status;
    if (status === "succeeded" || status === "failed" || status === "waiting") break;
    await runNextJob(b.deps, h);
  }
  return job(j.id);
}

describe.skipIf(!HAS_FFMPEG)("T14za — journal de la version longue (video-loop.ts)", () => {
  it("version longue refusée par Xibo (message piégé) → une ligne sûre et bornée ; original publié", async () => {
    const s1 = await prepare(b.ids.screen1);
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    b.deps = { ...b.deps, xibo: failing(b.xibo, ["uploadMedia"], () => new XiboValidationError(TRAP)) };
    const done = await publish(s1.id);
    expect(done).toMatchObject({ status: "succeeded", error: null });
    const line = warnings().find((m) => m.includes("version longue refusée par Xibo"));
    expect(line).toContain(`Média ${v.id}\u00a0: version longue refusée par Xibo (XiboValidationError: ${TRAP_LOGGED}`);
    expect(line!.endsWith("…)\u00a0; fichier d'origine publié.")).toBe(true);
    expectSafe(line!);
  });

  it("envoi impossible après plusieurs essais (message piégé) → une ligne sûre et bornée ; original publié au dernier essai", async () => {
    const s1 = await prepare(b.ids.screen1);
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    b.deps = { ...b.deps, xibo: failing(b.xibo, ["uploadMedia"], () => new XiboUnavailableError(TRAP)) };
    const done = await publish(s1.id);
    expect(done.status).toBe("succeeded");
    expect(done.attempts).toBe(b.deps.config.jobMaxAttempts - 1);
    const line = warnings().find((m) => m.includes("après plusieurs essais"));
    expect(line).toContain(`Média ${v.id}\u00a0: envoi de la version longue impossible après plusieurs essais (XiboUnavailableError: ${TRAP_LOGGED}`);
    expect(line!.endsWith("…)\u00a0; fichier d'origine publié.")).toBe(true);
    expectSafe(line!);
  });

  it("ménage : version longue pas encore retirée de Xibo (message piégé) → une ligne sûre et bornée ; publication réussie", async () => {
    const s1 = await prepare(b.ids.screen1);
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    expect((await publish(s1.id)).status).toBe("succeeded");
    const [loop] = loopsInXibo(v.id);
    expect(loop).toBeDefined();
    // Deuxième vidéo : la liste n'a plus une seule vidéo, la version longue doit partir.
    const v2 = await makeVideo("v2");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v2.id }, data);
    b.deps = { ...b.deps, xibo: failing(b.xibo, ["deleteMedia"], () => new XiboUnavailableError(TRAP)) };
    expect((await publish(s1.id)).status).toBe("succeeded");
    const line = warnings().find((m) => m.includes("pas encore retirée de Xibo"));
    expect(line).toContain(`Média ${v.id}\u00a0: version longue ${loop!.mediaId} pas encore retirée de Xibo (XiboUnavailableError: ${TRAP_LOGGED}`);
    expect(line!.endsWith("…)\u00a0; nouvel essai à la prochaine mise à jour des écrans du client.")).toBe(true);
    expectSafe(line!);
    expect(b.mock.state.media.has(loop!.mediaId)).toBe(true);
  });

  it("ffmpeg en échec avec une longue sortie d'erreur → le journal en garde la FIN (lignes utiles), précédée de « … »", async () => {
    const script = path.join(workDir, "ffmpeg-bavard.sh");
    await writeFile(
      script,
      [
        "#!/bin/sh",
        `i=0; while [ $i -lt 200 ]; do printf 'ligne de début sans intérêt %s\\n' $i >&2; i=$((i+1)); done`,
        "printf 'Erreur utile \\033[31m : Invalid data found when processing input\\n' >&2",
        "exit 1",
        "",
      ].join("\n"),
    );
    await chmod(script, 0o755);
    const s1 = await prepare(b.ids.screen1);
    const v = await makeVideo("v");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    const tools: MediaTools = { ...(await detectMediaTools()), ffmpeg: script };
    const done = await publish(s1.id, handlers({ tools: async () => tools }));
    expect(done.status).toBe("succeeded");
    const line = warnings().find((m) => m.includes("version longue impossible"));
    expect(line).toBeDefined();
    expect(line!.endsWith(String.raw`Erreur utile \u001b[31m : Invalid data found when processing input)${NBSP}; fichier d'origine publié.`)).toBe(true);
    expect(line).not.toContain("sans intérêt 0\\n");
    expect(line).toContain("a échoué (code 1). …");
    expect(line).not.toMatch(UNSAFE);
    const details = line!.slice(line!.indexOf("a échoué (code 1). ") + "a échoué (code 1). ".length, line!.lastIndexOf(")\u00a0; fichier"));
    expect(details.length).toBe(LOG_ERROR_MAX_LENGTH + 1);
  });
});
