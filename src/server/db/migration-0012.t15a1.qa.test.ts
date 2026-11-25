// QA T15a1 : migration 0012 sur des données existantes « bizarres » — noms de
// clients vides, avec espaces, majuscules, très longs, doublons entre clients ;
// client sans écran ; écran libre ; puis la garde fonctionne sur le résultat.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "./client";
import * as schema from "./schema";

const dirs: string[] = [];
const pgs: PGlite[] = [];
afterEach(async () => {
  for (const c of pgs.splice(0)) await c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folderUpTo0011(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "t15a1-qa-mig-"));
  dirs.push(root);
  const before = path.join(root, "avant");
  cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
  const journalPath = path.join(before, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= "0011");
  writeFileSync(journalPath, JSON.stringify(journal));
  return before;
}

async function migratedWith(seedSql: string): Promise<PGlite> {
  const pg = new PGlite();
  pgs.push(pg);
  const db = drizzle({ client: pg, schema });
  await migrate(db, { migrationsFolder: folderUpTo0011() });
  await pg.exec(seedSql);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return pg;
}

describe("QA migration 0012 : noms de clients atypiques", () => {
  it("nom vide ou fait d'espaces → « Restaurant » ; espaces autour retirés ; majuscules gardées ; même nom chez deux clients accepté", async () => {
    const pg = await migratedWith(`
      INSERT INTO clients (id, name) VALUES
        ('c-vide', ''), ('c-espaces', '   '), ('c-pad', '  Chez Paul  '),
        ('c-maj', 'LE COMPTOIR'), ('c-maj2', 'le comptoir');
      INSERT INTO screens (id, client_id, name, xibo_display_id) VALUES
        ('s-vide', 'c-vide', 'E1', 1), ('s-maj', 'c-maj', 'E2', 2), ('s-maj2', 'c-maj2', 'E3', 3);
    `);
    const { rows } = await pg.query<{ client_id: string; name: string }>(
      "SELECT client_id, name FROM restaurants ORDER BY client_id",
    );
    expect(rows).toEqual([
      { client_id: "c-espaces", name: "Restaurant" },
      { client_id: "c-maj", name: "LE COMPTOIR" },
      { client_id: "c-maj2", name: "le comptoir" },
      { client_id: "c-pad", name: "Chez Paul" },
      { client_id: "c-vide", name: "Restaurant" },
    ]);
    const screens = await pg.query<{ id: string; restaurant_id: string | null; rclient: string | null }>(
      "SELECT s.id, s.restaurant_id, r.client_id AS rclient FROM screens s LEFT JOIN restaurants r ON r.id = s.restaurant_id ORDER BY s.id",
    );
    // Chaque écran est rangé dans le restaurant de SON client (pas celui d'un homonyme).
    expect(screens.rows.map((r) => [r.id, r.rclient])).toEqual([
      ["s-maj", "c-maj"],
      ["s-maj2", "c-maj2"],
      ["s-vide", "c-vide"],
    ]);
  });

  it("base vide (aucun client) : la migration passe, aucun restaurant", async () => {
    const pg = await migratedWith("SELECT 1;");
    const { rows } = await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM restaurants");
    expect(rows[0]!.n).toBe(0);
  });

  it("écrans libres seulement : ils restent sans restaurant", async () => {
    const pg = await migratedWith(`
      INSERT INTO clients (id, name) VALUES ('c1', 'Un');
      INSERT INTO screens (id, client_id, name, xibo_display_id) VALUES ('s1', NULL, 'Libre', 1), ('s2', NULL, 'Libre 2', 2);
    `);
    const { rows } = await pg.query<{ restaurant_id: string | null }>("SELECT restaurant_id FROM screens");
    expect(rows.every((r) => r.restaurant_id === null)).toBe(true);
  });

  it("après la migration, attribuer un écran libre à un client sans préciser de restaurant : celui du client", async () => {
    const pg = await migratedWith(`
      INSERT INTO clients (id, name) VALUES ('c1', 'Un'), ('c2', 'Deux');
      INSERT INTO screens (id, client_id, name, xibo_display_id) VALUES ('s1', NULL, 'Libre', 1);
    `);
    await pg.exec("UPDATE screens SET client_id = 'c2' WHERE id = 's1'");
    const { rows } = await pg.query<{ rclient: string }>(
      "SELECT r.client_id AS rclient FROM screens s JOIN restaurants r ON r.id = s.restaurant_id WHERE s.id = 's1'",
    );
    expect(rows).toEqual([{ rclient: "c2" }]);
  });
});
