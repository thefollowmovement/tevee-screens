// T14d (tour 2) : vie du processus worker avec de faux composants — verrou
// refusé, fermeture de la base en échec, verrou perdu, ordre d'arrêt.
import { describe, expect, it } from "vitest";
import type { Logger } from "./deps";
import { LOCK_LOST_MESSAGE, runWorkerProcess, type WorkerProcessParts } from "./lifecycle";
import { LOCK_REFUSED_MESSAGE, type WorkerLockResult } from "./lock";
import type { WorkerLoop } from "./loop";

function harness(options: {
  lock?: WorkerLockResult | null;
  closeFails?: boolean;
  /** Pendant run() : appelle ce qui est donné (ex. perte du verrou), puis rend la main. */
  duringRun?: (lost: () => void) => void;
  /** Perte du verrou pendant la préparation. */
  lostWhileCreating?: boolean;
}) {
  const events: string[] = [];
  const logs: string[] = [];
  const logger: Logger = {
    info: (m) => logs.push(m),
    warn: (m) => logs.push(m),
    error: (m) => logs.push(m),
  };
  let onLost: () => void = () => {};
  const lockResult: WorkerLockResult | null =
    options.lock === undefined
      ? { ok: true, lock: { release: async () => void events.push("release") } }
      : options.lock;
  const loop: WorkerLoop = {
    async run() {
      events.push("run");
      options.duringRun?.(onLost);
    },
    stop() {
      events.push("stop");
    },
  };
  const parts: WorkerProcessParts = {
    logger,
    acquireLock:
      lockResult === null
        ? null
        : async (lost) => {
            events.push("acquire");
            onLost = lost;
            return lockResult;
          },
    async createLoop() {
      events.push("create");
      if (options.lostWhileCreating) onLost();
      return loop;
    },
    async closeDatabase() {
      events.push("close");
      if (options.closeFails) throw new Error("fermeture impossible");
    },
  };
  return { parts, events, logs };
}

describe("runWorkerProcess (T14d)", () => {
  it("verrou pris : préparation, boucle, base fermée puis verrou relâché ; code 0", async () => {
    const h = harness({});
    expect(await runWorkerProcess(h.parts)).toBe(0);
    expect(h.events).toEqual(["acquire", "create", "run", "close", "release"]);
    expect(h.logs).toContain("Verrou « un seul worker » pris sur la base.");
  });

  it("verrou refusé : rien n'est préparé ni lancé, base fermée, code 1, message clair", async () => {
    const h = harness({ lock: { ok: false, message: LOCK_REFUSED_MESSAGE } });
    expect(await runWorkerProcess(h.parts)).toBe(1);
    expect(h.events).toEqual(["acquire", "close"]);
    expect(h.logs).toEqual([LOCK_REFUSED_MESSAGE]);
  });

  it("PGlite (pas de verrou) : boucle puis base fermée ; code 0", async () => {
    const h = harness({ lock: null });
    expect(await runWorkerProcess(h.parts)).toBe(0);
    expect(h.events).toEqual(["create", "run", "close"]);
  });

  it("fermeture de la base en échec : le verrou est quand même relâché, l'erreur remonte", async () => {
    const h = harness({ closeFails: true });
    await expect(runWorkerProcess(h.parts)).rejects.toThrow("fermeture impossible");
    expect(h.events).toEqual(["acquire", "create", "run", "close", "release"]);
  });

  it("préparation en échec : base fermée et verrou relâché, l'erreur remonte", async () => {
    const h = harness({});
    h.parts.createLoop = async () => {
      h.events.push("create");
      throw new Error("migration impossible");
    };
    await expect(runWorkerProcess(h.parts)).rejects.toThrow("migration impossible");
    expect(h.events).toEqual(["acquire", "create", "close", "release"]);
  });

  it("verrou perdu pendant la boucle : la boucle est arrêtée, code 1, message clair", async () => {
    const h = harness({ duringRun: (lost) => lost() });
    expect(await runWorkerProcess(h.parts)).toBe(1);
    expect(h.events).toEqual(["acquire", "create", "run", "stop", "close", "release"]);
    expect(h.logs).toContain(LOCK_LOST_MESSAGE);
  });

  it("verrou perdu pendant la préparation : la boucle ne démarre pas, code 1", async () => {
    const h = harness({ lostWhileCreating: true });
    expect(await runWorkerProcess(h.parts)).toBe(1);
    expect(h.events).toEqual(["acquire", "create", "close", "release"]);
  });
});
