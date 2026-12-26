// QA T65 (tour 3) : le dernier signe de vie gardé en mémoire et le seuil
// d'interruption (un intervalle et demi), dans la VRAIE boucle du worker, avec
// une horloge accélérée. Synchros irrégulières, table du signe de vie en panne
// par intermittence puis rétablie : pas de reprise imaginaire, l'alerte d'un
// écran éteint s'ouvre à l'heure, aucune pour un écran allumé.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alerts, serviceHeartbeat } from "@/server/db/schema";
import { createWorkerLoop, DEFAULT_WORKER_STEPS } from "./loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SEC = 1_000;
const MIN = 60 * SEC;
/** Temps simulé qui passe à chaque passage dans la file des tâches. */
const STEP = 10 * SEC;

let b: Bench;
let start: number;
/** Table du signe de vie : lecture / écriture en panne ? */
let readFails: () => boolean;
let writeFails: () => boolean;
/** Xibo répond-il, et en combien de temps ? */
let xiboUp: () => boolean;
let latency: () => number;
/** Minute (simulée) où l'écran 1 s'éteint ; l'écran 3 reste toujours allumé. */
let offAt: number;

const minute = () => (Date.now() - start) / MIN;
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(async () => {
  b = await createBench();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  start = Date.now();
  readFails = writeFails = () => false;
  xiboUp = () => true;
  latency = () => 0;
  offAt = Number.POSITIVE_INFINITY;

  const { db, xibo } = b.deps;
  b.deps.db = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (key === "insert") {
        return (table: Parameters<typeof db.insert>[0]) => {
          if (table === serviceHeartbeat && writeFails()) throw new Error("écriture refusée");
          return target.insert(table);
        };
      }
      if (key === "select") {
        return (...args: []) => {
          const builder = target.select(...args);
          const from = builder.from.bind(builder);
          return Object.assign(builder, {
            from: (table: Parameters<typeof from>[0]) => {
              if (table === serviceHeartbeat && readFails()) throw new Error("lecture refusée");
              return from(table);
            },
          });
        };
      }
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
  b.deps.xibo = new Proxy(xibo, {
    get(target, key) {
      if (key !== "listDisplays") return Reflect.get(target, key, target) as unknown;
      return async (...args: Parameters<typeof xibo.listDisplays>) => {
        advance(latency());
        if (!xiboUp()) throw new Error("Xibo ne répond pas");
        return (await target.listDisplays(...args)).map((d) => {
          const contact = d.displayId === 1 ? Math.min(offAt, minute()) : minute();
          return {
            ...d,
            mediaInventoryStatus: 1,
            lastAccessed: Math.floor((start + contact * MIN) / SEC),
            loggedIn: minute() - contact <= 5 ? (1 as const) : (0 as const),
          };
        });
      };
    },
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await b.close();
});
afterAll(closeSharedDatabase);

/** Fait tourner la vraie boucle pendant `minutes` simulées ; `onBeat` après chaque signe de vie. */
async function runFor(minutes: number, onBeat: () => Promise<void> = async () => {}): Promise<number> {
  const until = Date.now() + minutes * MIN;
  b.deps.config.jobPollMs = 1;
  let beats = 0;
  const loop = createWorkerLoop(b.deps, {}, {
    sync: DEFAULT_WORKER_STEPS.sync,
    heartbeat: async (deps, ok) => {
      await DEFAULT_WORKER_STEPS.heartbeat!(deps, ok);
      beats++;
      await onBeat();
    },
    runJob: async () => {
      advance(STEP);
      if (Date.now() >= until) loop.stop();
      return false;
    },
  });
  await loop.run();
  return beats;
}
const beat = async () => (await b.handle.db.select().from(serviceHeartbeat))[0];
const offlineOf = (screenId: string) =>
  b.handle.db.select().from(alerts).where(and(eq(alerts.type, "screen_offline"), eq(alerts.targetId, screenId)));

/** Suite reproductible de nombres entre 0 et 1. */
function sequence(seed: number) {
  let s = seed;
  return () => (s = (s * 16_807) % 2_147_483_647) / 2_147_483_647;
}

describe("synchros irrégulières : jamais prises pour une interruption", () => {
  it.each([
    [1, 3],
    [3, 1.5],
    [3.5, 1.4],
    [4, 1.6],
    [5, 2],
    [6, 2.5],
  ])("toutes les %d min, Xibo répondant en 0 à %d min : alerte à l'heure, aucune reprise", async (every, slowest) => {
    b.deps.config.syncIntervalMs = every * MIN;
    const rnd = sequence(every * 10 + 7);
    latency = () => rnd() * slowest * MIN;
    offAt = 20;
    let openedAt: number | null = null;
    const beats = await runFor(90, async () => {
      expect((await beat())!.resumedAt, `minute ${minute()}`).toBeNull();
      if (openedAt === null && (await offlineOf(b.ids.screen1)).length > 0) openedAt = minute();
    });
    expect(beats).toBeGreaterThan(10);
    expect(openedAt).not.toBeNull();
    // Dernier contact arrondi à la seconde par Xibo : à 10 min pile, le seuil est déjà passé.
    expect(openedAt!).toBeGreaterThanOrEqual(offAt + 10 - 1 / 60);
    expect(openedAt!).toBeLessThan(offAt + 10 + every + 2 * slowest + 0.5);
    expect(await offlineOf(b.ids.screen1)).toHaveLength(1);
    expect(await offlineOf(b.ids.screen3)).toEqual([]);
  });
});

describe("table du signe de vie en panne, dans la vraie boucle", () => {
  it("lectures et écritures ratées une fois sur deux, au hasard, 3 h : alerte à l'heure, aucune reprise", async () => {
    b.deps.config.syncIntervalMs = MIN;
    const rnd = sequence(42);
    readFails = () => minute() > 3 && rnd() < 0.5;
    writeFails = () => minute() > 3 && rnd() < 0.5;
    offAt = 60;
    let openedAt: number | null = null;
    await runFor(180, async () => {
      expect((await beat())!.resumedAt, `minute ${minute()}`).toBeNull();
      if (openedAt === null && (await offlineOf(b.ids.screen1)).length > 0) openedAt = minute();
    });
    expect(openedAt!).toBeGreaterThanOrEqual(offAt + 10 - 1 / 60);
    expect(openedAt!).toBeLessThan(73);
    expect(b.logs.some((l) => l.message.startsWith("Signe de vie illisible"))).toBe(true);
    expect(b.logs.some((l) => l.message.startsWith("Signe de vie non enregistré"))).toBe(true);
    expect(await offlineOf(b.ids.screen3)).toEqual([]);
  });

  it("écriture en panne 30 min puis rétablie : la ligne repart à jour, sans reprise imaginaire", async () => {
    b.deps.config.syncIntervalMs = MIN;
    writeFails = () => minute() > 5 && minute() < 35;
    await runFor(30);
    const frozen = (await beat())!;
    expect((Date.now() - frozen.lastRunAt.getTime()) / MIN).toBeGreaterThan(20);
    await runFor(10);
    const after = (await beat())!;
    expect(Date.now() - after.lastSyncOkAt!.getTime()).toBeLessThan(2 * MIN);
    expect(after.resumedAt).toBeNull();
  });

  it("panne de Xibo survenue pendant que l'écriture échouait : la vraie reprise est enregistrée ensuite", async () => {
    b.deps.config.syncIntervalMs = MIN;
    writeFails = () => minute() > 5 && minute() < 35;
    xiboUp = () => minute() < 10 || minute() > 30;
    await runFor(45);
    const row = (await beat())!;
    const resumed = (row.resumedAt!.getTime() - start) / MIN;
    expect(resumed).toBeGreaterThan(30);
    expect(resumed).toBeLessThan(32);
    expect(row.lastSyncOkAt).toEqual(row.lastRunAt);
  });

  it("worker relancé (mémoire vide) après 3 h d'arrêt : la reprise vient de la base", async () => {
    b.deps.config.syncIntervalMs = MIN;
    await runFor(5);
    advance(180 * MIN);
    const back = minute();
    b.deps = { ...b.deps }; // nouveau processus : rien en mémoire
    await runFor(5);
    const resumed = ((await beat())!.resumedAt!.getTime() - start) / MIN;
    expect(Math.abs(resumed - back)).toBeLessThan(1);
  });
});
