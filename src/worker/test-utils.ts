// Banc de test du worker : base PGlite migrée + Xibo simulé + deux clients.
// Les écrans en base correspondent aux écrans de départ du mock :
// 1 (en ligne, client A), 2 (hors ligne, client B), 3 (téléchargement, client A).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import type { AccessContext } from "@/server/auth";
import { clients, restaurants, screens, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createXiboClient, type XiboClient } from "@/server/xibo";
import { reglerHorlogeBase } from "@/test-utils/horloge-base";
import { DEFAULT_WORKER_CONFIG, type WorkerConfig } from "./config";
import type { Logger, WorkerDeps } from "./deps";

export interface Bench {
  handle: DatabaseHandle;
  mock: MockXibo;
  xibo: XiboClient;
  deps: WorkerDeps;
  logs: { level: string; message: string }[];
  /**
   * Décalage (ms) appliqué à l'horloge du banc : celle du worker (`deps.now`)
   * ET tout ce qui vient de `now()` en base (`created_at`, et `updated_at` à
   * l'insertion), T38. Restent à la vraie date : les dates posées par
   * l'application avec `new Date()` (`updated_at` après une modification,
   * `settingsUpdatedAt`, `deletingAt`, `resolvedAt` d'une alerte traitée à la
   * main, `finishedAt` posé par le dépôt des écrans). Un test à date fixe qui
   * en dépend les écrit explicitement ou fige `Date`.
   */
  shift(ms: number): void;
  ids: { A: string; B: string; restaurantA: string; restaurantB: string; admin: string; userA: string; userB: string; screen1: string; screen2: string; screen3: string };
  ctx: { admin: AccessContext; a: AccessContext; b: AccessContext };
  close(): Promise<void>;
}

// Une base migrée par fichier de test (la migration coûte ~1 s), vidée entre deux tests.
let shared: Promise<DatabaseHandle> | undefined;
/** Décalage du banc en cours (ms), partagé par le worker et la base. */
let offset = 0;

async function cleanDatabase(): Promise<DatabaseHandle> {
  shared ??= (async () => {
    const handle = createDatabase("pglite:memory");
    await handle.migrate();
    reglerHorlogeBase(handle.db, () => Date.now() + offset);
    return handle;
  })();
  const handle = await shared;
  await handle.db.execute(
    sql`TRUNCATE service_heartbeat, service_state, audit_log, alerts, jobs, screen_items, campaign_media, campaign_screens, campaign_xibo_events, campaigns, express_broadcast_screens, express_broadcasts, media, screens, restaurants, users, clients CASCADE`,
  );
  return handle;
}

/** Délai par défaut (ms) d'un appel du client Xibo du banc (T136 : inchangé). */
export const BENCH_XIBO_TIMEOUT_MS = 1000;

/** À appeler dans `afterAll` du fichier de test. */
export async function closeSharedDatabase(): Promise<void> {
  if (shared) await (await shared).close();
  shared = undefined;
}

/**
 * `collectDelayMs` : durée (temps réel) du téléchargement et de la capture d'un
 * écran du Xibo simulé. T83a : un banc qui rend la main très vite
 * (`publishInlineWaitMs` de quelques dizaines de ms) doit donner 0 : l'écran a
 * alors toujours fini avant la première lecture du worker (`publishPollMs`).
 * Sinon, la fin du téléchargement et celle de l'attente tombent au même moment,
 * et la publication finit d'un trait ou reste « en cours » au hasard. Pour un
 * écran encore en train de télécharger : `mediaInventoryStatus` avec `hold`.
 *
 * `xiboTimeoutMs` (T136) : délai maximal d'un appel du client Xibo du banc
 * (sans nouvel essai). Par défaut `BENCH_XIBO_TIMEOUT_MS` (1 s) : des tests
 * s'appuient sur ce délai pour simuler un Xibo trop lent (`alerts-t12.qa`,
 * `arret-croise.t79a.qa`…). Un test qui ne parle pas de lenteur et rougit
 * quand la machine est chargée peut le rallonger (ex. `arret-incomplet.t88.qa`).
 */
