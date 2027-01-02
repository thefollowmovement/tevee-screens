// T220 (QA) : cas limites de la relecture de la base en arrière-plan avec une
// minuterie synchrone (qui lance la relecture tout de suite, avant de rendre
// la main) et des lectures qui restent en suspens jusqu'à ce que le test les
// termine : arrêt pendant une lecture suspendue, arrêt puis relance, base qui
// revient « en retard » ou « plus récente » après plusieurs relances, autre
// erreur, vieilles minuteries qui repartent, et compteur de lectures en même
// temps. Lecture de la base et minuterie simulées (aucune vraie base).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lateDatabaseMessage, NEWER_DATABASE_MESSAGE, type PostgresDatabaseState } from "@/server/db/migration-state";
import * as startup from "./startup";

const lireEtat = vi.hoisted(() => vi.fn<(url: string, timeoutMs?: number) => Promise<PostgresDatabaseState>>());
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: lireEtat,
}));

const URL_PG = "postgres://qa_t220_gerant:Secret-QA-T220@base-t220-qa.example.com:6547/tevee_t220";
const SECRETS = /Secret-QA-T220|qa_t220_gerant|base-t220-qa\.example|6547/;
const erreur = (code: string) => Object.assign(new Error(`échec ${code} pour ${URL_PG}`), { code });
const injoignable = () => erreur("ECONNREFUSED");
const COURT = { totalMs: 0, attemptMs: 50, pauseMs: 10 };

const RELECTURE_LATE = "La base de données répond de nouveau, mais le serveur s'arrête.";
const RELECTURE_NEWER = `La base de données répond de nouveau. Attention\u00a0: ${NEWER_DATABASE_MESSAGE}`;
const FIN_AUTRE_ERREUR = "La vérification en arrière-plan s'arrête.";

const CLE = Symbol.for("tevee.databaseRecheck");
const place = () => (globalThis as unknown as Record<symbol, { stop: (() => void) | null } | undefined>)[CLE];

