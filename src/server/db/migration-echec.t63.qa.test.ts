// T63, QA tour 2 : « Rien n'a été enregistré » n'est dit que si la relecture de
// la base le prouve. Relecture impossible ou état différent : on ne promet rien.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATION_QUI_NE_SE_REJOUE_PAS } from "@/test-utils/migrations";
import { createDatabase } from "./client";
import { migrateDatabase, NothingMigratedError } from "./migrate-database";
import { EXPECTED_MIGRATIONS, type MigrationState } from "./migration-state";

const relecture = vi.hoisted(() => ({ appels: 0, seconde: null as null | (() => Promise<unknown>) }));

vi.mock("./migration-state", async (original) => {
  const vrai = await original<typeof import("./migration-state")>();
  return {
    ...vrai,
    readMigrationState: async (query: Parameters<typeof vrai.readMigrationState>[0]) => {
      relecture.appels += 1;
      return relecture.appels === 2 && relecture.seconde ? relecture.seconde() : vrai.readMigrationState(query);
    },
  };
});

describe("migration qui échoue : ce que la commande affirme", () => {
  let dossier: string;
  let url: string;

  beforeEach(async () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t63-echec-"));
    url = `pglite:${path.join(dossier, "base")}`;
    relecture.seconde = null;
    await migrateDatabase(url);
    // 0025 et les suivantes sont en place mais plus enregistrées : rejouer 0025 échoue (colonne déjà là).
    const handle = createDatabase(url);
    await handle.db.execute(sql.raw(`delete from drizzle.__drizzle_migrations where created_at >= ${MIGRATION_QUI_NE_SE_REJOUE_PAS.date}`));
    await handle.close();
    relecture.appels = 0;
  }, 60_000);

  afterEach(() => rmSync(dossier, { recursive: true, force: true }));

  const echec = () => migrateDatabase(url).then(() => null, (error: unknown) => error);

  it("relecture conforme : affirmé, erreur d'origine gardée", async () => {
    const error = await echec();
    expect(error).toBeInstanceOf(NothingMigratedError);
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(relecture.appels).toBe(2);
  }, 60_000);

  it.each<[string, () => Promise<MigrationState>]>([
    ["relecture impossible (connexion perdue)", () => Promise.reject(new Error("coupée"))],
    ["base à jour entre-temps", async () => ({ status: "current" })],
    ["nombre de migrations manquantes différent", async () => ({ status: "late", missing: EXPECTED_MIGRATIONS.length })],
  ])("%s : rien n'est affirmé", async (_cas, seconde) => {
    relecture.seconde = seconde;
    const error = await echec();
    expect(relecture.appels).toBe(2);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NothingMigratedError);
  }, 60_000);
});