export async function createBench(
  config: Partial<WorkerConfig> = {},
  { collectDelayMs = 30, xiboTimeoutMs = BENCH_XIBO_TIMEOUT_MS }: { collectDelayMs?: number; xiboTimeoutMs?: number } = {},
): Promise<Bench> {
  offset = 0;
  const mock = await startMockXibo({ port: 0, collectDelayMs });
  const handle = await cleanDatabase();
  const storageDir = await mkdtemp(path.join(tmpdir(), "tevee-worker-"));
  const xibo = createXiboClient({
    url: mock.url,
    clientId: "exemple",
    clientSecret: MOCK_XIBO_CLIENT_SECRET,
    retries: 0,
    retryBaseDelayMs: 0,
    timeoutMs: xiboTimeoutMs,
  });
  const logs: Bench["logs"] = [];
  const logger: Logger = {
    info: (message) => logs.push({ level: "info", message }),
    warn: (message) => logs.push({ level: "warn", message }),
    error: (message) => logs.push({ level: "error", message }),
  };

  const { db } = handle;
  const [A] = await db.insert(clients).values({ name: "Le Comptoir" }).returning();
  const [B] = await db.insert(clients).values({ name: "Boulangerie Martin" }).returning();
  // Chaque client a toujours au moins un restaurant (créé avec lui par la garde).
  const [restaurantA] = await db.insert(restaurants).values({ clientId: A!.id, name: "Le Comptoir" }).returning();
  const [restaurantB] = await db.insert(restaurants).values({ clientId: B!.id, name: "Boulangerie Martin" }).returning();
  const [admin] = await db.insert(users).values({ email: "admin@example.com", name: "Admin", role: "admin" }).returning();
  const [userA] = await db
    .insert(users)
    .values({ email: "a@example.com", name: "Gérant A", role: "client", clientId: A!.id })
    .returning();
  const [userB] = await db
    .insert(users)
    .values({ email: "b@example.com", name: "Gérant B", role: "client", clientId: B!.id })
    .returning();
  const [s1] = await db.insert(screens).values({ clientId: A!.id, name: "Vitrine", xiboDisplayId: 1 }).returning();
  const [s2] = await db.insert(screens).values({ clientId: B!.id, name: "Comptoir", xiboDisplayId: 2 }).returning();
  const [s3] = await db.insert(screens).values({ clientId: A!.id, name: "Caisse", xiboDisplayId: 3 }).returning();

  const deps: WorkerDeps = {
    db,
    xibo,
    config: {
      ...DEFAULT_WORKER_CONFIG,
      storageDir,
      jobRetryBaseMs: 0,
      // Les tests enchaînent les synchros : chaque lecture « sans l'écran » compte.
      syncIntervalMs: 1,
      screenshotWaitMs: 1000,
      screenshotPollMs: 20,
      scheduleRecheckMs: 0,
      // Éteints : les tests ne dépendent pas de la place libre de la machine (T66).
      storageLimits: { lowFreeBytes: 0, reserveBytes: 0 },
      ...config,
    },
    logger,
    now: () => new Date(Date.now() + offset),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };

  return {
    handle,
    mock,
    xibo,
    deps,
    logs,
    shift(ms) {
      offset = ms;
    },
    ids: {
      A: A!.id,
      B: B!.id,
      restaurantA: restaurantA!.id,
      restaurantB: restaurantB!.id,
      admin: admin!.id,
      userA: userA!.id,
      userB: userB!.id,
      screen1: s1!.id,
      screen2: s2!.id,
      screen3: s3!.id,
    },
    ctx: {
      admin: { userId: admin!.id, role: "admin", clientId: null },
      a: { userId: userA!.id, role: "client", clientId: A!.id },
      b: { userId: userB!.id, role: "client", clientId: B!.id },
    },
    async close() {
      await mock.stop();
      await rm(storageDir, { recursive: true, force: true });
    },
  };
}
