// T14zd : le worker démarre sur une base qui gêne la recherche de la
// médiathèque, avec une ligne d'avertissement par problème (jamais un refus).
import { describe, expect, it, vi } from "vitest";
import { databaseProblems } from "@/server/db/compatibility";
import type { PostgresDatabaseState } from "@/server/db/migration-state";
import { checkPostgresDatabase } from "./database-check";
import type { Logger } from "./deps";
import { runWorkerProcess } from "./lifecycle";
import type { WorkerLoop } from "./loop";

const URL_PG = "postgres://gerant_base:Mdp-Factice@hote.example.com:5432/tevee";

function journal() {
  const lignes = { info: [] as string[], warn: [] as string[], error: [] as string[] };
  const logger: Logger = {
    info: (m) => void lignes.info.push(m),
    warn: (m) => void lignes.warn.push(m),
    error: (m) => void lignes.error.push(m),
  };
  return { lignes, logger };
}

const lecture = (state: PostgresDatabaseState) => vi.fn(async () => state);

describe("worker et compatibilité de la base", () => {
  it("trois problèmes : trois lignes, démarrage accepté", async () => {
    const { lignes, logger } = journal();
    const read = lecture({ status: "current", compatibility: { ok: true, problems: databaseProblems({ version: "120000", encoding: "SQL_ASCII", ctype: "c" }) } });
    expect(await checkPostgresDatabase(URL_PG, logger, read)).toBeNull();
    expect(read).toHaveBeenCalledWith(URL_PG);
    expect(lignes.error).toEqual([]);
    expect(lignes.warn).toEqual([
      "Attention\u00a0: PostgreSQL 12\u00a0: la recherche de la médiathèque ne marchera pas, passez à PostgreSQL 13 ou plus.",
      expect.stringMatching(/^Attention\u00a0: base en SQL_ASCII et non en UTF8\u00a0: /),
      expect.stringMatching(/^Attention\u00a0: base avec LC_CTYPE « c »\u00a0: /),
    ]);
  });

  it("tout va bien, ou état sans lecture de compatibilité : rien d'écrit", async () => {
    const states: PostgresDatabaseState[] = [{ status: "current", compatibility: { ok: true, problems: [] } }, { status: "current" }];
    for (const state of states) {
      const { lignes, logger } = journal();
      expect(await checkPostgresDatabase(URL_PG, logger, lecture(state))).toBeNull();
      expect(lignes.warn).toEqual([]);
    }
  });

  it("lecture des réglages en panne : une ligne, sans le message d'origine, démarrage accepté", async () => {
    const { lignes, logger } = journal();
    const error = Object.assign(new Error(`panne ${URL_PG}`), { code: "ECONNRESET" });
    expect(await checkPostgresDatabase(URL_PG, logger, lecture({ status: "current", compatibility: { ok: false, error } }))).toBeNull();
    expect(lignes.warn).toHaveLength(1);
    expect(lignes.warn[0]).toMatch(/^Attention\u00a0: impossible de vérifier que la base convient à la recherche de la médiathèque\u00a0: /);
    expect(lignes.warn[0]).not.toMatch(/Mdp-Factice|gerant_base|hote\.example/);
  });

  it("base en retard : refus comme avant (T63)", async () => {
    const { lignes, logger } = journal();
    const read = lecture({ status: "late", missing: 2, compatibility: { ok: true, problems: [{ kind: "uppercase", setting: "C" }] } });
    expect(await checkPostgresDatabase(URL_PG, logger, read)).toMatch(/^Le worker ne démarre pas\. .*2 mises à jour/);
    expect(lignes.warn).toEqual([]);
  });

  it("processus complet : avec un problème, la boucle est préparée et lancée, code 0", async () => {
    const { lignes, logger } = journal();
    const ordre: string[] = [];
    const read = lecture({ status: "current", compatibility: { ok: true, problems: [{ kind: "version", version: "12" }] } });
    const code = await runWorkerProcess({
      logger,
      acquireLock: async () => ({ ok: true, lock: { release: async () => void ordre.push("verrou relâché") } }),
      checkDatabase: () => checkPostgresDatabase(URL_PG, logger, read),
      createLoop: async () => {
        ordre.push("préparation");
        return { run: async () => void ordre.push("boucle"), stop: vi.fn() } as unknown as WorkerLoop;
      },
      closeDatabase: async () => void ordre.push("base fermée"),
    });
    expect(code).toBe(0);
    expect(ordre).toEqual(["préparation", "boucle", "base fermée", "verrou relâché"]);
    expect(lignes.error).toEqual([]);
    expect(lignes.warn).toEqual([expect.stringMatching(/PostgreSQL 12\u00a0: la recherche de la médiathèque ne marchera pas/)]);
  });
});
