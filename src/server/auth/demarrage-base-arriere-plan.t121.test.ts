// T121 : app démarrée alors que PostgreSQL ne répondait pas → la base est
// relue en arrière-plan jusqu'à ce qu'elle réponde, avec le même refus qu'au
// démarrage si elle revient en retard. Lecture de la base et minuterie simulées.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseProblems } from "@/server/db/compatibility";
import { NEWER_DATABASE_MESSAGE, type PostgresDatabaseState } from "@/server/db/migration-state";
import {
  DATABASE_BACK_MESSAGE,
  DATABASE_RECHECK,
  DATABASE_STARTUP_RETRY,
  type DatabaseRecheck,
  exitOnOutdatedDatabase,
  stopDatabaseRecheck,
} from "./startup";

const lireEtat = vi.hoisted(() => vi.fn<(url: string, timeoutMs?: number) => Promise<PostgresDatabaseState>>());
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: lireEtat,
}));

const URL_PG = "postgres://gerant_base:Mdp-Factice@hote.example.com:5432/tevee";
const SECRETS = /Mdp-Factice|gerant_base|hote\.example/;
const injoignable = () => Object.assign(new Error(`connect ECONNREFUSED ${URL_PG}`), { code: "ECONNREFUSED" });
const refus = () => Object.assign(new Error(`mot de passe refusé pour gerant_base sur ${URL_PG}`), { code: "28P01" });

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
  vi.stubEnv("DATABASE_URL", URL_PG);
});
afterEach(() => {
  stopDatabaseRecheck();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type FausseMinuterie = { run: () => void; ms: number; unref: ReturnType<typeof vi.fn<() => void>>; effacee: boolean };

/** Minuterie simulée : rien ne part tout seul, `relire()` déclenche la dernière posée. */
function banc() {
  const posees: FausseMinuterie[] = [];
  const recheck: DatabaseRecheck = {
    intervalMs: 30_000,
    attemptMs: 50,
    log: (m) => void journal.push(m),
    setTimer: (run, ms) => {
      const minuterie: FausseMinuterie = { run, ms, unref: vi.fn<() => void>(), effacee: false };
      posees.push(minuterie);
      return minuterie;
    },
    clearTimer: (t) => void ((t as FausseMinuterie).effacee = true),
  };
  const exit = vi.fn();
  const attendre = () => new Promise((resolve) => setImmediate(resolve));
  return {
    posees,
    exit,
    recheck,
    /** Démarrage court (un seul essai) : la base ne répond pas. */
    demarrer: (retry = { totalMs: 0, attemptMs: 50, pauseMs: 20 }) => exitOnOutdatedDatabase(exit, undefined, retry, recheck),
    relire: async () => {
      posees.at(-1)!.run();
      await attendre();
      await attendre();
    },
  };
}

const tousLesMessages = () => [...erreurs, ...avertissements, ...journal].join("\n");

describe("base injoignable au démarrage, relue en arrière-plan", () => {
  it("démarrage inchangé (essais bornés, puis la main est rendue) ; une minuterie unref de 30 s, silencieuse tant que la base ne répond pas", async () => {
    const b = banc();
    lireEtat.mockRejectedValue(injoignable());
    await b.demarrer({ totalMs: 200, attemptMs: 50, pauseMs: 20 });
    expect(lireEtat.mock.calls.length).toBeGreaterThan(1);
    expect(b.exit).not.toHaveBeenCalled();
    expect(avertissements).toHaveLength(1);
    expect(avertissements[0]).toMatch(/ne répond pas.*Le serveur démarre quand même\. La base sera revérifiée en arrière-plan/);
    expect(b.posees).toHaveLength(1);
    expect(b.posees[0]!.ms).toBe(30_000);
    expect(b.posees[0]!.unref).toHaveBeenCalledTimes(1);

    lireEtat.mockClear();
    await b.relire();
    await b.relire();
    expect(lireEtat.mock.calls).toEqual([
      [URL_PG, 50],
      [URL_PG, 50],
    ]);
    expect(b.posees).toHaveLength(3);
    expect(b.posees.every((t) => t.unref.mock.calls.length === 1)).toBe(true);
    expect(avertissements).toHaveLength(1);
    expect([...erreurs, ...journal]).toEqual([]);
    expect(tousLesMessages()).not.toMatch(SECRETS);
  });

  it("puis à jour : une ligne « répond de nouveau », plus aucune lecture", async () => {
    const b = banc();
    lireEtat.mockRejectedValueOnce(injoignable()).mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "current" });
    await b.demarrer();
    await b.relire();
    expect(journal).toEqual([]);
    await b.relire();
    expect(journal).toEqual([DATABASE_BACK_MESSAGE]);
    expect(b.exit).not.toHaveBeenCalled();
    expect(b.posees).toHaveLength(2);
    expect(stopDatabaseRecheck()).toBe(false);
    b.posees.at(-1)!.run(); // une minuterie qui partirait quand même : rien
    expect(lireEtat).toHaveBeenCalledTimes(3);
  });

  it("puis en retard : même message qu'au démarrage, arrêt code 1, plus aucune lecture", async () => {
    const b = banc();
    lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "late", missing: 2 });
    await b.demarrer();
    expect(b.exit).not.toHaveBeenCalled();
    await b.relire();
    expect(b.exit.mock.calls).toEqual([[1]]);
    expect(erreurs).toEqual([
      "La base de données répond de nouveau, mais le serveur s'arrête. La base de données est en retard sur cette version de l'application " +
        "(2 mises à jour n'ont pas été appliquées). Dans le dossier de l'application, lancez « npm run db:migrate », puis recommencez.",
    ]);
    expect(journal).toEqual([]);
    expect(b.posees).toHaveLength(1);
    expect(stopDatabaseRecheck()).toBe(false);
    expect(tousLesMessages()).not.toMatch(SECRETS);
  });

  it("puis plus récente : l'avertissement habituel, précédé de « répond de nouveau » (T170), pas d'arrêt", async () => {
    const b = banc();
    lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "newer" });
    await b.demarrer();
    await b.relire();
    expect(b.exit).not.toHaveBeenCalled();
    expect(avertissements.slice(1)).toEqual([`La base de données répond de nouveau. Attention\u00a0: ${NEWER_DATABASE_MESSAGE}`]);
    expect(erreurs).toEqual([]);
    expect(b.posees).toHaveLength(1);
  });

  it("puis à jour mais peu compatible (T14zd) : une ligne par problème, comme au démarrage", async () => {
    const b = banc();
    const problems = databaseProblems({ version: "120000", encoding: "LATIN1", ctype: "C" });
    lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "current", compatibility: { ok: true, problems } });
    await b.demarrer();
    await b.relire();
    expect(b.exit).not.toHaveBeenCalled();
    expect(avertissements.slice(1)).toHaveLength(3);
    expect(avertissements[1]).toMatch(/^Attention\u00a0: PostgreSQL 12\u00a0: la recherche de la médiathèque ne marchera pas/);
    expect(journal).toEqual([DATABASE_BACK_MESSAGE]);
  });

  it("autre erreur pendant les essais : un seul avertissement sans l'adresse, puis plus aucun essai", async () => {
    const b = banc();
    lireEtat.mockRejectedValueOnce(injoignable()).mockRejectedValue(refus());
    await b.demarrer();
    await b.relire();
    expect(avertissements).toHaveLength(2);
    expect(avertissements[1]).toBe(
      "Attention\u00a0: impossible de vérifier que la base est à jour, PostgreSQL refuse la connexion (code 28P01). " +
        "Vérifiez l'utilisateur et le mot de passe dans DATABASE_URL. La vérification en arrière-plan s'arrête.",
    );
    expect(b.exit).not.toHaveBeenCalled();
    expect(b.posees).toHaveLength(1);
    expect(stopDatabaseRecheck()).toBe(false);
    expect(lireEtat).toHaveBeenCalledTimes(2);
    expect(tousLesMessages()).not.toMatch(SECRETS);
  });

  it("lecture lente : jamais deux lectures en même temps, la minuterie suivante attend la fin", async () => {
    const b = banc();
    let repondre: (erreur: Error) => void = () => {};
    lireEtat.mockRejectedValueOnce(injoignable()).mockImplementationOnce(() => new Promise((_, reject) => (repondre = reject)));
    await b.demarrer();
    await b.relire();
    expect(lireEtat).toHaveBeenCalledTimes(2);
    expect(b.posees).toHaveLength(1);
    b.posees[0]!.run(); // la même minuterie qui repartirait pendant la lecture
    expect(lireEtat).toHaveBeenCalledTimes(2);
    lireEtat.mockRejectedValue(injoignable());
    repondre(injoignable());
    await new Promise((resolve) => setImmediate(resolve));
    expect(b.posees).toHaveLength(2);
    await b.relire();
    expect(lireEtat).toHaveBeenCalledTimes(3);
  });

  it("arrêt demandé pendant une lecture : son résultat est ignoré", async () => {
    const b = banc();
    let repondre: (etat: PostgresDatabaseState) => void = () => {};
    lireEtat.mockRejectedValueOnce(injoignable()).mockImplementationOnce(() => new Promise((resolve) => (repondre = resolve)));
    await b.demarrer();
    b.posees[0]!.run();
    expect(stopDatabaseRecheck()).toBe(true);
    repondre({ status: "late", missing: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(b.exit).not.toHaveBeenCalled();
    expect(erreurs).toEqual([]);
    expect(b.posees).toHaveLength(1);
  });

  it("un nouveau démarrage remplace la relecture précédente (une seule à la fois) ; arrêt : minuterie effacée", async () => {
    const b = banc();
    lireEtat.mockRejectedValue(injoignable());
    await b.demarrer();
    await b.demarrer();
    expect(b.posees).toHaveLength(2);
    expect(b.posees[0]!.effacee).toBe(true);
    expect(b.posees[1]!.effacee).toBe(false);
    expect(stopDatabaseRecheck()).toBe(true);
    expect(b.posees[1]!.effacee).toBe(true);
    expect(stopDatabaseRecheck()).toBe(false);
  });

  it("vraie minuterie par défaut : unref (ne retient pas le processus), réglages par défaut raisonnables", async () => {
    const pose = vi.spyOn(globalThis, "setTimeout");
    lireEtat.mockRejectedValue(injoignable());
    await exitOnOutdatedDatabase(vi.fn(), undefined, { totalMs: 0, attemptMs: 50, pauseMs: 20 }, { intervalMs: 60_000, attemptMs: 50 });
    expect(pose).toHaveBeenCalledTimes(1);
    expect(pose.mock.calls[0]![1]).toBe(60_000);
    expect((pose.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
    expect(stopDatabaseRecheck()).toBe(true);
    expect(DATABASE_RECHECK.intervalMs).toBe(30_000);
    expect(DATABASE_RECHECK.attemptMs).toBeLessThanOrEqual(DATABASE_STARTUP_RETRY.attemptMs);
  });
});

describe("aucune minuterie hors du cas « injoignable au démarrage »", () => {
  it.each<[string, PostgresDatabaseState]>([
    ["à jour", { status: "current" }],
    ["plus récente", { status: "newer" }],
    ["en retard", { status: "late", missing: 1 }],
  ])("base joignable dès le départ (%s)", async (_nom, etat) => {
    const b = banc();
    lireEtat.mockResolvedValue(etat);
    await b.demarrer();
    expect(lireEtat).toHaveBeenCalledTimes(1);
    expect(b.posees).toEqual([]);
    expect(journal).toEqual([]);
    expect(stopDatabaseRecheck()).toBe(false);
  });

  it.each(["", "pglite:memory", "pglite:./.pglite/dev"])("PGlite ou pas de DATABASE_URL (%j)", async (url) => {
    vi.stubEnv("DATABASE_URL", url);
    const b = banc();
    await b.demarrer();
    expect(lireEtat).not.toHaveBeenCalled();
    expect(b.posees).toEqual([]);
    expect(stopDatabaseRecheck()).toBe(false);
  });

  it("autre erreur au démarrage (mot de passe refusé) : avertissement d'avant, pas de relecture", async () => {
    const b = banc();
    lireEtat.mockRejectedValue(refus());
    await b.demarrer();
    expect(avertissements).toHaveLength(1);
    expect(avertissements[0]).toMatch(/mot de passe.*Le serveur démarre quand même\.$/);
    expect(b.posees).toEqual([]);
    expect(stopDatabaseRecheck()).toBe(false);
  });

  it("sans `recheck` (appel d'avant T121) : base injoignable, aucune minuterie, message d'avant", async () => {
    const pose = vi.spyOn(globalThis, "setTimeout");
    lireEtat.mockRejectedValue(injoignable());
    await exitOnOutdatedDatabase(vi.fn(), undefined, { totalMs: 0, attemptMs: 50, pauseMs: 20 });
    expect(pose).not.toHaveBeenCalled();
    expect(avertissements[0]).toMatch(/Le serveur démarre quand même\.$/);
    expect(stopDatabaseRecheck()).toBe(false);
  });
});

describe("instrumentation de Next", () => {
  async function enregistrer() {
    const env = {
      NEXT_RUNTIME: "nodejs",
      NEXT_PHASE: "phase-production-server",
      NODE_ENV: "production",
      BETTER_AUTH_SECRET: "s".repeat(32),
      BETTER_AUTH_URL: "https://ecrans.example.com",
      TRUSTED_PROXY_HOPS: "1",
      XIBO_CLIENT_SECRET: "",
    };
    for (const [cle, valeur] of Object.entries(env)) vi.stubEnv(cle, valeur);
    const exit = vi.fn();
    const { register } = await import("@/instrumentation");
    return { exit, demarrage: register(exit) };
  }

  it("base injoignable : démarrage en 10 s comme avant, puis relue toutes les 30 s ; revenue en retard → arrêt", async () => {
    const infos: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m) => void infos.push(String(m)));
    let averti = 0;
    vi.spyOn(console, "warn").mockImplementation((m) => {
      avertissements.push(String(m));
      averti = Date.now();
    });
    vi.useFakeTimers();
    const debut = Date.now();
    lireEtat.mockRejectedValue(injoignable());
    const { exit, demarrage } = await enregistrer();
    await vi.advanceTimersByTimeAsync(DATABASE_STARTUP_RETRY.totalMs);
    await demarrage;
    expect(averti - debut).toBeLessThanOrEqual(DATABASE_STARTUP_RETRY.totalMs);
    expect(avertissements.filter((m) => /revérifiée en arrière-plan/.test(m))).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    const essais = lireEtat.mock.calls.length;

    await vi.advanceTimersByTimeAsync(averti + 30_000 - Date.now() - 1);
    expect(lireEtat).toHaveBeenCalledTimes(essais);
    await vi.advanceTimersByTimeAsync(1);
    expect(lireEtat).toHaveBeenCalledTimes(essais + 1);
    expect(vi.getTimerCount()).toBe(1);

    lireEtat.mockResolvedValue({ status: "late", missing: 1 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(exit.mock.calls).toEqual([[1]]);
    expect(erreurs).toHaveLength(1);
    expect(erreurs[0]).toMatch(/répond de nouveau, mais le serveur s'arrête.*1 mise à jour n'a pas été appliquée/);
    expect(vi.getTimerCount()).toBe(0);
    expect(infos).toEqual([]);
    expect(tousLesMessages()).not.toMatch(SECRETS);
  });

  it("base injoignable puis à jour : une ligne au journal, plus de minuterie", async () => {
    const infos: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m) => void infos.push(String(m)));
    vi.useFakeTimers();
    lireEtat.mockRejectedValue(injoignable());
    const { exit, demarrage } = await enregistrer();
    await vi.advanceTimersByTimeAsync(DATABASE_STARTUP_RETRY.totalMs);
    await demarrage;
    lireEtat.mockResolvedValue({ status: "current" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(infos).toEqual([DATABASE_BACK_MESSAGE]);
    expect(exit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
