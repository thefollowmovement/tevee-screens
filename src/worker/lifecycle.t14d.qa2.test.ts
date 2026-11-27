// T14d — tests QA (tour 2) : `runWorkerProcess` avec de faux composants.
// Erreur ou perte du verrou à chaque étape (prise du verrou, préparation,
// boucle, fermeture de la base, relâche du verrou), et deux invariants :
// - la base n'est fermée qu'après la fin de `loop.run()` (aucune écriture
//   après fermeture), le verrou n'est relâché qu'après la fin de la fermeture
//   (aucun autre worker ne démarre tant que celui-ci peut écrire) ;
// - fermeture et relâche : une fois chacune, quel que soit le chemin.
import { describe, expect, it } from "vitest";
import type { Logger } from "./deps";
import { LOCK_LOST_MESSAGE, runWorkerProcess, type WorkerProcessParts } from "./lifecycle";
import { LOCK_REFUSED_MESSAGE, type WorkerLockResult } from "./lock";
import type { WorkerLoop } from "./loop";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** Faux composants ; chaque étape peut être remplacée par le test. */
function fakes() {
  const events: string[] = [];
  const logs: string[] = [];
  const logger: Logger = {
    info: (m) => logs.push(m),
    warn: (m) => logs.push(m),
    error: (m) => logs.push(m),
  };
  const h = {
    events,
    logs,
    onLost: (() => {
      throw new Error("onLost pas encore fourni");
    }) as () => void,
    lockResult: { ok: true, lock: { release: async () => void events.push("release") } } as WorkerLockResult,
    run: async () => {},
    create: async () => {},
    close: async () => {},
    parts: undefined as unknown as WorkerProcessParts,
  };
  const loop: WorkerLoop = {
    async run() {
      events.push("run");
      await h.run();
      events.push("run-end");
    },
    stop() {
      events.push("stop");
    },
  };
  h.parts = {
    logger,
    acquireLock: async (lost) => {
      events.push("acquire");
      h.onLost = lost;
      return h.lockResult;
    },
    async createLoop() {
      events.push("create");
      await h.create();
      return loop;
    },
    async closeDatabase() {
      events.push("close");
      await h.close();
      events.push("close-end");
    },
  };
  return h;
}

const count = (events: string[], e: string) => events.filter((x) => x === e).length;

describe("QA T14d tour 2 — runWorkerProcess : erreur à chaque étape", () => {
  it("prise du verrou qui lève une exception (inattendu) : rien n'est préparé ni lancé, l'erreur remonte", async () => {
    const h = fakes();
    h.parts.acquireLock = async () => {
      h.events.push("acquire");
      throw new Error("panne inattendue");
    };
    await expect(runWorkerProcess(h.parts)).rejects.toThrow("panne inattendue");
    expect(h.events).not.toContain("create");
    expect(h.events).not.toContain("run");
  });

  // DÉFAUT (non bloquant) : si `acquireLock` lève une exception, la base n'est
  // pas fermée (le `try/finally` ne commence qu'après la prise du verrou).
  // Inatteignable aujourd'hui : `acquireWorkerLock` ne lève jamais (il renvoie
  // `{ ok: false }`), et la base PostgreSQL de l'app n'a encore ouvert aucune
  // connexion à ce moment-là ; `main().catch` met le code 1.
  it.fails("prise du verrou qui lève une exception : la base est quand même fermée", async () => {
    const h = fakes();
    h.parts.acquireLock = async () => {
      throw new Error("panne inattendue");
    };
    await runWorkerProcess(h.parts).catch(() => {});
    expect(h.events).toContain("close");
  });

  it("verrou refusé puis fermeture de la base en échec : message de refus écrit, rien de lancé, jamais de code 0", async () => {
    const h = fakes();
    h.lockResult = { ok: false, message: LOCK_REFUSED_MESSAGE };
    h.close = async () => {
      throw new Error("fermeture impossible");
    };
    const outcome = await runWorkerProcess(h.parts).then(
      (code) => code,
      () => "erreur" as const,
    );
    // L'erreur remonte à `main().catch` (code 1) ou le code 1 est rendu : jamais 0.
    expect(outcome).not.toBe(0);
    expect(h.logs[0]).toBe(LOCK_REFUSED_MESSAGE);
    expect(h.events).not.toContain("create");
    expect(h.events).not.toContain("run");
  });

  it("boucle qui lève une exception : base fermée puis verrou relâché (une fois chacun), l'erreur remonte", async () => {
    const h = fakes();
    h.run = async () => {
      throw new Error("boucle cassée");
    };
    await expect(runWorkerProcess(h.parts)).rejects.toThrow("boucle cassée");
    expect(h.events).toEqual(["acquire", "create", "run", "close", "close-end", "release"]);
  });

  it("PGlite (sans verrou) et préparation en échec : base fermée, l'erreur remonte", async () => {
    const h = fakes();
    h.parts.acquireLock = null;
    h.create = async () => {
      throw new Error("migration impossible");
    };
    await expect(runWorkerProcess(h.parts)).rejects.toThrow("migration impossible");
    expect(h.events).toEqual(["create", "close", "close-end"]);
  });

  it("relâche du verrou en échec (inattendu, `release` ne lève jamais en vrai) : la base était déjà fermée, l'erreur remonte", async () => {
    const h = fakes();
    h.lockResult = {
      ok: true,
      lock: {
        release: async () => {
          h.events.push("release");
          throw new Error("relâche impossible");
        },
      },
    };
    await expect(runWorkerProcess(h.parts)).rejects.toThrow("relâche impossible");
    expect(h.events).toEqual(["acquire", "create", "run", "run-end", "close", "close-end", "release"]);
  });

  it("boucle en échec ET fermeture en échec : le verrou est quand même relâché", async () => {
    const h = fakes();
    h.run = async () => {
      throw new Error("boucle cassée");
    };
    h.close = async () => {
      throw new Error("fermeture impossible");
    };
    await expect(runWorkerProcess(h.parts)).rejects.toThrow();
    expect(count(h.events, "release")).toBe(1);
    expect(h.events.indexOf("release")).toBeGreaterThan(h.events.indexOf("close"));
  });
});

