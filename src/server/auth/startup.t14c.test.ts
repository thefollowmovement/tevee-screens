// T14c — au démarrage du serveur Next (instrumentation) : DATABASE_URL
// obligatoire en production et de forme acceptée, XIBO_CLIENT_SECRET assez
// long s'il est renseigné. Messages clairs, sans mot de passe ni secret.
import { afterEach, describe, expect, it, vi } from "vitest";

// T63 : au démarrage, l'app vérifie aussi que la base PostgreSQL est à jour
// (testé dans migration-etat.t63.test.ts). Ici aucune base n'écoute : réponse
// « à jour », pour ne pas attendre les essais de connexion.
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: async () => ({ status: "current" }),
}));

const SECRET = "s".repeat(32);
const MOT_DE_PASSE = "MotDePasse-Factice-42";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function demarrer(nodeEnv: string, env: Record<string, string>) {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NEXT_PHASE", "phase-production-server");
  vi.stubEnv("NODE_ENV", nodeEnv);
  vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
  vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
  vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("XIBO_CLIENT_SECRET", "");
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const exit = vi.fn();
  const { register } = await import("@/instrumentation");
  await register(exit);
  return { exit, errors: error.mock.calls.map((c) => String(c[0])).join("\n") };
}

describe("démarrage : DATABASE_URL", () => {
  it("production sans DATABASE_URL : arrêt avec un message clair", async () => {
    const { exit, errors } = await demarrer("production", {});
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toMatch(/le serveur ne démarre pas\u00a0: DATABASE_URL manquant/);
  });

  it("production avec une adresse PostgreSQL : démarre", async () => {
    const { exit } = await demarrer("production", {
      DATABASE_URL: `postgres://tevee:${MOT_DE_PASSE}@localhost:5432/tevee`,
    });
    expect(exit).not.toHaveBeenCalled();
  });

  it("production avec une base PGlite sur disque (tests de bout en bout) : démarre", async () => {
    const { exit } = await demarrer("production", { DATABASE_URL: "pglite:./.pglite/e2e" });
    expect(exit).not.toHaveBeenCalled();
  });

  it.each(["pglite:", "pglite:memory"])("production avec une base PGlite en mémoire (%j) : arrêt avec un message clair", async (valeur) => {
    const { exit, errors } = await demarrer("production", { DATABASE_URL: valeur });
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toMatch(/le serveur ne démarre pas\u00a0: DATABASE_URL\u00a0: base en mémoire refusée en production/);
  });

  it("adresse d'un autre type : arrêt, sans recopier le mot de passe", async () => {
    const { exit, errors } = await demarrer("production", {
      DATABASE_URL: `mysql://tevee:${MOT_DE_PASSE}@localhost/tevee`,
    });
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toMatch(/postgres:\/\/, postgresql:\/\/ ou pglite:/);
    expect(errors).not.toContain(MOT_DE_PASSE);
  });
});

describe("démarrage : XIBO_CLIENT_SECRET", () => {
  const base = { DATABASE_URL: "postgres://tevee@localhost:5432/tevee" };

  it("secret trop court : arrêt sans afficher le secret", async () => {
    const { exit, errors } = await demarrer("production", { ...base, XIBO_CLIENT_SECRET: "Court#Secret" });
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toMatch(/XIBO_CLIENT_SECRET est trop court/);
    expect(errors).not.toContain("Court#Secret");
  });

  it("secret assez long : démarre ; secret absent : le serveur démarre (Xibo vérifié au premier appel)", async () => {
    expect((await demarrer("production", { ...base, XIBO_CLIENT_SECRET: "x".repeat(40) })).exit).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect((await demarrer("production", base)).exit).not.toHaveBeenCalled();
  });
});
