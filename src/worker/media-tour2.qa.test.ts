// QA T07a, tour 2 (worker) : état « en cours de suppression » sous toutes ses
// coutures (pendant la suppression, échec Xibo, tâche arrêtée par le runner,
// suppressions simultanées, envoi d'un worker gelé), bail (recompression et
// contrôle lents, worker réellement gelé), fichiers coupés ou abîmés, écart
// de durée à 4 % et 6 %, vidéos déjà conformes ou non, MOV, dimensions
// limites, runner partagé (capture T05a, écritures sérialisées).
// Tests uniquement.
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, MEDIA_BEING_DELETED, type DataAccess } from "@/server/auth";
import { campaigns, jobs, media as mediaTable, type JobStep } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia, UPLOAD_IN_PROGRESS } from "@/server/media/delete";
import { detectMediaFormat, isQuickTimeMovie, MOV_NEEDS_CONVERSION } from "@/server/media/formats";
import { HAS_FFMPEG, MAGIC, TEST_FFMPEG, shellQuote } from "@/server/media/test-samples";
import { detectMediaTools, isFastStart, NO_MEDIA_TOOLS, probeMedia, type MediaTools } from "@/server/media/tools";
import { requestScreenshot } from "@/server/screens/screenshot";
import type { WorkerDeps } from "./deps";
import { screenshotHandler } from "./jobs/screenshot";
import { createDeleteMediaHandler, createUploadMediaHandler, VIDEO_UNREADABLE } from "./jobs/media";
import { INTERRUPTED_TOO_OFTEN, JobRefusedError, runNextJob, type JobHandlers } from "./jobs/runner";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let tools: MediaTools;
let realTools: MediaTools;
let scratch: string;
let bin: string;
const S: Record<string, Uint8Array> = {};

/** Marqueur des `sleep` lancés par nos faux ffmpeg (pour vérifier qu'aucun ne reste). */
const SLEEP_MARK = "1.537";
/** Message si l'échantillon « non faststart » a quand même l'index en tête. */
const NOT_FASTSTART_SAMPLE_WRONG =
  "échantillon « non faststart » généré avec -movflags -faststart mais index en tête : le ffmpeg des tests ignore l'option " +
  "(essayer FFMPEG_PATH=/usr/bin/ffmpeg FFPROBE_PATH=/usr/bin/ffprobe)";

