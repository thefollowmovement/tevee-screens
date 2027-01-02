// T35b — QA : texte précisé de l'avertissement « base vide » du nettoyage des
// fichiers orphelins. Vérifie le texte exact (étape seule et vraie boucle du
// worker), qu'il ne sort que lorsque la base n'a ni média ni écran attribué,
// et qu'il reste lisible (une ligne, sans jargon Xibo ni code HTTP). Aucun
// changement de comportement attendu. Banc du worker (base PGlite + Xibo
// simulé), vrai dossier temporaire.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq, isNotNull } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@/server/db";
import { media, screens } from "@/server/db/schema";
import type { WorkerConfig } from "./config";
import type { Logger, WorkerDeps } from "./deps";
import { createWorkerLoop, DEFAULT_WORKER_STEPS } from "./loop";
import { cleanOrphanFiles, ORPHAN_FILE_MAX_AGE_MS, removeOrphanStoredFiles } from "./orphan-files-cleanup";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-12-09T10:00:00+01:00");
const OLD = new Date(NOW.getTime() - ORPHAN_FILE_MAX_AGE_MS - HOUR);
const YOUNG = new Date(NOW.getTime() - ORPHAN_FILE_MAX_AGE_MS + HOUR);

const EMPTY_WARNING =
  "Nettoyage des fichiers orphelins ignoré\u00a0: la base ne contient aucun média ni aucun écran attribué alors que le stockage contient des fichiers (normal sur une installation neuve)\u00a0; sinon, vérifier DATABASE_URL et STORAGE_DIR.";

afterAll(closeSharedDatabase);

let b: Bench;
let db: Database;
let tmp: string;
let storage: string;
beforeEach(async () => {
  b = await createBench();
  db = b.deps.db;
  tmp = await mkdtemp(path.join(os.tmpdir(), "tevee-t35bqa-"));
  storage = path.join(tmp, "storage");
  await mkdir(storage, { recursive: true });
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
  await b.close();
});

const at = (relative: string, root = storage) => path.join(root, relative);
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
async function oldOrphans(root = storage, mtime = OLD) {
  return [
    await put(at(`media/${randomUUID()}.mp4`, root), mtime),
    await put(at(`thumbnails/${randomUUID()}.jpg`, root), mtime),
    await put(at(`screenshots/${randomUUID()}.png`, root), mtime),
  ];
}
function recorder(): Logger & { lines: { level: string; message: string }[] } {
  const lines: { level: string; message: string }[] = [];
  return {
    lines,
    info: (message) => lines.push({ level: "info", message }),
    warn: (message) => lines.push({ level: "warn", message }),
    error: (message) => lines.push({ level: "error", message }),
  };
}
const depsWith = (logger: Logger) => ({
  db,
  config: { storageDir: storage } as WorkerConfig,
  logger,
  now: () => NOW,
});

/** Aucun média ; uniquement des écrans SANS client (comme après une synchro Xibo sur une base neuve). */
async function onlyUnassignedScreens() {
  await db.delete(screens);
  await db.insert(screens).values([
    { name: "Écran libre 1", xiboDisplayId: 301 },
    { name: "Écran libre 2", xiboDisplayId: 302 },
    { name: "Écran libre 3", xiboDisplayId: 303 },
  ]);
  expect(await db.$count(media)).toBe(0);
  expect(await db.$count(screens)).toBe(3);
  expect(await db.$count(screens, isNotNull(screens.clientId))).toBe(0);
}

