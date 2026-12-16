// QA T14e — FFMPEG_PATH / FFPROBE_PATH côté worker :
// - vrai processus worker (`npm run worker`, sans .env.local) : valeur invalide
//   → refus au démarrage, code 1, message clair, avant toute ouverture de base ;
//   chemin introuvable → le worker démarre quand même (outil « absent ») ;
// - job d'envoi avec un ffmpeg réglé sur un chemin piégé : le vrai ffmpeg est
//   lancé par ce chemin (vignette créée) ; s'il plante, ni le chemin ni sa
//   sortie d'erreur n'apparaissent dans ce que voit le commerçant (job, étapes).
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MOCK_XIBO_CLIENT_ID, MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { createDataAccess } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { importMedia } from "@/server/media";
import { SERVER_PROCESSING_ERROR } from "@/server/media/formats";
import { clientMessageForJob } from "@/server/media/library";
import { HAS_FFMPEG, makeSamples, TEST_FFMPEG, TEST_FFPROBE, type Samples } from "@/server/media/test-samples";
import { detectMediaTools, NO_MEDIA_TOOLS, type MediaTools } from "@/server/media/tools";
import { createUploadMediaHandler } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-qa-t14e-worker-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

// ─── Vrai processus worker ───────────────────────────────────────────────────

function runWorker(env: Record<string, string>, until?: RegExp, ms = 90_000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    let out = "";
    const proc = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", "src/worker/index.ts"], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        NODE_ENV: "development",
        WORKER_SYNC_INTERVAL_MS: "60000",
        ALERT_SMTP_URL: "",
        ALERT_EMAIL_TO: "",
        ALERT_EMAIL_FROM: "",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`délai dépassé :\n${out}`));
    }, ms);
    // Un seul SIGTERM : un deuxième pendant la fermeture tuerait le processus (code `null` au lieu de 0).
    let stopping = false;
    const onData = (d: Buffer) => {
      out += d.toString();
      if (stopping || !until?.test(out)) return;
      stopping = true;
      proc.kill("SIGTERM");
    };
    proc.stdout!.on("data", onData);
    proc.stderr!.on("data", onData);
    proc.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

