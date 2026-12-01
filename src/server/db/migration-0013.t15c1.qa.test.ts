// QA T15c1 : migration 0013 appliquée sur une base qui a déjà des comptes
// (admins, franchisés, utilisateurs désactivés, deux clients, restaurants,
// écrans) : tout le monde reste « non limité », les contraintes s'appliquent
// ensuite aux nouvelles écritures.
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

function folderUpTo0012(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "t15c1-qa-mig-"));
  dirs.push(root);
  const before = path.join(root, "avant");
  cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
  const journalPath = path.join(before, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= "0012");
  writeFileSync(journalPath, JSON.stringify(journal));
  return before;
}

async function migratedWith(seedSql: string): Promise<PGlite> {
  const pg = new PGlite();
  pgs.push(pg);
  const db = drizzle({ client: pg, schema });
  await migrate(db, { migrationsFolder: folderUpTo0012() });
  await pg.exec(seedSql);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return pg;
}

const SEED = `
  INSERT INTO clients (id, name) VALUES ('ca', 'Le Comptoir'), ('cb', 'Boulangerie');
  INSERT INTO restaurants (id, client_id, name) VALUES ('ra1', 'ca', 'Bastille'), ('ra2', 'ca', 'Montmartre'), ('rb', 'cb', 'Lyon');
  INSERT INTO users (id, email, name, role, client_id, active) VALUES
    ('adm', 'admin@example.com', 'Admin', 'admin', NULL, true),
    ('ua', 'a@example.com', 'Franchisé', 'client', 'ca', true),
    ('ua2', 'a2@example.com', 'Employé désactivé', 'client', 'ca', false),
    ('ub', 'b@example.com', 'B', 'client', 'cb', true);
`;

describe("QA migration 0013 sur une base existante", () => {
  it("tous les comptes existants restent non limités ; aucune ligne user_restaurants", async () => {
    const pg = await migratedWith(SEED);
    const { rows } = await pg.query<{ id: string; limited_to_restaurants: boolean }>(
      "SELECT id, limited_to_restaurants FROM users ORDER BY id",
    );
    expect(rows).toEqual([
      { id: "adm", limited_to_restaurants: false },
      { id: "ua", limited_to_restaurants: false },
      { id: "ua2", limited_to_restaurants: false },
      { id: "ub", limited_to_restaurants: false },
    ]);
    const links = await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM user_restaurants");
    expect(links.rows[0]!.n).toBe(0);
  });

  it("après migration : liaison même client acceptée, autre client / admin limité refusés", async () => {
    const pg = await migratedWith(SEED);
    await pg.exec("INSERT INTO user_restaurants (user_id, restaurant_id, client_id) VALUES ('ua', 'ra1', 'ca')");
    await pg.exec("UPDATE users SET limited_to_restaurants = true WHERE id = 'ua'");
    await expect(
      pg.exec("INSERT INTO user_restaurants (user_id, restaurant_id, client_id) VALUES ('ua', 'rb', 'ca')"),
    ).rejects.toThrow();
    await expect(
      pg.exec("INSERT INTO user_restaurants (user_id, restaurant_id, client_id) VALUES ('ua', 'rb', 'cb')"),
    ).rejects.toThrow();
    await expect(pg.exec("UPDATE users SET limited_to_restaurants = true WHERE id = 'adm'")).rejects.toThrow();
    // Suppression du restaurant : la ligne part.
    await pg.exec("DELETE FROM restaurants WHERE id = 'ra1'");
    const links = await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM user_restaurants");
    expect(links.rows[0]!.n).toBe(0);
    const { rows } = await pg.query<{ l: boolean }>("SELECT limited_to_restaurants AS l FROM users WHERE id = 'ua'");
    expect(rows[0]!.l).toBe(true);
  });

  it("base vide : la migration passe", async () => {
    const pg = await migratedWith("SELECT 1;");
    const { rows } = await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM user_restaurants");
    expect(rows[0]!.n).toBe(0);
  });
});