let erreurs: string[];
let avertissements: string[];
let journal: string[];
beforeEach(() => {
  erreurs = [];
  avertissements = [];
  journal = [];
  lireEtat.mockReset();
  vi.spyOn(console, "error").mockImplementation((m) => void erreurs.push(String(m)));
  vi.spyOn(console, "warn").mockImplementation((m) => void avertissements.push(String(m)));
  vi.spyOn(console, "log").mockImplementation((m) => void journal.push(String(m)));
  vi.stubEnv("DATABASE_URL", URL_PG);
});
afterEach(() => {
  startup.stopDatabaseRecheck();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const tout = () => [...erreurs, ...avertissements, ...journal].join("\n");
const attendre = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

type Lecture = { resoudre: (state: PostgresDatabaseState) => void; rejeter: (error: unknown) => void };

/**
 * Banc : minuterie synchrone (chaque `run` est gardé dans `departs` pour le
 * relancer plus tard) et lectures de la base en suspens (après l'échec du
 * démarrage), avec le nombre de lectures en cours et le maximum atteint.
 */
function bancSynchrone() {
  const departs: Array<() => void> = [];
  const delais: number[] = [];
  const effacees: unknown[] = [];
  const lectures: Lecture[] = [];
  const compte = { enCours: 0, auPlus: 0 };
  const recheck: startup.DatabaseRecheck = {
    intervalMs: 30_000,
    attemptMs: 50,
    log: (m) => void journal.push(m),
    setTimer: (run, ms) => {
      departs.push(run);
      delais.push(ms);
      run();
      return { unref: () => {} };
    },
    clearTimer: (t) => void effacees.push(t),
  };
  lireEtat.mockRejectedValueOnce(injoignable()).mockImplementation(() => {
    compte.enCours++;
    compte.auPlus = Math.max(compte.auPlus, compte.enCours);
    const promesse = new Promise<PostgresDatabaseState>((resoudre, rejeter) => void lectures.push({ resoudre, rejeter }));
    return promesse.finally(() => void compte.enCours--);
  });
  const exit = vi.fn();
  /** Relance toutes les minuteries déjà posées (anciennes comprises), deux fois. */
  const relancerTout = async () => {
    for (const run of [...departs]) {
      run();
      run();
    }
    await attendre();
  };
  return { departs, delais, effacees, lectures, compte, recheck, exit, relancerTout };
}

/** Démarre, puis fait échouer (injoignable) les `n` premières relectures. */
async function demarrerPuisEchouer(b: ReturnType<typeof bancSynchrone>, n: number) {
  await startup.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
  for (let i = 0; i < n; i++) {
    expect(b.lectures).toHaveLength(i + 1);
    await b.relancerTout(); // la minuterie repart pendant la lecture en cours : ignorée
    expect(b.lectures).toHaveLength(i + 1);
    b.lectures[i]!.rejeter(injoignable());
    await attendre();
  }
  expect(b.lectures).toHaveLength(n + 1);
  expect(b.compte.enCours).toBe(1);
}

describe("T220 QA : vieilles minuteries relancées pendant les lectures en cours", () => {
  it("trois échecs de suite, toutes les minuteries relancées pendant chaque lecture : jamais deux lectures en même temps", async () => {
    const b = bancSynchrone();
    await demarrerPuisEchouer(b, 3);
    expect(lireEtat).toHaveBeenCalledTimes(1 + 4);
    expect(b.delais).toEqual([30_000, 30_000, 30_000, 30_000]);
    expect(b.compte.auPlus).toBe(1);
    expect(avertissements).toHaveLength(1); // celui du démarrage seulement
    expect(journal).toEqual([]);
  });

  it("la lecture suivante part bien après chaque échec (la voie n'est pas bloquée par une relance ignorée)", async () => {
    const b = bancSynchrone();
    await demarrerPuisEchouer(b, 2);
    b.lectures[2]!.resoudre({ status: "current" });
    await attendre();
    expect(journal).toEqual([startup.DATABASE_BACK_MESSAGE]);
    await b.relancerTout();
    expect(lireEtat).toHaveBeenCalledTimes(1 + 3);
    expect(b.compte.auPlus).toBe(1);
    expect(b.compte.enCours).toBe(0);
    expect(place()?.stop).toBeNull();
    expect(startup.stopDatabaseRecheck()).toBe(false);
  });
});

describe("T220 QA : arrêt pendant une lecture suspendue (minuterie synchrone)", () => {
  it("après deux relances, arrêt puis base « en retard » : ni arrêt du serveur, ni message, ni nouvelle lecture", async () => {
    const b = bancSynchrone();
    await demarrerPuisEchouer(b, 2);
    expect(startup.stopDatabaseRecheck()).toBe(true);
    expect(startup.stopDatabaseRecheck()).toBe(false);
    b.lectures[2]!.resoudre({ status: "late", missing: 3 });
    await attendre();
    await b.relancerTout();
    expect(b.exit).not.toHaveBeenCalled();
    expect(erreurs).toEqual([]);
    expect(journal).toEqual([]);
    expect(avertissements).toHaveLength(1);
    expect(lireEtat).toHaveBeenCalledTimes(1 + 3);
    expect(b.delais).toHaveLength(3);
    expect(place()?.stop).toBeNull();
  });

  it("arrêt, puis la lecture suspendue finit injoignable : aucune nouvelle minuterie, aucune lecture", async () => {
    const b = bancSynchrone();
    await demarrerPuisEchouer(b, 1);
    startup.stopDatabaseRecheck();
    b.lectures[1]!.rejeter(injoignable());
    await attendre();
    await b.relancerTout();
    expect(b.delais).toHaveLength(2);
    expect(lireEtat).toHaveBeenCalledTimes(1 + 2);
    expect(b.compte.enCours).toBe(0);
    expect(avertissements).toHaveLength(1);
  });

  it("arrêt, puis la lecture suspendue finit sur une autre erreur : aucun avertissement de plus", async () => {
    const b = bancSynchrone();
    await demarrerPuisEchouer(b, 1);
    startup.stopDatabaseRecheck();
    b.lectures[1]!.rejeter(erreur("28P01"));
    await attendre();
    await b.relancerTout();
    expect(avertissements).toHaveLength(1);
    expect(lireEtat).toHaveBeenCalledTimes(1 + 2);
  });

  it("arrêt : la dernière minuterie posée est effacée", async () => {
    const b = bancSynchrone();
    await demarrerPuisEchouer(b, 1);
    expect(b.effacees).toHaveLength(0);
    startup.stopDatabaseRecheck();
    expect(b.effacees).toHaveLength(1);
  });

  it("arrêt puis relance (nouveau démarrage) : l'ancienne lecture qui finit ne pose rien et n'arrête pas la nouvelle", async () => {
    const a = bancSynchrone();
    await demarrerPuisEchouer(a, 1);
    const ancienne = a.lectures[1]!;
    // Nouveau démarrage (rechargement) : arrête l'ancienne relecture.
    const b = bancSynchrone();
    await startup.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    expect(b.lectures).toHaveLength(1);
    const delaisAvant = a.delais.length + b.delais.length;
    ancienne.rejeter(injoignable());
    await attendre();
    await a.relancerTout();
    expect(a.delais.length + b.delais.length).toBe(delaisAvant);
    expect(b.lectures).toHaveLength(1);
    // La nouvelle relecture continue seule.
    b.lectures[0]!.rejeter(injoignable());
    await attendre();
    expect(b.lectures).toHaveLength(2);
    await b.relancerTout();
    expect(b.lectures).toHaveLength(2);
    b.lectures[1]!.resoudre({ status: "late", missing: 1 });
    await attendre();
    expect(b.exit.mock.calls).toEqual([[1]]);
    expect(a.exit).not.toHaveBeenCalled();
    expect(erreurs).toEqual([`${RELECTURE_LATE} ${lateDatabaseMessage(1)}`]);
    expect(b.compte.auPlus).toBe(1);
    expect(place()?.stop).toBeNull();
  });
});

describe("T220 QA : la base revient après plusieurs relances synchrones", () => {
  it("« en retard » après trois échecs : exit(1) une seule fois, message de relecture, plus rien même si tout repart", async () => {
    const b = bancSynchrone();
    await demarrerPuisEchouer(b, 3);
    b.lectures[3]!.resoudre({ status: "late", missing: 4 });
    await attendre();
    await b.relancerTout();
    await b.relancerTout();
    expect(b.exit.mock.calls).toEqual([[1]]);
    expect(erreurs).toEqual([`${RELECTURE_LATE} ${lateDatabaseMessage(4)}`]);
    expect(journal).toEqual([]);
    expect(lireEtat).toHaveBeenCalledTimes(1 + 4);
    expect(b.compte.auPlus).toBe(1);
    expect(place()?.stop).toBeNull();
    expect(tout()).not.toMatch(SECRETS);
  });

  it("« plus récente » après deux échecs : un avertissement de relecture, pas d'arrêt, pas de « à jour », plus rien", async () => {
    const b = bancSynchrone();
    await demarrerPuisEchouer(b, 2);
    b.lectures[2]!.resoudre({ status: "newer" });
    await attendre();
    await b.relancerTout();
    expect(b.exit).not.toHaveBeenCalled();
    expect(avertissements.slice(1)).toEqual([RELECTURE_NEWER]);
    expect(journal).toEqual([]);
    expect(erreurs).toEqual([]);
    expect(lireEtat).toHaveBeenCalledTimes(1 + 3);
    expect(b.compte.auPlus).toBe(1);
    expect(startup.stopDatabaseRecheck()).toBe(false);
    expect(tout()).not.toMatch(SECRETS);
  });

  it("autre erreur après deux échecs : un seul avertissement de plus, sans secret, plus aucune lecture", async () => {
    const b = bancSynchrone();
    await demarrerPuisEchouer(b, 2);
    b.lectures[2]!.rejeter(erreur("28P01"));
    await attendre();
    await b.relancerTout();
    await b.relancerTout();
    expect(avertissements).toHaveLength(2);
    expect(avertissements[1]!.endsWith(FIN_AUTRE_ERREUR)).toBe(true);
    expect(lireEtat).toHaveBeenCalledTimes(1 + 3);
    expect(b.delais).toHaveLength(3);
    expect(place()?.stop).toBeNull();
    expect(tout()).not.toMatch(SECRETS);
  });
});
