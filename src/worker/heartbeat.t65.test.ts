// T65 : la boucle du worker écrit son signe de vie après chaque synchro,
// réussie ou non ; une écriture ratée n'arrête rien ; une boucle bloquée n'en
// donne plus.
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import { alerts, serviceHeartbeat } from "@/server/db/schema";
import { recordHeartbeat } from "./heartbeat";
import { createWorkerLoop, DEFAULT_WORKER_STEPS, type WorkerSteps } from "./loop";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
beforeEach(async () => {
  b = await createBench({ syncIntervalMs: 10, jobPollMs: 5 });
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

const rows = () => b.handle.db.select().from(serviceHeartbeat);
const noJob: WorkerSteps["runJob"] = async () => false;

/** Fait tourner la boucle jusqu'à `until`, puis l'arrête. */
async function runUntil(steps: Partial<WorkerSteps>, until: () => void | Promise<void>, deps = b.deps) {
  const loop = createWorkerLoop(deps, {}, { sync: syncScreens, runJob: noJob, heartbeat: recordHeartbeat, ...steps });
  const running = loop.run();
  try {
    await vi.waitFor(until, { timeout: 8000, interval: 10 });
  } finally {
    loop.stop();
    await running;
  }
}

describe("signe de vie du worker", () => {
  it("fait partie de la boucle en service", () => expect(DEFAULT_WORKER_STEPS.heartbeat).toBe(recordHeartbeat));

  it("synchro réussie contre le Xibo simulé : passage et réussite, une seule ligne malgré plusieurs tours", async () => {
    let beats = 0;
    await runUntil(
      {
        heartbeat: async (deps, ok) => {
          await recordHeartbeat(deps, ok);
          beats++;
        },
      },
      () => expect(beats).toBeGreaterThanOrEqual(3),
    );
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]!.lastSyncOkAt).toEqual(all[0]!.lastRunAt);
    expect(Math.abs(Date.now() - all[0]!.lastRunAt.getTime())).toBeLessThan(10_000);
    expect(all[0]!.resumedAt).toBeNull();
  });

  it("Xibo en panne, puis de retour : le passage avance, pas la réussite ; puis reprise notée", async () => {
    await recordHeartbeat(b.deps, true);
    const [before] = await rows();
    b.mock.control({ type: "http", path: "/api/display", status: 503 });
    await runUntil({}, async () => {
      const [row] = await rows();
      expect(row!.lastRunAt.getTime()).toBeGreaterThan(before!.lastRunAt.getTime());
      expect(row!.lastSyncOkAt).toEqual(before!.lastSyncOkAt);
    });
    await recordHeartbeat(b.deps, true);
    const [after] = await rows();
    expect(after!.resumedAt).toEqual(after!.lastSyncOkAt);
  });

  it("synchro qui lève : comptée comme un passage non réussi", async () => {
    await runUntil(
      {
        sync: async () => {
          throw new Error("base occupée");
        },
      },
      async () => expect(await rows()).toMatchObject([{ lastSyncOkAt: null }]),
    );
  });

  it("écriture ratée : journalisée, la boucle et les tâches continuent", async () => {
    let jobs = 0;
    const broken = new Proxy(b.deps.db, {
      get(target, key) {
        if (key === "insert") return () => { throw new Error("base coupée"); };
        return Reflect.get(target, key, target) as unknown;
      },
    });
    await runUntil(
      {
        sync: async () => ({ ok: true, updated: 0, created: 0, newlyMissing: 0 }),
        runJob: async () => {
          jobs++;
          return false;
        },
      },
      () => {
        expect(b.logs.filter((l) => l.level === "error" && l.message.startsWith("Signe de vie non enregistré")).length).toBeGreaterThan(1);
        expect(jobs).toBeGreaterThan(1);
      },
      { ...b.deps, db: broken },
    );
    expect(await rows()).toEqual([]);
  });

  it("boucle retenue par une tâche : plus aucun signe de vie tant qu'elle dure", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started = false;
    let beats = 0;
    const loop = createWorkerLoop(b.deps, {}, {
      sync: async () => ({ ok: true, updated: 0, created: 0, newlyMissing: 0 }),
      heartbeat: async () => void beats++,
      runJob: async () => {
        started = true;
        await held;
        return false;
      },
    });
    const running = loop.run();
    await vi.waitFor(() => expect(started).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100)); // 10 intervalles de synchro
    expect(beats).toBe(1);
    release();
    await vi.waitFor(() => expect(beats).toBeGreaterThan(1));
    loop.stop();
    await running;
  });

  describe("alertes « hors ligne » après un long silence du worker", () => {
    const MIN = 60_000;
    const offline = async () => (await b.handle.db.select().from(alerts)).filter((a) => a.type === "screen_offline" && a.targetId === b.ids.screen1);
    /** Un tour de boucle : synchro, puis signe de vie. */
    const turn = async (deps = b.deps) => recordHeartbeat(deps, (await syncScreens(deps)).ok);
    /** Dernier contact de l'écran 1 vu par Xibo, à l'heure du banc décalée de `at` minutes. */
    const seen = (at: number, loggedIn: 0 | 1) =>
      Object.assign(b.mock.state.displays.get(1)!, { loggedIn, lastAccessed: Math.floor((Date.now() + at * MIN) / 1000) });

    it("worker et Xibo relancés ensemble après une heure : pas de fausse alerte ; écran vraiment éteint, alerte après le délai", async () => {
      seen(0, 1);
      await turn();
      // Une heure plus tard, l'écran n'a pas pu recontacter Xibo, arrêté lui aussi.
      seen(0, 0);
      b.shift(60 * MIN);
      await turn();
      for (const at of [64, 68]) {
        b.shift(at * MIN);
        await turn();
      }
      expect(await offline()).toEqual([]);
      b.shift(72 * MIN);
      await turn();
      expect(await offline()).toMatchObject([{ resolved: false }]);
    });

    it("écran revenu pendant le délai : jamais d'alerte", async () => {
      // Le Xibo simulé date le contact d'un écran connecté à l'heure réelle : l'écran revient à « 0 ».
      for (const at of [-70, -8, -4, 0, 4]) {
        if (at < 0) seen(-70, 0);
        else seen(0, 1);
        b.shift(at * MIN);
        await turn();
      }
      expect(await offline()).toEqual([]);
    });

    it("synchro réglée toutes les 6 min : un écran éteint a quand même son alerte", async () => {
      const deps = { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 6 * MIN } };
      seen(0, 1);
      await turn(deps);
      seen(0, 0);
      for (const at of [6, 12]) {
        b.shift(at * MIN);
        await turn(deps);
      }
      expect(await offline()).toHaveLength(1);
    });
  });

  describe("table du signe de vie en panne : les alertes d'écran continuent", () => {
    const MIN = 60_000;
    const openAlerts = async () => (await b.handle.db.select().from(alerts)).filter((a) => !a.resolved).map((a) => a.type);
    const offline1 = async () =>
      (await b.handle.db.select().from(alerts)).filter((a) => a.type === "screen_offline" && a.targetId === b.ids.screen1);
    const turn = async () => recordHeartbeat(b.deps, (await syncScreens(b.deps)).ok);
    const screen1 = (loggedIn: 0 | 1) =>
      Object.assign(b.mock.state.displays.get(1)!, { loggedIn, lastAccessed: Math.floor(Date.now() / 1000) });

    it("écriture ratée après une première réussite : l'alerte « hors ligne » s'ouvre au seuil", async () => {
      screen1(1);
      await turn();
      const [frozen] = await rows();
      const { db } = b.deps;
      b.deps.db = new Proxy(db, {
        get(target, key) {
          if (key === "insert") {
            return (table: Parameters<typeof db.insert>[0]) => {
              if (table === serviceHeartbeat) throw new Error("écriture refusée");
              return target.insert(table);
            };
          }
          const value = Reflect.get(target, key, target) as unknown;
          return typeof value === "function" ? (value.bind(target) as unknown) : value;
        },
      });
      screen1(0);
      for (let at = 1; at <= 12; at++) {
        b.shift(at * MIN);
        await turn();
        if (at === 9) expect(await offline1()).toEqual([]);
      }
      expect(await rows()).toEqual([frozen]);
      expect(await offline1()).toMatchObject([{ resolved: false }]);
    });

    it("table absente : « introuvable » s'ouvre, « hors ligne » s'ouvre puis se ferme", async () => {
      const { db } = b.handle;
      await db.execute(sql`ALTER TABLE service_heartbeat RENAME TO service_heartbeat_absente`);
      try {
        Object.assign(b.mock.state.displays.get(1)!, { loggedIn: 0, lastAccessed: Math.floor(Date.now() / 1000) - 3600 });
        b.mock.state.displays.delete(3);
        for (const at of [0, 1, 2]) {
          b.shift(at * MIN);
          await turn();
        }
        expect(await openAlerts()).toEqual(expect.arrayContaining(["screen_missing", "screen_offline"]));
        expect(b.logs.some((l) => l.message.startsWith("Signe de vie illisible"))).toBe(true);
        expect(await offline1()).toMatchObject([{ resolved: false }]);
        screen1(1);
        await turn();
        expect(await offline1()).toMatchObject([{ resolved: true }]);
      } finally {
        await db.execute(sql`ALTER TABLE service_heartbeat_absente RENAME TO service_heartbeat`);
      }
    });
  });

  it("une seule ligne possible en base", async () => {
    await recordHeartbeat(b.deps, true);
    await expect(b.handle.db.insert(serviceHeartbeat).values({ id: 2, lastRunAt: new Date() })).rejects.toThrow();
  });

  it("lecture par la garde : contexte valide exigé, même réponse pour chaque client, rien d'un client", async () => {
    await recordHeartbeat(b.deps, true);
    const data = createDataAccess(b.handle.db);
    const seen = await data.serviceHeartbeat.get(b.ctx.a);
    expect(Object.keys(seen!).sort()).toEqual(["lastRunAt", "lastSyncOkAt", "resumedAt"]);
    expect(await data.serviceHeartbeat.get(b.ctx.b)).toEqual(seen);
    await expect(data.serviceHeartbeat.get({ userId: "", role: "client", clientId: b.ids.A })).rejects.toThrow();
    await expect(data.serviceHeartbeat.get({ userId: "x", role: "client", clientId: null })).rejects.toThrow();
  });
});
