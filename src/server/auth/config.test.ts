// T04 (tour 2) : configuration de la connexion vérifiée au démarrage.
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertAuthConfig, authConfigWarnings, resolveBaseURL, resolveSecret, resolveTrustedProxyHops } from "./config";

// T63 : au démarrage, l'app vérifie aussi que la base PostgreSQL est à jour
// (testé dans migration-etat.t63.test.ts). Ici aucune base n'écoute : réponse
// « à jour », pour ne pas attendre les essais de connexion.
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: async () => ({ status: "current" }),
}));

const SECRET = "s".repeat(16) + "t".repeat(16);

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("BETTER_AUTH_URL", () => {
  it("production : https exigé", () => {
    expect(resolveBaseURL("https://ecrans.example.com/", "production", false)).toBe("https://ecrans.example.com");
    for (const value of [undefined, "", "http://ecrans.example.com", "pas une url", "ftp://x.example.com"]) {
      expect(() => resolveBaseURL(value, "production", false)).toThrow(/BETTER_AUTH_URL/);
    }
  });

  it("production : http seulement sur la machine même ET avec AUTORISER_HTTP_LOCAL=1 (tests de bout en bout)", () => {
    expect(() => resolveBaseURL("http://localhost:3106", "production", false)).toThrow(/https/);
    expect(resolveBaseURL("http://localhost:3106", "production", true)).toBe("http://localhost:3106");
    expect(resolveBaseURL("http://127.0.0.1:3106", "production", true)).toBe("http://127.0.0.1:3106");
    expect(() => resolveBaseURL("http://ecrans.example.com", "production", true)).toThrow(/https/);
    expect(() => resolveBaseURL("http://localhost.example.com", "production", true)).toThrow(/https/);
  });

  it("dev : http accepté, localhost:3000 par défaut", () => {
    expect(resolveBaseURL(undefined, "development", false)).toBe("http://localhost:3000");
    expect(resolveBaseURL("http://localhost:4000", "test", false)).toBe("http://localhost:4000");
  });
});

describe("TRUSTED_PROXY_HOPS", () => {
  it("0 par défaut, entier de 0 à 10, sinon erreur claire", () => {
    expect(resolveTrustedProxyHops(undefined)).toBe(0);
    expect(resolveTrustedProxyHops(" 2 ")).toBe(2);
    for (const bad of ["-1", "1.5", "deux", "11"]) {
      expect(() => resolveTrustedProxyHops(bad)).toThrow(/TRUSTED_PROXY_HOPS/);
    }
  });
});

describe("assertAuthConfig (démarrage)", () => {
  it("production : refuse une clé courte, une URL http, un TRUSTED_PROXY_HOPS invalide", () => {
    const ok = { NODE_ENV: "production", BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: "https://ecrans.example.com" };
    expect(() => assertAuthConfig(ok)).not.toThrow();
    expect(() => assertAuthConfig({ ...ok, BETTER_AUTH_SECRET: "court" })).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => assertAuthConfig({ ...ok, BETTER_AUTH_SECRET: undefined })).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => assertAuthConfig({ ...ok, BETTER_AUTH_URL: "http://ecrans.example.com" })).toThrow(/https/);
    expect(() => assertAuthConfig({ ...ok, TRUSTED_PROXY_HOPS: "x" })).toThrow(/TRUSTED_PROXY_HOPS/);
  });

  it("dev : tout est facultatif", () => {
    expect(() => assertAuthConfig({ NODE_ENV: "development" })).not.toThrow();
    expect(resolveSecret(undefined, "development").length).toBeGreaterThanOrEqual(32);
  });
});

describe("instrumentation (register au démarrage du serveur)", () => {
  it("serveur de production mal configuré : message clair et arrêt du processus", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", "court");
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    // T14c : base obligatoire en production (vérifiée aussi au démarrage).
    vi.stubEnv("DATABASE_URL", "postgres://tevee:motdepasse-factice@localhost:5432/tevee");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const exit = vi.fn();
    const { register } = await import("@/instrumentation");
    await register(exit);
    expect(exit).toHaveBeenCalledWith(1);
    expect(String(errors.mock.calls.at(-1)?.[0])).toMatch(/BETTER_AUTH_SECRET/);
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    vi.stubEnv("BETTER_AUTH_URL", "http://ecrans.example.com");
    await register(exit);
    expect(exit).toHaveBeenCalledTimes(2);
    expect(String(errors.mock.calls.at(-1)?.[0])).toMatch(/https/);
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    await register(exit);
    expect(exit).toHaveBeenCalledTimes(2);
    errors.mockRestore();
    warn.mockRestore();
  });

  it("pendant `next build` ou hors Node.js : pas de vérification", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    const { register } = await import("@/instrumentation");
    const exit = vi.fn();
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    await register(exit);
    vi.stubEnv("NEXT_PHASE", "");
    vi.stubEnv("NEXT_RUNTIME", "edge");
    await register(exit);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("T04 tour 3 : avertissement au démarrage si TRUSTED_PROXY_HOPS=0 en production", () => {
  const prod = { NODE_ENV: "production", BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: "https://ecrans.example.com" };

  it("production sans proxy de confiance : un avertissement clair ; avec TRUSTED_PROXY_HOPS=1 ou en dev : aucun", () => {
    for (const hops of [undefined, "", "0"]) {
      const warnings = authConfigWarnings({ ...prod, TRUSTED_PROXY_HOPS: hops });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/TRUSTED_PROXY_HOPS=1/);
    }
    expect(authConfigWarnings({ ...prod, TRUSTED_PROXY_HOPS: "1" })).toEqual([]);
    expect(authConfigWarnings({ NODE_ENV: "development" })).toEqual([]);
  });

  it("register : le serveur démarre (pas d'arrêt) mais l'avertissement est journalisé", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    vi.stubEnv("DATABASE_URL", "postgres://tevee:motdepasse-factice@localhost:5432/tevee");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "0");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const exit = vi.fn();
    const { register } = await import("@/instrumentation");
    await register(exit);
    expect(exit).not.toHaveBeenCalled();
    expect(String(warn.mock.calls.at(-1)?.[0])).toMatch(/Attention\u00a0: TRUSTED_PROXY_HOPS=0\u00a0: l'adresse IP des visiteurs est inconnue\./);
    warn.mockClear();
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    await register(exit);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
