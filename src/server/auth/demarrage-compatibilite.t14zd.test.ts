// T14zd : au démarrage de l'app, une base qui gêne la recherche de la
// médiathèque donne une ligne d'avertissement par problème, jamais un arrêt.
// L'état de la base PostgreSQL est simulé (même banc que demarrage-base.t63).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseProblems } from "@/server/db/compatibility";
import type { PostgresDatabaseState } from "@/server/db/migration-state";
import { exitOnOutdatedDatabase } from "./startup";

const lireEtat = vi.hoisted(() => vi.fn<(url: string, timeoutMs?: number) => Promise<PostgresDatabaseState>>());
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: lireEtat,
}));

const URL_PG = "postgres://gerant_base:Mdp-Factice@hote.example.com:5432/tevee";
const MAUVAISE = databaseProblems({ version: "120000", encoding: "LATIN1", ctype: "C" });

let erreurs: string[];
let avertissements: string[];
beforeEach(() => {
  erreurs = [];
  avertissements = [];
  lireEtat.mockReset();
  vi.spyOn(console, "error").mockImplementation((m) => void erreurs.push(String(m)));
  vi.spyOn(console, "warn").mockImplementation((m) => void avertissements.push(String(m)));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function verifier() {
  const exit = vi.fn();
  await exitOnOutdatedDatabase(exit, undefined, { totalMs: 200, attemptMs: 50, pauseMs: 20 });
  return exit;
}

describe("démarrage de l'app et compatibilité de la base", () => {
  beforeEach(() => vi.stubEnv("DATABASE_URL", URL_PG));

  it("trois problèmes : trois lignes claires, l'app démarre (pas d'arrêt, pas d'erreur)", async () => {
    lireEtat.mockResolvedValue({ status: "current", compatibility: { ok: true, problems: MAUVAISE } });
    expect(await verifier()).not.toHaveBeenCalled();
    expect(erreurs).toEqual([]);
    expect(avertissements).toHaveLength(3);
    expect(avertissements[0]).toBe(
      "Attention\u00a0: PostgreSQL 12\u00a0: la recherche de la médiathèque ne marchera pas, passez à PostgreSQL 13 ou plus.",
    );
    expect(avertissements[1]).toMatch(/^Attention\u00a0: base en LATIN1 et non en UTF8\u00a0: /);
    expect(avertissements[2]).toMatch(/^Attention\u00a0: base avec LC_CTYPE « C »\u00a0: .*« CRÈME » ne trouve pas « Crème »/);
  });

  it("tout va bien : rien d'écrit", async () => {
    lireEtat.mockResolvedValue({ status: "current", compatibility: { ok: true, problems: [] } });
    expect(await verifier()).not.toHaveBeenCalled();
    expect([...erreurs, ...avertissements]).toEqual([]);
  });

  it("base plus récente et un problème : les deux avertissements, démarrage", async () => {
    lireEtat.mockResolvedValue({ status: "newer", compatibility: { ok: true, problems: [{ kind: "uppercase", setting: "POSIX" }] } });
    expect(await verifier()).not.toHaveBeenCalled();
    expect(avertissements).toHaveLength(2);
    expect(avertissements[1]).toMatch(/LC_CTYPE « POSIX »/);
  });

  it("lecture des réglages en panne : une seule ligne, sans le message d'origine, démarrage", async () => {
    const error = Object.assign(new Error(`refus sur ${URL_PG}`), { code: "42501" });
    lireEtat.mockResolvedValue({ status: "current", compatibility: { ok: false, error } });
    expect(await verifier()).not.toHaveBeenCalled();
    expect(erreurs).toEqual([]);
    expect(avertissements).toHaveLength(1);
    expect(avertissements[0]).toMatch(/^Attention\u00a0: impossible de vérifier que la base convient à la recherche de la médiathèque\u00a0: droits insuffisants \(code 42501\)/);
    expect(avertissements[0]).not.toMatch(/Mdp-Factice|gerant_base|hote\.example/);
  });

  it("base en retard : arrêt comme avant (T63), sans les lignes de compatibilité en plus", async () => {
    lireEtat.mockResolvedValue({ status: "late", missing: 1, compatibility: { ok: true, problems: MAUVAISE } });
    expect((await verifier()).mock.calls).toEqual([[1]]);
    expect(avertissements).toEqual([]);
  });

  it("PGlite : aucune lecture, rien d'écrit", async () => {
    vi.stubEnv("DATABASE_URL", "pglite:memory");
    expect(await verifier()).not.toHaveBeenCalled();
    expect(lireEtat).not.toHaveBeenCalled();
    expect(avertissements).toEqual([]);
  });

  it("instrumentation de Next : l'app démarre avec une base incompatible (aucun arrêt, une ligne par problème)", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", "q".repeat(16) + "r".repeat(16));
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    lireEtat.mockResolvedValue({ status: "current", compatibility: { ok: true, problems: MAUVAISE } });
    const exit = vi.fn();
    const { register } = await import("@/instrumentation");
    await register(exit);
    expect(exit).not.toHaveBeenCalled();
    expect(erreurs).toEqual([]);
    expect(avertissements.filter((m) => /médiathèque/.test(m))).toHaveLength(3);
  });
});
