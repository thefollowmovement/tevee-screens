// T170 : reprises de la relecture de la base en arrière-plan (T121).
// (1) une seule relecture par processus, même avec deux copies de startup.ts ;
// (2) base « plus récente » trouvée par la relecture : l'avertissement le dit ;
// (3) minuterie qui rappelle tout de suite : la relecture continue de tourner.
// Lecture de la base et minuterie simulées.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseProblems } from "@/server/db/compatibility";
import { compatibilityLogLines, NEWER_DATABASE_MESSAGE, type PostgresDatabaseState } from "@/server/db/migration-state";
import { processSingleton } from "@/server/db/process-singleton";
import * as copieA from "./startup";

const lireEtat = vi.hoisted(() => vi.fn<(url: string, timeoutMs?: number) => Promise<PostgresDatabaseState>>());
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: lireEtat,
}));

const URL_PG = "postgres://gerant_base:Mdp-Factice@hote.example.com:5432/tevee";
const injoignable = () => Object.assign(new Error(`connect ECONNREFUSED ${URL_PG}`), { code: "ECONNREFUSED" });
const COURT = { totalMs: 0, attemptMs: 50, pauseMs: 20 };

let avertissements: string[];
let erreurs: string[];
let journal: string[];
beforeEach(() => {
  avertissements = [];
  erreurs = [];
  journal = [];
  lireEtat.mockReset();
  vi.spyOn(console, "error").mockImplementation((m) => void erreurs.push(String(m)));
  vi.spyOn(console, "warn").mockImplementation((m) => void avertissements.push(String(m)));
  vi.stubEnv("DATABASE_URL", URL_PG);
});
afterEach(() => {
  copieA.stopDatabaseRecheck();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type FausseMinuterie = { run: () => void; ms: number; unref: () => void; effacee: boolean };

/** Minuterie simulée : rien ne part tout seul, `relire()` déclenche la dernière posée. */
function banc() {
  const posees: FausseMinuterie[] = [];
  const recheck: copieA.DatabaseRecheck = {
    intervalMs: 30_000,
    attemptMs: 50,
    log: (m) => void journal.push(m),
    setTimer: (run, ms) => {
      const minuterie: FausseMinuterie = { run, ms, unref: () => {}, effacee: false };
      posees.push(minuterie);
      return minuterie;
    },
    clearTimer: (t) => void ((t as FausseMinuterie).effacee = true),
  };
  return {
    posees,
    recheck,
    exit: vi.fn(),
    relire: async () => {
      posees.at(-1)!.run();
      await attendre();
    },
  };
}
const attendre = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** 2e copie du module, comme si Next l'avait mis dans deux paquets. */
async function autreCopie(): Promise<typeof copieA> {
  vi.resetModules();
  const copieB = await import("./startup");
  expect(copieB.stopDatabaseRecheck).not.toBe(copieA.stopDatabaseRecheck);
  return copieB;
}

describe("T170 (1) : une seule relecture par processus, même avec deux copies de startup.ts", () => {
  it("relecture démarrée dans une copie : stopDatabaseRecheck de l'autre copie l'arrête et renvoie vrai", async () => {
    const copieB = await autreCopie();
    const b = banc();
    lireEtat.mockRejectedValue(injoignable());
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    expect(b.posees).toHaveLength(1);

    expect(copieB.stopDatabaseRecheck()).toBe(true);
    expect(b.posees[0]!.effacee).toBe(true);
    expect(copieA.stopDatabaseRecheck()).toBe(false);
    expect(copieB.stopDatabaseRecheck()).toBe(false);

    lireEtat.mockClear();
    await b.relire(); // une minuterie qui partirait quand même : rien
    expect(lireEtat).not.toHaveBeenCalled();
    expect(b.posees).toHaveLength(1);
  });

  it("2e relecture démarrée dans l'autre copie : la première s'arrête, une seule à la fois", async () => {
    const copieB = await autreCopie();
    const premier = banc();
    const second = banc();
    lireEtat.mockRejectedValue(injoignable());
    await copieA.exitOnOutdatedDatabase(premier.exit, undefined, COURT, premier.recheck);
    await copieB.exitOnOutdatedDatabase(second.exit, undefined, COURT, second.recheck);
    expect(premier.posees[0]!.effacee).toBe(true);
    expect(second.posees).toHaveLength(1);
    expect(second.posees[0]!.effacee).toBe(false);

    // La première ne relit plus et ne repose aucune minuterie.
    lireEtat.mockClear();
    await premier.relire();
    expect(lireEtat).not.toHaveBeenCalled();
    expect(premier.posees).toHaveLength(1);

    // La seconde tourne toujours ; la copie A sait l'arrêter.
    await second.relire();
    expect(lireEtat).toHaveBeenCalledTimes(1);
    expect(second.posees).toHaveLength(2);
    expect(copieA.stopDatabaseRecheck()).toBe(true);
    expect(second.posees[1]!.effacee).toBe(true);
    expect(copieB.stopDatabaseRecheck()).toBe(false);
  });

  it("l'arrêt est rangé à la place de processSingleton(\"databaseRecheck\") (partagé par tout le processus)", async () => {
    const b = banc();
    lireEtat.mockRejectedValue(injoignable());
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    const pasCree = vi.fn(() => ({ stop: null as (() => void) | null }));
    const place = processSingleton("databaseRecheck", pasCree);
    expect(pasCree).not.toHaveBeenCalled();
    expect(typeof place.stop).toBe("function");
    expect(copieA.stopDatabaseRecheck()).toBe(true);
    expect(place.stop).toBeNull();
    expect(b.posees[0]!.effacee).toBe(true);
  });

  it("base qui répond (à jour) : la relecture se retire de la place commune", async () => {
    const copieB = await autreCopie();
    const b = banc();
    lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "current" });
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    await b.relire();
    expect(journal).toEqual([copieA.DATABASE_BACK_MESSAGE]);
    expect(copieB.stopDatabaseRecheck()).toBe(false);
    expect(copieA.stopDatabaseRecheck()).toBe(false);
  });
});

