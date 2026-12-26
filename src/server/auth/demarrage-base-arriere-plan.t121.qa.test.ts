// T121 (QA) : cas limites de la relecture de la base en arrière-plan, avec une
// lecture de la base simulée. Les vrais sockets (port fermé, serveur muet,
// vrai PostgreSQL, processus à part) sont dans `demarrage-base-reel.t121.qa.test.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostgresDatabaseState } from "@/server/db/migration-state";
import {
  DATABASE_BACK_MESSAGE,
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

const URL_PG = "postgres://qa_gerant_t121:Secret-QA-T121@base-qa.example.com:6543/tevee_qa";
const SECRETS = /Secret-QA-T121|qa_gerant_t121|base-qa\.example|6543/;
const erreur = (code: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`échec ${code} pour ${URL_PG}`), { code, ...extra });
const injoignable = () => erreur("ECONNREFUSED");

let erreurs: string[];
let avertissements: string[];
let infos: string[];
beforeEach(() => {
  erreurs = [];
  avertissements = [];
  infos = [];
  lireEtat.mockReset();
  vi.spyOn(console, "error").mockImplementation((m) => void erreurs.push(String(m)));
  vi.spyOn(console, "warn").mockImplementation((m) => void avertissements.push(String(m)));
  vi.spyOn(console, "log").mockImplementation((m) => void infos.push(String(m)));
  vi.stubEnv("DATABASE_URL", URL_PG);
});
afterEach(() => {
  stopDatabaseRecheck();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const tout = () => [...erreurs, ...avertissements, ...infos].join("\n");
const COURT = { totalMs: 0, attemptMs: 50, pauseMs: 10 };
const RELECTURE: DatabaseRecheck = { intervalMs: 30_000, attemptMs: 3_000 };

describe("T121 QA : enchaînements pendant la relecture (vraie minuterie de Node, simulée par vitest)", () => {
  it("injoignable → socket absente (ENOENT connect) → autre erreur → base joignable : arrêt à l'autre erreur, la base revenue n'est jamais lue", async () => {
    vi.useFakeTimers();
    lireEtat
      .mockRejectedValueOnce(injoignable())
      .mockRejectedValueOnce(erreur("ENOENT", { syscall: "connect" }))
      .mockRejectedValueOnce(erreur("3D000"))
      .mockResolvedValue({ status: "late", missing: 4 });
    const exit = vi.fn();
    await exitOnOutdatedDatabase(exit, undefined, COURT, RELECTURE);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lireEtat).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lireEtat).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(lireEtat).toHaveBeenCalledTimes(3);
    expect(exit).not.toHaveBeenCalled();
    expect(avertissements).toHaveLength(2);
    expect(avertissements[1]).toMatch(/n'existe pas \(code 3D000\).*La vérification en arrière-plan s'arrête\.$/);
    expect(erreurs).toEqual([]);
    expect(infos).toEqual([]);
    expect(tout()).not.toMatch(SECRETS);
  });

  it("ENOENT sans « connect » (fichier manquant) pendant la relecture : autre erreur, arrêt", async () => {
    vi.useFakeTimers();
    lireEtat.mockRejectedValueOnce(injoignable()).mockRejectedValue(erreur("ENOENT", { syscall: "open" }));
    await exitOnOutdatedDatabase(vi.fn(), undefined, COURT, RELECTURE);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(avertissements[1]).toMatch(/fichier nécessaire est introuvable \(code ENOENT\).*s'arrête\.$/);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(lireEtat).toHaveBeenCalledTimes(2);
  });

  it("socket absente au démarrage (ENOENT connect) : relecture lancée, comme un refus de connexion", async () => {
    vi.useFakeTimers();
    lireEtat.mockRejectedValueOnce(erreur("ENOENT", { syscall: "connect" })).mockResolvedValue({ status: "current" });
    await exitOnOutdatedDatabase(vi.fn(), undefined, COURT, RELECTURE);
    expect(avertissements[0]).toMatch(/revérifiée en arrière-plan/);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(infos).toEqual([DATABASE_BACK_MESSAGE]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ENOENT sans « connect » au démarrage : pas de relecture", async () => {
    vi.useFakeTimers();
    lireEtat.mockRejectedValue(erreur("ENOENT"));
    await exitOnOutdatedDatabase(vi.fn(), undefined, COURT, RELECTURE);
    expect(avertissements).toHaveLength(1);
    expect(avertissements[0]).not.toMatch(/arrière-plan/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("hôte introuvable (ENOTFOUND, DNS en panne) : compté comme injoignable, relu jusqu'au retour", async () => {
    vi.useFakeTimers();
    lireEtat.mockRejectedValueOnce(erreur("ENOTFOUND")).mockRejectedValueOnce(erreur("EAI_AGAIN")).mockResolvedValue({ status: "current" });
    await exitOnOutdatedDatabase(vi.fn(), undefined, COURT, RELECTURE);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lireEtat).toHaveBeenCalledTimes(3);
    expect(infos).toEqual([DATABASE_BACK_MESSAGE]);
    expect(avertissements).toHaveLength(1);
    expect(tout()).not.toMatch(SECRETS);
  });

  it("erreur Drizzle enveloppée (code dans `cause`) pendant la relecture : lue comme injoignable", async () => {
    vi.useFakeTimers();
    const enveloppe = Object.assign(new Error(`Failed query ${URL_PG}`), { cause: injoignable() });
    lireEtat.mockRejectedValueOnce(injoignable()).mockRejectedValueOnce(enveloppe).mockResolvedValue({ status: "current" });
    await exitOnOutdatedDatabase(vi.fn(), undefined, COURT, RELECTURE);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lireEtat).toHaveBeenCalledTimes(3);
    expect(infos).toEqual([DATABASE_BACK_MESSAGE]);
  });

  it.each<[string, unknown]>([
    ["une chaîne", "boum"],
    ["null", null],
    ["un objet dont la lecture lève", new Proxy({}, { get: () => { throw new Error(URL_PG); } })],
  ])("erreur bizarre pendant la relecture (%s) : un avertissement, arrêt, aucune promesse rejetée", async (_nom, bizarre) => {
    vi.useFakeTimers();
    const rejets: unknown[] = [];
    const surRejet = (raison: unknown) => void rejets.push(raison);
    process.on("unhandledRejection", surRejet);
    try {
      lireEtat.mockRejectedValueOnce(injoignable()).mockRejectedValueOnce(bizarre);
      await exitOnOutdatedDatabase(vi.fn(), undefined, COURT, RELECTURE);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(avertissements).toHaveLength(2);
      expect(avertissements[1]).toMatch(/La vérification en arrière-plan s'arrête\.$/);
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(rejets).toEqual([]);
      expect(tout()).not.toMatch(SECRETS);
    } finally {
      process.off("unhandledRejection", surRejet);
    }
  });
});

describe("T121 QA : `exit` qui ne termine pas le processus", () => {
  it("base revenue en retard, exit sans effet : un seul exit(1), un seul message, plus aucune lecture pendant une heure", async () => {
    vi.useFakeTimers();
    lireEtat.mockRejectedValueOnce(injoignable()).mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "late", missing: 1 });
    const exit = vi.fn();
    await exitOnOutdatedDatabase(exit, undefined, COURT, RELECTURE);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(lireEtat).toHaveBeenCalledTimes(3);
    expect(exit.mock.calls).toEqual([[1]]);
    expect(erreurs).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(stopDatabaseRecheck()).toBe(false);
  });

  it("exit qui lève (process.exit simulé) : pas de promesse rejetée, plus aucune lecture", async () => {
    vi.useFakeTimers();
    const rejets: unknown[] = [];
    const surRejet = (raison: unknown) => void rejets.push(raison);
    process.on("unhandledRejection", surRejet);
    try {
      lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "late", missing: 2 });
      const exit = vi.fn(() => {
        throw new Error("process.exit appelé");
      });
      await exitOnOutdatedDatabase(exit, undefined, COURT, RELECTURE);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(exit).toHaveBeenCalledTimes(1);
      expect(lireEtat).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(rejets).toEqual([]);
    } finally {
      process.off("unhandledRejection", surRejet);
    }
  });

  it("un `warn` qui lève pendant la relecture (journal cassé) : pas de promesse rejetée, relecture arrêtée", async () => {
    vi.useFakeTimers();
    const rejets: unknown[] = [];
    const surRejet = (raison: unknown) => void rejets.push(raison);
    process.on("unhandledRejection", surRejet);
    try {
      let appels = 0;
      const warn = vi.fn(() => {
        if (++appels > 1) throw new Error("journal plein");
      });
      lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "newer" });
      await exitOnOutdatedDatabase(vi.fn(), warn, COURT, RELECTURE);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(lireEtat).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(rejets).toEqual([]);
    } finally {
      process.off("unhandledRejection", surRejet);
    }
  });
});

