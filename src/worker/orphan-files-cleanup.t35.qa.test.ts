// T35 — QA : nettoyage des fichiers orphelins du stockage, cas limites.
// - Parcours réels contre le banc du worker (base PGlite + Xibo simulé, vrai
//   ffmpeg via FFMPEG_PATH / FFPROBE_PATH) : import d'images et de vidéos
//   (vignettes, recompression), captures d'écran, version longue (T19a),
//   suppression d'un média, réattribution d'un écran, deux clients. Puis TOUS
//   les fichiers sont vieillis de 30 jours : rien de référencé ne disparaît,
//   les fichiers laissés par une panne simulée, oui.
// - Noms piégés, fichiers spéciaux, liens, base en échec à mi-parcours,
//   beaucoup de fichiers, bornes de l'âge (dont changement d'heure).
// - Étapes de la boucle : aucune autre étape retirée ; worker PGlite inerte.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import type { Database } from "@/server/db";
import { jobs, media, screens } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia } from "@/server/media/delete";
import { mediaFilePath } from "@/server/media/paths";
import {
  HAS_FFMPEG,
  MAGIC,
  makeSamples,
  type Samples,
} from "@/server/media/test-samples";
import {
  detectMediaTools,
  NO_MEDIA_TOOLS,
  type MediaTools,
} from "@/server/media/tools";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { requestScreenshot } from "@/server/screens/screenshot";
import { maintainScreenshotJobs } from "./alerts";
import type { WorkerDeps } from "./deps";
import { recordHeartbeat } from "./heartbeat";
import { checkBackups } from "./backup-check";
import { checkStorageSpace } from "./storage-space";
import { cleanIncomingParts } from "./incoming-cleanup";
import { scheduleCampaignFormatMigrations } from "./jobs/campaign";
import { scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createUploadMediaHandler } from "./jobs/media";
import { createPublishHandler } from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { createWorkerLoop, DEFAULT_WORKER_STEPS, runNextVideoJob, workerStepsFor } from "./loop";
import {
  cleanOrphanFiles,
  databaseReferences,
  ORPHAN_FILE_MAX_AGE_MS,
  removeOrphanStoredFiles,
  type OrphanReferences,
} from "./orphan-files-cleanup";
import { reconcileScreens } from "./reconcile";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let b: Bench;
let db: Database;
let data: DataAccess;
let storage: string;
let outside: string;
let realTools: MediaTools;
let samples: Samples | undefined;

beforeAll(async () => {
  realTools = HAS_FFMPEG ? await detectMediaTools() : NO_MEDIA_TOOLS;
  if (HAS_FFMPEG) samples = await makeSamples();
}, 60_000);
afterAll(closeSharedDatabase);

beforeEach(async () => {
  b = await createBench({
    publishDownloadTimeoutMs: 2000,
    publishPollMs: 20,
    screenshotWaitMs: 1000,
  });
  db = b.deps.db;
  data = createDataAccess(db);
  storage = b.deps.config.storageDir;
  outside = await mkdtemp(path.join(os.tmpdir(), "tevee-t35qa-dehors-"));
});
afterEach(async () => {
  await rm(outside, { recursive: true, force: true });
  await b?.close();
});

const at = (relative: string) => path.join(storage, relative);
const exists = (full: string) =>
  lstat(full).then(
    () => true,
    () => false,
  );
async function put(full: string, mtime: Date, content = "x"): Promise<string> {
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
  await utimes(full, mtime, mtime);
  return full;
}
const ago = (ms: number) => new Date(Date.now() - ms);
const OLD = () => ago(30 * DAY);

/** Tous les fichiers (pas les dossiers) du stockage, chemins relatifs, sans suivre de lien. */
async function walk(dir = storage): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(path.relative(storage, full).split(path.sep).join("/"));
  }
  return out.sort();
}

/** Vieillit tous les fichiers ordinaires du stockage. */
async function ageEverything(mtime: Date): Promise<void> {
  for (const relative of await walk()) {
    if ((await lstat(at(relative))).isFile())
      await utimes(at(relative), mtime, mtime);
  }
}

/** Ce que la base référence (les trois colonnes connues), tous clients confondus. */
async function referencedByDatabase(): Promise<Set<string>> {
  const set = new Set<string>();
  for (const m of await db.select().from(media)) {
    const file = mediaFilePath(m);
    if (file) set.add(file);
    if (m.thumbnailPath) set.add(m.thumbnailPath);
  }
  for (const s of await db.select().from(screens))
    if (s.lastScreenshotPath) set.add(s.lastScreenshotPath);
  return set;
}

async function insertMedia(
  clientId: string,
  mimeType = "image/png",
  thumbnailPath: string | null = null,
) {
  const [row] = await db
    .insert(media)
    .values({
      clientId,
      name: "Média",
      type: mimeType.startsWith("video/") ? "video" : "image",
      sizeBytes: 1,
      mimeType,
      thumbnailPath,
    })
    .returning();
  return row!;
}