beforeAll(async () => {
  realTools = await detectMediaTools();
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-qa-t07a-t2w-"));
  bin = await mkdtemp(path.join(tmpdir(), "tevee-qa-t07a-t2bin-"));
  const script = async (name: string, body: string) => {
    await writeFile(path.join(bin, name), body);
    await chmod(path.join(bin, name), 0o755);
  };
  // Recompression lente (compte ses lancements), le reste normal.
  await script(
    "ffmpeg-slow-x264",
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "libx264" ]; then echo x >> "${bin}/x264.count"; sleep ${SLEEP_MARK}; fi; done\nexec ${shellQuote(TEST_FFMPEG)} "$@"\n`,
  );
  // Contrôle du décodage (-f null) lent (compte ses lancements), le reste normal.
  await script(
    "ffmpeg-slow-decode",
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "null" ]; then echo x >> "${bin}/decode.count"; sleep ${SLEEP_MARK}; fi; done\nexec ${shellQuote(TEST_FFMPEG)} "$@"\n`,
  );
  // Les mêmes, mais retenus tant que le fichier « hold » existe (T75b) : le test décide de la durée.
  for (const [name, word, counter] of [["ffmpeg-held-x264", "libx264", "x264.count"], ["ffmpeg-held-decode", "null", "decode.count"]] as const) {
    await script(
      name,
      `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "${word}" ]; then echo x >> "${bin}/${counter}"; while [ -e "${bin}/hold" ]; do sleep 0.02; done; fi; done\nexec ${shellQuote(TEST_FFMPEG)} "$@"\n`,
    );
  }
  // Recompression qui « réussit » mais coupe la vidéo à 9,6 s ou 9,4 s (sur 10 s).
  for (const [name, seconds] of [["ffmpeg-cut-4", "9.6"], ["ffmpeg-cut-6", "9.4"]] as const) {
    await script(
      name,
      `#!/bin/bash\nfor a in "$@"; do if [ "$a" = "libx264" ]; then out="\${@: -1}"; set -- "\${@:1:$#-1}"; exec ${shellQuote(TEST_FFMPEG)} "$@" -t ${seconds} "$out"; fi; done\nexec ${shellQuote(TEST_FFMPEG)} "$@"\n`,
    );
  }
  if (!HAS_FFMPEG) return;
  const h264 = ["-c:v", "libx264", "-preset", "ultrafast"];
  const tone = ["-f", "lavfi", "-i", "sine=frequency=440"];
  const src = (size: string, rate = 25) => ["-f", "lavfi", "-i", `testsrc=size=${size}:rate=${rate}`];
  const fs = ["-movflags", "+faststart"];
  // Index après les données, demandé explicitement : certains ffmpeg (lanceur de /usr/local/bin) mettent +faststart par défaut.
  const noFs = ["-movflags", "-faststart"];
  S.conform = await gen("conform.mp4", [...src("320x240"), ...tone, "-t", "2", ...h264, "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", ...fs]);
  S.mute = await gen("mute.mp4", [...src("320x240"), "-t", "2", ...h264, "-pix_fmt", "yuv420p", ...fs]);
  S.yuv422 = await gen("422.mp4", [...src("320x240"), "-t", "1", ...h264, "-pix_fmt", "yuv422p", ...fs]);
  S.hevc = await gen("hevc.mp4", [
    ...src("320x240"), "-t", "1", "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error",
    "-pix_fmt", "yuv420p", "-tag:v", "hvc1", ...fs,
  ]);
  S.notFaststart = await gen("nofs.mp4", [...src("320x240"), ...tone, "-t", "2", ...h264, "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", ...noFs]);
  S.mp3 = await gen("mp3.mp4", [...src("320x240"), ...tone, "-t", "2", ...h264, "-pix_fmt", "yuv420p", "-c:a", "libmp3lame", "-shortest", ...fs]);
  S.portrait = await gen("portrait.mp4", [...src("1080x1920", 10), "-t", "0.5", ...h264, "-pix_fmt", "yuv420p", ...fs]);
  await writeFile(path.join(scratch, "for-rotation.mp4"), S.mute);
  S.rotated = await gen("rotated.mp4", ["-display_rotation", "90", "-i", path.join(scratch, "for-rotation.mp4"), "-c", "copy", ...fs]);
  S.tenSeconds = await gen("ten.mp4", [...src("640x360"), "-t", "10", ...h264, "-pix_fmt", "yuv444p", ...fs]);
  S.big444 = await gen("big444.mp4", [...src("1280x720"), ...tone, "-t", "2", ...h264, "-pix_fmt", "yuv444p", "-c:a", "aac", "-shortest", ...fs]);
  S.mov = await gen("iphone.mov", [...src("320x240"), ...tone, "-t", "1", ...h264, "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", ...fs, "-f", "mov"]);
  S.uhd = await gen("uhd.mp4", ["-f", "lavfi", "-i", "color=c=red:s=4096x2304:r=1", "-frames:v", "1", ...h264, "-pix_fmt", "yuv444p"]);
  S.uhdPortrait = await gen("uhdp.mp4", ["-f", "lavfi", "-i", "color=c=red:s=2304x4096:r=1", "-frames:v", "1", ...h264, "-pix_fmt", "yuv444p"]);
}, 300_000);
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  tools = NO_MEDIA_TOOLS;
}, 60_000);
afterEach(async () => {
  await rm(path.join(bin, "hold"), { force: true });
  await b?.close();
}, 60_000);
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
  await rm(bin, { recursive: true, force: true });
  await closeSharedDatabase();
});

async function gen(name: string, args: string[]): Promise<Uint8Array> {
  const out = path.join(scratch, name);
  const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", ...args, out], { stdio: ["ignore", "ignore", "pipe"] });
  if (r.status !== 0) throw new Error(`ffmpeg (${name}) : ${r.stderr?.toString()}`);
  return new Uint8Array(await readFile(out));
}

