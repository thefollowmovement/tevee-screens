// T35 : nettoyage par le worker des fichiers orphelins du stockage (médias,
// vignettes, captures que plus aucune ligne de la base ne référence), sur un
// vrai dossier temporaire et une vraie base PGlite (banc du worker) : âge
// minimal, références de tous les clients, noms hors format, liens
// symboliques, base en échec, erreurs de suppression, ordre liste → base, et
// fréquence dans la boucle du worker.
import { randomUUID } from "node:crypto";
import { lstat, lutimes, mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@/server/db";
import { clients, media, screens } from "@/server/db/schema";
import type { WorkerConfig } from "./config";
import type { Logger, WorkerDeps } from "./deps";
import { INCOMING_PART_MAX_AGE_MS } from "./incoming-cleanup";
import { createWorkerLoop, DEFAULT_WORKER_STEPS, workerStepsFor } from "./loop";
import {
  cleanOrphanFiles,
  databaseReferences,
  ORPHAN_CLEANUP_INTERVAL_MS,
  ORPHAN_FILE_MAX_AGE_MS,
  ORPHAN_QUERY_BATCH,
  removeOrphanStoredFiles,
  type OrphanReferences,
} from "./orphan-files-cleanup";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const NOW = new Date("2026-12-09T10:00:00+01:00");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OLD = new Date(NOW.getTime() - ORPHAN_FILE_MAX_AGE_MS - HOUR);
const VERY_OLD = new Date(NOW.getTime() - 400 * DAY);
const RECENT = new Date(NOW.getTime() - HOUR);

afterAll(closeSharedDatabase);

let b: Bench;
let db: Database;
let tmp: string;
let storage: string;
beforeEach(async () => {
  b = await createBench();
  db = b.deps.db;
  tmp = await mkdtemp(path.join(os.tmpdir(), "tevee-t35-"));
  storage = path.join(tmp, "storage");
  await mkdir(storage, { recursive: true });
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
  await b.close();
});

async function file(full: string, mtime: Date, content = "x"): Promise<string> {
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
  await utimes(full, mtime, mtime);
  return full;
}
const exists = (full: string) =>
  lstat(full).then(
    () => true,
    () => false,
  );
const at = (relative: string) => path.join(storage, relative);
const clean = (options: Parameters<typeof removeOrphanStoredFiles>[3] = {}) =>
  removeOrphanStoredFiles(storage, db, NOW, options);

type MediaOptions = { mimeType?: string; thumbnailPath?: string | null; deletingAt?: Date | null; id?: string };
async function insertMedia(clientId: string, options: MediaOptions = {}): Promise<string> {
  const mimeType = options.mimeType ?? "image/png";
  const [row] = await db
    .insert(media)
    .values({
      ...(options.id ? { id: options.id } : {}),
      clientId,
      name: "Média",
      type: mimeType.startsWith("video/") ? "video" : "image",
      sizeBytes: 1,
      mimeType,
      thumbnailPath: options.thumbnailPath ?? null,
      deletingAt: options.deletingAt ?? null,
    })
    .returning({ id: media.id });
  return row!.id;
}

describe("removeOrphanStoredFiles", () => {
  it("supprime un vieux fichier orphelin de chaque dossier, garde les orphelins récents", async () => {
    const old = [
      await file(at(`media/${randomUUID()}.mp4`), OLD),
      await file(at(`media/${randomUUID()}.jpg`), OLD),
      await file(at(`media/${randomUUID()}.png`), OLD),
      await file(at(`media/${randomUUID()}.webp`), OLD),
      await file(at(`thumbnails/${randomUUID()}.jpg`), OLD),
      await file(at(`screenshots/${randomUUID()}.png`), OLD),
      await file(at(`screenshots/${randomUUID()}.jpg`), OLD),
    ];
    const recent = [
      await file(at(`media/${randomUUID()}.mp4`), RECENT),
      await file(at(`thumbnails/${randomUUID()}.jpg`), RECENT),
      await file(at(`screenshots/${randomUUID()}.png`), RECENT),
      // 6 jours 23 h : encore gardé.
      await file(at(`media/${randomUUID()}.mp4`), new Date(NOW.getTime() - ORPHAN_FILE_MAX_AGE_MS + HOUR)),
      // Date dans le futur (horloge décalée) : gardé.
      await file(at(`thumbnails/${randomUUID()}.jpg`), new Date(NOW.getTime() + DAY)),
    ];
    expect(await clean()).toEqual({ removed: old.length, failed: 0 });
    for (const f of old) expect(await exists(f), f).toBe(false);
    for (const f of recent) expect(await exists(f), f).toBe(true);
  });

  it("le délai est de 7 jours, le nettoyage passe au plus une fois par heure", () => {
    expect(ORPHAN_FILE_MAX_AGE_MS).toBe(7 * DAY);
    expect(ORPHAN_CLEANUP_INTERVAL_MS).toBe(HOUR);
  });

  it("l'âge est réglable par option", async () => {
    const f = await file(at(`media/${randomUUID()}.mp4`), new Date(NOW.getTime() - 2 * HOUR));
    expect(await clean({ maxAgeMs: 3 * HOUR })).toEqual({ removed: 0, failed: 0 });
    expect(await clean({ maxAgeMs: HOUR })).toEqual({ removed: 1, failed: 0 });
    expect(await exists(f)).toBe(false);
  });

  it("fichiers référencés par la base, de tous les clients et dans tous les états : gardés même très vieux", async () => {
    const { A, B } = b.ids;
    // Client B désactivé, média de B en cours de suppression, écran sans client.
    await db.update(clients).set({ active: false }).where(eq(clients.id, B));
    const thumbA = `thumbnails/${randomUUID()}.jpg`;
    const thumbB = `thumbnails/${randomUUID()}.jpg`;
    const mediaA = await insertMedia(A, { mimeType: "image/png", thumbnailPath: thumbA });
    const mediaB = await insertMedia(B, { mimeType: "video/mp4", thumbnailPath: thumbB, deletingAt: NOW });
    const shotA = `screenshots/${randomUUID()}.png`;
    const shotB = `screenshots/${randomUUID()}.jpg`;
    const shotFree = `screenshots/${randomUUID()}.png`;
    await db.update(screens).set({ lastScreenshotPath: shotA }).where(eq(screens.id, b.ids.screen1));
    await db.update(screens).set({ lastScreenshotPath: shotB }).where(eq(screens.id, b.ids.screen2));
    await db.update(screens).set({ clientId: null, lastScreenshotPath: shotFree }).where(eq(screens.id, b.ids.screen3));
    const kept = [
      await file(at(`media/${mediaA}.png`), VERY_OLD),
      await file(at(`media/${mediaB}.mp4`), VERY_OLD),
      await file(at(thumbA), VERY_OLD),
      await file(at(thumbB), VERY_OLD),
      await file(at(shotA), VERY_OLD),
      await file(at(shotB), VERY_OLD),
      await file(at(shotFree), VERY_OLD),
    ];
    const orphan = await file(at(`media/${randomUUID()}.png`), VERY_OLD);
    expect(await clean()).toEqual({ removed: 1, failed: 0 });
    for (const f of kept) expect(await exists(f), f).toBe(true);
    expect(await exists(orphan)).toBe(false);
  });

  it("extension différente de celle du type du média : gardée tant que le média existe, supprimée après", async () => {
    const id = await insertMedia(b.ids.B, { mimeType: "video/mp4" });
    const current = await file(at(`media/${id}.mp4`), OLD);
    const other = await file(at(`media/${id}.webp`), OLD);
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    expect(await exists(current)).toBe(true);
    expect(await exists(other)).toBe(true);
    await db.delete(media).where(eq(media.id, id));
    expect(await clean()).toEqual({ removed: 2, failed: 0 });
    expect(await exists(current)).toBe(false);
    expect(await exists(other)).toBe(false);
  });

  it("vignette ou capture citée dans l'autre colonne : gardée (prudence)", async () => {
    const shotAsThumb = `screenshots/${randomUUID()}.jpg`;
    await insertMedia(b.ids.A, { thumbnailPath: shotAsThumb });
    const thumbAsShot = `thumbnails/${randomUUID()}.jpg`;
    await db.update(screens).set({ lastScreenshotPath: thumbAsShot }).where(eq(screens.id, b.ids.screen2));
    const kept = [await file(at(shotAsThumb), OLD), await file(at(thumbAsShot), OLD)];
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    for (const f of kept) expect(await exists(f)).toBe(true);
  });

  it("noms hors format, `.tmp` d'écriture atomique, majuscules, fichiers hors des trois dossiers : gardés", async () => {
    const id = randomUUID();
    const names = [
      `media/${id}.mp4.${process.pid}.tmp`,
      `thumbnails/${id}.jpg.123.tmp`,
      `screenshots/${id}.png.42.tmp`,
      `media/${id.toUpperCase()}.mp4`,
      `media/${id}.MP4`,
      `media/${id}.gif`,
      `media/${id}.mov`,
      `media/${id}.part`,
      `media/${id}`,
      `media/${id}x.mp4`,
      `media/${id.replaceAll("-", "")}.mp4`,
      `media/ ${id}.mp4`,
      `media/${id}.mp4 `,
      `media/${id}.mp4\n`,
      `media/notes.txt`,
      `thumbnails/${id}.png`,
      `thumbnails/${id}.JPG`,
      `thumbnails/${id.toUpperCase()}.jpg`,
      `screenshots/${id}.webp`,
      `screenshots/${id}.jpeg`,
      `${id}.mp4`,
      `autre/${id}.mp4`,
      `media/incoming/${id}.mp4`,
      `media/incoming/${id}.part`,
      `media/sous-dossier/${id}.mp4`,
      `thumbnails/sous-dossier/${id}.jpg`,
    ];
    for (const name of names) await file(at(name), VERY_OLD);
    // Sous-dossier au nom d'un fichier valide : on n'y descend pas.
    const dirLike = at(`screenshots/${randomUUID()}.png`);
    const inner = await file(path.join(dirLike, `${randomUUID()}.png`), VERY_OLD);
    await utimes(dirLike, VERY_OLD, VERY_OLD);
    const matching = await file(at(`media/${randomUUID()}.mp4`), VERY_OLD);

    expect(await clean()).toEqual({ removed: 1, failed: 0 });
    for (const name of names) expect(await exists(at(name)), JSON.stringify(name)).toBe(true);
    expect((await lstat(dirLike)).isDirectory()).toBe(true);
    expect(await exists(inner)).toBe(true);
    expect(await exists(matching)).toBe(false);
  });

  it("`media/incoming` n'est jamais touché, même plus vieux que les deux délais", async () => {
    const incoming = at("media/incoming");
    const ancient = new Date(NOW.getTime() - Math.max(ORPHAN_FILE_MAX_AGE_MS, INCOMING_PART_MAX_AGE_MS) - DAY);
    const kept = [
      await file(path.join(incoming, `${randomUUID()}.part`), ancient),
      await file(path.join(incoming, `${randomUUID()}.mp4`), ancient),
      await file(path.join(incoming, `${randomUUID()}.jpg`), ancient),
    ];
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    for (const f of kept) expect(await exists(f)).toBe(true);
  });

  it("liens symboliques au nom valide (vers le stockage, hors du stockage, vers un dossier) : liens et cibles intacts", async () => {
    const inside = await file(at(`autre/${randomUUID()}.mp4`), VERY_OLD, "dans le stockage");
    const outside = await file(path.join(tmp, "dehors", "secret.txt"), VERY_OLD, "ne pas toucher");
    const outsideDir = path.join(tmp, "dehors-dossier");
    const outsideInner = await file(path.join(outsideDir, `${randomUUID()}.mp4`), VERY_OLD);
    // Lien vers un orphelin d'un dossier parcouru : seul l'orphelin lui-même peut partir.
    const orphanTarget = await file(at(`thumbnails/${randomUUID()}.jpg`), VERY_OLD, "orphelin");
    const links = [
      [at(`media/${randomUUID()}.mp4`), inside],
      [at(`thumbnails/${randomUUID()}.jpg`), outside],
      [at(`screenshots/${randomUUID()}.png`), outsideDir],
      [at(`media/${randomUUID()}.jpg`), orphanTarget],
      // Lien cassé.
      [at(`screenshots/${randomUUID()}.jpg`), path.join(tmp, "absent.png")],
    ] as const;
    for (const [link, target] of links) {
      await mkdir(path.dirname(link), { recursive: true });
      await symlink(target, link);
      await lutimes(link, VERY_OLD, VERY_OLD);
    }
    expect(await clean()).toEqual({ removed: 1, failed: 0 });
    for (const [link] of links) expect((await lstat(link)).isSymbolicLink(), link).toBe(true);
    expect(await readFile(inside, "utf8")).toBe("dans le stockage");
    expect(await readFile(outside, "utf8")).toBe("ne pas toucher");
    expect(await exists(outsideInner)).toBe(true);
    expect(await exists(orphanTarget)).toBe(false);
  });

  it("fichier remplacé par un lien à date ancienne pendant la lecture de la base : lien et cible intacts (T39)", async () => {
    // Date ancienne : l'âge ne protège pas le lien, seul le contrôle « fichier ordinaire » d'avant suppression le garde.
    const target = await file(path.join(tmp, "dehors", "cible.png"), VERY_OLD, "contenu");
    const swapped = await file(at(`media/${randomUUID()}.png`), VERY_OLD);
    const orphan = await file(at(`media/${randomUUID()}.png`), VERY_OLD);
    const result = await clean({
      references: {
        ...databaseReferences,
        existingMediaIds: async (database, ids) => {
          await rm(swapped);
          await symlink(target, swapped);
          await lutimes(swapped, VERY_OLD, VERY_OLD);
          return databaseReferences.existingMediaIds(database, ids);
        },
      },
    });
    expect(result).toEqual({ removed: 1, failed: 0 });
    expect((await lstat(swapped)).isSymbolicLink()).toBe(true);
    expect((await lstat(swapped)).mtimeMs).toBeLessThan(OLD.getTime());
    expect(await readFile(target, "utf8")).toBe("contenu");
    expect(await exists(orphan)).toBe(false);
  });

  it("dossier parcouru remplacé par un lien symbolique (hors du stockage ou dans le stockage) : rien n'y est supprimé", async () => {
    const outsideMedia = path.join(tmp, "media-dehors");
    const m = await file(path.join(outsideMedia, `${randomUUID()}.mp4`), VERY_OLD);
    await symlink(outsideMedia, at("media"));
    const insideThumbs = at("archives/vignettes");
    const t = await file(path.join(insideThumbs, `${randomUUID()}.jpg`), VERY_OLD);
    await symlink(insideThumbs, at("thumbnails"));
    // Le troisième dossier, vrai, est traité normalement.
    const s = await file(at(`screenshots/${randomUUID()}.png`), VERY_OLD);
    expect(await clean()).toEqual({ removed: 1, failed: 0 });
    expect(await exists(m)).toBe(true);
    expect(await exists(t)).toBe(true);
    expect(await exists(s)).toBe(false);
  });

  it("STORAGE_DIR derrière un lien symbolique (choix de l'exploitant) : traité normalement", async () => {
    const orphan = await file(at(`media/${randomUUID()}.mp4`), OLD);
    const linkedRoot = path.join(tmp, "stockage-lien");
    await symlink(storage, linkedRoot);
    expect(await removeOrphanStoredFiles(linkedRoot, db, NOW)).toEqual({ removed: 1, failed: 0 });
    expect(await exists(orphan)).toBe(false);
  });

  it("dossiers ou stockage absents : 0, sans erreur", async () => {
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    await rm(storage, { recursive: true });
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
  });

  it("base illisible : aucune suppression (erreur levée avant toute suppression)", async () => {
    const files = [
      await file(at(`media/${randomUUID()}.mp4`), VERY_OLD),
      await file(at(`thumbnails/${randomUUID()}.jpg`), VERY_OLD),
      await file(at(`screenshots/${randomUUID()}.png`), VERY_OLD),
    ];
    const broken = {
      select() {
        throw new Error("base indisponible");
      },
    } as unknown as Database;
    await expect(removeOrphanStoredFiles(storage, broken, NOW)).rejects.toThrow("base indisponible");
    for (const f of files) expect(await exists(f)).toBe(true);

    // Première lecture réussie, seconde en échec : toujours rien.
    const halfBroken: OrphanReferences = {
      existingMediaIds: databaseReferences.existingMediaIds,
      referencedPaths: async () => {
        throw new Error("lecture interrompue");
      },
    };
    await expect(clean({ references: halfBroken })).rejects.toThrow("lecture interrompue");
    for (const f of files) expect(await exists(f)).toBe(true);
  });

  it("une erreur de suppression sur un fichier n'empêche pas les autres ; un fichier disparu entre-temps n'est pas une erreur", async () => {
    const files = [];
    for (let i = 0; i < 3; i++) files.push(await file(at(`media/${randomUUID()}.mp4`), OLD));
    for (let i = 0; i < 2; i++) files.push(await file(at(`screenshots/${randomUUID()}.png`), OLD));
    const [denied, vanished] = files;
    const result = await clean({
      fs: {
        unlink: async (full) => {
          if (full === denied) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
          if (full === vanished) {
            await rm(full);
            throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
          }
          await rm(full);
        },
      },
    });
    expect(result).toEqual({ removed: 3, failed: 1 });
    expect(await exists(denied!)).toBe(true);
    for (const f of files.slice(1)) expect(await exists(f)).toBe(false);
  });

  it("la base est lue après la liste : un fichier enregistré entre les deux est gardé", async () => {
    const mediaId = randomUUID();
    const mediaFile = await file(at(`media/${mediaId}.mp4`), OLD);
    const thumb = `thumbnails/${randomUUID()}.jpg`;
    const thumbFile = await file(at(thumb), OLD);
    const shot = `screenshots/${randomUUID()}.png`;
    const shotFile = await file(at(shot), OLD);
    const orphan = await file(at(`media/${randomUUID()}.png`), OLD);
    let lateFile = "";
    const registering: OrphanReferences = {
      async existingMediaIds(database, ids) {
        // Écrit pendant le parcours, juste avant la lecture de la base :
        await insertMedia(b.ids.B, { id: mediaId, mimeType: "video/mp4", thumbnailPath: thumb });
        await db.update(screens).set({ lastScreenshotPath: shot }).where(eq(screens.id, b.ids.screen2));
        // Un vieux fichier apparu après la liste n'est pas examiné à ce passage.
        lateFile = await file(at(`media/${randomUUID()}.mp4`), OLD);
        return databaseReferences.existingMediaIds(database, ids);
      },
      referencedPaths: databaseReferences.referencedPaths,
    };
    expect(await clean({ references: registering })).toEqual({ removed: 1, failed: 0 });
    expect(await exists(mediaFile)).toBe(true);
    expect(await exists(thumbFile)).toBe(true);
    expect(await exists(shotFile)).toBe(true);
    expect(await exists(orphan)).toBe(false);
    expect(await exists(lateFile)).toBe(true);
  });

  it("seuls les candidats sont cherchés en base, par lots bornés", async () => {
    const referenced: string[] = [];
    const orphans: string[] = [];
    const count = ORPHAN_QUERY_BATCH * 2 + 7;
    for (let i = 0; i < count; i++) {
      const id = randomUUID();
      if (i % 97 === 0) {
        await insertMedia(i % 2 === 0 ? b.ids.A : b.ids.B, { id, mimeType: "image/jpeg" });
        referenced.push(await file(at(`media/${id}.jpg`), OLD));
      } else {
        orphans.push(await file(at(`media/${id}.jpg`), OLD));
      }
    }
    const batches: number[] = [];
    const counting: OrphanReferences = {
      existingMediaIds: async (database, ids) => {
        batches.push(ids.length);
        return databaseReferences.existingMediaIds(database, ids);
      },
      referencedPaths: async (database, paths) => {
        batches.push(-paths.length);
        return databaseReferences.referencedPaths(database, paths);
      },
    };
    expect(await clean({ references: counting })).toEqual({ removed: orphans.length, failed: 0 });
    // Pas de vignette ni de capture candidate : pas de seconde lecture.
    expect(batches).toEqual([count]);
    for (const f of referenced) expect(await exists(f)).toBe(true);
    for (const f of orphans.slice(0, 5)) expect(await exists(f)).toBe(false);
  });
});

function recorder(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
  };
}