describe("T170 (2) : base « plus récente » trouvée par la relecture", () => {
  it("l'avertissement dit qu'il vient de la relecture ; pas d'arrêt, plus aucune lecture", async () => {
    const b = banc();
    lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "newer" });
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    await b.relire();
    expect(avertissements.slice(1)).toEqual([`La base de données répond de nouveau. Attention\u00a0: ${NEWER_DATABASE_MESSAGE}`]);
    expect(b.exit).not.toHaveBeenCalled();
    expect([...erreurs, ...journal]).toEqual([]);
    expect(b.posees).toHaveLength(1);
    expect(copieA.stopDatabaseRecheck()).toBe(false);
  });

  it("plus récente et peu compatible : lignes de compatibilité (T14zd) inchangées, après l'avertissement", async () => {
    const b = banc();
    const problems = databaseProblems({ version: "120000", encoding: "UTF8", ctype: "fr_FR.UTF-8" });
    lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "newer", compatibility: { ok: true, problems } });
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    await b.relire();
    expect(avertissements.slice(1)).toHaveLength(2);
    expect(avertissements[1]).toBe(`La base de données répond de nouveau. Attention\u00a0: ${NEWER_DATABASE_MESSAGE}`);
    expect(avertissements[2]).toMatch(/^Attention\u00a0: PostgreSQL 12\u00a0: la recherche de la médiathèque ne marchera pas/);
    expect(avertissements.slice(2)).toEqual(compatibilityLogLines({ ok: true, problems }).map((line) => `Attention\u00a0: ${line}`));
  });

  it("au démarrage (base joignable, plus récente) : message inchangé", async () => {
    const b = banc();
    lireEtat.mockResolvedValue({ status: "newer" });
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    expect(avertissements).toEqual([`Attention\u00a0: ${NEWER_DATABASE_MESSAGE}`]);
    expect(b.posees).toEqual([]);
    expect(b.exit).not.toHaveBeenCalled();
  });
});

describe("T170 (3) : minuterie qui appelle la relecture tout de suite (synchrone)", () => {
  /** Minuterie qui lance `run` sur-le-champ, avant même de rendre la main. */
  function bancSynchrone() {
    const delais: number[] = [];
    const recheck: copieA.DatabaseRecheck = {
      intervalMs: 30_000,
      attemptMs: 50,
      log: (m) => void journal.push(m),
      setTimer: (run, ms) => {
        delais.push(ms);
        run();
        return { unref: () => {} };
      },
      clearTimer: () => {},
    };
    return { delais, recheck, exit: vi.fn() };
  }

  it("plusieurs essais injoignables puis réponse : la relecture continue jusqu'à la réponse", async () => {
    const b = bancSynchrone();
    lireEtat
      .mockRejectedValueOnce(injoignable()) // démarrage
      .mockRejectedValueOnce(injoignable())
      .mockRejectedValueOnce(injoignable())
      .mockRejectedValueOnce(injoignable())
      .mockResolvedValue({ status: "current" });
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    await attendre();
    expect(lireEtat).toHaveBeenCalledTimes(5);
    expect(b.delais).toEqual([30_000, 30_000, 30_000, 30_000]);
    expect(journal).toEqual([copieA.DATABASE_BACK_MESSAGE]);
    expect(avertissements).toHaveLength(1); // celui du démarrage seulement
    expect(b.exit).not.toHaveBeenCalled();
    expect(copieA.stopDatabaseRecheck()).toBe(false);
  });

  it("arrêtée pendant un essai : plus aucune lecture", async () => {
    const b = bancSynchrone();
    let lectures = 0;
    lireEtat.mockImplementation(async () => {
      if (++lectures === 3) copieA.stopDatabaseRecheck();
      throw injoignable();
    });
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    await attendre();
    expect(lireEtat).toHaveBeenCalledTimes(3);
    expect(b.delais).toEqual([30_000, 30_000]);
    expect(avertissements).toHaveLength(1);
    expect(journal).toEqual([]);
  });
});