/** Base dont la n-ième lecture (`select`) échoue ; compte les lectures. */
function failingDb(failAt: number | null) {
  let selects = 0;
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === "select") {
        return (...args: unknown[]) => {
          selects += 1;
          if (failAt !== null && selects >= failAt)
            throw new Error("connexion à la base perdue");
          return (target.select as (...a: unknown[]) => unknown)(...args);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as Database;
  return { proxy, selects: () => selects };
}

// ---------------------------------------------------------------------------
// Parcours réels
// ---------------------------------------------------------------------------

const job = async (id: string) =>
  (await db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRow = async (id: string) =>
  (await db.select().from(media).where(eq(media.id, id)))[0];
const screenRow = async (id: string) =>
  (await db.select().from(screens).where(eq(screens.id, id)))[0]!;

function handlersWith(tools: MediaTools): JobHandlers {
  return {
    ...JOB_HANDLERS,
    upload_media: createUploadMediaHandler({ tools: async () => tools }),
    // Vidéo de 2 s → 5 répétitions : version longue fabriquée par le vrai ffmpeg.
    publish: createPublishHandler({
      limits: {
        targetSeconds: 10,
        maxBytes: 50_000_000,
        maxSourceSeconds: 300,
      },
      tools: async () => tools,
    }),
  };
}
async function runAll(h: JobHandlers, max = 40) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(b.deps, h))) return;
}
async function prepare(
  screenId: string,
  clientId: string,
  name: string,
  h: JobHandlers,
) {
  await db
    .update(screens)
    .set({ clientId: null })
    .where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, {
    data,
    storageDir: storage,
  });
  await runAll(h);
  expect((await job(j.id)).status).toBe("succeeded");
}
async function screenshot(
  screenId: string,
  ctx: Bench["ctx"]["a"],
  h: JobHandlers,
) {
  const j = await requestScreenshot(ctx, screenId, data);
  await runAll(h);
  expect((await job(j.id)).status).toBe("succeeded");
  const shot = (await screenRow(screenId)).lastScreenshotPath;
  expect(shot).toMatch(/^screenshots\//);
  return shot!;
}

describe("T35 QA — parcours réels puis vieillissement de TOUT le stockage", () => {
  it.runIf(HAS_FFMPEG)(
    "images et vidéos (vignettes, recompression), captures, version longue, suppression, réattribution, deux clients : rien de référencé ne disparaît, les restes d'une panne oui",
    async () => {
      const h = handlersWith(realTools);
      const deps = (): MediaServiceDeps => ({
        data,
        storageDir: storage,
        tools: async () => realTools,
      });
      await syncScreens(b.deps);
      await prepare(b.ids.screen1, b.ids.A, "Vitrine", h);

      // 1. Imports réels : deux clients, images et vidéos.
      const imageA = await importMedia(
        b.ctx.a,
        { fileName: "menu.png", buffer: samples!.png },
        deps(),
      );
      const webpA = await importMedia(
        b.ctx.a,
        { fileName: "promo.webp", buffer: samples!.webp },
        deps(),
      );
      const videoA = await importMedia(
        b.ctx.a,
        { fileName: "court.mp4", buffer: samples!.mp4 },
        deps(),
      );
      const doomedA = await importMedia(
        b.ctx.a,
        { fileName: "ancien.jpg", buffer: samples!.jpg },
        deps(),
      );
      const bigB = await importMedia(
        b.ctx.b,
        { fileName: "grande.mp4", buffer: samples!.bigMp4 },
        deps(),
      );
      const imageB = await importMedia(
        b.ctx.b,
        { fileName: "pain.jpg", buffer: samples!.jpg },
        deps(),
      );
      await runAll(h);
      for (const r of [imageA, webpA, videoA, doomedA, bigB, imageB]) {
        expect((await job(r.job.id)).status, r.media.id).toBe("succeeded");
        expect((await mediaRow(r.media.id))!.thumbnailPath, r.media.id).toMatch(
          /^thumbnails\//,
        );
      }
      // Recompression réellement faite (vidéo 2000×1200 en 4:4:4).
      expect(
        (await job(bigB.job.id)).steps.find((s) => s.key === "optimize")
          ?.status,
      ).toBe("succeeded");

      // 2. Captures : deux fois le même écran (l'ancienne est remplacée), puis l'écran 3.
      const firstShot = await screenshot(b.ids.screen1, b.ctx.a, h);
      const secondShot = await screenshot(b.ids.screen1, b.ctx.a, h);
      expect(secondShot).not.toBe(firstShot);
      expect(await exists(at(firstShot))).toBe(false);
      const shot3 = await screenshot(b.ids.screen3, b.ctx.a, h);

      // 3. Version longue (T19a) : vidéo seule sur l'écran 1.
      await addScreenItem(
        b.ctx.a,
        b.ids.screen1,
        { mediaId: videoA.media.id },
        data,
      );
      const { job: pub } = await requestPublish(b.ctx.a, b.ids.screen1, data);
      await runAll(h);
      expect((await job(pub.id)).status).toBe("succeeded");
      expect((await mediaRow(videoA.media.id))!.loopXiboMediaId).not.toBeNull();

      // 4. Suppression d'un média (le code efface ses fichiers).
      const doomed = (await mediaRow(doomedA.media.id))!;
      const delJob = await deleteMedia(b.ctx.a, doomed.id, deps());
      await runAll(h);
      expect((await job(delJob.id)).status).toBe("succeeded");
      expect(await mediaRow(doomed.id)).toBeUndefined();

      // 5. Réattribution de l'écran 3 au client B (l'ancienne capture est effacée).
      await prepare(b.ids.screen3, b.ids.B, "Caisse B", h);
      expect((await screenRow(b.ids.screen3)).lastScreenshotPath).toBeNull();
      expect(await exists(at(shot3))).toBe(false);

      // Après les parcours sans panne : chaque fichier des trois dossiers est référencé
      // par l'une des trois colonnes connues (aucun autre type de référence).
      const referenced = await referencedByDatabase();
      const appFiles = await walk();
      for (const f of appFiles) {
        if (f.startsWith("media/incoming/")) continue;
        expect(
          referenced.has(f),
          `fichier écrit par l'application mais pas référencé : ${f}`,
        ).toBe(true);
      }
      for (const f of referenced)
        expect(await exists(at(f)), `référencé mais absent : ${f}`).toBe(true);

      // 6. Restes d'arrêts brutaux : fichiers que la base ne référence plus.
      const leftovers = [
        mediaFilePath(doomed)!,
        doomed.thumbnailPath!,
        firstShot,
        shot3,
      ];
      for (const f of leftovers) await put(at(f), new Date(), "reste");
      // Envois en cours (T14g) : jamais touchés ici.
      const incoming = [
        `media/incoming/${randomUUID()}.part`,
        `media/incoming/${randomUUID()}.mp4`,
        `media/incoming/${randomUUID()}.jpg`,
      ];
      for (const f of incoming) await put(at(f), new Date());

      // 7. Tout vieillit de 30 jours, puis l'étape du worker passe.
      await ageEverything(OLD());
      const before = await walk();
      const result = await cleanOrphanFiles(b.deps);

      expect(result).toEqual({ removed: leftovers.length, failed: 0 });
      for (const f of leftovers)
        expect(await exists(at(f)), `reste non supprimé : ${f}`).toBe(false);
      const after = await walk();
      expect(after).toEqual(before.filter((f) => !leftovers.includes(f)));
      for (const f of await referencedByDatabase())
        expect(await exists(at(f)), `référencé supprimé : ${f}`).toBe(true);
      for (const f of incoming) expect(await exists(at(f)), f).toBe(true);
      // Contenus intacts (fichier de la vidéo recompressée, vignette, capture).
      const bigRow = (await mediaRow(bigB.media.id))!;
      expect(
        (await readFile(at(mediaFilePath(bigRow)!))).length,
      ).toBeGreaterThan(100);
      expect(
        (await readFile(at(bigRow.thumbnailPath!))).length,
      ).toBeGreaterThan(100);
      // (La publication a pu redemander une capture : on lit celle que la base cite.)
      const currentShot = (await screenRow(b.ids.screen1)).lastScreenshotPath!;
      expect(currentShot).toMatch(/^screenshots\//);
      expect((await readFile(at(currentShot))).length).toBeGreaterThan(10);

      // Un second passage ne supprime plus rien.
      expect(await cleanOrphanFiles(b.deps)).toEqual({ removed: 0, failed: 0 });
      expect(await walk()).toEqual(after);
    },
    180_000,
  );

  it("sans ffmpeg (envois en octets magiques, sans vignette) : fichiers des médias de deux clients gardés après 30 jours", async () => {
    const h = handlersWith(NO_MEDIA_TOOLS);
    const deps = (): MediaServiceDeps => ({
      data,
      storageDir: storage,
      tools: async () => NO_MEDIA_TOOLS,
    });
    const a = await importMedia(
      b.ctx.a,
      { fileName: "a.png", buffer: MAGIC.png() },
      deps(),
    );
    const bb = await importMedia(
      b.ctx.b,
      { fileName: "b.jpg", buffer: MAGIC.jpg() },
      deps(),
    );
    await runAll(h);
    // Média encore en cours d'envoi (tâche jamais lancée) : fichier gardé aussi.
    const pending = await importMedia(
      b.ctx.a,
      { fileName: "c.png", buffer: MAGIC.png() },
      deps(),
    );
    await syncScreens(b.deps);
    const shot = await screenshot(b.ids.screen1, b.ctx.a, h);

    await ageEverything(OLD());
    const before = await walk();
    expect(before).toEqual(
      expect.arrayContaining([
        mediaFilePath(a.media)!,
        mediaFilePath(bb.media)!,
        mediaFilePath(pending.media)!,
        shot,
      ]),
    );
    expect(await cleanOrphanFiles(b.deps)).toEqual({ removed: 0, failed: 0 });
    expect(await walk()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Noms piégés, fichiers spéciaux, liens
// ---------------------------------------------------------------------------

describe("T35 QA — noms et types de fichiers", () => {
  it("noms piégés (majuscules, `..`, Unicode, saut de ligne, très longs, extensions voisines) : gardés ; un vrai orphelin par dossier : supprimé", async () => {
    const id = randomUUID();
    const upper = randomUUID().toUpperCase();
    const fullwidthZero = "\uFF10";
    const cyrillicA = "\u0430";
    const zeroWidth = "\u200B";
    const combining = "\u0301";
    const trapped = [
      `media/${upper}.mp4`,
      `media/${id}.MP4`,
      `media/${id}.mp4.`,
      `media/${id}.mp4\n`,
      `media/${id}..mp4`,
      `media/..mp4`,
      `media/...`,
      `media/${id}.jpeg`,
      `media/${id}.mov`,
      `media/${id}`,
      `media/.${id}.mp4`,
      `media/${id}.mp4.1234.tmp`,
      `media/${id}.mp4${zeroWidth}`,
      `media/${id.slice(0, 35)}${fullwidthZero}.mp4`,
      `media/${id.replace(/[0-9]/, cyrillicA)}.png`,
      `media/${id}${combining}.jpg`,
      `media/${"a".repeat(251)}.mp4`,
      `media/${id}.mp4${"x".repeat(200)}`,
      `thumbnails/${id}.png`,
      `thumbnails/${id}.JPG`,
      `thumbnails/${upper}.jpg`,
      `screenshots/${id}.webp`,
      `screenshots/${id}.jpeg`,
      `screenshots/${upper}.png`,
      `screenshots/${id} .png`,
      `screenshots/ ${id}.png`,
    ];
    for (const f of trapped) await put(at(f), OLD());
    const real = [
      `media/${randomUUID()}.webp`,
      `thumbnails/${randomUUID()}.jpg`,
      `screenshots/${randomUUID()}.jpg`,
    ];
    for (const f of real) await put(at(f), OLD());

    const result = await removeOrphanStoredFiles(storage, db, new Date());
    expect(result).toEqual({ removed: 3, failed: 0 });
    for (const f of real) expect(await exists(at(f)), f).toBe(false);
    for (const f of trapped)
      expect(await exists(at(f)), JSON.stringify(f)).toBe(true);
  });

  it("FIFO, dossier ou lien au nom valide : intacts, sans blocage ; contenu du dossier intact", async () => {
    const fifo = at(`media/${randomUUID()}.mp4`);
    await mkdir(path.dirname(fifo), { recursive: true });
    const made = spawnSync("mkfifo", [fifo]);
    expect(made.status).toBe(0);
    const dirNamed = at(`screenshots/${randomUUID()}.png`);
    const inside = await put(path.join(dirNamed, `${randomUUID()}.png`), OLD());
    await utimes(dirNamed, OLD(), OLD());
    const outsideFile = await put(
      path.join(outside, "cible.jpg"),
      OLD(),
      "dehors",
    );
    const linkNamed = at(`thumbnails/${randomUUID()}.jpg`);
    await mkdir(path.dirname(linkNamed), { recursive: true });
    await symlink(outsideFile, linkNamed);

    const started = Date.now();
    const result = await removeOrphanStoredFiles(storage, db, new Date());
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result).toEqual({ removed: 0, failed: 0 });
    expect((await lstat(fifo)).isFIFO()).toBe(true);
    expect(await exists(inside)).toBe(true);
    expect((await lstat(linkNamed)).isSymbolicLink()).toBe(true);
    expect(await readFile(outsideFile, "utf8")).toBe("dehors");
  });

  it("lien physique (hard link) vers un fichier hors du stockage : seul le nom dans le stockage part, le fichier extérieur garde son contenu", async () => {
    const outsideFile = await put(
      path.join(outside, "original.mp4"),
      OLD(),
      "contenu extérieur",
    );
    const inStorage = at(`media/${randomUUID()}.mp4`);
    await mkdir(path.dirname(inStorage), { recursive: true });
    await link(outsideFile, inStorage);
    expect(await removeOrphanStoredFiles(storage, db, new Date())).toEqual({
      removed: 1,
      failed: 0,
    });
    expect(await exists(inStorage)).toBe(false);
    expect(await readFile(outsideFile, "utf8")).toBe("contenu extérieur");
  });

  it("dossiers parcourus remplacés par des liens (vers l'extérieur, vers un autre des trois) : rien supprimé dedans ni dehors", async () => {
    const outsideOrphan = await put(
      path.join(outside, `${randomUUID()}.jpg`),
      OLD(),
    );
    await symlink(outside, at("screenshots"));
    await mkdir(at("media"), { recursive: true });
    const mediaOrphan = await put(at(`media/${randomUUID()}.jpg`), OLD());
    await symlink(at("media"), at("thumbnails"));
    // `thumbnails` → `media` : `media/<uuid>.jpg` aurait l'air d'une vignette.
    const result = await removeOrphanStoredFiles(storage, db, new Date());
    expect(await exists(outsideOrphan)).toBe(true);
    // Le vrai `media` est traité normalement (1 suppression) ; rien via les liens.
    expect(result).toEqual({ removed: 1, failed: 0 });
    expect(await exists(mediaOrphan)).toBe(false);
  });

  it("sous-dossiers et hors des trois dossiers : jamais touchés", async () => {
    const kept = [
      `media/sub/${randomUUID()}.mp4`,
      `media/incoming/${randomUUID()}.mp4`,
      `media/incoming/${randomUUID()}.part`,
      `thumbnails/old/${randomUUID()}.jpg`,
      `screenshots/a/b/${randomUUID()}.png`,
      `${randomUUID()}.jpg`,
      `exports/${randomUUID()}.png`,
      `Media/${randomUUID()}.png`,
    ];
    for (const f of kept) await put(at(f), OLD());
    expect(await removeOrphanStoredFiles(storage, db, new Date())).toEqual({
      removed: 0,
      failed: 0,
    });
    for (const f of kept) expect(await exists(at(f)), f).toBe(true);
  });

  it("le fichier candidat est remplacé par un lien ou réécrit pendant la lecture de la base : gardé, cible extérieure intacte", async () => {
    const outsideFile = await put(
      path.join(outside, "cible.png"),
      OLD(),
      "dehors",
    );
    const swapped = await put(at(`media/${randomUUID()}.png`), OLD());
    const rewritten = await put(at(`thumbnails/${randomUUID()}.jpg`), OLD());
    const references: OrphanReferences = {
      async existingMediaIds(d, ids) {
        await rm(swapped);
        await symlink(outsideFile, swapped);
        await writeFile(rewritten, "nouveau");
        // T38 : le disque garde la vraie date, même avec TEST_AVANCE_JOURS.
        await utimes(rewritten, new Date(), new Date());
        return databaseReferences.existingMediaIds(d, ids);
      },
      referencedPaths: (d, paths) =>
        databaseReferences.referencedPaths(d, paths),
    };
    expect(
      await removeOrphanStoredFiles(storage, db, new Date(), { references }),
    ).toEqual({ removed: 0, failed: 0 });
    expect((await lstat(swapped)).isSymbolicLink()).toBe(true);
    expect(await readFile(outsideFile, "utf8")).toBe("dehors");
    expect(await readFile(rewritten, "utf8")).toBe("nouveau");
  });

  // Corrigé au tour 2 de T35 : le dossier du fichier est revérifié (vrai
  // dossier, même chemin réel) juste avant `unlink` ; `it.fails` → `it`.
  // Constat d'origine :
  // DÉFAUT PROUVÉ, NON BLOQUANT (même schéma que T14g, `incoming-cleanup.ts`) :
  // le dossier est vérifié (vrai dossier sous STORAGE_DIR) avant la liste, mais
  // pas de nouveau juste avant `unlink`. Si `media` est remplacé par un lien
  // vers l'extérieur PENDANT la lecture de la base (fenêtre de quelques ms),
  // `lstat(<stockage>/media/<uuid>.png)` suit le lien du dossier et le fichier
  // extérieur de même nom est supprimé. Il faut déjà pouvoir écrire dans
  // STORAGE_DIR (et viser cette fenêtre) : hors du fonctionnement normal.
  // Correctif possible : revérifier `realpath(dirname)` du candidat avant `unlink`.
  it(
    "dossier `media` remplacé par un lien vers l'extérieur pendant la lecture de la base : le fichier extérieur reste",
    async () => {
      const name = `${randomUUID()}.png`;
      await put(at(`media/${name}`), OLD());
      const outsideTwin = await put(path.join(outside, name), OLD(), "dehors");
      const references: OrphanReferences = {
        async existingMediaIds(d, ids) {
          await rename(at("media"), at("media-vrai"));
          await symlink(outside, at("media"));
          return databaseReferences.existingMediaIds(d, ids);
        },
        referencedPaths: (d, paths) =>
          databaseReferences.referencedPaths(d, paths),
      };
      await removeOrphanStoredFiles(storage, db, new Date(), { references });
      expect(await exists(outsideTwin)).toBe(true);
    },
  );
});

// ---------------------------------------------------------------------------
// Âge : bornes, horloge, changement d'heure
// ---------------------------------------------------------------------------

describe("T35 QA — âge des fichiers", () => {
  it("exactement 7 jours : gardé ; 7 jours + 1 s : supprimé ; date dans le futur : gardé", async () => {
    const now = new Date("2026-12-09T12:00:00Z");
    const exact = await put(
      at(`media/${randomUUID()}.png`),
      new Date(now.getTime() - ORPHAN_FILE_MAX_AGE_MS),
    );
    const justOver = await put(
      at(`media/${randomUUID()}.png`),
      new Date(now.getTime() - ORPHAN_FILE_MAX_AGE_MS - 1000),
    );
    const future = await put(
      at(`screenshots/${randomUUID()}.png`),
      new Date(now.getTime() + 365 * DAY),
    );
    expect(await removeOrphanStoredFiles(storage, db, now)).toEqual({
      removed: 1,
      failed: 0,
    });
    expect(await exists(exact)).toBe(true);
    expect(await exists(justOver)).toBe(false);
    expect(await exists(future)).toBe(true);
  });

  it("changement d'heure (dernier dimanche de mars, Europe/Paris) : 7 jours = 168 h réelles, pas 7 dates du calendrier", async () => {
    // Mardi 30 mars 2027, 10 h à Paris (heure d'été, UTC+2) ; 23 mars 10 h = UTC+1.
    const now = new Date("2027-03-30T10:00:00+02:00");
    const sameClockTime = new Date("2027-03-23T10:00:00+01:00"); // 167 h avant
    const kept = await put(at(`media/${randomUUID()}.png`), sameClockTime);
    const removed = await put(
      at(`media/${randomUUID()}.png`),
      new Date("2027-03-23T08:59:00+01:00"),
    ); // > 168 h
    expect(await removeOrphanStoredFiles(storage, db, now)).toEqual({
      removed: 1,
      failed: 0,
    });
    expect(await exists(kept)).toBe(true);
    expect(await exists(removed)).toBe(false);
  });

  it("changement d'heure d'octobre : fichier de 168 h 30 supprimé, de 167 h 30 gardé", async () => {
    const now = new Date("2026-10-27T10:00:00+01:00"); // après le 25 octobre 2026
    const over = await put(
      at(`thumbnails/${randomUUID()}.jpg`),
      new Date(now.getTime() - 168.5 * HOUR),
    );
    const under = await put(
      at(`thumbnails/${randomUUID()}.jpg`),
      new Date(now.getTime() - 167.5 * HOUR),
    );
    expect(await removeOrphanStoredFiles(storage, db, now)).toEqual({
      removed: 1,
      failed: 0,
    });
    expect(await exists(over)).toBe(false);
    expect(await exists(under)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Base en échec, plusieurs clients, volume
// ---------------------------------------------------------------------------

describe("T35 QA — base en échec à mi-parcours", () => {
  async function scene() {
    const orphans = [
      `media/${randomUUID()}.mp4`,
      `thumbnails/${randomUUID()}.jpg`,
      `screenshots/${randomUUID()}.png`,
    ];
    for (const f of orphans) await put(at(f), OLD());
    return orphans;
  }

  for (const failAt of [1, 2, 3]) {
    it(`la lecture n° ${failAt} de la base échoue : aucune suppression, erreur journalisée, jamais levée`, async () => {
      const orphans = await scene();
      const { proxy } = failingDb(failAt);
      const result = await cleanOrphanFiles({ ...b.deps, db: proxy });
      expect(result).toEqual({ removed: 0, failed: 0 });
      for (const f of orphans) expect(await exists(at(f)), f).toBe(true);
      expect(
        b.logs.filter((l) => l.level === "error").map((l) => l.message),
      ).toEqual([
        expect.stringContaining(
          "Nettoyage des fichiers orphelins impossible (aucun fichier supprimé)",
        ),
      ]);
    });
  }

  it("plus de 500 médias candidats : la 2e lecture (2e lot) échoue → aucune suppression, même pas le 1er lot", async () => {
    const files: string[] = [];
    for (let i = 0; i < 620; i++)
      files.push(await put(at(`media/${randomUUID()}.png`), OLD()));
    const { proxy, selects } = failingDb(2);
    await expect(
      removeOrphanStoredFiles(storage, proxy, new Date()),
    ).rejects.toThrow(/base perdue/);
    expect(selects()).toBe(2);
    for (const f of files) expect(await exists(f)).toBe(true);
  });

  it("erreur non-Error (chaîne) levée par la lecture : journalisée, aucune suppression, jamais levée", async () => {
    const orphans = await scene();
    const references: OrphanReferences = {
      existingMediaIds: () => Promise.reject("panne sans objet Error"),
      referencedPaths: (d, p) => databaseReferences.referencedPaths(d, p),
    };
    expect(await cleanOrphanFiles(b.deps, { references })).toEqual({
      removed: 0,
      failed: 0,
    });
    for (const f of orphans) expect(await exists(at(f)), f).toBe(true);
    expect(b.logs.some((l) => l.level === "error")).toBe(true);
  });
});

describe("T35 QA — plusieurs clients et volume", () => {
  it("4 000 fichiers (moitié référencés par deux clients, moitié orphelins) : tri exact, lectures en lots, temps raisonnable", async () => {
    const kept: string[] = [];
    const orphans: string[] = [];
    // 1 000 médias (A et B) avec vignette, fichiers et vignettes référencés.
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      clientId: i % 2 === 0 ? b.ids.A : b.ids.B,
      name: `m${i}`,
      type: "image" as const,
      sizeBytes: 1,
      mimeType: i % 3 === 0 ? "image/webp" : "image/jpeg",
      thumbnailPath: `thumbnails/${randomUUID()}.jpg`,
    }));
    const inserted = await db.insert(media).values(rows).returning();
    const old = OLD();
    const write = async (relative: string, into: string[]) => {
      into.push(relative);
      await put(at(relative), old);
    };
    for (const m of inserted) {
      await write(mediaFilePath(m)!, kept);
      await write(m.thumbnailPath!, kept);
    }
    for (let i = 0; i < 1500; i++)
      await write(
        `media/${randomUUID()}.${["jpg", "png", "webp", "mp4"][i % 4]}`,
        orphans,
      );
    for (let i = 0; i < 250; i++)
      await write(`thumbnails/${randomUUID()}.jpg`, orphans);
    for (let i = 0; i < 250; i++)
      await write(`screenshots/${randomUUID()}.png`, orphans);
    // Captures référencées par les écrans des deux clients.
    for (const id of [b.ids.screen1, b.ids.screen2, b.ids.screen3]) {
      const shot = `screenshots/${randomUUID()}.jpg`;
      await db
        .update(screens)
        .set({ lastScreenshotPath: shot })
        .where(eq(screens.id, id));
      await write(shot, kept);
    }

    const { proxy, selects } = failingDb(null);
    const started = Date.now();
    const result = await removeOrphanStoredFiles(storage, proxy, new Date());
    const elapsed = Date.now() - started;
    expect(result).toEqual({ removed: orphans.length, failed: 0 });
    expect(elapsed).toBeLessThan(30_000);
    // 2 500 médias candidats → 5 lots ; 1 503 chemins → 4 lots × 2 colonnes.
    expect(selects()).toBe(5 + 4 * 2);
    expect(await walk()).toEqual([...kept].sort());
  }, 120_000);

  it("fichiers d'un client désactivé, d'un écran sans client, d'un média en cours de suppression : gardés", async () => {
    const thumbB = `thumbnails/${randomUUID()}.jpg`;
    const m = await insertMedia(b.ids.B, "video/mp4", thumbB);
    await db
      .update(media)
      .set({ deletingAt: new Date() })
      .where(eq(media.id, m.id));
    const shot = `screenshots/${randomUUID()}.png`;
    await db
      .update(screens)
      .set({ clientId: null, lastScreenshotPath: shot })
      .where(eq(screens.id, b.ids.screen2));
    const files = [mediaFilePath(m)!, thumbB, shot];
    for (const f of files) await put(at(f), ago(400 * DAY));
    expect(await removeOrphanStoredFiles(storage, db, new Date())).toEqual({
      removed: 0,
      failed: 0,
    });
    for (const f of files) expect(await exists(at(f)), f).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Boucle du worker
// ---------------------------------------------------------------------------

describe("T35 QA — étapes de la boucle", () => {
  const before = {
    sync: syncScreens,
    runJob: runNextJob,
    maintain: maintainScreenshotJobs,
    expressCleanups: scheduleExpressCleanups,
    campaignMigrations: scheduleCampaignFormatMigrations,
    reconcile: reconcileScreens,
    cleanIncoming: cleanIncomingParts,
  };

  it("étapes par défaut = celles d'avant T35 + le nettoyage des orphelins + la file vidéo (T54) + le signe de vie (T65) + la place libre (T66) + les sauvegardes (T71), rien de retiré", () => {
    expect(DEFAULT_WORKER_STEPS).toEqual({
      ...before,
      cleanOrphans: cleanOrphanFiles,
      runVideoJob: runNextVideoJob,
      heartbeat: recordHeartbeat,
      checkStorage: checkStorageSpace,
      checkBackups,
    });
    for (const [key, fn] of Object.entries(before)) {
      expect(DEFAULT_WORKER_STEPS[key as keyof typeof before], key).toBe(fn);
    }
  });

  it("workerStepsFor : PostgreSQL = étapes par défaut ; PGlite = mêmes étapes sauf les orphelins ; objets neufs", () => {
    const pg = workerStepsFor("postgres");
    const lite = workerStepsFor("pglite");
    expect(pg).toEqual(DEFAULT_WORKER_STEPS);
    for (const [key, fn] of Object.entries(before)) {
      expect(pg[key as keyof typeof before], key).toBe(fn);
      expect(lite[key as keyof typeof before], key).toBe(fn);
    }
    expect(lite.cleanOrphans).toBeUndefined();
    // Modifier l'objet rendu ne change pas les étapes par défaut.
    expect(pg).not.toBe(DEFAULT_WORKER_STEPS);
    lite.cleanOrphans = cleanOrphanFiles;
    pg.cleanOrphans = undefined;
    expect(DEFAULT_WORKER_STEPS.cleanOrphans).toBe(cleanOrphanFiles);
    expect(workerStepsFor("pglite").cleanOrphans).toBeUndefined();
  });

  it("le worker transmet bien sa base à workerStepsFor (lecture du code de src/worker/index.ts)", async () => {
    const source = await readFile(
      path.join(process.cwd(), "src/worker/index.ts"),
      "utf8",
    );
    expect(source).toMatch(/workerStepsFor\(target\.kind\)/);
    expect(source).not.toMatch(/createWorkerLoop\([^)]*undefined,\s*notifier/);
  });

  async function runTurns(
    deps: WorkerDeps,
    steps: Parameters<typeof createWorkerLoop>[2],
    turns: number,
  ) {
    let syncs = 0;
    let jobRuns = 0;
    const loop = createWorkerLoop(
      deps,
      {},
      {
        ...steps,
        sync: async () => {
          syncs += 1;
          return { ok: true, updated: 0, created: 0, newlyMissing: 0 };
        },
        runJob: async () => {
          jobRuns += 1;
          return false;
        },
        reconcile: undefined,
      },
    );
    const running = loop.run();
    const deadline = Date.now() + 10_000;
    // Attendre aussi les tâches : `stop()` peut tomber entre la synchro et la tâche du même tour (T43).
    while ((syncs < turns || jobRuns < turns) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10));
    loop.stop();
    await running;
    return { syncs, jobRuns };
  }

  it("stockage illisible (STORAGE_DIR est un fichier) avec l'étape réelle : la boucle continue (synchros et tâches), erreur journalisée", async () => {
    const notADir = await put(path.join(outside, "pas-un-dossier"), new Date());
    const deps: WorkerDeps = {
      ...b.deps,
      config: {
        ...b.deps.config,
        storageDir: notADir,
        syncIntervalMs: 5,
        jobPollMs: 2,
      },
    };
    const { syncs, jobRuns } = await runTurns(
      deps,
      { ...DEFAULT_WORKER_STEPS, cleanIncoming: undefined },
      3,
    );
    expect(syncs).toBeGreaterThanOrEqual(3);
    expect(jobRuns).toBeGreaterThanOrEqual(3);
    expect(
      b.logs.filter((l) => l.level === "error").map((l) => l.message),
    ).toEqual([
      expect.stringContaining("Nettoyage des fichiers orphelins impossible"),
    ]);
  });

  it("étape qui lève de façon synchrone (non-Error) : la boucle continue", async () => {
    const deps: WorkerDeps = {
      ...b.deps,
      config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 2 },
    };
    const { syncs, jobRuns } = await runTurns(
      deps,
      {
        ...DEFAULT_WORKER_STEPS,
        cleanIncoming: undefined,
        cleanOrphans: (() => {
          throw "boum";
        }) as unknown as typeof cleanOrphanFiles,
      },
      3,
    );
    expect(syncs).toBeGreaterThanOrEqual(3);
    expect(jobRuns).toBeGreaterThanOrEqual(3);
    expect(
      b.logs.some(
        (l) =>
          l.level === "error" &&
          l.message.includes("Nettoyage des fichiers orphelins interrompu"),
      ),
    ).toBe(true);
  });

  it("worker PGlite : aucun vieil orphelin supprimé dans les trois dossiers, le nettoyage des envois (T14g) tourne toujours", async () => {
    const deps: WorkerDeps = {
      ...b.deps,
      config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 2 },
    };
    const orphans = [
      `media/${randomUUID()}.mp4`,
      `thumbnails/${randomUUID()}.jpg`,
      `screenshots/${randomUUID()}.png`,
    ];
    for (const f of orphans) await put(at(f), ago(400 * DAY));
    const part = await put(
      at(`media/incoming/${randomUUID()}.part`),
      ago(400 * DAY),
    );
    await runTurns(deps, workerStepsFor("pglite"), 3);
    for (const f of orphans) expect(await exists(at(f)), f).toBe(true);
    expect(await exists(part)).toBe(false);
  });
});