describe("QA T14e — vrai processus worker", () => {
  let mock: MockXibo;
  beforeAll(async () => {
    mock = await startMockXibo({ port: 0 });
  });
  afterAll(async () => {
    await mock?.stop();
  });
  const env = (dbDir: string) => ({
    DATABASE_URL: `pglite:${dbDir}`,
    STORAGE_DIR: path.join(scratch, "storage"),
    XIBO_URL: mock.url,
    XIBO_CLIENT_ID: MOCK_XIBO_CLIENT_ID,
    XIBO_CLIENT_SECRET: MOCK_XIBO_CLIENT_SECRET,
  });

  it.each([
    ["FFMPEG_PATH avec retour à la ligne", { FFMPEG_PATH: "/usr/bin/ffmpeg\n" }, /FFMPEG_PATH contient un caractère de contrôle/],
    ["FFPROBE_PATH avec tabulation", { FFPROBE_PATH: "\t/usr/bin/ffprobe" }, /FFPROBE_PATH contient un caractère de contrôle/],
    ["FFPROBE_PATH que des espaces", { FFPROBE_PATH: "   " }, /FFPROBE_PATH ne contient que des espaces/],
  ])("%s : refus au démarrage, code 1, message clair, base jamais ouverte", async (_label, extra, message) => {
    const dbDir = path.join(scratch, `pglite-refus-${Math.random().toString(36).slice(2)}`);
    const { code, out } = await runWorker({ ...env(dbDir), ...extra });
    expect(code, out).toBe(1);
    expect(out).toMatch(/Le worker n'a pas pu démarrer/);
    expect(out).toMatch(message);
    expect(out).not.toContain("Démarrage");
    // Refusé avant toute ouverture de base : aucun dossier PGlite créé.
    expect(await readdir(dbDir).catch(() => "absent")).toBe("absent");
  }, 60_000);

  it("FFMPEG_PATH / FFPROBE_PATH introuvables : le worker démarre et synchronise quand même, arrêt propre", async () => {
    const dbDir = path.join(scratch, "pglite-introuvable");
    const { code, out } = await runWorker(
      { ...env(dbDir), FFMPEG_PATH: "/nulle/part/ffmpeg", FFPROBE_PATH: "/nulle/part/ffprobe" },
      /écran\(s\) détecté\(s\) dans Xibo/,
    );
    expect(out).toMatch(/écran\(s\) détecté\(s\) dans Xibo/);
    expect(out).not.toContain("n'a pas pu démarrer");
    expect(code, out).toBe(0);
  }, 150_000);
});

// ─── Job d'envoi avec un chemin piégé ────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T14e — job d'envoi avec FFMPEG_PATH piégé", () => {
  let b: Bench;
  let samples: Samples;
  let tools: MediaTools = NO_MEDIA_TOOLS;
  let weird: string;

  beforeAll(async () => {
    samples = await makeSamples();
    weird = path.join(scratch, `SECRET-CHEMIN "q" $HOME ;touch PWN; $(touch PWN2)`);
    await mkdir(weird, { recursive: true });
    // Le vrai ffmpeg / ffprobe, atteint par un chemin piégé (lien symbolique).
    await symlink(TEST_FFMPEG.includes("/") ? TEST_FFMPEG : "/usr/bin/ffmpeg", path.join(weird, "ff mpeg;$X"));
    await symlink(TEST_FFPROBE.includes("/") ? TEST_FFPROBE : "/usr/bin/ffprobe", path.join(weird, "ff probe`id`"));
    await writeFile(path.join(weird, "ffmpeg-plante"), `#!/bin/sh\nif [ "$2" = "-version" ] || [ "$2" = "-encoders" ]; then exec ${"\"$(dirname \"$0\")/ff mpeg;\\$X\""} "$@"; fi\necho "Segmentation fault in $0" >&2\nexit 139\n`);
    await chmod(path.join(weird, "ffmpeg-plante"), 0o755);
  }, 60_000);
  beforeEach(async () => {
    b = await createBench();
  }, 60_000);
  afterEach(async () => {
    await b?.close();
  }, 60_000);
  afterAll(closeSharedDatabase);

  const run = () => runNextJob(b.deps, { upload_media: createUploadMediaHandler({ tools: async () => tools }) });
  const importAs = (fileName: string, buffer: Uint8Array) =>
    importMedia(b.ctx.a, { fileName, buffer }, { data: createDataAccess(b.handle.db), storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS });

  it("vrai ffmpeg lancé par un chemin piégé : vignette créée, vidéo envoyée, aucun effet de bord", async () => {
    tools = await detectMediaTools({ FFMPEG_PATH: path.join(weird, "ff mpeg;$X"), FFPROBE_PATH: path.join(weird, "ff probe`id`") });
    expect(tools).toEqual({ ffmpeg: path.join(weird, "ff mpeg;$X"), ffprobe: path.join(weird, "ff probe`id`"), canEncodeH264: true });
    const { media, job } = await importAs("v.mp4", samples.mp4);
    for (let i = 0; i < 5 && (await run()); i++);
    const row = (await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id)))[0]!;
    expect(row.status, row.error ?? "").toBe("succeeded");
    expect((await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, media.id)))[0]!.thumbnailPath).not.toBeNull();
    expect((await readdir(weird)).sort()).toEqual(["ff mpeg;$X", "ff probe`id`", "ffmpeg-plante"].sort());
  }, 90_000);

  it("ffmpeg réglé qui plante pendant le traitement : message générique, ni chemin ni sortie d'erreur pour le commerçant", async () => {
    const crash = path.join(weird, "ffmpeg-plante");
    tools = await detectMediaTools({ FFMPEG_PATH: crash, FFPROBE_PATH: path.join(weird, "ff probe`id`") });
    expect(tools.ffmpeg).toBe(crash);
    const { job } = await importAs("v.mp4", samples.mp4);
    for (let i = 0; i < 5 && (await run()); i++);
    const row = (await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id)))[0]!;
    expect(row.status).toBe("failed");
    expect(row.error).toBe(SERVER_PROCESSING_ERROR);
    const visible = JSON.stringify({ error: row.error, steps: row.steps, message: clientMessageForJob(row) });
    for (const piece of ["SECRET-CHEMIN", scratch, "Segmentation", "ffmpeg-plante"]) expect(visible).not.toContain(piece);
  }, 90_000);
});
