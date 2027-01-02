// T220 : une seule lecture de la base à la fois, même avec une minuterie
// synchrone (qui appelle la relecture tout de suite, avant de rendre la main).
//
// Ce que ce fichier prouve : l'ancien petit défaut de T121 a disparu. Avant
// T170, quand une lecture échouait (base injoignable), le `catch` remettait
// `reading` à faux puis posait la minuterie suivante ; une minuterie synchrone
// lançait alors tout de suite la lecture suivante (qui remettait `reading` à
// vrai et attendait la base), puis le `finally` de la lecture précédente
// remettait `reading` à faux PENDANT cette lecture. Un nouveau départ de la
// minuterie à ce moment-là lançait une 2e lecture en même temps.
// Ici, la lecture de la base reste en suspens jusqu'à ce que le test la
// termine, et la minuterie repart exprès pendant une lecture en cours : elle
// doit être ignorée. Avec l'ancien code, ce test rougit (deux lectures en
// même temps). Lecture de la base et minuterie simulées (aucune vraie base).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostgresDatabaseState } from "@/server/db/migration-state";
import * as startup from "./startup";

const lireEtat = vi.hoisted(() => vi.fn<(url: string, timeoutMs?: number) => Promise<PostgresDatabaseState>>());
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: lireEtat,
}));

const URL_PG = "postgres://gerant_t220:Mdp-Factice-T220@base-t220.example.com:5432/tevee";
const injoignable = () => Object.assign(new Error(`connect ECONNREFUSED ${URL_PG}`), { code: "ECONNREFUSED" });
const COURT = { totalMs: 0, attemptMs: 50, pauseMs: 10 };

let avertissements: string[];
let journal: string[];
beforeEach(() => {
  avertissements = [];
  journal = [];
  lireEtat.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation((m) => void avertissements.push(String(m)));
  vi.stubEnv("DATABASE_URL", URL_PG);
});
afterEach(() => {
  startup.stopDatabaseRecheck();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const attendre = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** Lecture de la base qui reste en suspens jusqu'à ce que le test la termine. */
function lectureEnSuspens() {
  let resoudre!: (state: PostgresDatabaseState) => void;
  let rejeter!: (error: unknown) => void;
  const promesse = new Promise<PostgresDatabaseState>((res, rej) => {
    resoudre = res;
    rejeter = rej;
  });
  return { promesse, resoudre, rejeter };
}

describe("T220 : minuterie synchrone, la minuterie repart pendant une lecture en cours", () => {
  it("la 3e lecture ne part pas pendant la 2e : jamais deux lectures en même temps", async () => {
    // Minuterie synchrone : lance `run` sur-le-champ ; on garde `run` pour
    // pouvoir faire repartir la même minuterie plus tard.
    const departs: Array<() => void> = [];
    const recheck: startup.DatabaseRecheck = {
      intervalMs: 30_000,
      attemptMs: 50,
      log: (m) => void journal.push(m),
      setTimer: (run) => {
        departs.push(run);
        run();
        return { unref: () => {} };
      },
      clearTimer: () => {},
    };
    // Démarrage : injoignable. Puis chaque relecture reste en suspens.
    let enCours = 0;
    let auPlus = 0;
    const lectures: ReturnType<typeof lectureEnSuspens>[] = [];
    lireEtat.mockRejectedValueOnce(injoignable()).mockImplementation(() => {
      enCours++;
      auPlus = Math.max(auPlus, enCours);
      const lecture = lectureEnSuspens();
      lectures.push(lecture);
      return lecture.promesse.finally(() => void enCours--);
    });
    const exit = vi.fn();

    await startup.exitOnOutdatedDatabase(exit, undefined, COURT, recheck);
    // 1re lecture partie tout de suite (minuterie synchrone), en suspens.
    expect(lireEtat).toHaveBeenCalledTimes(2);
    expect(departs).toHaveLength(1);

    // 1re lecture : injoignable → minuterie suivante, 2e lecture tout de suite.
    lectures[0]!.rejeter(injoignable());
    await attendre();
    expect(lireEtat).toHaveBeenCalledTimes(3);
    expect(departs).toHaveLength(2);
    expect(enCours).toBe(1);

    // La minuterie repart pendant la 2e lecture, encore en suspens : ignorée.
    departs.at(-1)!();
    departs.at(-1)!();
    await attendre();
    expect(lireEtat).toHaveBeenCalledTimes(3);
    expect(enCours).toBe(1);
    expect(auPlus).toBe(1);

    // 2e lecture : injoignable → 3e lecture, seule elle aussi.
    lectures[1]!.rejeter(injoignable());
    await attendre();
    expect(lireEtat).toHaveBeenCalledTimes(4);
    expect(departs).toHaveLength(3);
    departs.at(-1)!();
    await attendre();
    expect(lireEtat).toHaveBeenCalledTimes(4);

    // 3e lecture : la base répond, à jour → message, plus rien ensuite.
    lectures[2]!.resoudre({ status: "current" });
    await attendre();
    expect(journal).toEqual([startup.DATABASE_BACK_MESSAGE]);
    departs.at(-1)!();
    await attendre();
    expect(lireEtat).toHaveBeenCalledTimes(4);
    expect(departs).toHaveLength(3);
    expect(auPlus).toBe(1);
    expect(avertissements).toHaveLength(1); // celui du démarrage seulement
    expect(exit).not.toHaveBeenCalled();
    expect(startup.stopDatabaseRecheck()).toBe(false);
  });
});
