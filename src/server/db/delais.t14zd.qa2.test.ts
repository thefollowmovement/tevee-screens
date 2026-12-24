// T14zd (QA, tour 2) : limites du budget partagé entre la lecture des
// migrations (T63) et celle des réglages. Budget presque épuisé par les
// migrations, réglages qui répondent (ou échouent) juste après le délai :
// jamais de rejet non rattrapé, jamais de ligne tardive au journal, et la règle
// T63 reste la même. Client PostgreSQL simulé.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exitOnOutdatedDatabase } from "@/server/auth/startup";
import { checkPostgresDatabase } from "@/worker/database-check";
import type { Logger } from "@/worker/deps";
import { EXPECTED_MIGRATIONS, readPostgresMigrationState } from "./migration-state";

type Reglages = () => Promise<Record<string, unknown>[]>;
const banc = vi.hoisted(() => ({
  late: false,
  migrationsMs: 0,
  migrationsRejetTardif: 0,
  reglages: (async () => []) as () => Promise<Record<string, unknown>[]>,
  requetes: [] as string[],
  fermetures: 0,
}));
vi.mock("postgres", () => ({
  default: () => ({
    unsafe: async (text: string) => {
      banc.requetes.push(text);
      if (text.includes("server_version_num")) return banc.reglages();
      if (banc.migrationsRejetTardif > 0) {
        const ms = banc.migrationsRejetTardif;
        return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("fermée"), { code: "CONNECTION_ENDED" })), ms));
      }
      await new Promise((r) => setTimeout(r, banc.migrationsMs));
      if (text.includes("to_regclass")) return [{ present: !banc.late }];
      return [{ created_at: String(Math.max(...EXPECTED_MIGRATIONS)) }];
    },
    end: async () => void banc.fermetures++,
  }),
}));

const URL_PG = "postgres://gerant_base:Mdp-Factice@hote.example.com:5432/tevee";
const PROBLEMES = [{ version: "120000", encoding: "LATIN1", ctype: "C" }];
const muets: Reglages = () => new Promise(() => {});
const plusTard = (ms: number): Reglages => () => new Promise((r) => setTimeout(() => r(PROBLEMES), ms));
const echecPlusTard = (ms: number): Reglages => () =>
  new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error(`refus ${URL_PG}`), { code: "57P01" })), ms));
const attendre = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Marge pour la lenteur de la machine de test.
const MARGE = 150;