describe("T35b QA — texte exact de l'avertissement « base vide »", () => {
  it("base avec seulement des écrans NON attribués + vieux fichiers : l'avertissement exact, une seule fois, rien supprimé", async () => {
    await onlyUnassignedScreens();
    const files = await oldOrphans();
    const logger = recorder();
    expect(await cleanOrphanFiles(depsWith(logger))).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    expect(logger.lines).toEqual([{ level: "warn", message: EMPTY_WARNING }]);
    for (const f of files) expect(await exists(f)).toBe(true);
  });

  it("deux passages de suite sur la même base : un avertissement par passage, toujours le même texte, rien supprimé", async () => {
    await onlyUnassignedScreens();
    const files = await oldOrphans();
    const logger = recorder();
    await cleanOrphanFiles(depsWith(logger));
    await cleanOrphanFiles(depsWith(logger));
    expect(logger.lines).toEqual([
      { level: "warn", message: EMPTY_WARNING },
      { level: "warn", message: EMPTY_WARNING },
    ]);
    for (const f of files) expect(await exists(f)).toBe(true);
  });

  it("le message tient sur une ligne, sans jargon Xibo ni code HTTP, et dit la règle et le cas « installation neuve »", async () => {
    await onlyUnassignedScreens();
    await oldOrphans();
    const logger = recorder();
    await cleanOrphanFiles(depsWith(logger));
    expect(logger.lines).toHaveLength(1);
    const message = logger.lines[0]!.message;
    expect(message).toBe(EMPTY_WARNING);
    expect(message).not.toMatch(/[\r\n\t]/);
    expect(message).toBe(message.trim());
    expect(message).not.toMatch(/ {2}/);
    // Seuls des caractères imprimables « ordinaires » (ASCII + lettres accentuées) :
    // ni caractère invisible, ni espace insécable ailleurs que devant « ; : ? »
    // et « ! » (T102c2 : seule place permise, comme dans le reste du français).
    expect(message).not.toMatch(/\u00a0(?![;:?!])/);
    for (const ch of message.replace(/\u00a0(?=[;:?!])/g, " ")) {
      const code = ch.codePointAt(0)!;
      const printableAscii = code >= 0x20 && code <= 0x7e;
      const latinLetter = /\p{L}/u.test(ch) && code <= 0x17f;
      expect(printableAscii || latinLetter, `caractère inattendu U+${code.toString(16).padStart(4, "0")}`).toBe(true);
    }
    expect(message).not.toMatch(/xibo/i);
    expect(message).not.toMatch(/\b(display|layout|playlist|campaign|widget|schedule|oauth|token)\b/i);
    expect(message).not.toMatch(/\b[1-5]\d\d\b/);
    expect(message).not.toMatch(/\bHTTP\b/i);
    expect(message).toContain("aucun média ni aucun écran attribué");
    expect(message).toContain("(normal sur une installation neuve)");
    expect(message).toContain("vérifier DATABASE_URL et STORAGE_DIR");
    // L'ancien texte (sans « attribué ») ne sort plus.
    expect(message).not.toContain("aucun écran alors que");
  });
});

describe("T35b QA — aucun avertissement dès que la base est peuplée", () => {
  it("un écran libre est attribué à un client : plus d'avertissement, nettoyage normal", async () => {
    await onlyUnassignedScreens();
    const before = recorder();
    const firstFiles = await oldOrphans();
    await cleanOrphanFiles(depsWith(before));
    expect(before.lines).toEqual([{ level: "warn", message: EMPTY_WARNING }]);
    for (const f of firstFiles) expect(await exists(f)).toBe(true);

    await db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.xiboDisplayId, 302));
    const logger = recorder();
    expect(await cleanOrphanFiles(depsWith(logger))).toEqual({ removed: 3, failed: 0 });
    expect(logger.lines).toEqual([{ level: "info", message: "3 fichier(s) orphelin(s) du stockage supprimé(s)." }]);
    expect(logger.lines.some((l) => l.message.includes("ignoré"))).toBe(false);
    for (const f of firstFiles) expect(await exists(f)).toBe(false);
  });

  it("un seul média (écrans tous libres) : pas d'avertissement, le fichier du média gardé, les orphelins supprimés", async () => {
    await onlyUnassignedScreens();
    const [row] = await db
      .insert(media)
      .values({ clientId: b.ids.A, name: "Affiche", type: "image", sizeBytes: 1, mimeType: "image/png" })
      .returning({ id: media.id });
    const kept = await put(at(`media/${row!.id}.png`));
    const files = await oldOrphans();
    const logger = recorder();
    expect(await cleanOrphanFiles(depsWith(logger))).toEqual({ removed: 3, failed: 0 });
    expect(logger.lines.map((l) => l.level)).toEqual(["info"]);
    expect(await exists(kept)).toBe(true);
    for (const f of files) expect(await exists(f)).toBe(false);
  });

  it("un seul média en cours de suppression (aucun écran du tout) : la base compte comme peuplée, pas d'avertissement", async () => {
    await db.delete(screens);
    const [row] = await db
      .insert(media)
      .values({
        clientId: b.ids.B,
        name: "Vidéo",
        type: "video",
        sizeBytes: 1,
        mimeType: "video/mp4",
        deletingAt: new Date(NOW.getTime() - HOUR),
      })
      .returning({ id: media.id });
    const kept = await put(at(`media/${row!.id}.mp4`));
    const files = await oldOrphans();
    const logger = recorder();
    expect(await cleanOrphanFiles(depsWith(logger))).toEqual({ removed: 3, failed: 0 });
    expect(logger.lines.some((l) => l.message === EMPTY_WARNING)).toBe(false);
    expect(await exists(kept)).toBe(true);
    for (const f of files) expect(await exists(f)).toBe(false);
  });

  it("base sans média ni écran attribué mais fichiers trop jeunes : ni avertissement ni suppression", async () => {
    await onlyUnassignedScreens();
    const files = await oldOrphans(storage, YOUNG);
    const logger = recorder();
    expect(await removeOrphanStoredFiles(storage, db, NOW)).toEqual({ removed: 0, failed: 0 });
    expect(await cleanOrphanFiles(depsWith(logger))).toEqual({ removed: 0, failed: 0 });
    expect(logger.lines).toEqual([]);
    for (const f of files) expect(await exists(f)).toBe(true);
  });

  it("base sans média ni écran attribué et stockage vide : ni avertissement ni erreur", async () => {
    await onlyUnassignedScreens();
    const logger = recorder();
    expect(await cleanOrphanFiles(depsWith(logger))).toEqual({ removed: 0, failed: 0 });
    expect(logger.lines).toEqual([]);
  });
});

