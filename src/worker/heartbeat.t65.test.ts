// T65 : la boucle du worker écrit son signe de vie après chaque synchro,
// réussie ou non ; une écriture ratée n'arrête rien ; une boucle bloquée n'en
// donne plus.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import { serviceHeartbeat } from "@/server/db/schema";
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
        if (key === "select") return () => { throw new Error("base coupée"); };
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