let rejetsNonRattrapes: unknown[];
const surRejet = (raison: unknown) => void rejetsNonRattrapes.push(raison);
beforeEach(() => {
  banc.late = false;
  banc.migrationsMs = 0;
  banc.migrationsRejetTardif = 0;
  banc.reglages = async () => [{ version: "160004", encoding: "UTF8", ctype: "C.UTF-8" }];
  banc.requetes = [];
  banc.fermetures = 0;
  rejetsNonRattrapes = [];
  process.on("unhandledRejection", surRejet);
});
afterEach(() => {
  process.off("unhandledRejection", surRejet);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function journal() {
  const lignes = { info: [] as string[], warn: [] as string[], error: [] as string[] };
  const logger: Logger = {
    info: (m) => void lignes.info.push(m),
    warn: (m) => void lignes.warn.push(m),
    error: (m) => void lignes.error.push(m),
  };
  return { lignes, logger };
}

describe("budget presque épuisé par les migrations (minuteurs simulés, temps exact)", () => {
  it("migrations qui prennent tout le budget sauf 2 ms, réglages muets : état rendu, « délai dépassé », pas une milliseconde de plus", async () => {
    vi.useFakeTimers();
    banc.migrationsMs = 99; // deux requêtes : 198 ms sur 200
    banc.reglages = muets;
    const debut = Date.now();
    const lecture = readPostgresMigrationState(URL_PG, 200);
    await vi.advanceTimersByTimeAsync(200);
    const state = await lecture;
    expect(Date.now() - debut).toBe(200);
    expect(state.status).toBe("current");
    expect(state.compatibility).toEqual({ ok: false, error: expect.objectContaining({ code: "ETIMEDOUT" }) });
    expect(banc.fermetures).toBe(1);
  });

  it("migrations qui prennent tout le budget sauf 1 ms, réglages muets : rendu à 1 ms près", async () => {
    vi.useFakeTimers();
    banc.migrationsMs = 99; // 198 ms sur 199
    banc.reglages = muets;
    const lecture = readPostgresMigrationState(URL_PG, 199);
    await vi.advanceTimersByTimeAsync(198);
    const resultat = await Promise.race([lecture, Promise.resolve("pas encore")]);
    expect(resultat).toBe("pas encore");
    await vi.advanceTimersByTimeAsync(1);
    expect((await lecture).compatibility).toMatchObject({ ok: false });
  });

  // Égalité exacte (200 ms sur 200) : le délai des migrations gagne (T63) ; ici il reste 1 ms.
  it("migrations qui laissent 1 ms, réglages qui répondent aussitôt : jamais d'erreur levée, état « current »", async () => {
    vi.useFakeTimers();
    banc.migrationsMs = 100;
    const lecture = readPostgresMigrationState(URL_PG, 201);
    await vi.advanceTimersByTimeAsync(200);
    const state = await lecture;
    expect(state.status).toBe("current");
    // Réponse immédiate ou délai de 0 ms : les deux sont acceptables, une panne non.
    const c = state.compatibility;
    const issue = c === undefined ? "absente" : c.ok ? JSON.stringify(c.problems) : (c.error as { code?: string }).code;
    expect(["[]", "ETIMEDOUT"]).toContain(issue);
  });

  it("migrations qui dépassent le budget : lève ETIMEDOUT (T63), les réglages ne sont pas demandés", async () => {
    vi.useFakeTimers();
    banc.migrationsMs = 101;
    const lecture = readPostgresMigrationState(URL_PG, 200);
    const attente = expect(lecture).rejects.toMatchObject({ code: "ETIMEDOUT" });
    await vi.advanceTimersByTimeAsync(400);
    await attente;
    expect(banc.requetes.some((q) => q.includes("server_version_num"))).toBe(false);
    expect(banc.fermetures).toBe(1);
  });

  it("budget de 0 ms : lève tout de suite, sans rejet non rattrapé", async () => {
    vi.useFakeTimers();
    banc.migrationsMs = 10;
    const lecture = readPostgresMigrationState(URL_PG, 0);
    const attente = expect(lecture).rejects.toMatchObject({ code: "ETIMEDOUT" });
    await vi.advanceTimersByTimeAsync(50);
    await attente;
    expect(rejetsNonRattrapes).toEqual([]);
  });
});

describe("réponses tardives (vrais minuteurs)", () => {
  it("worker : réglages qui répondent (avec problèmes) juste après le délai : une seule ligne, aucune ligne tardive", async () => {
    banc.reglages = plusTard(150);
    const { lignes, logger } = journal();
    const raison = await checkPostgresDatabase(URL_PG, logger, (url) => readPostgresMigrationState(url, 100));
    expect(raison).toBeNull();
    expect(lignes.warn).toEqual([expect.stringMatching(/^Attention\u00a0: impossible de vérifier que la base convient/)]);
    await attendre(150);
    expect(lignes.warn).toHaveLength(1);
    expect(lignes.error).toEqual([]);
    expect(rejetsNonRattrapes).toEqual([]);
  });

  it("worker : réglages qui échouent juste après le délai : pas de rejet non rattrapé, pas de ligne tardive", async () => {
    banc.reglages = echecPlusTard(150);
    const { lignes, logger } = journal();
    expect(await checkPostgresDatabase(URL_PG, logger, (url) => readPostgresMigrationState(url, 100))).toBeNull();
    await attendre(150);
    expect(lignes.warn).toHaveLength(1);
    expect(lignes.warn[0]).not.toMatch(/Mdp-Factice|gerant_base|hote\.example/);
    expect(rejetsNonRattrapes).toEqual([]);
  });

  it("migrations qui échouent après le délai (connexion fermée) : un seul rejet, rattrapé (ETIMEDOUT)", async () => {
    banc.migrationsRejetTardif = 150;
    await expect(readPostgresMigrationState(URL_PG, 80)).rejects.toMatchObject({ code: "ETIMEDOUT" });
    await attendre(150);
    expect(rejetsNonRattrapes).toEqual([]);
  });

  it("app : réglages qui répondent après le délai : démarrage dans le délai d'une tentative, une seule ligne, rien de tardif", async () => {
    vi.stubEnv("DATABASE_URL", URL_PG);
    vi.spyOn(console, "error").mockImplementation(() => {});
    banc.reglages = plusTard(250);
    const exit = vi.fn();
    const warn = vi.fn();
    const debut = Date.now();
    await exitOnOutdatedDatabase(exit, warn, { totalMs: 1_000, attemptMs: 150, pauseMs: 20 });
    expect(Date.now() - debut).toBeLessThan(150 + MARGE);
    expect(exit).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([[expect.stringMatching(/^Attention\u00a0: impossible de vérifier que la base convient/)]]);
    await attendre(250);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(rejetsNonRattrapes).toEqual([]);
    // Une seule tentative : le délai des réglages ne relance pas la boucle T63.
    expect(banc.requetes.filter((q) => q.includes("server_version_num"))).toHaveLength(1);
  });

  it("app : base en retard, réglages qui répondraient vite : arrêt (T63), réglages jamais demandés", async () => {
    vi.stubEnv("DATABASE_URL", URL_PG);
    vi.spyOn(console, "error").mockImplementation(() => {});
    banc.late = true;
    banc.reglages = async () => PROBLEMES;
    const exit = vi.fn();
    const warn = vi.fn();
    await exitOnOutdatedDatabase(exit, warn, { totalMs: 1_000, attemptMs: 150, pauseMs: 20 });
    expect(exit.mock.calls).toEqual([[1]]);
    expect(warn).not.toHaveBeenCalled();
    expect(banc.requetes.some((q) => q.includes("server_version_num"))).toBe(false);
  });
});