describe("cleanOrphanFiles (étape du worker)", () => {
  it("journalise le nombre de fichiers supprimés, rien si aucun", async () => {
    await file(at(`media/${randomUUID()}.mp4`), OLD);
    await file(at(`thumbnails/${randomUUID()}.jpg`), OLD);
    const logger = recorder();
    const deps = { db, config: { storageDir: storage } as WorkerConfig, logger, now: () => NOW };
    expect(await cleanOrphanFiles(deps)).toEqual({ removed: 2, failed: 0 });
    expect(logger.lines).toEqual(["info 2 fichier(s) orphelin(s) du stockage supprimé(s)."]);
    expect(await cleanOrphanFiles(deps)).toEqual({ removed: 0, failed: 0 });
    expect(logger.lines).toHaveLength(1);
  });

  it("base illisible : erreur journalisée, aucun fichier supprimé, ne lève jamais", async () => {
    const orphan = await file(at(`media/${randomUUID()}.mp4`), OLD);
    const logger = recorder();
    const broken = {
      select() {
        throw new TypeError("connexion perdue");
      },
    } as unknown as Database;
    const deps = { db: broken, config: { storageDir: storage } as WorkerConfig, logger, now: () => NOW };
    await expect(cleanOrphanFiles(deps)).resolves.toEqual({ removed: 0, failed: 0 });
    expect(await exists(orphan)).toBe(true);
    expect(logger.lines).toEqual([
      "error Nettoyage des fichiers orphelins impossible (aucun fichier supprimé)\u00a0: TypeError: connexion perdue",
    ]);
  });

  it("chemin de stockage invalide : erreur journalisée, ne lève jamais", async () => {
    const logger = recorder();
    const deps = { db, config: { storageDir: `${storage}\0bad` } as WorkerConfig, logger, now: () => NOW };
    await expect(cleanOrphanFiles(deps)).resolves.toEqual({ removed: 0, failed: 0 });
    expect(logger.lines.some((l) => l.startsWith("error Nettoyage des fichiers orphelins impossible"))).toBe(true);
  });

  it("échecs de suppression : avertissement, les autres fichiers sont supprimés", async () => {
    const denied = await file(at(`media/${randomUUID()}.mp4`), OLD);
    const other = await file(at(`thumbnails/${randomUUID()}.jpg`), OLD);
    const logger = recorder();
    const deps = { db, config: { storageDir: storage } as WorkerConfig, logger, now: () => NOW };
    const result = await cleanOrphanFiles(deps, {
      fs: {
        unlink: async (full) => {
          if (full === denied) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          await rm(full);
        },
      },
    });
    expect(result).toEqual({ removed: 1, failed: 1 });
    expect(await exists(denied)).toBe(true);
    expect(await exists(other)).toBe(false);
    expect(logger.lines).toEqual([
      "info 1 fichier(s) orphelin(s) du stockage supprimé(s).",
      "warn 1 fichier(s) orphelin(s) du stockage n'ont pas pu être examinés ou supprimés.",
    ]);
  });
});