const handlers = (): JobHandlers => ({
  upload_media: createUploadMediaHandler({ tools: async () => tools }),
  delete_media: createDeleteMediaHandler(),
  screenshot: screenshotHandler,
});
const run = (deps: WorkerDeps = b.deps) => runNextJob(deps, handlers());
const runAll = async (max = 12) => {
  for (let i = 0; i < max && (await run()); i++) {
    // jusqu'à ce qu'il n'y ait plus rien à faire
  }
};
const serviceDeps = (): MediaServiceDeps => ({ data, storageDir: b.deps.config.storageDir, tools: async () => tools });
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0];
const xiboMedia = () => [...b.mock.state.media.values()];
const xiboCopies = (mediaId: string) => xiboMedia().filter((m) => m.name === `tevee-media-${mediaId}`);
const libraryPosts = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/library").length;
const storageFile = (mediaId: string) => path.join(b.deps.config.storageDir, `media/${mediaId}.mp4`);
const incoming = () => readdir(path.join(b.deps.config.storageDir, "media/incoming")).catch(() => [] as string[]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const count = async (name: string) => (await readFile(path.join(bin, name), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
const resetCount = (name: string) => rm(path.join(bin, name), { force: true });
const fakeTools = (ffmpeg: string): MediaTools => ({ ...realTools, ffmpeg: path.join(bin, ffmpeg) });

async function importAs(fileName: string, buffer: Uint8Array) {
  return importMedia(b.ctx.a, { fileName, buffer }, serviceDeps());
}

async function uploaded(fileName = "Promo.png", buffer: Uint8Array = MAGIC.png()) {
  const imported = await importAs(fileName, buffer);
  await runAll();
  const row = (await mediaRow(imported.media.id))!;
  expect(row.xiboMediaId).not.toBeNull();
  return row;
}

/** ffprobe du fichier tel qu'il a été reçu par le Xibo simulé. */
async function probeXibo(mediaId: string) {
  const copies = xiboCopies(mediaId);
  expect(copies).toHaveLength(1);
  const file = path.join(scratch, `xibo-${mediaId}.mp4`);
  await writeFile(file, copies[0]!.bytes);
  return probeMedia(realTools.ffprobe!, file, "video");
}

async function newCampaign(clientId: string) {
  const [campaign] = await b.handle.db
    .insert(campaigns)
    .values({ clientId, name: "Soldes", frequency: "once", allDay: true, startDate: "2026-10-25", mode: "replace" })
    .returning();
  return campaign!;
}

// T10b1 : par le service, seul chemin de création ouvert au client.
const express = (mediaId: string) =>
  data.expressBroadcasts.createWithSyncJob(b.ctx.a, {
    mediaId,
    startsAt: new Date("2026-10-25T00:30:00Z"),
    endsAt: new Date("2026-10-25T02:30:00Z"),
    screenIds: [b.ids.screen1],
  });

// ─── État « en cours de suppression » ────────────────────────────────────

describe("QA T07a tour 2 — en cours de suppression", () => {
  it("pendant la suppression dans Xibo : écran, campagne et diffusion refusés ; à la fin, rien n'a été ajouté", async () => {
    const media = await uploaded();
    const campaign = await newCampaign(b.ids.A);
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", delayMs: 1500, times: 1 });
    const running = run();
    // Attendre que la demande de suppression soit arrivée dans Xibo (réponse retenue).
    const deleteSent = () => b.mock.requests().some((r) => r.method === "DELETE" && r.path === `/api/library/${media.xiboMediaId}`);
    for (let i = 0; i < 100 && !deleteSent(); i++) await sleep(20);
    expect(deleteSent()).toBe(true);
    expect((await jobRow(job.id)).status).toBe("running");
    expect((await mediaRow(media.id))!.deletingAt).not.toBeNull();
    await expect(data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 0 })).rejects.toThrow(MEDIA_BEING_DELETED);
    await expect(data.campaigns.setMedia(b.ctx.a, campaign.id, [media.id])).rejects.toThrow(MEDIA_BEING_DELETED);
    await expect(express(media.id)).rejects.toThrow(MEDIA_BEING_DELETED);
    await running; // la réponse retenue dépasse le délai du client Xibo du banc (1 s) : nouvel essai
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(await mediaRow(media.id)).toBeUndefined();
    expect(xiboMedia()).toHaveLength(0);
    expect(await data.campaigns.listMedia(b.ctx.a, campaign.id)).toEqual([]);
  }, 30_000);

  it("échec Xibo sur une COPIE en double (supprimée en premier) : état levé, média relié intact dans Xibo et en base", async () => {
    const media = await uploaded();
    const copy = await b.xibo.uploadMedia({
      file: new Blob([Buffer.from(MAGIC.png())], { type: "image/png" }),
      fileName: `tevee-media-${media.id}.png`,
      name: `tevee-media-${media.id}`,
    });
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${copy.mediaId}`, method: "DELETE", status: 500 });
    await runAll();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    const row = (await mediaRow(media.id))!;
    expect(row.deletingAt).toBeNull();
    expect(row.xiboMediaId).toBe(media.xiboMediaId);
    expect(xiboMedia().map((m) => m.mediaId)).toContain(media.xiboMediaId);
    expect(b.mock.requests().filter((r) => r.method === "DELETE" && r.path === `/api/library/${media.xiboMediaId}`)).toHaveLength(0);
    // De nouveau utilisable.
    await data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 0 });
  }, 30_000);

  it("échec de la recherche dans Xibo (GET /library en 500, 3 fois) : état levé, média intact", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: "/api/library", method: "GET", status: 500 });
    await runAll();
    expect((await jobRow(job.id)).status).toBe("failed");
    const row = (await mediaRow(media.id))!;
    expect(row).toMatchObject({ deletingAt: null, xiboMediaId: media.xiboMediaId });
    expect(xiboCopies(media.id)).toHaveLength(1);
  }, 30_000);

  it("tâche arrêtée par le runner (interrompue 3 fois) : l'état reste (limite connue) ; une nouvelle demande crée une tâche qui termine la suppression", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    await b.handle.db
      .update(jobs)
      .set({ status: "running", attempts: b.deps.config.jobMaxAttempts, runAfter: new Date(Date.now() - 1000) })
      .where(eq(jobs.id, job.id));
    await run();
    expect(await jobRow(job.id)).toMatchObject({ status: "failed", error: INTERRUPTED_TOO_OFTEN });
    expect((await mediaRow(media.id))!.deletingAt).not.toBeNull();
    await expect(data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 0 })).rejects.toThrow(MEDIA_BEING_DELETED);

    const again = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    expect(again.id).not.toBe(job.id);
    expect(again.status).toBe("pending");
    await runAll();
    expect((await jobRow(again.id)).status).toBe("succeeded");
    expect(await mediaRow(media.id)).toBeUndefined();
    expect(xiboMedia()).toHaveLength(0);
  }, 30_000);

  it("tâche arrêtée par le runner APRÈS la suppression dans Xibo : la nouvelle demande termine sans erreur", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    await b.xibo.deleteMedia(media.xiboMediaId!);
    await b.handle.db.update(mediaTable).set({ xiboMediaId: null }).where(eq(mediaTable.id, media.id));
    await b.handle.db
      .update(jobs)
      .set({ status: "running", attempts: b.deps.config.jobMaxAttempts, runAfter: new Date(Date.now() - 1000) })
      .where(eq(jobs.id, job.id));
    await run();
    const again = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    await runAll();
    expect((await jobRow(again.id)).status).toBe("succeeded");
    expect(await mediaRow(media.id)).toBeUndefined();
  }, 30_000);

  it("deux suppressions simultanées et deux workers : une seule tâche, un seul DELETE vers Xibo", async () => {
    const media = await uploaded();
    const [j1, j2] = await Promise.all([deleteMedia(b.ctx.a, media.id, serviceDeps()), deleteMedia(b.ctx.a, media.id, serviceDeps())]);
    expect(j2.id).toBe(j1.id);
    const took = await Promise.all([run(), run()]);
    expect(took.filter(Boolean)).toHaveLength(1);
    await runAll();
    expect((await jobRow(j1.id)).status).toBe("succeeded");
    expect(b.mock.requests().filter((r) => r.method === "DELETE" && r.path.startsWith("/api/library/"))).toHaveLength(1);
    expect(await mediaRow(media.id)).toBeUndefined();
  }, 30_000);

  it("suppression demandée pendant un envoi lent (job « running ») : refusée, le média n'est pas marqué", async () => {
    const { media, job } = await importAs("a.png", MAGIC.png());
    b.mock.control({ type: "http", path: "/api/library", method: "POST", delayMs: 1000, times: 1 });
    const running = run();
    await sleep(300);
    expect((await jobRow(job.id)).status).toBe("running");
    await expect(deleteMedia(b.ctx.a, media.id, serviceDeps())).rejects.toThrow(UPLOAD_IN_PROGRESS);
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
    await running;
    expect((await jobRow(job.id)).status).toBe("succeeded");
  }, 30_000);

  it("worker d'envoi gelé, sa tâche arrêtée par le runner, média supprimé ; le worker se réveille : aucune copie orpheline dans Xibo", async () => {
    b.deps.config = { ...b.deps.config, jobLeaseMs: 300 };
    const frozen = new Date();
    const frozenWorker: WorkerDeps = { ...b.deps, now: () => frozen };
    const { media, job } = await importAs("a.png", MAGIC.png());
    b.mock.control({ type: "http", path: "/api/library", method: "POST", delayMs: 3000, times: 1 });
    const sleeping = run(frozenWorker);
    await sleep(700);
    // Le runner abandonne la tâche (nombre maximal de tentatives).
    await b.handle.db.update(jobs).set({ attempts: b.deps.config.jobMaxAttempts }).where(eq(jobs.id, job.id));
    await run();
    expect((await jobRow(job.id)).status).toBe("failed");
    const del = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    await runAll();
    expect((await jobRow(del.id)).status).toBe("succeeded");
    expect(await mediaRow(media.id)).toBeUndefined();
    await sleeping;
    await sleep(200);
    expect(libraryPosts(), "l'envoi du worker gelé est bien arrivé dans Xibo").toBe(1);
    expect(xiboCopies(media.id), "copie orpheline laissée dans Xibo").toHaveLength(0);
    expect((await jobRow(job.id)).status).toBe("failed");
  }, 30_000);
});

// ─── Bail ─────────────────────────────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T07a tour 2 — bail pendant les étapes longues", () => {
  const LEASE_MS = 400;
  /**
   * Premier worker tenu dans son étape longue pendant plusieurs fois le bail
   * (T75b). L'horloge des workers n'avance que sur demande, et seulement une fois
   * le bail renouvelé : une machine chargée rend le test plus lent, jamais rouge.
   * Un bail qui ne serait plus renouvelé le fait toujours échouer.
   */
  async function holdFirstWorker(jobId: string, counter: string) {
    let clock = Date.now();
    b.deps.now = () => new Date(clock);
    await writeFile(path.join(bin, "hold"), "");
    const timers = vi.spyOn(globalThis, "setInterval");
    const first = run();
    await vi.waitFor(async () => expect(await count(counter), "étape longue commencée").toBe(1), { timeout: 20_000 });
    for (let i = 0; i < 8; i++) {
      clock += 250;
      await vi.waitFor(async () => expect((await jobRow(jobId)).runAfter?.getTime(), "bail renouvelé").toBe(clock + LEASE_MS), { timeout: 20_000 });
      expect(await run(), `second worker à ${(i + 1) * 250} ms`).toBe(false);
    }
    await rm(path.join(bin, "hold"));
    await first;
    // Et il est demandé trois fois par bail, en temps réel.
    const delays = timers.mock.calls.map(([, ms]) => ms);
    timers.mockRestore();
    expect(delays).toContain(Math.floor(LEASE_MS / 3));
  }

  it("recompression lente, bail court : renouvelé, aucun autre worker ne prend la tâche, une recompression, une copie", async () => {
    b.deps.config = { ...b.deps.config, jobLeaseMs: LEASE_MS };
    await resetCount("x264.count");
    tools = fakeTools("ffmpeg-held-x264");
    const { media, job } = await importAs("grande.mp4", S.big444!);
    await holdFirstWorker(job.id, "x264.count");
    const done = await jobRow(job.id);
    expect(done).toMatchObject({ status: "succeeded", attempts: 0, resultUncertain: false });
    expect(await count("x264.count")).toBe(1);
    expect(xiboCopies(media.id)).toHaveLength(1);
    expect(libraryPosts()).toBe(1);
  }, 60_000);

  it("contrôle du décodage lent (vidéo déjà conforme), bail court : renouvelé, un seul contrôle, une copie", async () => {
    b.deps.config = { ...b.deps.config, jobLeaseMs: LEASE_MS };
    await resetCount("decode.count");
    tools = fakeTools("ffmpeg-held-decode");
    const { media, job } = await importAs("ok.mp4", S.conform!);
    await holdFirstWorker(job.id, "decode.count");
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(await count("decode.count")).toBe(1);
    expect(xiboCopies(media.id)).toHaveLength(1);
    expect(xiboCopies(media.id)[0]!.bytes).toEqual(S.conform);
  }, 60_000);

  it("worker réellement gelé pendant l'envoi : le second reprend, la copie en trop du premier est supprimée", async () => {
    b.deps.config = { ...b.deps.config, jobLeaseMs: 300 };
    const frozen = new Date();
    const frozenWorker: WorkerDeps = { ...b.deps, now: () => frozen };
    const { media, job } = await importAs("a.png", MAGIC.png());
    b.mock.control({ type: "http", path: "/api/library", method: "POST", delayMs: 2500, times: 1 });
    const sleeping = run(frozenWorker);
    await sleep(700);
    expect(await run(), "le second worker reprend la tâche abandonnée").toBe(true);
    expect((await jobRow(job.id)).status).toBe("succeeded");
    const kept = (await mediaRow(media.id))!.xiboMediaId;
    await sleeping;
    await sleep(200);
    expect(xiboCopies(media.id).map((m) => m.mediaId)).toEqual([kept]);
    expect(libraryPosts()).toBe(2);
    expect((await jobRow(job.id)).status).toBe("succeeded");
  }, 30_000);

  it("worker gelé pendant la recompression : le second reprend ; à la fin une copie, fichier lisible, taille en base = fichier", async () => {
    b.deps.config = { ...b.deps.config, jobLeaseMs: 300 };
    await resetCount("x264.count");
    tools = fakeTools("ffmpeg-slow-x264");
    const frozen = new Date();
    const frozenWorker: WorkerDeps = { ...b.deps, now: () => frozen };
    const { media, job } = await importAs("grande.mp4", S.big444!);
    const sleeping = run(frozenWorker);
    await sleep(700);
    const second = run();
    await Promise.all([sleeping, second]);
    await sleep(200);
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(await count("x264.count"), "le second worker a bien repris (deux recompressions)").toBe(2);
    expect(xiboCopies(media.id)).toHaveLength(1);
    const row = (await mediaRow(media.id))!;
    expect(row.xiboMediaId).toBe(xiboCopies(media.id)[0]!.mediaId);
    expect(row.sizeBytes).toBe((await stat(storageFile(media.id))).size);
    const probe = await probeMedia(realTools.ffprobe!, storageFile(media.id), "video");
    expect(probe.videoCodec).toBe("h264");
    expect(await incoming()).toEqual([]);
  }, 60_000);
});

// ─── Fichiers coupés et abîmés ────────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T07a tour 2 — fichiers coupés ou abîmés : jamais de faux succès", () => {
  const expectFailedNothingSent = async (jobId: string) => {
    const done = await jobRow(jobId);
    expect(done.status, done.error ?? "").toBe("failed");
    expect(done.error).toBe(VIDEO_UNREADABLE);
    expect(xiboMedia()).toHaveLength(0);
    expect(libraryPosts()).toBe(0);
    expect(await incoming()).toEqual([]);
  };
  const cut = (data: Uint8Array, ratio: number) => data.subarray(0, Math.floor(data.length * ratio));
  const damaged = (data: Uint8Array, at: number) => {
    const copy = Uint8Array.from(data);
    const offset = Math.floor(copy.length * at);
    for (let i = 0; i < 400; i++) copy[offset + i] = (i * 37) & 0xff;
    return copy;
  };

  for (const ratio of [0.7, 0.97]) {
    it(`MP4 déjà conforme (faststart) coupé à ${ratio * 100} % : contrôle du décodage en échec`, async () => {
      tools = realTools;
      const { job } = await importAs("coupe.mp4", cut(S.conform!, ratio));
      await runAll();
      await expectFailedNothingSent(job.id);
    }, 60_000);
  }

  it("MP4 faststart à recompresser (4:4:4) coupé à 70 % : recompression en échec", async () => {
    tools = realTools;
    const { job } = await importAs("coupe.mp4", cut(S.big444!, 0.7));
    await runAll();
    await expectFailedNothingSent(job.id);
  }, 60_000);

  it("MP4 non faststart coupé, importé sans ffprobe puis traité avec ffmpeg : échec", async () => {
    const { job } = await importAs("coupe.mp4", cut(S.notFaststart!, 0.8));
    tools = realTools;
    await runAll();
    await expectFailedNothingSent(job.id);
  }, 60_000);

  it("vidéo conforme avec quelques images abîmées : échec", async () => {
    tools = realTools;
    const { job } = await importAs("abimee.mp4", damaged(S.conform!, 0.6));
    await runAll();
    await expectFailedNothingSent(job.id);
  }, 60_000);

  it("vidéo à recompresser avec quelques images abîmées : échec", async () => {
    tools = realTools;
    const { job } = await importAs("abimee.mp4", damaged(S.big444!, 0.6));
    await runAll();
    await expectFailedNothingSent(job.id);
  }, 60_000);

  it("recompression qui rend une vidéo 4 % plus courte : tolérée, envoyée", async () => {
    tools = fakeTools("ffmpeg-cut-4");
    const { media, job } = await importAs("dix.mp4", S.tenSeconds!);
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    const probe = await probeXibo(media.id);
    expect(probe.durationMs).toBeGreaterThanOrEqual(9500);
    expect(probe.durationMs).toBeLessThanOrEqual(9700);
  }, 90_000);

  it("recompression qui rend une vidéo 6 % plus courte : échec, rien envoyé, original intact", async () => {
    tools = fakeTools("ffmpeg-cut-6");
    const { media, job } = await importAs("dix.mp4", S.tenSeconds!);
    await runAll();
    await expectFailedNothingSent(job.id);
    expect(new Uint8Array(await readFile(storageFile(media.id)))).toEqual(S.tenSeconds);
  }, 90_000);
});

// ─── Vidéo déjà conforme ou non ──────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T07a tour 2 — recompression seulement quand il le faut", () => {
  const sentAsIs = async (name: string, sample: Uint8Array) => {
    tools = realTools;
    const { media, job } = await importAs(name, sample);
    await runAll();
    const done = await jobRow(job.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    expect(done.steps.find((s: JobStep) => s.key === "optimize")).toMatchObject({ status: "skipped" });
    expect(xiboCopies(media.id)[0]!.bytes).toEqual(sample);
  };
  const recompressed = async (name: string, sample: Uint8Array) => {
    tools = realTools;
    const { media, job } = await importAs(name, sample);
    await runAll();
    const done = await jobRow(job.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    expect(done.steps.find((s: JobStep) => s.key === "optimize")).toMatchObject({ status: "succeeded" });
    expect(xiboCopies(media.id)[0]!.bytes).not.toEqual(sample);
    const probe = await probeXibo(media.id);
    expect(probe).toMatchObject({ videoCodec: "h264", pixelFormat: "yuv420p", rotation: 0 });
    return probe;
  };

  it("H.264 4:2:0 + AAC, faststart : envoyée telle quelle", () => sentAsIs("ok.mp4", S.conform!), 60_000);
  it("sans son, faststart : envoyée telle quelle", () => sentAsIs("muette.mp4", S.mute!), 60_000);
  it("portrait 1080×1920, faststart : envoyée telle quelle", () => sentAsIs("portrait.mp4", S.portrait!), 60_000);
  it("H.264 4:2:2 : recompressée en 4:2:0", () => recompressed("422.mp4", S.yuv422!), 60_000);
  it("HEVC : recompressée en H.264", () => recompressed("hevc.mp4", S.hevc!), 60_000);
  it("son MP3 : recompressée (AAC)", async () => {
    const probe = await recompressed("mp3.mp4", S.mp3!);
    expect(probe.audioCodec).toBe("aac");
  }, 60_000);
  it("rotation de 90° : recompressée, image redressée (240×320), plus de rotation", async () => {
    const probe = await recompressed("rot.mp4", S.rotated!);
    expect([probe.width, probe.height]).toEqual([240, 320]);
  }, 60_000);
  it("non faststart : recompressée (index en tête)", async () => {
    // T14ze : l'échantillon est généré avec `-movflags -faststart` (index après les données), car le faux ffmpeg
    // de /usr/local/bin (2026-12-22) range l'index en tête par défaut. Garde-fou : si un ffmpeg ignore l'option,
    // ce test le dit au lieu de passer à tort.
    expect(await isFastStart(path.join(scratch, "nofs.mp4")), NOT_FASTSTART_SAMPLE_WRONG).toBe(false);
    await recompressed("nofs.mp4", S.notFaststart!);
  }, 60_000);
  it("4096×2304 : recompressée en 1920×1080", async () => {
    const probe = await recompressed("uhd.mp4", S.uhd!);
    expect([probe.width, probe.height]).toEqual([1920, 1080]);
  }, 120_000);
  it("2304×4096 : recompressée en 1080×1920", async () => {
    const probe = await recompressed("uhdp.mp4", S.uhdPortrait!);
    expect([probe.width, probe.height]).toEqual([1080, 1920]);
  }, 120_000);
});

// ─── MOV ──────────────────────────────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T07a tour 2 — MOV (iPhone)", () => {
  it("MOV déjà en H.264/AAC faststart : quand même converti, Xibo reçoit un vrai MP4 (octets vérifiés)", async () => {
    expect(isQuickTimeMovie(S.mov!)).toBe(true);
    tools = realTools;
    const { media, job } = await importAs("IMG_0001.MOV", S.mov!);
    await runAll();
    const done = await jobRow(job.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    const sent = xiboCopies(media.id)[0]!.bytes;
    expect(sent).not.toEqual(S.mov);
    expect(isQuickTimeMovie(sent)).toBe(false);
    expect(detectMediaFormat(sent)?.mimeType).toBe("video/mp4");
    expect(Buffer.from(sent).includes(Buffer.from("ftypqt  ", "latin1"))).toBe(false);
    expect(isQuickTimeMovie(await readFile(storageFile(media.id)))).toBe(false);
  }, 60_000);

  it("ffmpeg présent à l'import, absent au moment du job : échec clair, rien envoyé", async () => {
    tools = realTools;
    const { media, job } = await importAs("IMG_0001.MOV", S.mov!);
    tools = NO_MEDIA_TOOLS;
    await runAll();
    expect(await jobRow(job.id)).toMatchObject({ status: "failed", error: MOV_NEEDS_CONVERSION });
    expect(xiboMedia()).toHaveLength(0);
    expect(libraryPosts()).toBe(0);
    expect((await mediaRow(media.id))!.xiboMediaId).toBeNull();
  }, 60_000);

  it("ffmpeg présent à l'import, ffprobe seul au moment du job : échec clair, rien envoyé", async () => {
    tools = realTools;
    const { job } = await importAs("IMG_0001.MOV", S.mov!);
    tools = { ffmpeg: null, ffprobe: realTools.ffprobe, canEncodeH264: false };
    await runAll();
    expect(await jobRow(job.id)).toMatchObject({ status: "failed", error: MOV_NEEDS_CONVERSION });
    expect(libraryPosts()).toBe(0);
  }, 60_000);
});

// ─── Runner partagé ──────────────────────────────────────────────────────

describe("QA T07a tour 2 — runner partagé", () => {
  it("étapes et renouvellements du bail lancés en rafale : rien n'est perdu, la dernière étape est écrite", async () => {
    b.deps.config = { ...b.deps.config, jobLeaseMs: 5000 };
    const results: boolean[] = [];
    const custom: JobHandlers = {
      upload_media: {
        async run(r) {
          const calls: Promise<unknown>[] = [];
          for (let i = 0; i < 25; i++) {
            calls.push(r.setSteps([{ key: "s", label: `étape ${i}`, status: "running" }], "s"));
            calls.push(r.extendLease().then((kept) => results.push(kept)));
          }
          await Promise.all(calls);
          return { status: "succeeded" };
        },
      },
    };
    const { job } = await importAs("a.png", MAGIC.png());
    await runNextJob(b.deps, custom);
    expect(results).toHaveLength(25);
    expect(results.every(Boolean)).toBe(true);
    const done = await jobRow(job.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps).toEqual([{ key: "s", label: "étape 24", status: "running" }]);
    expect(b.logs.filter((l) => /bail|reprise/.test(l.message))).toEqual([]);
  });

  it("étape longue qui échoue : le renouvellement s'arrête, l'échec n'est pas écrasé", async () => {
    b.deps.config = { ...b.deps.config, jobLeaseMs: 90 };
    const custom: JobHandlers = {
      upload_media: {
        async run(r) {
          return r.withLeaseHeartbeat(async () => {
            await sleep(250);
            throw new JobRefusedError("Refus de test.");
          });
        },
      },
    };
    const { job } = await importAs("a.png", MAGIC.png());
    await runNextJob(b.deps, custom);
    const failed = await jobRow(job.id);
    expect(failed).toMatchObject({ status: "failed", error: "Refus de test.", runAfter: null });
    await sleep(300);
    expect(await jobRow(job.id)).toMatchObject({ status: "failed", runAfter: null });
  });

  it("capture d'écran (T05a) en parallèle d'un envoi lent au bail renouvelé : les deux réussissent", async () => {
    await syncScreens(b.deps);
    b.deps.config = { ...b.deps.config, jobLeaseMs: 300 };
    const { media, job: upload } = await importAs("a.png", MAGIC.png());
    b.mock.control({ type: "http", path: "/api/library", method: "POST", delayMs: 1200, times: 1 });
    const uploading = run();
    await sleep(100);
    const shot = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expect(await run()).toBe(true);
    expect((await jobRow(shot.id)).status).toBe("succeeded");
    await uploading;
    expect(await run()).toBe(false);
    expect((await jobRow(upload.id)).status).toBe("succeeded");
    expect(xiboCopies(media.id)).toHaveLength(1);
  }, 30_000);
});

// ─── Aucun processus restant ─────────────────────────────────────────────

describe("QA T07a tour 2 — processus", () => {
  it("aucun ffmpeg ni sleep de nos faux outils ne reste actif", async () => {
    await sleep(2000);
    const r = spawnSync("pgrep", ["-af", `sleep ${SLEEP_MARK}|${bin}`], { encoding: "utf8" });
    expect(r.stdout.trim()).toBe("");
  });
});
