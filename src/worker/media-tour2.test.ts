// Jobs de la médiathèque, tour 2 : bail renouvelé pendant l'envoi, copie en
// double retirée de Xibo, recompression trop longue ou en échec, vidéo déjà
// au bon format, MOV converti, état « en cours de suppression ».
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, MEDIA_BEING_DELETED, type DataAccess } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia } from "@/server/media/delete";
import { MOV_NEEDS_CONVERSION } from "@/server/media/formats";
import { HAS_FFMPEG, MAGIC, makeSamples, TEST_FFMPEG, shellQuote, type Samples } from "@/server/media/test-samples";
import { detectMediaTools, NO_MEDIA_TOOLS, probeMedia, type MediaTools } from "@/server/media/tools";
import { createDeleteMediaHandler, createUploadMediaHandler, VIDEO_UNREADABLE } from "./jobs/media";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let tools: MediaTools;
let realTools: MediaTools;
let samples: Samples | undefined;
let scratch: string;
let recompressTimeoutMs: number | undefined;

beforeAll(async () => {
  realTools = await detectMediaTools();
  if (HAS_FFMPEG) samples = await makeSamples();
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t07a-worker2-"));
  // ffmpeg qui refuse la recompression (code 1), normal sinon.
  await writeFile(
    path.join(scratch, "ffmpeg-fail"),
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "libx264" ]; then echo "Conversion failed!" >&2; exit 1; fi; done\nexec ${shellQuote(TEST_FFMPEG)} "$@"\n`,
  );
  await chmod(path.join(scratch, "ffmpeg-fail"), 0o755);
}, 60_000);
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  tools = NO_MEDIA_TOOLS;
  recompressTimeoutMs = undefined;
}, 60_000);
afterEach(async () => {
  await b?.close();
}, 60_000);
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
  await closeSharedDatabase();
});

const handlers = (): JobHandlers => ({
  upload_media: createUploadMediaHandler({ tools: async () => tools, recompressTimeoutMs }),
  delete_media: createDeleteMediaHandler(),
});
const run = () => runNextJob(b.deps, handlers());
const runAll = async (max = 10) => {
  for (let i = 0; i < max && (await run()); i++) {
    // jusqu'à ce qu'il n'y ait plus rien à faire
  }
};
const serviceDeps = (): MediaServiceDeps => ({ data, storageDir: b.deps.config.storageDir, tools: async () => tools });
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0];
const xiboMedia = () => [...b.mock.state.media.values()];
const xiboCopies = (mediaId: string) => xiboMedia().filter((m) => m.name === `tevee-media-${mediaId}`);
const storageFile = (mediaId: string, ext: string) => path.join(b.deps.config.storageDir, `media/${mediaId}.${ext}`);
const incoming = () => readdir(path.join(b.deps.config.storageDir, "media/incoming")).catch(() => [] as string[]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function importAs(fileName: string, buffer: Uint8Array) {
  return importMedia(b.ctx.a, { fileName, buffer }, serviceDeps());
}

async function generated(name: string, args: string[]): Promise<Uint8Array> {
  const out = path.join(scratch, name);
  const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", ...args, out], { stdio: ["ignore", "ignore", "pipe"] });
  if (r.status !== 0) throw new Error(`ffmpeg : ${r.stderr?.toString()}`);
  return new Uint8Array(await readFile(out));
}

describe("bail du job pendant un envoi lent", () => {
  it("bail renouvelé pendant l'envoi : aucun autre worker ne reprend le job, une seule copie", async () => {
    b.deps.config = { ...b.deps.config, jobLeaseMs: 300 };
    const { media, job } = await importAs("a.png", MAGIC.png());
    b.mock.control({ type: "http", path: "/api/library", method: "POST", delayMs: 1200, times: 1 });
    const first = run();
    await sleep(700); // plus de deux fois le bail : sans renouvellement, il aurait expiré
    expect(await run(), "un second worker a repris le job").toBe(false);
    const during = await jobRow(job.id);
    expect(during.status).toBe("running");
    expect(during.runAfter!.getTime()).toBeGreaterThan(Date.now());
    await first;
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(xiboCopies(media.id)).toHaveLength(1);
  }, 30_000);

  it("bail perdu : extendLease le signale et le worker n'écrit plus rien", async () => {
    let kept: boolean | undefined;
    const custom: JobHandlers = {
      upload_media: {
        async run(r) {
          await b.handle.db.update(jobs).set({ runAfter: new Date(0) }).where(eq(jobs.id, r.job.id));
          kept = await r.extendLease();
          return { status: "succeeded" };
        },
      },
    };
    const { job } = await importAs("a.png", MAGIC.png());
    await runNextJob(b.deps, custom);
    expect(kept).toBe(false);
    expect((await jobRow(job.id)).status).toBe("running");
  });

  it("un autre worker a déjà enregistré sa copie : la nôtre est supprimée de Xibo", async () => {
    const { media, job } = await importAs("a.png", MAGIC.png());
    b.mock.control({ type: "http", path: "/api/library", method: "POST", delayMs: 800, times: 1 });
    const running = run();
    await sleep(300);
    // L'autre worker : sa copie, enregistrée en base avant la nôtre.
    const other = await b.xibo.uploadMedia({
      file: new Blob([Buffer.from(MAGIC.png())], { type: "image/png" }),
      fileName: `tevee-media-${media.id}.png`,
      name: `tevee-media-${media.id}`,
    });
    await b.handle.db.update(mediaTable).set({ xiboMediaId: other.mediaId }).where(eq(mediaTable.id, media.id));
    await running;
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(xiboCopies(media.id).map((m) => m.mediaId)).toEqual([other.mediaId]);
    expect((await mediaRow(media.id))!.xiboMediaId).toBe(other.mediaId);
  }, 30_000);
});

describe.runIf(HAS_FFMPEG)("recompression : délai, échec, inutile, MOV", () => {
  it("recompression trop longue : échec lisible, incoming/ vidé, original intact, rien vers Xibo", async () => {
    tools = realTools;
    recompressTimeoutMs = 50;
    const { media, job } = await importAs("grande.mp4", samples!.bigMp4);
    await runAll();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/trop longue à préparer/);
    expect(await incoming()).toEqual([]);
    expect(new Uint8Array(await readFile(storageFile(media.id, "mp4")))).toEqual(samples!.bigMp4);
    expect(xiboMedia()).toHaveLength(0);
    expect(b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/library")).toHaveLength(0);
  }, 60_000);

  it("ffmpeg renvoie un code d'erreur pendant la recompression : « vidéo abîmée », rien vers Xibo", async () => {
    tools = { ffmpeg: path.join(scratch, "ffmpeg-fail"), ffprobe: realTools.ffprobe, canEncodeH264: true };
    const { media, job } = await importAs("v.mp4", samples!.mp4);
    await runAll();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(VIDEO_UNREADABLE);
    expect(await incoming()).toEqual([]);
    expect(new Uint8Array(await readFile(storageFile(media.id, "mp4")))).toEqual(samples!.mp4);
    expect(xiboMedia()).toHaveLength(0);
  }, 60_000);

  it("vidéo déjà en H.264/AAC, 1080p au plus, faststart : envoyée telle quelle (pas de recompression)", async () => {
    tools = realTools;
    const plain = path.join(scratch, "plain.mp4");
    await writeFile(plain, samples!.mp4);
    const ready = await generated("ready.mp4", ["-i", plain, "-c", "copy", "-movflags", "+faststart"]);
    const { media, job } = await importAs("prête.mp4", ready);
    await runAll();
    const done = await jobRow(job.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    expect(done.steps.find((s) => s.key === "optimize")).toMatchObject({ status: "skipped" });
    expect(done.steps.find((s) => s.key === "optimize")!.label).toMatch(/déjà au bon format/);
    expect(xiboCopies(media.id)[0]!.bytes).toEqual(ready);
  }, 60_000);

  it("MOV (iPhone) : toujours converti en MP4 avant l'envoi", async () => {
    tools = realTools;
    const mov = await generated("a.mov", [
      "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-f", "mov",
    ]);
    const { media, job } = await importAs("IMG_0001.MOV", mov);
    await runAll();
    const done = await jobRow(job.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    expect(done.steps.find((s) => s.key === "optimize")?.status).toBe("succeeded");
    const sent = xiboCopies(media.id)[0]!.bytes as Uint8Array;
    expect(Buffer.from(sent.subarray(4, 12)).toString("latin1")).not.toBe("ftypqt  ");
    expect(Buffer.from(sent.subarray(4, 8)).toString("latin1")).toBe("ftyp");
    const probe = await probeMedia(realTools.ffprobe!, storageFile(media.id, "mp4"), "video");
    expect(probe).toMatchObject({ videoCodec: "h264", width: 320, height: 240 });
  }, 60_000);

  it("MOV, mais le worker n'a pas d'encodeur H.264 : échec clair, rien vers Xibo", async () => {
    tools = realTools;
    const mov = await generated("b.mov", [
      "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-f", "mov",
    ]);
    const { job } = await importAs("IMG_0002.MOV", mov);
    tools = { ...realTools, canEncodeH264: false };
    await runAll();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(MOV_NEEDS_CONVERSION);
    expect(xiboMedia()).toHaveLength(0);
  }, 60_000);
});

describe("suppression : état « en cours de suppression »", () => {
  async function uploaded() {
    const { media } = await importAs("a.png", MAGIC.png());
    await runAll();
    return (await mediaRow(media.id))!;
  }

  it("pendant la suppression dans Xibo, l'ajout à un écran est refusé ; la suppression aboutit", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", delayMs: 600, times: 1 });
    const running = run();
    await sleep(200);
    await expect(data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 0 })).rejects.toThrow(
      MEDIA_BEING_DELETED,
    );
    await running;
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(await mediaRow(media.id)).toBeUndefined();
    expect(xiboMedia()).toHaveLength(0);
  }, 30_000);

  it("Xibo échoue : l'état est levé, le média reste intact et de nouveau utilisable", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 500 });
    await runAll();
    expect((await jobRow(job.id)).status).toBe("failed");
    const row = (await mediaRow(media.id))!;
    expect(row.deletingAt).toBeNull();
    expect(row.xiboMediaId).toBe(media.xiboMediaId);
    expect(xiboCopies(media.id)).toHaveLength(1);
    b.mock.clearFaults();
    await expect(data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 0 })).resolves.toBeDefined();
  });
});