describe("T35b QA — le nouveau texte sort bien de la vraie boucle du worker", () => {
  /** Lance la vraie boucle (étapes par défaut, nettoyage réel) jusqu'au premier passage du nettoyage. */
  async function runUntilFirstCleanup(): Promise<number> {
    let passes = 0;
    const deps: WorkerDeps = { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 2 } };
    const realCleanup = DEFAULT_WORKER_STEPS.cleanOrphans!;
    const loop = createWorkerLoop(deps, {}, {
      ...DEFAULT_WORKER_STEPS,
      reconcile: undefined,
      cleanOrphans: async (d) => {
        const result = await realCleanup(d);
        passes += 1;
        loop.stop();
        return result;
      },
    });
    const running = loop.run();
    const deadline = Date.now() + 10_000;
    while (passes === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    loop.stop();
    await running;
    return passes;
  }

  it("étape par défaut de la boucle = cleanOrphanFiles", () => {
    expect(DEFAULT_WORKER_STEPS.cleanOrphans).toBe(cleanOrphanFiles);
  });

  it("base neuve (synchro Xibo crée des écrans libres) + vieux fichiers : la boucle écrit le texte exact une fois et ne supprime rien", async () => {
    await db.delete(screens);
    const storageDir = b.deps.config.storageDir;
    const files = await oldOrphans(storageDir, new Date(Date.now() - 30 * DAY));
    expect(await runUntilFirstCleanup()).toBe(1);
    // La synchro a créé des écrans (libres) avant le nettoyage : le garde-fou tient quand même.
    expect(await db.$count(screens)).toBeGreaterThan(0);
    expect(await db.$count(screens, isNotNull(screens.clientId))).toBe(0);
    for (const f of files) expect(await exists(f), path.relative(storageDir, f)).toBe(true);
    const warnings = b.logs.filter((l) => l.message.startsWith("Nettoyage des fichiers orphelins"));
    expect(warnings).toEqual([{ level: "warn", message: EMPTY_WARNING }]);
  });

  it("base avec des écrans attribués (banc normal) + vieux fichiers : la boucle nettoie sans avertissement « base vide »", async () => {
    expect(await db.$count(screens, isNotNull(screens.clientId))).toBeGreaterThan(0);
    const storageDir = b.deps.config.storageDir;
    const files = await oldOrphans(storageDir, new Date(Date.now() - 30 * DAY));
    expect(await runUntilFirstCleanup()).toBe(1);
    for (const f of files) expect(await exists(f), path.relative(storageDir, f)).toBe(false);
    expect(b.logs.some((l) => l.message === EMPTY_WARNING)).toBe(false);
    expect(b.logs).toContainEqual({ level: "info", message: "3 fichier(s) orphelin(s) du stockage supprimé(s)." });
  });
});