describe("QA T14d tour 2 — runWorkerProcess : ordre d'arrêt", () => {
  it("la base n'est fermée qu'après la fin de run() (arrêt lent : tâche + e-mail en cours)", async () => {
    const h = fakes();
    const runGate = deferred();
    h.run = () => runGate.promise;
    const done = runWorkerProcess(h.parts);
    for (let i = 0; i < 5; i++) await tick();
    expect(h.events).toEqual(["acquire", "create", "run"]);
    runGate.resolve();
    expect(await done).toBe(0);
    expect(h.events).toEqual(["acquire", "create", "run", "run-end", "close", "close-end", "release"]);
  });

  it("le verrou n'est relâché qu'après la FIN de la fermeture de la base (fermeture lente)", async () => {
    const h = fakes();
    const closeGate = deferred();
    h.close = () => closeGate.promise;
    const done = runWorkerProcess(h.parts);
    for (let i = 0; i < 5; i++) await tick();
    expect(h.events.at(-1)).toBe("close");
    expect(h.events).not.toContain("release");
    closeGate.resolve();
    expect(await done).toBe(0);
    expect(h.events.slice(-2)).toEqual(["close-end", "release"]);
  });
});

describe("QA T14d tour 2 — runWorkerProcess : verrou perdu à chaque étape", () => {
  it("perdu PENDANT la prise du verrou (avant qu'elle ne rende la main) : la boucle ne tourne pas, code 1, base fermée et verrou relâché", async () => {
    const h = fakes();
    h.parts.acquireLock = async (lost) => {
      h.events.push("acquire");
      lost();
      return h.lockResult;
    };
    expect(await runWorkerProcess(h.parts)).toBe(1);
    expect(h.events).not.toContain("run");
    expect(h.events.slice(-3)).toEqual(["close", "close-end", "release"]);
    expect(h.logs).toContain(LOCK_LOST_MESSAGE);
  });

  it("perdu pendant run(), run() met du temps à finir (tâche en cours) : stop, puis base fermée seulement après la fin de run()", async () => {
    const h = fakes();
    const runGate = deferred();
    h.run = () => runGate.promise;
    const done = runWorkerProcess(h.parts);
    for (let i = 0; i < 5; i++) await tick();
    h.onLost();
    for (let i = 0; i < 5; i++) await tick();
    expect(h.events).toEqual(["acquire", "create", "run", "stop"]);
    runGate.resolve();
    expect(await done).toBe(1);
    expect(h.events).toEqual(["acquire", "create", "run", "stop", "run-end", "close", "close-end", "release"]);
    expect(h.logs.filter((l) => l === LOCK_LOST_MESSAGE)).toHaveLength(1);
  });

  it("perdu pendant run() puis fermeture de la base en échec : verrou relâché, l'erreur remonte (code 1 par main)", async () => {
    const h = fakes();
    h.run = async () => h.onLost();
    h.close = async () => {
      throw new Error("fermeture impossible");
    };
    await expect(runWorkerProcess(h.parts)).rejects.toThrow("fermeture impossible");
    expect(h.events).toEqual(["acquire", "create", "run", "stop", "run-end", "close", "release"]);
  });

  it("perdu pendant la fermeture de la base (après un arrêt normal) : verrou relâché, code 1 (le superviseur relance)", async () => {
    const h = fakes();
    h.close = async () => h.onLost();
    expect(await runWorkerProcess(h.parts)).toBe(1);
    expect(count(h.events, "release")).toBe(1);
    expect(h.logs).toContain(LOCK_LOST_MESSAGE);
  });

  it("perdu deux fois de suite (deux événements de fermeture) : pas de plantage, code 1, une seule fermeture et une seule relâche", async () => {
    const h = fakes();
    h.run = async () => {
      h.onLost();
      h.onLost();
    };
    expect(await runWorkerProcess(h.parts)).toBe(1);
    expect(count(h.events, "close")).toBe(1);
    expect(count(h.events, "release")).toBe(1);
  });

  it("perdu pendant la préparation qui échoue ensuite : base fermée, verrou relâché, l'erreur remonte, la boucle ne tourne pas", async () => {
    const h = fakes();
    h.create = async () => {
      h.onLost();
      throw new Error("préparation impossible");
    };
    await expect(runWorkerProcess(h.parts)).rejects.toThrow("préparation impossible");
    expect(h.events).toEqual(["acquire", "create", "close", "close-end", "release"]);
  });

  it("verrou refusé : onLost appelé ensuite (connexion fermée par le refus) ne déclenche rien", async () => {
    const h = fakes();
    h.lockResult = { ok: false, message: LOCK_REFUSED_MESSAGE };
    expect(await runWorkerProcess(h.parts)).toBe(1);
    h.onLost();
    expect(h.events).toEqual(["acquire", "close", "close-end"]);
  });
});
