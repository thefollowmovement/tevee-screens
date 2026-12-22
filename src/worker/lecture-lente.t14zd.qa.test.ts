// T14zd (QA) : lecture des réglages de la base lente, en panne ou bizarre au
// démarrage de l'app et du worker. Le client PostgreSQL est simulé : la
// lecture des migrations (T63) répond, celle des réglages fait ce que le test
// demande. Le démarrage doit continuer ; la règle T63 (base en retard → arrêt)
// doit rester la même.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exitOnOutdatedDatabase } from "@/server/auth/startup";
import { DATABASE_SETTINGS_QUERY } from "@/server/db/compatibility";
import { EXPECTED_MIGRATIONS, readPostgresMigrationState } from "@/server/db/migration-state";
import { checkPostgresDatabase } from "./database-check";
import type { Logger } from "./deps";

type Reglages = () => Promise<Record<string, unknown>[]>;
const banc = vi.hoisted(() => ({
  late: false,
  reglages: (async () => [{ version: "160004", encoding: "UTF8", ctype: "C.UTF-8" }]) as () => Promise<Record<string, unknown>[]>,
  requetes: [] as string[],
  fermetures: 0,
}));
vi.mock("postgres", () => ({
  default: () => ({
    unsafe: async (text: string) => {
      banc.requetes.push(text);
      if (text.includes("to_regclass")) return [{ present: !banc.late }];
      if (text.includes("__drizzle_migrations")) return [{ created_at: String(Math.max(...EXPECTED_MIGRATIONS)) }];
      if (text.includes("server_version_num")) return banc.reglages();
      throw new Error(`requête inattendue ${text}`);
    },
    end: async () => void banc.fermetures++,
  }),
}));

const URL_PG = "postgres://gerant_base:Mdp-Factice@hote.example.com:5432/tevee";
const jamais: Reglages = () => new Promise(() => {});
const lent = (ms: number, rows: Record<string, unknown>[]): Reglages => () => new Promise((r) => setTimeout(() => r(rows), ms));

function journal() {
  const lignes = { info: [] as string[], warn: [] as string[], error: [] as string[] };
  const logger: Logger = {
    info: (m) => void lignes.info.push(m),
    warn: (m) => void lignes.warn.push(m),
    error: (m) => void lignes.error.push(m),
  };
  return { lignes, logger };
}

