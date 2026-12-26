// QA T07a — jobs de la médiathèque contre le Xibo simulé : pannes à chaque
// étape de l'envoi, deux workers, reprise, refus de Xibo, suppression en
// panne ou en concurrence, ffmpeg qui plante ou dépasse son délai, fichiers
// tronqués. Tests uniquement.
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { importMedia, MediaRejectedError, type MediaServiceDeps } from "@/server/media";
import { deleteMedia } from "@/server/media/delete";
import { HAS_FFMPEG, MAGIC, makeSamples, TEST_FFMPEG, shellQuote, type Samples } from "@/server/media/test-samples";
import { detectMediaTools, NO_MEDIA_TOOLS, type MediaTools } from "@/server/media/tools";
import { clientFolderName, createXiboClient } from "@/server/xibo";
import { SERVER_PROCESSING_ERROR } from "@/server/media/formats";
import { createDeleteMediaHandler, createUploadMediaHandler } from "./jobs/media";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let tools: MediaTools;
let realTools: MediaTools;
let samples: Samples | undefined;
let scripts: string;
let recompressTimeoutMs: number | undefined;

beforeAll(async () => {
  realTools = await detectMediaTools();
  if (HAS_FFMPEG) samples = await makeSamples();
  scripts = await mkdtemp(path.join(tmpdir(), "tevee-qa-t07a-bin-"));
  // ffmpeg qui plante toujours.
  await writeFile(path.join(scripts, "ffmpeg-crash"), "#!/bin/sh\necho 'Segmentation fault' >&2\nexit 139\n");
  // ffmpeg normal pour la vignette, bloqué pour la recompression (libx264) : processus unique (exec).
  await writeFile(
    path.join(scripts, "ffmpeg-hang"),
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "libx264" ]; then exec sleep 47.123; fi; done\nexec ${shellQuote(TEST_FFMPEG)} "$@"\n`,
  );
  await chmod(path.join(scripts, "ffmpeg-crash"), 0o755);
  await chmod(path.join(scripts, "ffmpeg-hang"), 0o755);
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
  await rm(scripts, { recursive: true, force: true });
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
const clientFolders = (clientId: string) =>
  [...b.mock.state.folders.values()].filter((f) => f.text === clientFolderName(clientId));
const storageFile = (mediaId: string, ext = "png") => path.join(b.deps.config.storageDir, `media/${mediaId}.${ext}`);
const exists = async (file: string) => (await stat(file).catch(() => null))?.isFile() === true;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function importAs(ctx = b.ctx.a, fileName = "Promo.png", buffer: Uint8Array = MAGIC.png()) {
  return importMedia(ctx, { fileName, buffer }, serviceDeps());
}

async function uploaded(fileName = "Promo.png", buffer: Uint8Array = MAGIC.png()) {
  const imported = await importAs(b.ctx.a, fileName, buffer);
  await runAll();
  const row = (await mediaRow(imported.media.id))!;
  expect(row.xiboMediaId).not.toBeNull();
  return row;
}

// ─── Envoi : pannes à chaque étape ───────────────────────────────────────

describe("QA T07a — envoi : panne à chaque étape, jamais de doublon", () => {
  const faults = [
    { label: "recherche du média (GET /library) en 500", fault: { path: "/api/library", method: "GET", status: 500, times: 1 } },
    { label: "recherche du dossier (GET /folders) en 500", fault: { path: "/api/folders", method: "GET", status: 500, times: 1 } },
    { label: "création du dossier en 500 après création", fault: { path: "/api/folders", method: "POST", status: 500, afterHandler: true, times: 1 } },
    { label: "création du dossier : coupure après création", fault: { path: "/api/folders", method: "POST", network: true, afterHandler: true, times: 1 } },
    { label: "envoi : coupure réseau avant traitement", fault: { path: "/api/library", method: "POST", network: true, times: 1 } },
    { label: "envoi : coupure réseau après enregistrement", fault: { path: "/api/library", method: "POST", network: true, afterHandler: true, times: 1 } },
    { label: "envoi : réponse tronquée après enregistrement", fault: { path: "/api/library", method: "POST", truncateBody: true, afterHandler: true, times: 1 } },
    { label: "envoi : 503 deux fois de suite", fault: { path: "/api/library", method: "POST", status: 503, times: 2 } },
    { label: "jeton : panne de la demande de jeton", fault: { path: "/api/authorize/access_token", status: 500, times: 1 } },
  ] as const;

  for (const { label, fault } of faults) {
    it(label, async () => {
      const { media, job } = await importAs();
      b.mock.control({ type: "http", ...fault });
      await runAll();
      const done = await jobRow(job.id);
      expect(done.status, done.error ?? "").toBe("succeeded");
      expect(xiboCopies(media.id)).toHaveLength(1);
      expect(clientFolders(b.ids.A)).toHaveLength(1);
      expect((await mediaRow(media.id))!.xiboMediaId).toBe(xiboCopies(media.id)[0]!.mediaId);
      expect(xiboCopies(media.id)[0]!.folderId).toBe(clientFolders(b.ids.A)[0]!.id);
    });
  }

  it("jeton expiré entre deux appels : renouvelé, envoi réussi sans doublon", async () => {
    const { media, job } = await importAs();
    await b.xibo.listFolders({});
    b.mock.control({ type: "expireTokens" });
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(xiboCopies(media.id)).toHaveLength(1);
  });

  it("Xibo répond 200 mais signale l'erreur dans files[0].error : échec visible, aucun id Xibo enregistré", async () => {
    const { media, job } = await importAs();
    b.mock.control({
      type: "http",
      path: "/api/library",
      method: "POST",
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ files: [{ name: "x", size: 20, error: "Sorry this is a corrupted upload" }] }),
      times: 5,
    });
    await runAll();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.error ?? "").not.toBe("");
    expect((await mediaRow(media.id))!.xiboMediaId).toBeNull();
  });

  it("Xibo refuse le fichier (400) : échec définitif dès le premier essai, un seul envoi tenté", async () => {
    const { media, job } = await importAs();
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 400, times: 5 });
    await runAll();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.attempts).toBeLessThanOrEqual(1);
    expect(b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/library")).toHaveLength(1);
    expect((await mediaRow(media.id))!.xiboMediaId).toBeNull();
    // Le fichier reste sur le disque : rien n'est perdu.
    expect(await exists(storageFile(media.id))).toBe(true);
  });

  it("le fichier du média a disparu du disque avant l'envoi : échec lisible, rien envoyé", async () => {
    const { media, job } = await importAs();
    await rm(storageFile(media.id));
    await runAll();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/introuvable sur le serveur/);
    expect(xiboMedia()).toHaveLength(0);
  });

  it("deux clients en parallèle, chacun dans son dossier, aucun média de A dans le dossier de B", async () => {
    const a = await importAs(b.ctx.a, "a.png");
    const bb = await importAs(b.ctx.b, "b.png");
    await Promise.all([runAll(), runAll()]);
    const [fa] = clientFolders(b.ids.A);
    const [fb] = clientFolders(b.ids.B);
    expect(xiboCopies(a.media.id).map((m) => m.folderId)).toEqual([fa!.id]);
    expect(xiboCopies(bb.media.id).map((m) => m.folderId)).toEqual([fb!.id]);
  });
});

// ─── Deux workers ─────────────────────────────────────────────────────────

describe("QA T07a — deux workers sur le même job", () => {
  it("lancés en même temps : un seul prend le job, un seul envoi", async () => {
    const { media, job } = await importAs();
    const results = await Promise.all([run(), run()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(xiboCopies(media.id)).toHaveLength(1);
  });

  it("le bail expire pendant un envoi lent : le second worker reprend, mais aucun doublon dans Xibo", async () => {
    // Mêmes proportions qu'en production : le bail (10 min) est plus court que
    // le pire cas d'un job (recompression jusqu'à bail − 2 min + envoi jusqu'à 10 min).
    b.deps.config = { ...b.deps.config, jobLeaseMs: 300 };
    b.deps.xibo = createXiboClient({
      url: b.mock.url,
      clientId: "exemple",
      clientSecret: MOCK_XIBO_CLIENT_SECRET,
      retries: 0,
      retryBaseDelayMs: 0,
      timeoutMs: 5000,
      uploadTimeoutMs: 5000,
    });
    const { media, job } = await importAs();
    b.mock.control({ type: "http", path: "/api/library", method: "POST", delayMs: 1200, times: 1 });
    const first = run();
    await sleep(600); // bail du premier worker expiré, son envoi est toujours en cours
    const second = run();
    await Promise.all([first, second]);
    await sleep(200);
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(xiboCopies(media.id), "copies du média dans Xibo").toHaveLength(1);
    expect((await mediaRow(media.id))!.xiboMediaId).toBe(xiboCopies(media.id)[0]?.mediaId);
  }, 30_000);
});

// ─── Reprise après recompression ──────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T07a — reprise après une recompression déjà faite", () => {
  it("recompression faite, envoi enregistré mais réponse perdue : ni 2e recompression ni doublon", async () => {
    tools = realTools;
    const { media, job } = await importAs(b.ctx.a, "grande.mp4", samples!.bigMp4);
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, afterHandler: true, times: 1 });
    await run();
    const afterFirst = await jobRow(job.id);
    expect(afterFirst.status).toBe("pending");
    expect(afterFirst.steps.find((s) => s.key === "optimize")?.status).toBe("succeeded");
    const file = storageFile(media.id, "mp4");
    const mtime = (await stat(file)).mtimeMs;
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect((await stat(file)).mtimeMs).toBe(mtime);
    expect(xiboCopies(media.id)).toHaveLength(1);
    expect(b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/library")).toHaveLength(1);
    expect(await readdir(path.join(b.deps.config.storageDir, "media/incoming"))).toEqual([]);
  }, 90_000);
});

// ─── ffmpeg ───────────────────────────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T07a — ffmpeg absent, en panne, trop lent", () => {
  it("ffmpeg qui plante (vignette et recompression) : job en échec lisible, rien dans Xibo, fichier gardé", async () => {
    tools = { ffmpeg: path.join(scripts, "ffmpeg-crash"), ffprobe: realTools.ffprobe, canEncodeH264: true };
    const { media, job } = await importAs(b.ctx.a, "v.mp4", samples!.mp4);
    await runAll();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    // Tour 2 (décision du Chef) : un ffmpeg qui plante est une panne du serveur, pas un fichier abîmé.
    expect(failed.error).toBe(SERVER_PROCESSING_ERROR);
    expect(failed.steps.find((s) => s.key === "thumbnail")?.status).toBe("skipped");
    expect(xiboMedia()).toHaveLength(0);
    expect(await exists(storageFile(media.id, "mp4"))).toBe(true);
    expect(await readdir(path.join(b.deps.config.storageDir, "media/incoming"))).toEqual([]);
  }, 60_000);

  it("ffmpeg qui plante sur une image : vignette sautée, image envoyée quand même", async () => {
    // T114 : à l'envoi, ffmpeg décode l'image (une panne y serait une erreur de traitement) ;
    // il tombe en panne ensuite, pendant la tâche.
    tools = realTools;
    const { media, job } = await importAs(b.ctx.a, "a.png", samples!.png);
    tools = { ffmpeg: path.join(scripts, "ffmpeg-crash"), ffprobe: realTools.ffprobe, canEncodeH264: true };
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect((await mediaRow(media.id))!.thumbnailPath).toBeNull();
    expect(await readdir(path.join(b.deps.config.storageDir, "thumbnails")).catch(() => [])).toEqual([]);
  }, 60_000);

  it("ffmpeg sans encodeur H.264 : vidéo d'origine envoyée, étape marquée « non faite »", async () => {
    tools = { ...realTools, canEncodeH264: false };
    const { media, job } = await importAs(b.ctx.a, "v.mp4", samples!.mp4);
    await runAll();
    const done = await jobRow(job.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps.find((s) => s.key === "optimize")).toMatchObject({ status: "skipped" });
    expect(done.steps.find((s) => s.key === "optimize")!.label).toMatch(/sans encodeur H\.264/);
    expect(xiboCopies(media.id)[0]!.bytes).toEqual(samples!.mp4);
  }, 60_000);

  it("ffmpeg qui dépasse son délai : tué, aucun processus restant, échec lisible, pas de fichier temporaire", async () => {
    tools = { ffmpeg: path.join(scripts, "ffmpeg-hang"), ffprobe: realTools.ffprobe, canEncodeH264: true };
    recompressTimeoutMs = 700;
    const { media, job } = await importAs(b.ctx.a, "v.mp4", samples!.mp4);
    const started = Date.now();
    await run();
    expect(Date.now() - started).toBeLessThan(20_000);
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/trop longue à préparer/);
    await sleep(200);
    const left = spawnSync("pgrep", ["-f", "sleep 47.123"], { encoding: "utf8" });
    expect(left.stdout.trim(), "processus ffmpeg restés actifs").toBe("");
    expect(await readdir(path.join(b.deps.config.storageDir, "media/incoming"))).toEqual([]);
    expect(await exists(storageFile(media.id, "mp4"))).toBe(true);
    expect(xiboMedia()).toHaveLength(0);
  }, 60_000);
});

// ─── Fichiers tronqués / abîmés après import ─────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T07a — fichier tronqué : jamais « envoyé » comme s'il était bon", () => {
  /** Importe ; si l'import refuse, c'est le bon résultat. Sinon le job ne doit pas réussir. */
  async function expectNeverPublished(fileName: string, buffer: Uint8Array) {
    tools = realTools;
    const imported = await importAs(b.ctx.a, fileName, buffer).catch((e: unknown) => e);
    if (imported instanceof MediaRejectedError) return;
    if (imported instanceof Error) throw imported;
    const { job } = imported as Awaited<ReturnType<typeof importAs>>;
    await runAll();
    const row = await jobRow(job.id);
    expect(row.status, `job ${row.status} — étapes : ${JSON.stringify(row.steps.map((s) => [s.key, s.status, s.label]))}`).toBe(
      "failed",
    );
    expect(xiboMedia()).toHaveLength(0);
  }

  it("PNG coupé au milieu", async () => {
    await expectNeverPublished("coupé.png", samples!.png.subarray(0, Math.floor(samples!.png.length / 2)));
  }, 60_000);

  it("MP4 « faststart » coupé au milieu (en-tête complet, images manquantes)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tevee-qa-fs-"));
    try {
      await writeFile(path.join(dir, "in.mp4"), samples!.mp4);
      const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", "-i", path.join(dir, "in.mp4"), "-c", "copy", "-movflags", "+faststart", path.join(dir, "fs.mp4")]);
      expect(r.status).toBe(0);
      const full = new Uint8Array(await import("node:fs/promises").then((fs) => fs.readFile(path.join(dir, "fs.mp4"))));
      await expectNeverPublished("coupé.mp4", full.subarray(0, Math.floor(full.length / 2)));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// ─── Suppression ──────────────────────────────────────────────────────────

describe("QA T07a — suppression : rien n'est perdu tant que Xibo n'a pas confirmé", () => {
  const cases = [
    { label: "DELETE en 500 à chaque essai", fault: (id: number) => ({ path: `/api/library/${id}`, method: "DELETE", status: 500 }) },
    { label: "DELETE : coupure réseau à chaque essai", fault: (id: number) => ({ path: `/api/library/${id}`, method: "DELETE", network: true }) },
    { label: "recherche des copies (GET /library) en 500", fault: () => ({ path: "/api/library", method: "GET", status: 500 }) },
  ] as const;

  for (const { label, fault } of cases) {
    it(`${label} : job en échec à la fin, ligne, id Xibo, fichier et média Xibo intacts`, async () => {
      const media = await uploaded();
      const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
      b.mock.control({ type: "http", ...fault(media.xiboMediaId!) });
      await runAll();
      const failed = await jobRow(job.id);
      expect(failed.status).toBe("failed");
      const row = await mediaRow(media.id);
      expect(row).toBeDefined();
      expect(row!.xiboMediaId).toBe(media.xiboMediaId);
      expect(await exists(storageFile(media.id))).toBe(true);
      expect(xiboCopies(media.id)).toHaveLength(1);
      // Après la panne, on peut redemander la suppression et elle aboutit.
      b.mock.clearFaults();
      const again = await deleteMedia(b.ctx.a, media.id, serviceDeps());
      await runAll();
      expect((await jobRow(again.id)).status).toBe("succeeded");
      expect(await mediaRow(media.id)).toBeUndefined();
      expect(await exists(storageFile(media.id))).toBe(false);
      expect(xiboMedia()).toHaveLength(0);
    });
  }

  it("Xibo a supprimé mais la réponse s'est perdue (coupure) : nouvel essai réussi, tout est nettoyé", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", network: true, afterHandler: true, times: 1 });
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(await mediaRow(media.id)).toBeUndefined();
    expect(await exists(storageFile(media.id))).toBe(false);
  });

  it("suppression d'un média jamais arrivé dans Xibo (envoi en échec) : ligne et fichier supprimés", async () => {
    const { media, job } = await importAs();
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 400, times: 1 });
    await runAll();
    expect((await jobRow(job.id)).status).toBe("failed");
    const del = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    await runAll();
    expect((await jobRow(del.id)).status).toBe("succeeded");
    expect(await mediaRow(media.id)).toBeUndefined();
    expect(await exists(storageFile(media.id))).toBe(false);
  });

  it("vignette déjà effacée du disque : la suppression aboutit quand même", async () => {
    const media = await uploaded();
    const thumb = "thumbnails/0c5c9a3e-7d1f-4f2a-9b0e-2d4c6e8fa1b3.jpg";
    await b.handle.db.update(mediaTable).set({ thumbnailPath: thumb }).where(eq(mediaTable.id, media.id));
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
  });

  it("le média de B n'est jamais touché par la suppression d'un média de A", async () => {
    const mediaA = await uploaded();
    const importedB = await importAs(b.ctx.b, "b.png");
    await runAll();
    const job = await deleteMedia(b.ctx.a, mediaA.id, serviceDeps());
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(xiboCopies(importedB.media.id)).toHaveLength(1);
    expect(await mediaRow(importedB.media.id)).toBeDefined();
    expect(await exists(storageFile(importedB.media.id))).toBe(true);
  });

  it("média ajouté à un écran PENDANT la suppression dans Xibo : le média reste utilisable (pas d'écran qui pointe vers un média effacé de Xibo)", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", delayMs: 800, times: 1 });
    const running = run();
    await sleep(300); // le worker a vérifié « non utilisé » et attend la réponse de Xibo
    const added = await data.screenItems
      .add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 0 })
      .then(() => true)
      .catch(() => false);
    await running;
    await runAll();
    const finalJob = await jobRow(job.id);
    const row = await mediaRow(media.id);
    if (added) {
      // L'écran référence le média : il doit encore exister dans Xibo et en base.
      expect(row, "ligne du média").toBeDefined();
      expect(row!.xiboMediaId, `id Xibo du média (job ${finalJob.status} : ${finalJob.error})`).not.toBeNull();
      expect(xiboCopies(media.id), "média encore dans Xibo").toHaveLength(1);
    } else {
      expect(finalJob.status).toBe("succeeded");
      expect(row).toBeUndefined();
    }
  }, 30_000);
});
