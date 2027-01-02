// T16a : migration 0015 (langue par utilisateur) appliquée sur une base déjà
// remplie : les comptes existants passent en « fr », la colonne refuse NULL
// et toute valeur autre que « fr » / « en ».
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

function folderUpTo0014(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "t16a-mig-"));
  dirs.push(root);
  const before = path.join(root, "avant");
  cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
  const journalPath = path.join(before, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= "0014");
  writeFileSync(journalPath, JSON.stringify(journal));
  return before;
}

async function migratedWith(seedSql: string): Promise<PGlite> {
  const pg = new PGlite();
  pgs.push(pg);
  const db = drizzle({ client: pg, schema });
  await migrate(db, { migrationsFolder: folderUpTo0014() });
  await pg.exec(seedSql);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return pg;
}

const SEED = `
  INSERT INTO clients (id, name) VALUES ('ca', 'Le Comptoir');
  INSERT INTO users (id, email, name, role, client_id) VALUES
    ('admin', 'admin@example.com', 'Admin', 'admin', NULL),
    ('ua', 'a@example.com', 'Gérant A', 'client', 'ca');
`;

describe("migration 0015 (langue par utilisateur)", () => {
  it("le dossier des migrations contient la 0015, juste après la 0014", () => {
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags.indexOf("0015_langue_utilisateur")).toBe(tags.indexOf("0014_restaurants_ouvert_24h") + 1);
  });

  it("comptes existants : « fr » ; nouveau compte sans langue : « fr »", async () => {
    const pg = await migratedWith(SEED);
    const { rows } = await pg.query<{ id: string; locale: string }>("SELECT id, locale FROM users ORDER BY id");
    expect(rows).toEqual([
      { id: "admin", locale: "fr" },
      { id: "ua", locale: "fr" },
    ]);
    await pg.exec(`INSERT INTO users (id, email, name, role, client_id) VALUES ('ub', 'b@example.com', 'B', 'client', 'ca')`);
    const { rows: added } = await pg.query<{ locale: string }>("SELECT locale FROM users WHERE id = 'ub'");
    expect(added).toEqual([{ locale: "fr" }]);
  });

  it("seules valeurs acceptées : fr et en (NULL refusé)", async () => {
    const pg = await migratedWith(SEED);
    await pg.exec("UPDATE users SET locale = 'en' WHERE id = 'ua'");
    for (const bad of ["'de'", "'EN'", "''", "NULL"]) {
      await expect(pg.exec(`UPDATE users SET locale = ${bad} WHERE id = 'ua'`)).rejects.toThrow();
    }
    const { rows } = await pg.query<{ locale: string }>("SELECT locale FROM users WHERE id = 'ua'");
    expect(rows).toEqual([{ locale: "en" }]);
  });
});
