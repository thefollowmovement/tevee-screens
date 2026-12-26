// T35 — tour 3 : le garde-fou « base vide » ne compte que les médias et les
// écrans ATTRIBUÉS à un client. Les écrans sans client (créés par la synchro
// depuis Xibo, même dans une base vide) ne suffisent pas à autoriser le
// nettoyage. Banc du worker (base PGlite), vrai dossier temporaire.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq, ne } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@/server/db";
import { media, screens } from "@/server/db/schema";
import type { WorkerConfig } from "./config";
import type { Logger } from "./deps";
import { cleanOrphanFiles, databaseReferences, ORPHAN_FILE_MAX_AGE_MS, removeOrphanStoredFiles } from "./orphan-files-cleanup";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
const NOW = new Date("2026-12-09T10:00:00+01:00");
const OLD = new Date(NOW.getTime() - ORPHAN_FILE_MAX_AGE_MS - HOUR);
const EMPTY_WARNING =
  "warn Nettoyage des fichiers orphelins ignoré\u00a0: la base ne contient aucun média ni aucun écran attribué alors que le stockage contient des fichiers (normal sur une installation neuve)\u00a0; sinon, vérifier DATABASE_URL et STORAGE_DIR.";

afterAll(closeSharedDatabase);

let b: Bench;
let db: Database;
let tmp: string;
let storage: string;
beforeEach(async () => {
  b = await createBench();
  db = b.deps.db;
  tmp = await mkdtemp(path.join(os.tmpdir(), "tevee-t35t3-"));
  storage = path.join(tmp, "storage");
  await mkdir(storage, { recursive: true });
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
  await b.close();
});

const at = (relative: string) => path.join(storage, relative);
const exists = (full: string) =>
  lstat(full).then(
    () => true,
    () => false,
  );
async function put(full: string, mtime = OLD): Promise<string> {
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, "x");
  await utimes(full, mtime, mtime);
  return full;
}
async function oldOrphans() {
  return [
    await put(at(`media/${randomUUID()}.mp4`)),
    await put(at(`thumbnails/${randomUUID()}.jpg`)),
    await put(at(`screenshots/${randomUUID()}.png`)),
  ];
}
function recorder(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
  };
}
const depsWith = (database: Database, logger: Logger) => ({
  db: database,
  config: { storageDir: storage } as WorkerConfig,
  logger,
  now: () => NOW,
});

/** Base sans média, avec seulement des écrans sans client (comme après une synchro Xibo sur base vide). */
async function onlyUnassignedScreens() {
  await db.delete(screens);
  await db.insert(screens).values([
    { name: "Écran Xibo 1", xiboDisplayId: 101 },
    { name: "Écran Xibo 2", xiboDisplayId: 102 },
  ]);
  expect(await db.$count(media)).toBe(0);
  expect(await db.$count(screens)).toBe(2);
}

describe("T35 tour 3 — garde-fou : seuls les médias et les écrans attribués comptent", () => {
  it("écrans sans client seulement + vieux fichiers : rien supprimé, un avertissement par passage", async () => {
    await onlyUnassignedScreens();
    const files = await oldOrphans();
    expect(await removeOrphanStoredFiles(storage, db, NOW)).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    for (const f of files) expect(await exists(f)).toBe(true);

    const logger = recorder();
    expect(await cleanOrphanFiles(depsWith(db, logger))).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    expect(logger.lines).toEqual([EMPTY_WARNING]);
    for (const f of files) expect(await exists(f)).toBe(true);
    expect(await databaseReferences.isDatabasePopulated!(db)).toBe(false);
  });

  it("un écran sans client porteur d'une capture ne suffit pas non plus", async () => {
    await onlyUnassignedScreens();
    const shot = `screenshots/${randomUUID()}.png`;
    await db.update(screens).set({ lastScreenshotPath: shot }).where(eq(screens.xiboDisplayId, 101));
    const kept = await put(at(shot));
    const files = await oldOrphans();
    expect(await removeOrphanStoredFiles(storage, db, NOW)).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    expect(await exists(kept)).toBe(true);
    for (const f of files) expect(await exists(f)).toBe(true);
  });

  it("un seul écran attribué (aucun média), avec des écrans sans client : nettoyage normal", async () => {
    await db.delete(screens).where(ne(screens.id, b.ids.screen1));
    await db.insert(screens).values({ name: "Écran Xibo libre", xiboDisplayId: 201 });
    expect(await db.$count(media)).toBe(0);
    const files = await oldOrphans();
    const logger = recorder();
    expect(await cleanOrphanFiles(depsWith(db, logger))).toEqual({ removed: 3, failed: 0 });
    for (const f of files) expect(await exists(f)).toBe(false);
    expect(logger.lines).toEqual(["info 3 fichier(s) orphelin(s) du stockage supprimé(s)."]);
  });

  it("un seul média (aucun écran attribué, seulement des écrans sans client) : nettoyage normal, le fichier du média gardé", async () => {
    await onlyUnassignedScreens();
    const [row] = await db
      .insert(media)
      .values({ clientId: b.ids.A, name: "Affiche", type: "video", sizeBytes: 1, mimeType: "video/mp4" })
      .returning({ id: media.id });
    const kept = await put(at(`media/${row!.id}.mp4`));
    const files = await oldOrphans();
    expect(await removeOrphanStoredFiles(storage, db, NOW)).toEqual({ removed: 3, failed: 0 });
    expect(await exists(kept)).toBe(true);
    for (const f of files) expect(await exists(f)).toBe(false);
  });

  it("un seul média et aucun écran du tout : nettoyage normal", async () => {
    await db.delete(screens);
    const [row] = await db
      .insert(media)
      .values({ clientId: b.ids.B, name: "Photo", type: "image", sizeBytes: 1, mimeType: "image/png" })
      .returning({ id: media.id });
    const kept = await put(at(`media/${row!.id}.png`));
    const files = await oldOrphans();
    expect(await removeOrphanStoredFiles(storage, db, NOW)).toEqual({ removed: 3, failed: 0 });
    expect(await exists(kept)).toBe(true);
    for (const f of files) expect(await exists(f)).toBe(false);
  });

  it("contrôle des écrans attribués en échec (aucun média) : rien supprimé, erreur journalisée, jamais levée", async () => {
    await onlyUnassignedScreens();
    const files = await oldOrphans();
    let counts = 0;
    // Le premier comptage (médias) réussit et rend 0 ; le second (écrans attribués) échoue.
    const secondCountFails = new Proxy(db, {
      get(target, prop) {
        if (prop === "$count") {
          return (...args: unknown[]) => {
            counts += 1;
            if (counts >= 2) return Promise.reject(new Error("comptage des écrans perdu"));
            return (target.$count as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as Database;
    await expect(removeOrphanStoredFiles(storage, secondCountFails, NOW)).rejects.toThrow("comptage des écrans perdu");
    for (const f of files) expect(await exists(f)).toBe(true);

    counts = 0;
    const logger = recorder();
    expect(await cleanOrphanFiles(depsWith(secondCountFails, logger))).toEqual({ removed: 0, failed: 0 });
    expect(logger.lines).toEqual([
      "error Nettoyage des fichiers orphelins impossible (aucun fichier supprimé)\u00a0: Error: comptage des écrans perdu",
    ]);
    for (const f of files) expect(await exists(f)).toBe(true);
  });
});
