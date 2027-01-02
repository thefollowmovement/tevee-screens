// T35 — QA tour 2 : garde-fou « base vide », dossier revérifié avant chaque
// suppression, arrêt demandé pendant les étapes de la boucle, code commun
// `fs-checks.ts`. Banc du worker (base PGlite + Xibo simulé), vrai dossier
// temporaire.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/server/db";
import { clients, media, restaurants, screens, users } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import type { Logger, WorkerDeps } from "./deps";
import { isNotFound, isRealDirectory } from "./fs-checks";
import { createWorkerLoop, DEFAULT_WORKER_STEPS, type WorkerLoop, type WorkerSteps } from "./loop";
import {
  cleanOrphanFiles,
  databaseReferences,
  ORPHAN_CLEANUP_INTERVAL_MS,
  ORPHAN_FILE_MAX_AGE_MS,
  removeOrphanStoredFiles,
  type OrphanReferences,
} from "./orphan-files-cleanup";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-12-09T10:00:00+01:00");
const OLD = new Date(NOW.getTime() - ORPHAN_FILE_MAX_AGE_MS - HOUR);

const EMPTY_WARNING =
  "Nettoyage des fichiers orphelins ignoré\u00a0: la base ne contient aucun média ni aucun écran attribué alors que le stockage contient des fichiers (normal sur une installation neuve)\u00a0; sinon, vérifier DATABASE_URL et STORAGE_DIR.";

afterAll(closeSharedDatabase);

