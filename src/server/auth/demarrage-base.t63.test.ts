// T63 : démarrage de l'app (instrumentation) selon l'état de la base, et
// garde-fous de `create-admin`. L'état de la base PostgreSQL est simulé.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseConfigError } from "@/server/db/database-url";
import { NEWER_DATABASE_MESSAGE, type MigrationState } from "@/server/db/migration-state";
import { checkAdminDatabase, createAdmin } from "./bootstrap";
import { DATABASE_STARTUP_RETRY, exitOnOutdatedDatabase } from "./startup";

const lireEtat = vi.hoisted(() => vi.fn<(url: string, timeoutMs?: number) => Promise<MigrationState>>());
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: lireEtat,
}));

const URL_PG = "postgres://gerant_base:Mdp-Factice@hote.example.com:5432/tevee";
const SECRETS = /Mdp-Factice|gerant_base|hote\.example/;
const injoignable = () => Object.assign(new Error(`connect ECONNREFUSED ${URL_PG}`), { code: "ECONNREFUSED" });

let erreurs: string[];
let avertissements: string[];
beforeEach(() => {
  erreurs = [];
  avertissements = [];
  lireEtat.mockReset();
  vi.spyOn(console, "error").mockImplementation((m) => void erreurs.push(String(m)));
  vi.spyOn(console, "warn").mockImplementation((m) => void avertissements.push(String(m)));
  vi.stubEnv("DATABASE_URL", URL_PG);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const COURT = { totalMs: 200, attemptMs: 50, pauseMs: 20 };
async function verifier(retry = COURT) {
  const exit = vi.fn();
  await exitOnOutdatedDatabase(exit, undefined, retry);
  return exit;
}

describe("démarrage de l'app", () => {
  it("base en retard : arrêt code 1, message qui dit quoi faire", async () => {
    lireEtat.mockResolvedValue({ status: "late", missing: 2 });
    expect((await verifier()).mock.calls).toEqual([[1]]);
    expect(erreurs.join("\n")).toMatch(/ne démarre pas.*2 mises à jour.*npm run db:migrate/);
  });

  it("base à jour : démarre sans un mot", async () => {
    lireEtat.mockResolvedValue({ status: "current" });
    expect(await verifier()).not.toHaveBeenCalled();
    expect([...erreurs, ...avertissements]).toEqual([]);
  });

  it("base plus récente : avertissement seulement", async () => {
    lireEtat.mockResolvedValue({ status: "newer" });
    expect(await verifier()).not.toHaveBeenCalled();
    expect(avertissements).toEqual([`Attention\u00a0: ${NEWER_DATABASE_MESSAGE}`]);
  });

  it("base injoignable : plusieurs essais bornés, puis avertissement sans l'adresse et démarrage", async () => {
    lireEtat.mockImplementation(async () => Promise.reject(injoignable()));
    expect(await verifier()).not.toHaveBeenCalled();
    expect(lireEtat.mock.calls.length).toBeGreaterThan(1);
    expect(avertissements).toHaveLength(1);
    expect(avertissements[0]).toMatch(/ne répond pas.*démarre quand même/);
    expect(avertissements[0]).not.toMatch(SECRETS);
    expect(DATABASE_STARTUP_RETRY.totalMs).toBeLessThanOrEqual(10_000);
  });

  it("base joignable au 2e essai, en retard : arrêt", async () => {
    lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "late", missing: 1 });
    expect((await verifier({ ...COURT, totalMs: 5_000 })).mock.calls).toEqual([[1]]);
    expect(lireEtat).toHaveBeenCalledTimes(2);
  });

  it("mot de passe refusé : réessayer ne sert à rien, un seul essai, avertissement et démarrage", async () => {
    lireEtat.mockRejectedValue(Object.assign(new Error("gerant_base"), { code: "28P01" }));
    expect(await verifier()).not.toHaveBeenCalled();
    expect(lireEtat).toHaveBeenCalledTimes(1);
    expect(avertissements[0]).toMatch(/mot de passe/);
    expect(avertissements[0]).not.toMatch(SECRETS);
  });

  it.each(["", "pglite:memory", "pglite:./.pglite/dev"])("PGlite (%j) : rien n'est vérifié", async (url) => {
    vi.stubEnv("DATABASE_URL", url);
    expect(await verifier()).not.toHaveBeenCalled();
    expect(lireEtat).not.toHaveBeenCalled();
  });

  async function enregistrer(env: Record<string, string>) {
    const base = {
      NEXT_RUNTIME: "nodejs",
      NEXT_PHASE: "phase-production-server",
      NODE_ENV: "production",
      BETTER_AUTH_SECRET: "s".repeat(32),
      BETTER_AUTH_URL: "https://ecrans.example.com",
      TRUSTED_PROXY_HOPS: "1",
      XIBO_CLIENT_SECRET: "",
    };
    for (const [cle, valeur] of Object.entries({ ...base, ...env })) vi.stubEnv(cle, valeur);
    const exit = vi.fn();
    const { register } = await import("@/instrumentation");
    await register(exit);
    return exit;
  }

  it("instrumentation : arrêt si la base est en retard ; rien pendant `next build` ni si la configuration est refusée", async () => {
    lireEtat.mockResolvedValue({ status: "late", missing: 1 });
    expect((await enregistrer({})).mock.calls).toEqual([[1]]);
    expect(lireEtat).toHaveBeenCalledTimes(1);
    expect(await enregistrer({ NEXT_PHASE: "phase-production-build" })).not.toHaveBeenCalled();
    expect((await enregistrer({ BETTER_AUTH_SECRET: "court" })).mock.calls).toEqual([[1]]);
    expect(lireEtat).toHaveBeenCalledTimes(1);
  });
});

describe("create-admin", () => {
  const COMPTE = { email: "a@tevee.example.com", password: "mot-de-passe-solide-2026" };

  it.each([undefined, "", "pglite:memory"])("base en mémoire ou absente (%j) : refusée, avec quoi régler", async (url) => {
    for (const p of [checkAdminDatabase(url), createAdmin(url, COMPTE)]) {
      await expect(p).rejects.toBeInstanceOf(DatabaseConfigError);
      await expect(p).rejects.toThrow(/\.env\.local/);
    }
  });

  it("PostgreSQL en retard : renvoie vers db:migrate ; sans --force-postgres, refusé sans se connecter", async () => {
    lireEtat.mockResolvedValue({ status: "late", missing: 1 });
    await expect(checkAdminDatabase(URL_PG)).rejects.toThrow(/--force-postgres/);
    expect(lireEtat).not.toHaveBeenCalled();
    await expect(checkAdminDatabase(URL_PG, { forcePostgres: true })).rejects.toThrow(/npm run db:migrate/);
    await expect(createAdmin(URL_PG, COMPTE, { forcePostgres: true })).rejects.toThrow(/npm run db:migrate/);
  });

  it("PostgreSQL à jour ou plus récent, ou PGlite sur disque : accepté", async () => {
    lireEtat.mockResolvedValueOnce({ status: "current" }).mockResolvedValueOnce({ status: "newer" });
    await checkAdminDatabase(URL_PG, { forcePostgres: true });
    await checkAdminDatabase(URL_PG, { forcePostgres: true });
    await checkAdminDatabase("pglite:./.pglite/dev");
  });
});
