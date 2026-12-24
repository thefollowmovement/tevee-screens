// T14zd (tour 2) : la lecture des réglages a sa propre limite, prise sur le
// temps qui reste du budget de la lecture des migrations. Des réglages muets
// ne font jamais perdre l'état des migrations (T63) et n'allongent pas le
// démarrage. Client PostgreSQL simulé.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exitOnOutdatedDatabase } from "@/server/auth/startup";
import { EXPECTED_MIGRATIONS, readPostgresMigrationState } from "./migration-state";

const banc = vi.hoisted(() => ({
  late: false,
  migrationsMs: 0,
  migrationsMuettes: false,
  reglagesMuets: true,
  requetes: [] as string[],
  fermetures: 0,
}));
vi.mock("postgres", () => ({
  default: () => ({
    unsafe: async (text: string) => {
      banc.requetes.push(text);
      if (text.includes("server_version_num")) {
        if (banc.reglagesMuets) return new Promise(() => {});
        return [{ version: "160004", encoding: "UTF8", ctype: "C.UTF-8" }];
      }
      if (banc.migrationsMuettes) return new Promise(() => {});
      await new Promise((r) => setTimeout(r, banc.migrationsMs));
      if (text.includes("to_regclass")) return [{ present: !banc.late }];
      return [{ created_at: String(Math.max(...EXPECTED_MIGRATIONS)) }];
    },
    end: async () => void banc.fermetures++,
  }),
}));

const URL_PG = "postgres://utilisateur:Mdp-Factice@hote.example.com:5432/tevee";
// Marge pour la lenteur de la machine de test (minuteurs, ordonnanceur).
const MARGE = 150;

beforeEach(() => {
  banc.late = false;
  banc.migrationsMs = 0;
  banc.migrationsMuettes = false;
  banc.reglagesMuets = true;
  banc.requetes = [];
  banc.fermetures = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function chrono<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const start = Date.now();
  const value = await work();
  return { value, ms: Date.now() - start };
}

describe("readPostgresMigrationState", () => {
  it("réglages muets : état des migrations rendu, compatibilité « délai dépassé », dans le budget", async () => {
    const { value, ms } = await chrono(() => readPostgresMigrationState(URL_PG, 200));
    expect(value.status).toBe("current");
    expect(value.compatibility).toEqual({ ok: false, error: expect.objectContaining({ code: "ETIMEDOUT" }) });
    expect(ms).toBeLessThan(200 + MARGE);
    expect(banc.fermetures).toBe(1);
  });

  it("migrations lentes puis réglages muets : les réglages n'ont que le temps restant (pas un budget de plus)", async () => {
    banc.migrationsMs = 60; // deux requêtes : environ 120 ms sur 250
    const { value, ms } = await chrono(() => readPostgresMigrationState(URL_PG, 250));
    expect(value.status).toBe("current");
    expect(value.compatibility).toMatchObject({ ok: false });
    expect(ms).toBeGreaterThanOrEqual(240);
    expect(ms).toBeLessThan(250 + MARGE);
  });

  it("base en retard : les réglages ne sont pas lus, l'état « late » revient tout de suite", async () => {
    banc.late = true;
    const { value, ms } = await chrono(() => readPostgresMigrationState(URL_PG, 500));
    expect(value).toEqual({ status: "late", missing: EXPECTED_MIGRATIONS.length });
    expect(banc.requetes.some((q) => q.includes("server_version_num"))).toBe(false);
    expect(ms).toBeLessThan(MARGE);
  });

  it("migrations muettes : lève ETIMEDOUT comme avant (T63), après le budget", async () => {
    banc.migrationsMuettes = true;
    const start = Date.now();
    await expect(readPostgresMigrationState(URL_PG, 150)).rejects.toMatchObject({ code: "ETIMEDOUT" });
    expect(Date.now() - start).toBeLessThan(150 + MARGE);
    expect(banc.fermetures).toBe(1);
  });

  it("réglages qui répondent : compatibilité lue normalement", async () => {
    banc.reglagesMuets = false;
    expect(await readPostgresMigrationState(URL_PG, 500)).toEqual({ status: "current", compatibility: { ok: true, problems: [] } });
  });
});

describe("démarrage de l'app", () => {
  const retry = { totalMs: 1_000, attemptMs: 200, pauseMs: 20 };

  it("réglages muets : l'app démarre sans attendre plus qu'une tentative, une seule ligne", async () => {
    vi.stubEnv("DATABASE_URL", URL_PG);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.fn();
    const warn = vi.fn();
    const { ms } = await chrono(() => exitOnOutdatedDatabase(exit, warn, retry));
    expect(exit).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([[expect.stringMatching(/^Attention\u00a0: impossible de vérifier que la base convient à la recherche/)]]);
    expect(ms).toBeLessThan(retry.attemptMs + MARGE);
  });

  it("base en retard et réglages muets : arrêt comme avant (T63)", async () => {
    vi.stubEnv("DATABASE_URL", URL_PG);
    banc.late = true;
    const erreurs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((m) => void erreurs.push(String(m)));
    const exit = vi.fn();
    const warn = vi.fn();
    await exitOnOutdatedDatabase(exit, warn, retry);
    expect(exit.mock.calls).toEqual([[1]]);
    expect(warn).not.toHaveBeenCalled();
    expect(erreurs).toEqual([expect.stringMatching(/^Le serveur ne démarre pas\. La base de données est en retard/)]);
  });
});