let b: Bench;
let db: Database;
let tmp: string;
let storage: string;
let outside: string;
beforeEach(async () => {
  b = await createBench();
  db = b.deps.db;
  tmp = await mkdtemp(path.join(os.tmpdir(), "tevee-t35qa2-"));
  storage = path.join(tmp, "storage");
  outside = path.join(tmp, "dehors");
  await mkdir(storage, { recursive: true });
  await mkdir(outside, { recursive: true });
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
async function put(full: string, mtime: Date, content = "x"): Promise<string> {
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
  await utimes(full, mtime, mtime);
  return full;
}
const clean = (options: Parameters<typeof removeOrphanStoredFiles>[3] = {}, root = storage) =>
  removeOrphanStoredFiles(root, db, NOW, options);

function recorder(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
  };
}

async function insertMedia(clientId: string, mimeType = "image/png", thumbnailPath: string | null = null) {
  const [row] = await db
    .insert(media)
    .values({ clientId, name: "Média", type: mimeType.startsWith("video/") ? "video" : "image", sizeBytes: 1, mimeType, thumbnailPath })
    .returning({ id: media.id });
  return row!.id;
}

async function oldOrphans(mtime = OLD) {
  return [
    await put(at(`media/${randomUUID()}.mp4`), mtime),
    await put(at(`thumbnails/${randomUUID()}.jpg`), mtime),
    await put(at(`screenshots/${randomUUID()}.png`), mtime),
  ];
}

// ---------------------------------------------------------------------------
// Garde-fou « base vide »
// ---------------------------------------------------------------------------

describe("T35 QA2 — garde-fou base vide", () => {
  it("aucun client du tout (base fraîchement migrée) + vieux orphelins : rien supprimé, avertissement", async () => {
    await db.delete(screens);
    await db.delete(users);
    await db.delete(restaurants);
    await db.delete(clients);
    expect(await db.$count(clients)).toBe(0);
    const files = await oldOrphans(new Date(NOW.getTime() - 400 * DAY));
    const logger = recorder();
    const result = await cleanOrphanFiles({ db, config: { ...b.deps.config, storageDir: storage }, logger, now: () => NOW });
    expect(result).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    expect(logger.lines).toEqual([`warn ${EMPTY_WARNING}`]);
    for (const f of files) expect(await exists(f), f).toBe(true);
  });

  it("des clients (et utilisateurs) mais aucun média ni écran : rien supprimé dans aucun des trois dossiers", async () => {
    await db.delete(screens);
    expect(await db.$count(clients)).toBeGreaterThan(0);
    const files = await oldOrphans();
    expect(await clean()).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    for (const f of files) expect(await exists(f), f).toBe(true);
  });

  it("base vide, candidats dans UN seul dossier (vignettes seulement, ou captures seulement) : rien supprimé", async () => {
    await db.delete(screens);
    const thumb = await put(at(`thumbnails/${randomUUID()}.jpg`), OLD);
    expect(await clean()).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    expect(await exists(thumb)).toBe(true);
    await rm(at("thumbnails"), { recursive: true });
    const shot = await put(at(`screenshots/${randomUUID()}.png`), OLD);
    expect(await clean()).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    expect(await exists(shot)).toBe(true);
  });

  it("base vide sans candidat (seulement fichiers récents, noms hors format, `media/incoming`) : contrôle jamais lu, aucun avertissement", async () => {
    await db.delete(screens);
    await put(at(`media/${randomUUID()}.mp4`), new Date(NOW.getTime() - HOUR));
    await put(at("media/pas-un-uuid.mp4"), OLD);
    await put(at(`media/incoming/${randomUUID()}.part`), OLD);
    let checks = 0;
    const counting: OrphanReferences = {
      ...databaseReferences,
      isDatabasePopulated: async (database) => {
        checks += 1;
        return databaseReferences.isDatabasePopulated!(database);
      },
    };
    const logger = recorder();
    const result = await cleanOrphanFiles(
      { db, config: { ...b.deps.config, storageDir: storage }, logger, now: () => NOW },
      { references: counting },
    );
    expect(result).toEqual({ removed: 0, failed: 0 });
    expect(checks).toBe(0);
    expect(logger.lines).toEqual([]);
  });

  it("un seul média (aucun écran) ou un seul écran attribué (aucun média) : nettoyage normal, le fichier du média gardé", async () => {
    await db.delete(screens);
    const id = await insertMedia(b.ids.A, "video/mp4");
    const kept = await put(at(`media/${id}.mp4`), OLD);
    let files = await oldOrphans();
    expect(await clean()).toEqual({ removed: 3, failed: 0 });
    expect(await exists(kept)).toBe(true);
    for (const f of files) expect(await exists(f)).toBe(false);

    await db.delete(media);
    await db.insert(screens).values({ clientId: b.ids.B, name: "Seul", xiboDisplayId: 99 });
    files = await oldOrphans();
    expect(await clean()).toEqual({ removed: 4, failed: 0 }); // + l'ancien fichier du média supprimé de la base
    for (const f of [...files, kept]) expect(await exists(f)).toBe(false);
  });

  it("avertissement à chaque passage, une seule fois par passage, quel que soit le nombre de candidats", async () => {
    await db.delete(screens);
    await oldOrphans();
    await oldOrphans();
    const logger = recorder();
    const deps = { db, config: { ...b.deps.config, storageDir: storage }, logger, now: () => NOW };
    for (let i = 1; i <= 3; i++) {
      await cleanOrphanFiles(deps);
      expect(logger.lines.filter((l) => l === `warn ${EMPTY_WARNING}`)).toHaveLength(i);
    }
    expect(logger.lines).toHaveLength(3);
  });

  it("le seul média de la base supprimé pendant le passage (aucun écran) : rien supprimé, même pas son fichier", async () => {
    await db.delete(screens);
    const id = await insertMedia(b.ids.A);
    const own = await put(at(`media/${id}.png`), OLD);
    const files = await oldOrphans();
    const deleting: OrphanReferences = {
      existingMediaIds: databaseReferences.existingMediaIds,
      async referencedPaths(database, paths) {
        await db.delete(media).where(eq(media.id, id));
        return databaseReferences.referencedPaths(database, paths);
      },
    };
    expect(await clean({ references: deleting })).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    for (const f of [own, ...files]) expect(await exists(f), f).toBe(true);
  });

  it("un média supprimé pendant le passage (autres lignes présentes) : son fichier gardé ce passage-ci, supprimé au suivant", async () => {
    const id = await insertMedia(b.ids.A);
    const own = await put(at(`media/${id}.png`), OLD);
    const deleting: OrphanReferences = {
      existingMediaIds: databaseReferences.existingMediaIds,
      async referencedPaths(database, paths) {
        await db.delete(media).where(eq(media.id, id));
        return databaseReferences.referencedPaths(database, paths);
      },
    };
    await oldOrphans();
    expect(await clean({ references: deleting })).toEqual({ removed: 3, failed: 0 });
    expect(await exists(own)).toBe(true);
    expect(await clean()).toEqual({ removed: 1, failed: 0 });
    expect(await exists(own)).toBe(false);
  });

  it("contrôle qui rend une valeur fausse non booléenne (0) : traité comme « base vide », rien supprimé", async () => {
    const files = await oldOrphans();
    const zero: OrphanReferences = { ...databaseReferences, isDatabasePopulated: async () => 0 as unknown as boolean };
    expect(await clean({ references: zero })).toEqual({ removed: 0, failed: 0, skippedEmptyDatabase: true });
    for (const f of files) expect(await exists(f)).toBe(true);
  });

  // Non-régression du défaut trouvé au tour 2 de la QA T35 : au premier tour
  // de la boucle, la synchro (`syncScreens`) passait avant le nettoyage et
  // créait une ligne `screens` sans client pour chaque écran autorisé de Xibo.
  // Sur une base vide, l'ancien contrôle « au moins un écran » était donc déjà
  // vrai et tous les vieux fichiers du stockage étaient supprimés. Corrigé au
  // tour 3 : seuls les médias et les écrans attribués à un client comptent.
  it("base vide au démarrage + Xibo avec des écrans autorisés + vieux fichiers : la boucle réelle ne supprime rien et avertit", async () => {
    await db.delete(screens);
    expect(await db.$count(media)).toBe(0);
    const storageDir = b.deps.config.storageDir;
    const files = [
      await put(path.join(storageDir, `media/${randomUUID()}.mp4`), new Date(Date.now() - 30 * DAY)),
      await put(path.join(storageDir, `thumbnails/${randomUUID()}.jpg`), new Date(Date.now() - 30 * DAY)),
      await put(path.join(storageDir, `screenshots/${randomUUID()}.png`), new Date(Date.now() - 30 * DAY)),
    ];
    let passes = 0;
    const deps: WorkerDeps = { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 2 } };
    const loop = createWorkerLoop(deps, {}, {
      ...DEFAULT_WORKER_STEPS,
      reconcile: undefined,
      cleanOrphans: async (d) => {
        const result = await cleanOrphanFiles(d);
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
    expect(passes).toBe(1);
    // La synchro a bien créé les écrans de Xibo (non attribués) avant le nettoyage.
    expect(await db.$count(screens)).toBeGreaterThan(0);
    for (const f of files) expect(await exists(f), path.relative(storageDir, f)).toBe(true);
    expect(b.logs.some((l) => l.level === "warn" && l.message === EMPTY_WARNING)).toBe(true);
  });

  it("témoin : base vide + synchro en échec (Xibo injoignable) : la boucle réelle ne supprime rien et avertit", async () => {
    await db.delete(screens);
    const storageDir = b.deps.config.storageDir;
    const files = [
      await put(path.join(storageDir, `media/${randomUUID()}.mp4`), new Date(Date.now() - 30 * DAY)),
      await put(path.join(storageDir, `thumbnails/${randomUUID()}.jpg`), new Date(Date.now() - 30 * DAY)),
    ];
    let passes = 0;
    const deps: WorkerDeps = { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 2 } };
    const loop = createWorkerLoop(deps, {}, {
      ...DEFAULT_WORKER_STEPS,
      reconcile: undefined,
      sync: async () => {
        throw new Error("Xibo injoignable");
      },
      cleanOrphans: async (d) => {
        const result = await cleanOrphanFiles(d);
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
    expect(passes).toBe(1);
    for (const f of files) expect(await exists(f)).toBe(true);
    expect(b.logs.filter((l) => l.level === "warn" && l.message === EMPTY_WARNING)).toHaveLength(1);
  });

  it("boucle à horloge injectée sur base vide : un avertissement par passage horaire, jamais plus", async () => {
    await db.delete(screens);
    await oldOrphans();
    let clock = NOW.getTime();
    const logger = recorder();
    let syncs = 0;
    const deps = {
      ...b.deps,
      config: { ...b.deps.config, storageDir: storage, syncIntervalMs: 1, jobPollMs: 1 },
      logger,
      now: () => new Date(clock),
    } as WorkerDeps;
    const loop = createWorkerLoop(deps, {}, {
      sync: async () => {
        syncs += 1;
        // 20 min par tour : un passage tous les 3 tours.
        clock += 20 * 60_000;
        if (syncs >= 10) loop.stop();
        return undefined as never;
      },
      runJob: async () => false,
      cleanOrphans: cleanOrphanFiles,
    });
    await loop.run();
    const warnings = logger.lines.filter((l) => l === `warn ${EMPTY_WARNING}`);
    // Tours 1, 4, 7 (le tour 10 s'arrête pendant la synchro).
    expect(warnings).toHaveLength(3);
    expect(ORPHAN_CLEANUP_INTERVAL_MS).toBe(HOUR);
  });
});

// ---------------------------------------------------------------------------
// Dossier revérifié juste avant chaque suppression
// ---------------------------------------------------------------------------

/** Références qui exécutent `swap` au milieu de la lecture de la base (après la liste). */
function during(swap: () => Promise<void>): OrphanReferences {
  let done = false;
  const once = async () => {
    if (!done) {
      done = true;
      await swap();
    }
  };
  return {
    async existingMediaIds(database, ids) {
      await once();
      return databaseReferences.existingMediaIds(database, ids);
    },
    async referencedPaths(database, paths) {
      await once();
      return databaseReferences.referencedPaths(database, paths);
    },
  };
}

describe("T35 QA2 — dossier revérifié avant chaque suppression", () => {
  it("`thumbnails` remplacé par un lien vers l'extérieur (même nom dehors) : fichier extérieur intact, compté en échec", async () => {
    const name = `${randomUUID()}.jpg`;
    await put(at(`thumbnails/${name}`), OLD);
    const victim = await put(path.join(outside, name), OLD, "dehors");
    const result = await clean({
      references: during(async () => {
        await rename(at("thumbnails"), at("thumbnails-vrai"));
        await symlink(outside, at("thumbnails"));
      }),
    });
    expect(result).toEqual({ removed: 0, failed: 1 });
    expect(await readFile(victim, "utf8")).toBe("dehors");
    expect(await exists(at(`thumbnails-vrai/${name}`))).toBe(true);
  });

  it("`screenshots` remplacé par un lien vers `media` (dans le stockage) : rien supprimé via le lien", async () => {
    const name = `${randomUUID()}.png`;
    await put(at(`screenshots/${name}`), OLD);
    // `media/<uuid>.png` : nom valide pour les deux dossiers ; un média le référence.
    const id = name.split(".")[0]!;
    await db.insert(media).values({ id, clientId: b.ids.A, name: "M", type: "image", sizeBytes: 1, mimeType: "image/png" });
    const mediaFile = await put(at(`media/${name}`), OLD, "média");
    const result = await clean({
      references: during(async () => {
        await rename(at("screenshots"), at("screenshots-vrai"));
        await symlink(at("media"), at("screenshots"));
      }),
    });
    expect(result.removed).toBe(0);
    expect(result.failed).toBe(1);
    expect(await readFile(mediaFile, "utf8")).toBe("média");
  });

  it("`media` remplacé par un lien vers son propre nouveau nom (mêmes fichiers) : rien supprimé (prudence, compté en échec)", async () => {
    const name = `${randomUUID()}.png`;
    await put(at(`media/${name}`), OLD);
    const result = await clean({
      references: during(async () => {
        await rename(at("media"), at("media-vrai"));
        await symlink(at("media-vrai"), at("media"));
      }),
    });
    expect(result).toEqual({ removed: 0, failed: 1 });
    expect(await exists(at(`media-vrai/${name}`))).toBe(true);
  });

  it("dossier renommé (sans remplaçant) pendant le passage : ni suppression, ni erreur, ni échec ; fichiers intacts sous le nouveau nom", async () => {
    const files = [`${randomUUID()}.mp4`, `${randomUUID()}.png`];
    for (const f of files) await put(at(`media/${f}`), OLD);
    const result = await clean({ references: during(() => rename(at("media"), at("media-ailleurs"))) });
    expect(result).toEqual({ removed: 0, failed: 0 });
    for (const f of files) expect(await exists(at(`media-ailleurs/${f}`))).toBe(true);
  });

  it("dossier supprimé puis recréé vide (même chemin réel, autre dossier) : ni erreur ni échec", async () => {
    await put(at(`media/${randomUUID()}.mp4`), OLD);
    const result = await clean({
      references: during(async () => {
        await rm(at("media"), { recursive: true });
        await mkdir(at("media"));
      }),
    });
    expect(result).toEqual({ removed: 0, failed: 0 });
  });

  // Comportement documenté (pas un défaut) : un dossier remplacé par un AUTRE
  // vrai dossier au même chemin (même realpath, autre inode) est accepté. Un
  // fichier du même nom (UUID) qui s'y trouve, vieux et non référencé, est
  // supprimé : au moment de la suppression il remplit toutes les conditions.
  it("dossier remplacé par un autre vrai dossier au même chemin contenant le même nom (vieux, non référencé) : supprimé ; récent : gardé", async () => {
    const oldName = `${randomUUID()}.mp4`;
    const youngName = `${randomUUID()}.mp4`;
    await put(at(`media/${oldName}`), OLD);
    await put(at(`media/${youngName}`), OLD);
    const result = await clean({
      references: during(async () => {
        await rename(at("media"), at("media-avant"));
        await mkdir(at("media"));
        await put(at(`media/${oldName}`), OLD, "autre");
        await put(at(`media/${youngName}`), new Date(NOW.getTime() - HOUR), "récent");
      }),
    });
    expect(result).toEqual({ removed: 1, failed: 0 });
    expect(await exists(at(`media/${oldName}`))).toBe(false);
    expect(await readFile(at(`media/${youngName}`), "utf8")).toBe("récent");
    expect(await exists(at(`media-avant/${oldName}`))).toBe(true);
  });

  it("STORAGE_DIR (lien de l'exploitant) redirigé vers un autre stockage pendant le passage : rien supprimé dans l'autre stockage", async () => {
    const realA = path.join(tmp, "stockage-a");
    const realB = path.join(tmp, "stockage-b");
    const name = `${randomUUID()}.mp4`;
    await put(path.join(realA, `media/${name}`), OLD);
    const other = await put(path.join(realB, `media/${name}`), OLD, "autre installation");
    const link = path.join(tmp, "stockage-lien");
    await symlink(realA, link);
    const result = await clean(
      {
        references: during(async () => {
          await unlink(link);
          await symlink(realB, link);
        }),
      },
      link,
    );
    expect(result).toEqual({ removed: 0, failed: 1 });
    expect(await readFile(other, "utf8")).toBe("autre installation");
    expect(await exists(path.join(realA, `media/${name}`))).toBe(true);
  });

  it("dossier remplacé par un lien seulement pour le 2e fichier (supprimé entre deux `unlink`) : le 1er supprimé, le 2e protégé", async () => {
    const first = `${randomUUID()}.mp4`;
    const second = `${randomUUID()}.mp4`;
    await put(at(`media/${first}`), OLD);
    await put(at(`media/${second}`), OLD);
    const victim = await put(path.join(outside, second), OLD, "dehors");
    const victimFirst = await put(path.join(outside, first), OLD, "dehors");
    let calls = 0;
    const result = await clean({
      fs: {
        async unlink(file) {
          calls += 1;
          await unlink(file);
          if (calls === 1) {
            await rename(at("media"), at("media-vrai"));
            await symlink(outside, at("media"));
          }
        },
      },
    });
    expect(calls).toBe(1);
    expect(result).toEqual({ removed: 1, failed: 1 });
    expect(await readFile(victim, "utf8")).toBe("dehors");
    expect(await readFile(victimFirst, "utf8")).toBe("dehors");
  });
});

// ---------------------------------------------------------------------------
// Arrêt demandé pendant chaque étape
// ---------------------------------------------------------------------------

type StepName = "sync" | "maintain" | "expressCleanups" | "campaignMigrations" | "cleanIncoming" | "cleanOrphans";

/** Bien plus que les deux tours utiles (1 ms entre deux tours). */
const MAX_TEST_CLOCK_MS = 50;
/**
 * Lectures de l'heure permises (quelques-unes par tour). Une boucle qui tourne
 * sans pause fige l'horloge de test et toute la suite : elle est coupée par la
 * seule chose qu'elle fait à chaque tour, lire l'heure.
 */
const MAX_CLOCK_READS = 5000;

/**
 * `loop.run()` sur une horloge de test, avancée d'une milliseconde à la fois
 * (T43). En temps réel, la pause de 1 ms peut finir avant que `Date.now()` ait
 * changé de milliseconde : la boucle refait alors un `runJob` avant la synchro
 * suivante, ce qui est permis mais rend l'ordre exact imprévisible.
 * Seulement pour des étapes sans base ni fichiers. Une boucle qui ne s'arrête
 * pas d'elle-même fait échouer le test.
 */
async function runOnTestClock(loop: WorkerLoop) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const testNow = Date.now.bind(Date);
  let reads = 0;
  // Lève à chaque lecture au-delà de la limite : si la boucle attrape une
  // première erreur (autour des tâches), la lecture suivante fait sortir `run()`.
  const clock = vi.spyOn(Date, "now").mockImplementation(() => {
    reads += 1;
    if (reads > MAX_CLOCK_READS) throw new Error("La boucle tourne sans pause (horloge de test).");
    return testNow();
  });
  try {
    let ended = false;
    const running = loop.run();
    const end = () => {
      ended = true;
    };
    running.then(end, end);
    for (let ms = 0; !ended && ms < MAX_TEST_CLOCK_MS; ms++) await vi.advanceTimersByTimeAsync(1);
    if (!ended) {
      loop.stop();
      throw new Error(`La boucle ne s'est pas arrêtée en ${MAX_TEST_CLOCK_MS} ms (horloge de test).`);
    }
    await running;
  } finally {
    clock.mockRestore();
    vi.useRealTimers();
  }
}

async function runStoppingDuring(stopIn: StepName | null, extra: Partial<WorkerSteps> = {}) {
  const order: string[] = [];
  const deps = {
    config: { syncIntervalMs: 1, jobPollMs: 1, offlineAfterMinutes: 10, reconcileIntervalMs: HOUR, storageDir: storage },
    logger: recorder(),
    now: () => NOW,
  } as unknown as WorkerDeps;
  let turns = 0;
  const step = (name: StepName) => async () => {
    order.push(name);
    if (name === stopIn) loop.stop();
    return { removed: 0, failed: 0 } as never;
  };
  const loop = createWorkerLoop(deps, {}, {
    sync: async () => {
      turns += 1;
      order.push("sync");
      if (stopIn === "sync") loop.stop();
      // Sans arrêt demandé : on s'arrête au 2e tour, pendant la synchro.
      if (stopIn === null && turns >= 2) loop.stop();
      return undefined as never;
    },
    runJob: async () => {
      order.push("runJob");
      return false;
    },
    maintain: step("maintain"),
    expressCleanups: step("expressCleanups"),
    campaignMigrations: step("campaignMigrations"),
    cleanIncoming: step("cleanIncoming"),
    cleanOrphans: step("cleanOrphans"),
    ...extra,
  });
  await runOnTestClock(loop);
  return order;
}

describe("T35 QA2 — arrêt demandé pendant chaque étape", () => {
  it("sans arrêt : toutes les étapes au 1er tour, dans l'ordre, nettoyage des envois puis des orphelins", async () => {
    const order = await runStoppingDuring(null);
    expect(order.slice(0, 8)).toEqual([
      "sync",
      "maintain",
      "expressCleanups",
      "campaignMigrations",
      "cleanIncoming",
      "cleanOrphans",
      "runJob",
      "sync",
    ]);
  });

  it("stop() pendant la synchro : aucune étape, ni nettoyage des envois ni des orphelins", async () => {
    expect(await runStoppingDuring("sync")).toEqual(["sync"]);
  });

  for (const stopIn of ["maintain", "expressCleanups", "campaignMigrations"] as const) {
    it(`stop() pendant \`${stopIn}\` : le nettoyage des orphelins ne démarre pas, aucune tâche lancée`, async () => {
      const order = await runStoppingDuring(stopIn);
      expect(order).not.toContain("cleanOrphans");
      expect(order).not.toContain("runJob");
      expect(order.filter((s) => s === "sync")).toHaveLength(1);
    });
  }

  it("stop() pendant `cleanIncoming` : `cleanOrphans` ne démarre pas, aucune tâche", async () => {
    expect(await runStoppingDuring("cleanIncoming")).toEqual([
      "sync",
      "maintain",
      "expressCleanups",
      "campaignMigrations",
      "cleanIncoming",
    ]);
  });

  it("stop() pendant `cleanIncoming` qui LÈVE : erreur journalisée, `cleanOrphans` ne démarre pas", async () => {
    const order: string[] = [];
    const logger = recorder();
    const deps = {
      config: { syncIntervalMs: 1, jobPollMs: 1, offlineAfterMinutes: 10, reconcileIntervalMs: HOUR, storageDir: storage },
      logger,
      now: () => NOW,
    } as unknown as WorkerDeps;
    const loop = createWorkerLoop(deps, {}, {
      sync: async () => undefined as never,
      runJob: async () => false,
      cleanIncoming: async () => {
        loop.stop();
        throw new Error("disque plein");
      },
      cleanOrphans: async () => {
        order.push("cleanOrphans");
        return { removed: 0, failed: 0 };
      },
    });
    await runOnTestClock(loop);
    expect(order).toEqual([]);
    expect(logger.lines.some((l) => l.startsWith("error Nettoyage des fichiers d'envoi interrompu"))).toBe(true);
  });

  it("stop() pendant `cleanOrphans` : le passage se termine, puis aucune tâche ni nouveau tour", async () => {
    expect(await runStoppingDuring("cleanOrphans")).toEqual([
      "sync",
      "maintain",
      "expressCleanups",
      "campaignMigrations",
      "cleanIncoming",
      "cleanOrphans",
    ]);
  });

  it("nettoyage des envois (T14g) toujours lancé : sans étape orphelins (PGlite), et quand l'étape orphelins lève", async () => {
    let order = await runStoppingDuring(null, { cleanOrphans: undefined });
    expect(order.slice(0, 6)).toEqual(["sync", "maintain", "expressCleanups", "campaignMigrations", "cleanIncoming", "runJob"]);
    order = await runStoppingDuring(null, {
      cleanOrphans: async () => {
        throw new Error("boum");
      },
    });
    expect(order).toContain("cleanIncoming");
    expect(order).toContain("runJob");
  });

  it("`cleanIncoming` qui lève sans arrêt : `cleanOrphans` passe quand même", async () => {
    const order: string[] = [];
    const deps = {
      config: { syncIntervalMs: 1, jobPollMs: 1, offlineAfterMinutes: 10, reconcileIntervalMs: HOUR, storageDir: storage },
      logger: recorder(),
      now: () => NOW,
    } as unknown as WorkerDeps;
    const loop = createWorkerLoop(deps, {}, {
      sync: async () => undefined as never,
      runJob: async () => false,
      cleanIncoming: async () => {
        throw new Error("disque plein");
      },
      cleanOrphans: async () => {
        order.push("cleanOrphans");
        loop.stop();
        return { removed: 0, failed: 0 };
      },
    });
    await runOnTestClock(loop);
    expect(order).toEqual(["cleanOrphans"]);
  });
});

// ---------------------------------------------------------------------------
// Code commun `fs-checks.ts`
// ---------------------------------------------------------------------------

describe("T35 QA2 — fs-checks", () => {
  it("isNotFound : seulement ENOENT", () => {
    expect(isNotFound(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe(true);
    expect(isNotFound({ code: "ENOENT" })).toBe(true);
    for (const value of [null, undefined, "ENOENT", 2, {}, { code: "EACCES" }, { code: "ENOTDIR" }, new Error("ENOENT")]) {
      expect(isNotFound(value), String(value)).toBe(false);
    }
  });

  it("isRealDirectory : vrai dossier → true ; lien vers dossier, fichier, absent → false ; chemin sous un fichier → erreur levée", async () => {
    const dir = path.join(tmp, "d");
    await mkdir(dir);
    const file = await put(path.join(tmp, "f"), OLD);
    const link = path.join(tmp, "lien");
    await symlink(dir, link);
    expect(await isRealDirectory(dir)).toBe(true);
    expect(await isRealDirectory(link)).toBe(false);
    expect(await isRealDirectory(file)).toBe(false);
    expect(await isRealDirectory(path.join(tmp, "absent"))).toBe(false);
    await expect(isRealDirectory(path.join(file, "sous"))).rejects.toMatchObject({ code: "ENOTDIR" });
  });

  it("les deux nettoyages importent le module commun (plus de copie locale)", async () => {
    for (const file of ["incoming-cleanup.ts", "orphan-files-cleanup.ts"]) {
      const source = await readFile(path.join(process.cwd(), "src/worker", file), "utf8");
      expect(source, file).toMatch(/from "\.\/fs-checks"/);
      expect(source, file).not.toMatch(/const isNotFound\s*=/);
      expect(source, file).not.toMatch(/function isRealDirectory/);
    }
  });
});