let erreurs: string[];
let avertissements: string[];
beforeEach(() => {
  banc.late = false;
  banc.requetes = [];
  banc.fermetures = 0;
  banc.reglages = async () => [{ version: "160004", encoding: "UTF8", ctype: "C.UTF-8" }];
  erreurs = [];
  avertissements = [];
  vi.spyOn(console, "error").mockImplementation((m) => void erreurs.push(String(m)));
  vi.spyOn(console, "warn").mockImplementation((m) => void avertissements.push(String(m)));
  vi.stubEnv("DATABASE_URL", URL_PG);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const workerLit = (timeoutMs: number) => (url: string) => readPostgresMigrationState(url, timeoutMs);
async function appDemarre() {
  const exit = vi.fn();
  await exitOnOutdatedDatabase(exit, undefined, { totalMs: 400, attemptMs: 120, pauseMs: 20 });
  return exit;
}

describe("banc simulé", () => {
  it("lecture normale : une seule connexion, la requête des réglages après celles des migrations, connexion fermée", async () => {
    const state = await readPostgresMigrationState(URL_PG, 500);
    expect(state).toEqual({ status: "current", compatibility: { ok: true, problems: [] } });
    expect(banc.requetes.at(-1)).toBe(DATABASE_SETTINGS_QUERY);
    expect(banc.fermetures).toBe(1);
  });
});

describe("worker", () => {
  it("réglages en panne (erreur de la base) : démarrage accepté, une ligne", async () => {
    banc.reglages = () => Promise.reject(Object.assign(new Error(`refus ${URL_PG}`), { code: "42501" }));
    const { lignes, logger } = journal();
    expect(await checkPostgresDatabase(URL_PG, logger, workerLit(500))).toBeNull();
    expect(lignes.warn).toEqual([expect.stringMatching(/^Attention : impossible de vérifier .*médiathèque : droits insuffisants \(code 42501\)/)]);
    expect(lignes.warn[0]).not.toMatch(/Mdp-Factice|gerant_base|hote\.example/);
  });

  it("réglages lents mais dans le délai : démarrage accepté, une ligne par problème", async () => {
    banc.reglages = lent(40, [{ version: "120000", encoding: "UTF8", ctype: "C" }]);
    const { lignes, logger } = journal();
    expect(await checkPostgresDatabase(URL_PG, logger, workerLit(1_000))).toBeNull();
    expect(lignes.warn).toHaveLength(2);
  });

  it("réglages avec des caractères de contrôle : démarrage accepté, rien de brut au journal", async () => {
    banc.reglages = async () => [{ version: "\u001b[2J120000", encoding: "LATIN1\u0000\r\n", ctype: "C\u0007\u202e" }];
    const { lignes, logger } = journal();
    expect(await checkPostgresDatabase(URL_PG, logger, workerLit(500))).toBeNull();
    expect(lignes.warn).toHaveLength(3);
    for (const l of lignes.warn) expect(l).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/);
  });

  it("base en retard ET réglages en panne : refus comme avant (T63)", async () => {
    banc.late = true;
    banc.reglages = () => Promise.reject(Object.assign(new Error("x"), { code: "57P01" }));
    const { logger } = journal();
    expect(await checkPostgresDatabase(URL_PG, logger, workerLit(500))).toMatch(/^Le worker ne démarre pas\. La base de données est en retard/);
  });

  // DÉFAUT : la lecture des réglages partage le délai de la lecture des
  // migrations (Promise.race dans readPostgresMigrationState). Si elle ne
  // répond pas, tout l'état est perdu et le worker REFUSE de démarrer, alors
  // que les migrations ont été lues et sont à jour (critères 2 et 4).
  it.fails("réglages qui ne répondent jamais : le worker démarre quand même (une ligne au journal)", async () => {
    banc.reglages = jamais;
    const { lignes, logger } = journal();
    const raison = await checkPostgresDatabase(URL_PG, logger, workerLit(150));
    expect(raison).toBeNull();
    expect(lignes.warn).toEqual([expect.stringMatching(/impossible de vérifier que la base convient à la recherche de la médiathèque/)]);
  });

  it("réglages qui ne répondent jamais : la connexion est fermée quand même, et le worker ne reste pas bloqué", async () => {
    banc.reglages = jamais;
    const { logger } = journal();
    await checkPostgresDatabase(URL_PG, logger, workerLit(150));
    expect(banc.fermetures).toBe(1);
  });
});

describe("app (instrumentation)", () => {
  it("réglages en panne : l'app démarre, une ligne, pas d'erreur", async () => {
    banc.reglages = () => Promise.reject(Object.assign(new Error("x"), { code: "XX000" }));
    expect(await appDemarre()).not.toHaveBeenCalled();
    expect(erreurs).toEqual([]);
    expect(avertissements).toEqual([expect.stringMatching(/^Attention : impossible de vérifier que la base convient .*erreur inattendue .*\(code XX000\)/)]);
  });

  it("réglages qui ne répondent jamais : l'app démarre quand même (jamais d'arrêt)", async () => {
    banc.reglages = jamais;
    expect(await appDemarre()).not.toHaveBeenCalled();
    expect(erreurs).toEqual([]);
    expect(avertissements).toHaveLength(1);
  });

  it("base en retard ET réglages en panne : arrêt comme avant (T63), sans ligne de compatibilité", async () => {
    banc.late = true;
    banc.reglages = () => Promise.reject(Object.assign(new Error("x"), { code: "57P01" }));
    expect((await appDemarre()).mock.calls).toEqual([[1]]);
    expect(avertissements).toEqual([]);
  });

  // DÉFAUT (même cause) : la base est en retard, ce que la lecture des
  // migrations a bien vu, mais les réglages ne répondent pas : le délai
  // emporte tout, et l'app démarre sur une base en retard au lieu de s'arrêter
  // (régression du comportement T63).
  it.fails("base en retard ET réglages qui ne répondent jamais : arrêt comme avant (T63)", async () => {
    banc.late = true;
    banc.reglages = jamais;
    expect((await appDemarre()).mock.calls).toEqual([[1]]);
  });
});
