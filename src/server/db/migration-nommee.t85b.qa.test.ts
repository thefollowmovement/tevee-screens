// QA T85b : les tests T63 supposent que 0025 échoue quand on la rejoue, et que
// 0026 seule se rejoue sans erreur. Vérifié ici sur les vrais fichiers SQL :
// sans cela, les tests T63 pourraient échouer (ou passer) pour une autre raison.
import { readFileSync } from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATION_QUI_NE_SE_REJOUE_PAS, migrationNommee } from "@/test-utils/migrations";
import { createDatabase, MIGRATIONS_FOLDER } from "./client";
import { compareMigrations, EXPECTED_MIGRATIONS } from "./migration-state";

let handle: ReturnType<typeof createDatabase>;
beforeAll(async () => {
  handle = createDatabase("pglite:memory");
  await handle.migrate();
}, 60_000);
afterAll(() => handle.close());

/** Rejoue un fichier de migration dans une transaction toujours annulée ; renvoie le code d'erreur. */
async function rejouer(nom: string): Promise<string> {
  const ANNULER = new Error("annuler");
  const morceaux = readFileSync(path.join(MIGRATIONS_FOLDER, `${nom}.sql`), "utf8").split("--> statement-breakpoint");
  try {
    await handle.db.transaction(async (tx) => {
      for (const m of morceaux) await tx.execute(sql.raw(m));
      throw ANNULER;
    });
  } catch (e) {
    if (e === ANNULER) return "sans erreur";
    const { code, cause } = e as { code?: string; cause?: { code?: string } };
    return cause?.code ?? code ?? "inconnu";
  }
  return "impossible";
}

describe("QA T85b : migration désignée par son nom", () => {
  it("0025 rejouée : colonne déjà là ; 0026 rejouée : sans erreur", async () => {
    expect(await rejouer("0025_fenetres_de_calme")).toBe("42701");
    expect(await rejouer("0026_heure_journal")).toBe("sans erreur");
  });

  it("rang et date : ceux de 0025, et il reste bien des mises à jour à faire juste avant elle", () => {
    const { rang, date } = MIGRATION_QUI_NE_SE_REJOUE_PAS;
    expect(rang).toBe(25);
    expect(EXPECTED_MIGRATIONS[rang]).toBe(date);
    expect(compareMigrations(EXPECTED_MIGRATIONS[rang - 1]!)).toEqual({ status: "late", missing: EXPECTED_MIGRATIONS.length - rang });
    // Le cas « nombre différent » de migration-echec doit vraiment être différent.
    expect(EXPECTED_MIGRATIONS.length - rang).not.toBe(EXPECTED_MIGRATIONS.length);
  });

  it.each(["0025", "0025_fenetres_de_calm", "0025_FENETRES_DE_CALME", "", "9999_inconnue"])("nom inexact « %s » : erreur claire, jamais une autre migration", (nom) => {
    expect(() => migrationNommee(nom)).toThrow(/introuvable/);
  });
});
