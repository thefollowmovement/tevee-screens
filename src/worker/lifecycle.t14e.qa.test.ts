// QA T14e — runWorkerProcess : la base est fermée EXACTEMENT une fois (et le
// verrou relâché au plus une fois, seulement s'il a été pris), quel que soit
// le chemin : verrou refusé, verrou qui lève (de façon asynchrone ou
// synchrone), préparation ou boucle qui lève, arrêt par signal, PGlite.
import { describe, expect, it } from "vitest";
import type { Logger } from "./deps";
import { runWorkerProcess, type WorkerProcessParts } from "./lifecycle";
import type { WorkerLockResult } from "./lock";
import type { WorkerLoop } from "./loop";

type Scenario = {
  lock: "none" | "ok" | "refused" | "throws" | "throws-sync";
  create?: "ok" | "throws";
  run?: "ok" | "throws" | "signal";
};

function harness(s: Scenario) {
  const events: string[] = [];
  const logger: Logger = { info: () => {}, warn: () => {}, error: (m) => void events.push(`log:${m}`) };
  let stopResolve: (() => void) | undefined;
  const loop: WorkerLoop = {
    async run() {
      events.push("run");
      if (s.run === "throws") throw new Error("boucle en panne");
      if (s.run === "signal") {
        // Attend l'arrêt (signal reçu → loop.stop()).
        await new Promise<void>((r) => (stopResolve = r));
      }
    },
    stop() {
      events.push("stop");
      stopResolve?.();
    },
  };
  const lockResult = (): WorkerLockResult => {
    if (s.lock === "refused") return { ok: false, message: "Un autre worker tourne déjà sur cette base : arrêt." };
    return { ok: true, lock: { release: async () => void events.push("release") } };
  };
  const acquire = ((): WorkerProcessParts["acquireLock"] => {
    switch (s.lock) {
      case "none":
        return null;
      case "throws":
        return async () => {
          events.push("acquire");
          throw new Error("panne du verrou");
        };
      case "throws-sync":
        return () => {
          events.push("acquire");
          throw new Error("panne synchrone du verrou");
        };
      default:
        return async () => {
          events.push("acquire");
          return lockResult();
        };
    }
  })();
  const parts: WorkerProcessParts = {
    logger,
    acquireLock: acquire,
    async createLoop() {
      events.push("create");
      if (s.create === "throws") throw new Error("préparation en panne");
      if (s.run === "signal") setTimeout(() => loop.stop(), 5);
      return loop;
    },
    async closeDatabase() {
      events.push("close");
    },
  };
  return { events, parts };
}

const count = (events: string[], e: string) => events.filter((x) => x === e).length;

describe("QA T14e — runWorkerProcess : base fermée exactement une fois", () => {
  it.each<[string, Scenario, number | "throws", { release: number; create: number }]>([
    ["verrou refusé", { lock: "refused" }, 1, { release: 0, create: 0 }],
    ["verrou qui lève (async)", { lock: "throws" }, "throws", { release: 0, create: 0 }],
    ["verrou qui lève (synchrone)", { lock: "throws-sync" }, "throws", { release: 0, create: 0 }],
    ["préparation qui lève", { lock: "ok", create: "throws" }, "throws", { release: 1, create: 1 }],
    ["boucle qui lève", { lock: "ok", create: "ok", run: "throws" }, "throws", { release: 1, create: 1 }],
    ["arrêt par signal", { lock: "ok", create: "ok", run: "signal" }, 0, { release: 1, create: 1 }],
    ["arrêt normal", { lock: "ok", create: "ok", run: "ok" }, 0, { release: 1, create: 1 }],
    ["PGlite, boucle qui lève", { lock: "none", create: "ok", run: "throws" }, "throws", { release: 0, create: 1 }],
    ["PGlite, arrêt par signal", { lock: "none", create: "ok", run: "signal" }, 0, { release: 0, create: 1 }],
  ])("%s", async (_label, scenario, expected, counts) => {
    const { events, parts } = harness(scenario);
    const outcome = await runWorkerProcess(parts).then(
      (code) => code,
      () => "throws" as const,
    );
    expect(outcome, events.join(" > ")).toBe(expected);
    expect(count(events, "close"), events.join(" > ")).toBe(1);
    expect(count(events, "release")).toBe(counts.release);
    expect(count(events, "create")).toBe(counts.create);
    // Le verrou n'est jamais relâché avant la fermeture de la base.
    if (counts.release) expect(events.indexOf("release")).toBeGreaterThan(events.indexOf("close"));
    // Verrou non pris : rien n'est préparé ni lancé.
    if (scenario.lock === "refused" || scenario.lock.startsWith("throws")) expect(events).not.toContain("run");
  });
});
