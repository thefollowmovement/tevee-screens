// QA T15d : migration 0014 (« Ouvert 24 h/24 ») appliquée sur une base déjà
// remplie : les restaurants existants restent « pas 24 h/24 », leur heure de
// fermeture est intacte, et la colonne refuse NULL ensuite.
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

function folderUpTo0013(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "t15d-qa-mig-"));
  dirs.push(root);
  const before = path.join(root, "avant");
  cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
  const journalPath = path.join(before, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= "0013");
  writeFileSync(journalPath, JSON.stringify(journal));
  return before;
}

async function migratedWith(seedSql: string): Promise<PGlite> {
  const pg = new PGlite();
  pgs.push(pg);
  const db = drizzle({ client: pg, schema });
  await migrate(db, { migrationsFolder: folderUpTo0013() });
  await pg.exec(seedSql);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return pg;
}

const SEED = `
  INSERT INTO clients (id, name) VALUES ('ca', 'Le Comptoir'), ('cb', 'Boulangerie');
  INSERT INTO restaurants (id, client_id, name, closing_time) VALUES
    ('ra1', 'ca', 'Bastille', '23:30'), ('ra2', 'ca', 'Montmartre', '06:00'), ('rb', 'cb', 'Lyon', NULL);
`;

describe("QA migration 0014 sur une base existante", () => {
  // [Dév T16a] « en dernier » n'est plus vrai depuis la 0015 (langue) : on
  // vérifie qu'elle est présente, juste après la 0013.
  it("le dossier des migrations contient bien la 0014, juste après la 0013", () => {
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0014_restaurants_ouvert_24h");
    expect(tags.indexOf("0014_restaurants_ouvert_24h")).toBe(tags.indexOf("0013_comptes_gerant") + 1);
  });

  it("restaurants existants : open_all_day faux, heure et nom intacts", async () => {
    const pg = await migratedWith(SEED);
    const { rows } = await pg.query<{ id: string; name: string; closing_time: string | null; open_all_day: boolean }>(
      "SELECT id, name, closing_time, open_all_day FROM restaurants ORDER BY id",
    );
    expect(rows).toEqual([
      { id: "ra1", name: "Bastille", closing_time: "23:30", open_all_day: false },
      { id: "ra2", name: "Montmartre", closing_time: "06:00", open_all_day: false },
      { id: "rb", name: "Lyon", closing_time: null, open_all_day: false },
    ]);
  });

  it("après migration : NULL refusé, nouveau restaurant à faux par défaut, vrai accepté", async () => {
    const pg = await migratedWith(SEED);
    await expect(pg.exec("UPDATE restaurants SET open_all_day = NULL WHERE id = 'ra1'")).rejects.toThrow();
    await pg.exec("INSERT INTO restaurants (id, client_id, name) VALUES ('rb2', 'cb', 'Croix-Rousse')");
    await pg.exec("UPDATE restaurants SET open_all_day = true WHERE id = 'ra1'");
    const { rows } = await pg.query<{ id: string; open_all_day: boolean }>(
      "SELECT id, open_all_day FROM restaurants WHERE id IN ('ra1', 'rb2') ORDER BY id",
    );
    expect(rows).toEqual([
      { id: "ra1", open_all_day: true },
      { id: "rb2", open_all_day: false },
    ]);
  });

  it("base vide : la migration passe", async () => {
    const pg = await migratedWith("SELECT 1;");
    const { rows } = await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM restaurants");
    expect(rows[0]!.n).toBe(0);
  });
});