describe("T121 QA : rythme et délai par essai", () => {
  it("chaque relecture demande le délai de 3 s par essai, et la suivante part 30 s après la FIN de la précédente", async () => {
    vi.useFakeTimers();
    const debuts: number[] = [];
    lireEtat.mockRejectedValueOnce(injoignable()).mockImplementation(async (_url, ms) => {
      debuts.push(Date.now());
      await new Promise((resolve) => setTimeout(resolve, ms));
      throw erreur("ETIMEDOUT");
    });
    const t0 = Date.now();
    await exitOnOutdatedDatabase(vi.fn(), undefined, COURT, RELECTURE);
    await vi.advanceTimersByTimeAsync(3 * 33_000);
    expect(lireEtat.mock.calls.slice(1).every(([url, ms]) => url === URL_PG && ms === 3_000)).toBe(true);
    expect(debuts.map((d) => d - t0)).toEqual([30_000, 63_000, 96_000]);
    expect(vi.getTimerCount()).toBe(1); // à 99 s, la 3e lecture vient d'échouer : seule la suivante est posée
    expect(avertissements).toHaveLength(1);
  });

  it("une lecture qui ne répond jamais (promesse jamais tenue) : aucune deuxième lecture lancée à côté", async () => {
    vi.useFakeTimers();
    lireEtat.mockRejectedValueOnce(injoignable()).mockImplementation(() => new Promise<never>(() => {}));
    await exitOnOutdatedDatabase(vi.fn(), undefined, COURT, RELECTURE);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(lireEtat).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(stopDatabaseRecheck()).toBe(true);
  });
});

