// T97a : lecture de compatibilité de /admin, lectures qui se croisent. Une
// lecture en échec commencée AVANT une lecture réussie et finie APRÈS elle
// n'écrit rien au journal et ne rouvre pas de « panne ». Promesses contrôlées
// à la main (minuteurs simulés pour le délai) : aucune attente réelle.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessContext } from "@/server/auth";
import type { Database } from "@/server/db";
import { DATABASE_ATTEMPT_MS } from "@/server/db/migration-state";
import { databaseCompatibilityRepository } from "./database-compatibility";

const ADMIN: AccessContext = { userId: "admin-1", role: "admin", clientId: null };
const ANCIENNE = [{ version: "120000", encoding: "UTF8", ctype: "C.UTF-8" }];
const LIGNE = /^Vue d'ensemble admin\u00a0: impossible de vérifier que la base convient à la recherche de la médiathèque\u00a0: /;
const PANNE = () => Object.assign(new Error("connexion à gerant:Mdp-Factice@hote.example.com refusée"), { code: "ECONNREFUSED" });

type Lecture = { reussir: () => void; echouer: () => void };

/** Base simulée : chaque lecture attend qu'on la fasse réussir ou échouer (ou jamais). */
function fausseBase() {
  const lectures: Lecture[] = [];
  const db = {
    execute: vi.fn(
      () =>
        new Promise((ok, ko) => {
          lectures.push({ reussir: () => ok(ANCIENNE), echouer: () => ko(PANNE()) });
        }),
    ),
  } as unknown as Database;
  return { db, lectures };
}

/** Laisse passer les suites de promesses en attente (sans minuteur réel). */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

let warn: ReturnType<typeof vi.spyOn>;
const lignes = () => warn.mock.calls.map((c: unknown[]) => String(c[0]));

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
  vi.useRealTimers();
});

describe("lecture lente commencée avant une réussite, finie après", () => {
  it("échec : aucune ligne, pas de panne rouverte ; la panne suivante redonne bien une ligne", async () => {
    const { db, lectures } = fausseBase();
    const repo = databaseCompatibilityRepository(db);
    const lente = repo.problems(ADMIN);
    const rapide = repo.problems(ADMIN);
    await flush();
    expect(lectures).toHaveLength(2);

    lectures[1]!.reussir();
    expect(await rapide).toEqual([{ kind: "version", version: "12" }]);
    lectures[0]!.echouer();
    expect(await lente).toEqual([]);
    expect(lignes()).toEqual([]);

    // Pas de panne rouverte : une vraie panne (lecture commencée après la réussite) donne sa ligne.
    const suivante = repo.problems(ADMIN);
    await flush();
    lectures[2]!.echouer();
    expect(await suivante).toEqual([]);
    expect(lignes()).toHaveLength(1);
    expect(lignes()[0]).toMatch(LIGNE);
    expect(lignes()[0]).not.toMatch(/Mdp-Factice|gerant|hote\.example\.com|refusée/);
  });

  it("délai dépassé : aucune ligne, pas de panne rouverte", async () => {
    vi.useFakeTimers();
    const { db, lectures } = fausseBase();
    const repo = databaseCompatibilityRepository(db);
    const lente = repo.problems(ADMIN);
    await vi.advanceTimersByTimeAsync(1_000);
    const rapide = repo.problems(ADMIN);
    await vi.advanceTimersByTimeAsync(0);
    lectures[1]!.reussir();
    expect(await rapide).toEqual([{ kind: "version", version: "12" }]);

    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS);
    expect(await lente).toEqual([]);
    expect(lignes()).toEqual([]);

    const suivante = repo.problems(ADMIN);
    await vi.advanceTimersByTimeAsync(0);
    lectures[2]!.echouer();
    expect(await suivante).toEqual([]);
    expect(lignes()).toHaveLength(1);
  });

  it("réussites finies dans le désordre : la plus récente compte, l'échec plus ancien qu'elle ne compte pas", async () => {
    const { db, lectures } = fausseBase();
    const repo = databaseCompatibilityRepository(db);
    const premiere = repo.problems(ADMIN);
    const echec = repo.problems(ADMIN);
    const troisieme = repo.problems(ADMIN);
    await flush();
    lectures[2]!.reussir();
    await troisieme;
    lectures[0]!.reussir();
    await premiere;
    lectures[1]!.echouer();
    expect(await echec).toEqual([]);
    expect(lignes()).toEqual([]);
  });
});

describe("non-régression", () => {
  it("échec commencé après la dernière réussite : une ligne au début de la panne, rien pendant", async () => {
    const { db, lectures } = fausseBase();
    const repo = databaseCompatibilityRepository(db);
    const ok = repo.problems(ADMIN);
    await flush();
    lectures[0]!.reussir();
    await ok;

    const a = repo.problems(ADMIN);
    const b = repo.problems(ADMIN);
    await flush();
    lectures[1]!.echouer();
    await a;
    expect(lignes()).toHaveLength(1);
    lectures[2]!.echouer();
    await b;
    expect(lignes()).toHaveLength(1);
    expect(lignes()[0]).toMatch(LIGNE);
  });

  it("panne, réussite, nouvelle panne : une nouvelle ligne", async () => {
    const { db, lectures } = fausseBase();
    const repo = databaseCompatibilityRepository(db);
    const etape = async (fin: "reussir" | "echouer") => {
      const lecture = repo.problems(ADMIN);
      await flush();
      lectures.at(-1)![fin]();
      return lecture;
    };
    await etape("echouer");
    await etape("echouer");
    expect(lignes()).toHaveLength(1);
    expect(await etape("reussir")).toEqual([{ kind: "version", version: "12" }]);
    expect(lignes()).toHaveLength(1);
    await etape("echouer");
    await etape("echouer");
    expect(lignes()).toHaveLength(2);
    expect(lignes()[1]).toMatch(LIGNE);
  });
});