describe("boucle du worker : nettoyage des orphelins au démarrage puis au plus une fois par heure", () => {
  it("horloge injectée : 1 appel au démarrage, aucun avant 1 h, un de plus après ; une erreur n'arrête pas la boucle", async () => {
    let clock = NOW.getTime();
    const calls: number[] = [];
    let syncs = 0;
    const logger = recorder();
    const deps = {
      config: { syncIntervalMs: 1, jobPollMs: 1, offlineAfterMinutes: 10, reconcileIntervalMs: HOUR, storageDir: storage },
      logger,
      now: () => new Date(clock),
    } as unknown as WorkerDeps;
    const loop = createWorkerLoop(deps, {}, {
      sync: async () => {
        syncs += 1;
        return undefined as never;
      },
      runJob: async () => false,
      cleanOrphans: async (d) => {
        calls.push(d.now().getTime());
        if (calls.length === 2) throw new Error("disque indisponible");
        return { removed: 0, failed: 0 };
      },
    });
    const running = loop.run();
    const waitSyncs = async (n: number) => {
      const target = syncs + n;
      const deadline = Date.now() + 5000;
      while (syncs < target && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      expect(syncs).toBeGreaterThanOrEqual(target);
    };
    try {
      await waitSyncs(5);
      expect(calls).toEqual([NOW.getTime()]);
      clock += ORPHAN_CLEANUP_INTERVAL_MS - 1;
      await waitSyncs(5);
      expect(calls).toHaveLength(1);
      clock += 1;
      await waitSyncs(5);
      expect(calls).toHaveLength(2);
      expect(logger.lines).toContain("error Nettoyage des fichiers orphelins interrompu\u00a0: Error: disque indisponible");
      clock += ORPHAN_CLEANUP_INTERVAL_MS;
      await waitSyncs(5);
      expect(calls).toHaveLength(3);
    } finally {
      loop.stop();
      await running;
    }
  });

  it("boucle avec ses étapes par défaut (base et Xibo simulés) : le vieil orphelin part dès le premier tour, le reste est gardé", async () => {
    const deps: WorkerDeps = { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 10, jobPollMs: 5 } };
    const root = deps.config.storageDir;
    const now = deps.now();
    const old = new Date(now.getTime() - ORPHAN_FILE_MAX_AGE_MS - HOUR);
    const thumb = `thumbnails/${randomUUID()}.jpg`;
    const mediaB = await insertMedia(b.ids.B, { mimeType: "image/png", thumbnailPath: thumb });
    const shot = `screenshots/${randomUUID()}.png`;
    await db.update(screens).set({ lastScreenshotPath: shot }).where(eq(screens.id, b.ids.screen2));
    const keptFiles = [
      await file(path.join(root, `media/${mediaB}.png`), old),
      await file(path.join(root, thumb), old),
      await file(path.join(root, shot), old),
      await file(path.join(root, `media/${randomUUID()}.mp4`), new Date(now.getTime() - HOUR)),
    ];
    const orphan = await file(path.join(root, `screenshots/${randomUUID()}.jpg`), old);
    const loop = createWorkerLoop(deps, {});
    const running = loop.run();
    const deadline = Date.now() + 10_000;
    while ((await exists(orphan)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    loop.stop();
    await running;
    expect(await exists(orphan)).toBe(false);
    for (const f of keptFiles) expect(await exists(f), f).toBe(true);
    expect(b.logs).toContainEqual({ level: "info", message: "1 fichier(s) orphelin(s) du stockage supprimé(s)." });
  });
});

describe("étapes du worker selon sa base", () => {
  it("PostgreSQL (base partagée avec l'application) : nettoyage des orphelins actif", () => {
    expect(DEFAULT_WORKER_STEPS.cleanOrphans).toBe(cleanOrphanFiles);
    expect(workerStepsFor("postgres").cleanOrphans).toBe(cleanOrphanFiles);
  });

  it("PGlite (base propre au worker, stockage partagé) : nettoyage des orphelins désactivé, le reste inchangé", () => {
    const steps = workerStepsFor("pglite");
    expect(steps.cleanOrphans).toBeUndefined();
    expect({ ...steps, cleanOrphans: DEFAULT_WORKER_STEPS.cleanOrphans }).toEqual(DEFAULT_WORKER_STEPS);
  });

  it("PGlite : la boucle ne supprime aucun vieil orphelin", async () => {
    const deps: WorkerDeps = { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 10, jobPollMs: 5 } };
    const orphan = await file(
      path.join(deps.config.storageDir, `media/${randomUUID()}.mp4`),
      new Date(deps.now().getTime() - ORPHAN_FILE_MAX_AGE_MS - HOUR),
    );
    let syncs = 0;
    const steps = workerStepsFor("pglite");
    const loop = createWorkerLoop(deps, {}, {
      ...steps,
      sync: async (d) => {
        syncs += 1;
        return steps.sync(d);
      },
    });
    const running = loop.run();
    const deadline = Date.now() + 10_000;
    while (syncs < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    loop.stop();
    await running;
    expect(syncs).toBeGreaterThanOrEqual(3);
    expect(await exists(orphan)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Tour 2 : garde-fou « base vide », dossier revérifié avant suppression, arrêt
// ---------------------------------------------------------------------------

const EMPTY_DATABASE_WARNING =
  "warn Nettoyage des fichiers orphelins ignoré\u00a0: la base ne contient aucun média ni aucun écran attribué alors que le stockage contient des fichiers (normal sur une installation neuve)\u00a0; sinon, vérifier DATABASE_URL et STORAGE_DIR.";

describe("garde-fou : base sans aucun média ni aucun écran attribué", () => {
  async function oldFiles() {
    return [
      await file(at(`media/${randomUUID()}.mp4`), VERY_OLD),
      await file(at(`thumbnails/${randomUUID()}.jpg`), VERY_OLD),
      await file(at(`screenshots/${randomUUID()}.png`), VERY_OLD),
    ];
  }

  it("base vide + vieux fichiers : rien supprimé, un seul avertissement par passage", async () => {
    await db.delete(screens);
    const files = await oldFiles();
    expect(await clean()).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    for (const f of files) expect(await exists(f)).toBe(true);

    const logger = recorder();
    const deps = { db, config: { storageDir: storage } as WorkerConfig, logger, now: () => NOW };
    expect(await cleanOrphanFiles(deps)).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    expect(logger.lines).toEqual([EMPTY_DATABASE_WARNING]);
    for (const f of files) expect(await exists(f)).toBe(true);
    // Passage suivant : de nouveau un (seul) avertissement.
    await cleanOrphanFiles(deps);
    expect(logger.lines).toEqual([EMPTY_DATABASE_WARNING, EMPTY_DATABASE_WARNING]);
  });

  it("base vide sans aucun candidat (stockage vide ou fichiers récents) : aucun avertissement", async () => {
    await db.delete(screens);
    const logger = recorder();
    const deps = { db, config: { storageDir: storage } as WorkerConfig, logger, now: () => NOW };
    expect(await cleanOrphanFiles(deps)).toEqual({ removed: 0, failed: 0 });
    const recent = await file(at(`media/${randomUUID()}.mp4`), RECENT);
    expect(await cleanOrphanFiles(deps)).toEqual({ removed: 0, failed: 0 });
    expect(logger.lines).toEqual([]);
    expect(await exists(recent)).toBe(true);
  });

  it("base avec un seul média (aucun écran) : nettoyage normal", async () => {
    await db.delete(screens);
    const mediaId = await insertMedia(b.ids.A, { mimeType: "video/mp4" });
    const kept = await file(at(`media/${mediaId}.mp4`), VERY_OLD);
    const files = await oldFiles();
    expect(await clean()).toEqual({ removed: 3, failed: 0 });
    expect(await exists(kept)).toBe(true);
    for (const f of files) expect(await exists(f)).toBe(false);
  });

  it("base avec un seul écran (aucun média) : nettoyage normal", async () => {
    await db.delete(screens).where(eq(screens.id, b.ids.screen1));
    await db.delete(screens).where(eq(screens.id, b.ids.screen2));
    expect(await db.$count(screens)).toBe(1);
    expect(await db.$count(media)).toBe(0);
    const files = await oldFiles();
    expect(await clean()).toEqual({ removed: 3, failed: 0 });
    for (const f of files) expect(await exists(f)).toBe(false);
  });

  it("lecture du contrôle en échec : rien supprimé, erreur journalisée, jamais levée", async () => {
    const files = await oldFiles();
    // Contrôle remplacé qui échoue.
    const failing: OrphanReferences = {
      existingMediaIds: databaseReferences.existingMediaIds,
      referencedPaths: databaseReferences.referencedPaths,
      isDatabasePopulated: async () => {
        throw new Error("comptage impossible");
      },
    };
    await expect(clean({ references: failing })).rejects.toThrow("comptage impossible");
    for (const f of files) expect(await exists(f)).toBe(true);

    // Contrôle réel sur une base dont seul le comptage échoue.
    const countFails = new Proxy(db, {
      get(target, prop) {
        if (prop === "$count") {
          return () => Promise.reject(new Error("comptage perdu"));
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as Database;
    await expect(removeOrphanStoredFiles(storage, countFails, NOW)).rejects.toThrow("comptage perdu");
    for (const f of files) expect(await exists(f)).toBe(true);

    const logger = recorder();
    const deps = { db: countFails, config: { storageDir: storage } as WorkerConfig, logger, now: () => NOW };
    await expect(cleanOrphanFiles(deps)).resolves.toEqual({ removed: 0, failed: 0 });
    expect(logger.lines).toEqual([
      "error Nettoyage des fichiers orphelins impossible (aucun fichier supprimé)\u00a0: Error: comptage perdu",
    ]);
    for (const f of files) expect(await exists(f)).toBe(true);
  });

  it("contrôle lu après la liste : un média enregistré pendant le parcours suffit à autoriser le nettoyage", async () => {
    await db.delete(screens);
    const orphan = await file(at(`media/${randomUUID()}.png`), OLD);
    const registering: OrphanReferences = {
      async existingMediaIds(database, ids) {
        await insertMedia(b.ids.A);
        return databaseReferences.existingMediaIds(database, ids);
      },
      referencedPaths: databaseReferences.referencedPaths,
    };
    expect(await clean({ references: registering })).toEqual({ removed: 1, failed: 0 });
    expect(await exists(orphan)).toBe(false);
  });
});

describe("dossier revérifié juste avant chaque suppression", () => {
  it("`media` remplacé par un lien vers un autre dossier du stockage pendant la lecture de la base : rien n'y est supprimé (compté en échec), les autres dossiers sont traités", async () => {
    const name = `${randomUUID()}.png`;
    await file(at(`media/${name}`), OLD);
    // Même nom dans un autre dossier du stockage : ne doit pas être supprimé via le lien.
    const twin = await file(at(`archives/${name}`), OLD, "archive");
    const shot = await file(at(`screenshots/${randomUUID()}.png`), OLD);
    const swapping: OrphanReferences = {
      async existingMediaIds(database, ids) {
        await rename(at("media"), at("media-vrai"));
        await symlink(at("archives"), at("media"));
        return databaseReferences.existingMediaIds(database, ids);
      },
      referencedPaths: databaseReferences.referencedPaths,
    };
    expect(await clean({ references: swapping })).toEqual({ removed: 1, failed: 1 });
    expect(await readFile(twin, "utf8")).toBe("archive");
    expect(await exists(at(`media-vrai/${name}`))).toBe(true);
    expect(await exists(shot)).toBe(false);
  });

  it("dossier supprimé pendant la lecture de la base : ni erreur ni échec", async () => {
    await file(at(`thumbnails/${randomUUID()}.jpg`), OLD);
    const removing: OrphanReferences = {
      existingMediaIds: databaseReferences.existingMediaIds,
      async referencedPaths(database, paths) {
        await rm(at("thumbnails"), { recursive: true });
        return databaseReferences.referencedPaths(database, paths);
      },
    };
    expect(await clean({ references: removing })).toEqual({ removed: 0, failed: 0 });
  });
});

describe("boucle du worker : arrêt demandé pendant le nettoyage des fichiers d'envoi", () => {
  it("`stop()` reçu pendant `cleanIncoming` : `cleanOrphans` ne démarre pas", async () => {
    const order: string[] = [];
    const deps = {
      config: { syncIntervalMs: 1, jobPollMs: 1, offlineAfterMinutes: 10, reconcileIntervalMs: HOUR, storageDir: storage },
      logger: recorder(),
      now: () => NOW,
    } as unknown as WorkerDeps;
    const loop = createWorkerLoop(deps, {}, {
      sync: async () => {
        order.push("sync");
        return undefined as never;
      },
      runJob: async () => {
        order.push("runJob");
        return false;
      },
      cleanIncoming: async () => {
        order.push("cleanIncoming");
        loop.stop();
        return { removed: 0, failed: 0 };
      },
      cleanOrphans: async () => {
        order.push("cleanOrphans");
        return { removed: 0, failed: 0 };
      },
    });
    await loop.run();
    expect(order).toEqual(["sync", "cleanIncoming"]);
  });

  it("sans arrêt : `cleanOrphans` suit bien `cleanIncoming` au premier tour", async () => {
    const order: string[] = [];
    const deps = {
      config: { syncIntervalMs: 1, jobPollMs: 1, offlineAfterMinutes: 10, reconcileIntervalMs: HOUR, storageDir: storage },
      logger: recorder(),
      now: () => NOW,
    } as unknown as WorkerDeps;
    const loop = createWorkerLoop(deps, {}, {
      sync: async () => {
        order.push("sync");
        return undefined as never;
      },
      runJob: async () => false,
      cleanIncoming: async () => {
        order.push("cleanIncoming");
        return { removed: 0, failed: 0 };
      },
      cleanOrphans: async () => {
        order.push("cleanOrphans");
        loop.stop();
        return { removed: 0, failed: 0 };
      },
    });
    await loop.run();
    expect(order.slice(0, 3)).toEqual(["sync", "cleanIncoming", "cleanOrphans"]);
  });
});