describe("T121 QA : instrumentation de Next (register)", () => {
  const ENV_PROD = {
    NEXT_RUNTIME: "nodejs",
    NEXT_PHASE: "phase-production-server",
    NODE_ENV: "production",
    BETTER_AUTH_SECRET: "q".repeat(32),
    BETTER_AUTH_URL: "https://ecrans.example.com",
    TRUSTED_PROXY_HOPS: "1",
    XIBO_CLIENT_SECRET: "",
  };
  const preparer = (env: Record<string, string> = {}) => {
    for (const [cle, valeur] of Object.entries({ ...ENV_PROD, ...env })) vi.stubEnv(cle, valeur);
  };

  it("register() appelé deux fois de suite (rechargement) : une seule minuterie de relecture", async () => {
    vi.useFakeTimers();
    preparer();
    lireEtat.mockRejectedValue(injoignable());
    const { register } = await import("@/instrumentation");
    const exit = vi.fn();
    const premier = register(exit);
    await vi.advanceTimersByTimeAsync(DATABASE_STARTUP_RETRY.totalMs);
    await premier;
    const second = register(exit);
    await vi.advanceTimersByTimeAsync(DATABASE_STARTUP_RETRY.totalMs);
    await second;
    expect(vi.getTimerCount()).toBe(1);
    const avant = lireEtat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lireEtat.mock.calls.length).toBe(avant + 1);
    expect(exit).not.toHaveBeenCalled();
  });

  it("deux register() en même temps (le second pendant les essais du premier) : une seule minuterie à la fin", async () => {
    vi.useFakeTimers();
    preparer();
    lireEtat.mockRejectedValue(injoignable());
    const { register } = await import("@/instrumentation");
    const exit = vi.fn();
    const a = register(exit);
    await vi.advanceTimersByTimeAsync(3_000);
    const b = register(exit);
    await vi.advanceTimersByTimeAsync(DATABASE_STARTUP_RETRY.totalMs + 5_000);
    await Promise.all([a, b]);
    expect(vi.getTimerCount()).toBe(1);
    lireEtat.mockResolvedValue({ status: "current" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(infos).toEqual([DATABASE_BACK_MESSAGE]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["pglite:memory", "pglite:./.pglite/qa-t121"])("production avec PGlite (%j) : aucune lecture, aucune minuterie", async (url) => {
    vi.useFakeTimers();
    preparer({ DATABASE_URL: url });
    const { register } = await import("@/instrumentation");
    const exit = vi.fn();
    await register(exit);
    expect(lireEtat).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(stopDatabaseRecheck()).toBe(false);
  });

  it("production sans DATABASE_URL : refus de la configuration, aucune lecture, aucune minuterie", async () => {
    vi.useFakeTimers();
    preparer({ DATABASE_URL: "" });
    const { register } = await import("@/instrumentation");
    const exit = vi.fn();
    await register(exit);
    expect(exit.mock.calls).toEqual([[1]]);
    expect(lireEtat).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("développement sans DATABASE_URL : aucune lecture, aucune minuterie", async () => {
    vi.useFakeTimers();
    preparer({ NODE_ENV: "development", DATABASE_URL: "" });
    const { register } = await import("@/instrumentation");
    await register(vi.fn());
    expect(lireEtat).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("phase de construction ou autre moteur que Node : rien du tout, même base injoignable", async () => {
    vi.useFakeTimers();
    lireEtat.mockRejectedValue(injoignable());
    const { register } = await import("@/instrumentation");
    preparer({ NEXT_PHASE: "phase-production-build" });
    await register(vi.fn());
    preparer({ NEXT_RUNTIME: "edge" });
    await register(vi.fn());
    expect(lireEtat).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("autre erreur dès le démarrage (mot de passe refusé) via register : pas de relecture, message d'avant sans secret", async () => {
    vi.useFakeTimers();
    preparer();
    lireEtat.mockRejectedValue(erreur("28P01"));
    const { register } = await import("@/instrumentation");
    await register(vi.fn());
    expect(lireEtat).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(avertissements.at(-1)).toMatch(/Le serveur démarre quand même\.$/);
    expect(tout()).not.toMatch(SECRETS);
  });
});
