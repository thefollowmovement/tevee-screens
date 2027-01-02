// T63 : le worker refuse une base en retard avant toute synchro ou tâche.
import { describe, expect, it, vi } from "vitest";
import { runWorkerProcess, type WorkerProcessParts } from "./lifecycle";
import type { WorkerLoop } from "./loop";

function banc(checkDatabase?: () => Promise<string | null>) {
  const ordre: string[] = [];
  const erreurs: string[] = [];
  const parts: WorkerProcessParts = {
    logger: { info: () => {}, warn: () => {}, error: (m) => void erreurs.push(m) },
    acquireLock: async () => {
      ordre.push("verrou");
      return { ok: true, lock: { release: async () => void ordre.push("verrou relâché") } };
    },
    checkDatabase,
    createLoop: async () => {
      ordre.push("préparation");
      return { run: async () => void ordre.push("boucle"), stop: vi.fn() } as unknown as WorkerLoop;
    },
    closeDatabase: async () => void ordre.push("base fermée"),
  };
  return { ordre, erreurs, parts };
}

describe("worker et état de la base", () => {
  it("base en retard : message, code 1, rien n'est préparé ni lancé, base fermée puis verrou relâché", async () => {
    const { ordre, erreurs, parts } = banc(async () => "Le worker ne démarre pas.");
    expect(await runWorkerProcess(parts)).toBe(1);
    expect(erreurs).toEqual(["Le worker ne démarre pas."]);
    expect(ordre).toEqual(["verrou", "base fermée", "verrou relâché"]);
  });

  it("base à jour : démarre normalement", async () => {
    const { ordre, parts } = banc(async () => null);
    expect(await runWorkerProcess(parts)).toBe(0);
    expect(ordre).toEqual(["verrou", "préparation", "boucle", "base fermée", "verrou relâché"]);
  });
});
