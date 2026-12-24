// T96a : lecture de compatibilité de /admin. Délai propre (minuteurs simulés,
// aucune attente réelle) et au plus une ligne de journal par panne : une ligne
// au début, plus rien tant que la lecture échoue, une nouvelle ligne après un
// retour à la normale suivi d'une nouvelle panne. Garde : admin global seulement.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessDeniedError, type AccessContext } from "@/server/auth";
import type { Database } from "@/server/db";
import { DATABASE_ATTEMPT_MS } from "@/server/db/migration-state";
import { databaseCompatibilityRepository } from "./database-compatibility";

const ADMIN: AccessContext = { userId: "admin-1", role: "admin", clientId: null };
const SAINE = [{ version: "160004", encoding: "UTF8", ctype: "C.UTF-8" }];
const ANCIENNE = [{ version: "120000", encoding: "UTF8", ctype: "C.UTF-8" }];
const LIGNE = /^Vue d'ensemble admin\u00a0: impossible de vérifier que la base convient à la recherche de la médiathèque\u00a0: /;

type Reponse = "saine" | "ancienne" | "panne" | "muette";

/** Base simulée : chaque lecture répond selon `mode` (« muette » : ne répond jamais). */
function fausseBase() {
  const etat = { mode: "saine" as Reponse, lectures: 0 };
  const db = {
    execute: vi.fn(() => {
      etat.lectures += 1;
      switch (etat.mode) {
        case "saine":
          return Promise.resolve(SAINE);
        case "ancienne":
          return Promise.resolve(ANCIENNE);
        case "panne":
          return Promise.reject(Object.assign(new Error("connexion à gerant:Mdp-Factice@hote.example.com refusée"), { code: "ECONNREFUSED" }));
        case "muette":
          return new Promise<never>(() => {});
      }
    }),
  } as unknown as Database;
  return { db, etat };
}

let warn: ReturnType<typeof vi.spyOn>;
const lignes = () => warn.mock.calls.map((c: unknown[]) => String(c[0]));

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
  vi.useRealTimers();
});

describe("délai propre", () => {
  it("le délai par défaut est celui d'un essai au démarrage (3 s)", () => {
    expect(DATABASE_ATTEMPT_MS).toBe(3_000);
  });

  it("base qui ne répond pas : rien d'affiché après le délai, une ligne (code ETIMEDOUT), sans attendre plus", async () => {
    vi.useFakeTimers();
    const { db, etat } = fausseBase();
    etat.mode = "muette";
    const repo = databaseCompatibilityRepository(db);
    let resultat: unknown = "en attente";
    const lecture = repo.problems(ADMIN).then((r) => (resultat = r));

    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS - 1);
    expect(resultat).toBe("en attente");
    await vi.advanceTimersByTimeAsync(1);
    await lecture;
    expect(resultat).toEqual([]);
    expect(etat.lectures).toBe(1);
    expect(lignes()).toHaveLength(1);
    expect(lignes()[0]).toMatch(LIGNE);
    expect(lignes()[0]).toContain("(code ETIMEDOUT)");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("délai passé en paramètre respecté", async () => {
    vi.useFakeTimers();
    const { db, etat } = fausseBase();
    etat.mode = "muette";
    let fini = false;
    const lecture = databaseCompatibilityRepository(db, 500)
      .problems(ADMIN)
      .then(() => (fini = true));
    await vi.advanceTimersByTimeAsync(499);
    expect(fini).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await lecture;
    expect(fini).toBe(true);
  });

  it("base qui répond à temps : problèmes rendus, aucun minuteur laissé, aucune ligne", async () => {
    vi.useFakeTimers();
    const { db, etat } = fausseBase();
    etat.mode = "ancienne";
    expect(await databaseCompatibilityRepository(db).problems(ADMIN)).toEqual([{ kind: "version", version: "12" }]);
    expect(vi.getTimerCount()).toBe(0);
    expect(lignes()).toEqual([]);
  });
});

describe("au plus une ligne par panne", () => {
  it("panne répétée : une seule ligne, sans le message d'origine", async () => {
    const { db, etat } = fausseBase();
    etat.mode = "panne";
    const repo = databaseCompatibilityRepository(db);
    for (let i = 0; i < 5; i++) expect(await repo.problems(ADMIN)).toEqual([]);
    expect(etat.lectures).toBe(5);
    expect(lignes()).toHaveLength(1);
    expect(lignes()[0]).toMatch(LIGNE);
    expect(lignes()[0]).toContain("(code ECONNREFUSED)");
    expect(lignes()[0]).not.toMatch(/Mdp-Factice|gerant|hote\.example\.com|refusée/);
  });

  it("délai dépassé puis panne : même panne, une seule ligne", async () => {
    vi.useFakeTimers();
    const { db, etat } = fausseBase();
    const repo = databaseCompatibilityRepository(db);
    etat.mode = "muette";
    const lecture = repo.problems(ADMIN);
    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS);
    expect(await lecture).toEqual([]);
    etat.mode = "panne";
    expect(await repo.problems(ADMIN)).toEqual([]);
    expect(lignes()).toHaveLength(1);
  });

  it("panne, retour à la normale, nouvelle panne : une nouvelle ligne", async () => {
    const { db, etat } = fausseBase();
    const repo = databaseCompatibilityRepository(db);
    etat.mode = "panne";
    await repo.problems(ADMIN);
    await repo.problems(ADMIN);
    expect(lignes()).toHaveLength(1);

    etat.mode = "ancienne";
    expect(await repo.problems(ADMIN)).toEqual([{ kind: "version", version: "12" }]);
    expect(lignes()).toHaveLength(1);

    etat.mode = "panne";
    await repo.problems(ADMIN);
    await repo.problems(ADMIN);
    expect(lignes()).toHaveLength(2);
    expect(lignes()[1]).toMatch(LIGNE);
  });

  it("deux affichages en même temps pendant une panne : une seule ligne", async () => {
    const { db, etat } = fausseBase();
    etat.mode = "panne";
    const repo = databaseCompatibilityRepository(db);
    await Promise.all([repo.problems(ADMIN), repo.problems(ADMIN), repo.problems(ADMIN)]);
    expect(lignes()).toHaveLength(1);
  });
});

describe("garde : admin global seulement", () => {
  it.each<[string, AccessContext]>([
    ["commerçant", { userId: "u", role: "client", clientId: "client-a" }],
    ["gérant limité", { userId: "u", role: "client", clientId: "client-a", restaurantIds: ["r1"] }],
    ["admin dans l'espace d'un client", { userId: "admin-1", role: "admin", clientId: null, actingAsClientId: "client-a" }],
  ])("%s : refusé, base jamais lue, rien au journal, et la panne en cours n'est pas close", async (_, ctx) => {
    const { db, etat } = fausseBase();
    const repo = databaseCompatibilityRepository(db);
    etat.mode = "panne";
    await repo.problems(ADMIN);
    etat.mode = "saine";
    await expect(repo.problems(ctx)).rejects.toThrow(AccessDeniedError);
    expect(etat.lectures).toBe(1);
    etat.mode = "panne";
    await repo.problems(ADMIN);
    expect(lignes()).toHaveLength(1);
  });
});
