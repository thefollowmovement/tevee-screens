// T67 : migration 0021 (auteur d'une publication) sur une base déjà remplie :
// rien de perdu, auteur inconnu pour l'ancien, et un compte supprimé laisse la
// publication sans auteur. Même méthode que pour 0019.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "./client";

const dirs: string[] = [];
const pgs: PGlite[] = [];
afterEach(async () => {
  for (const c of pgs.splice(0)) await c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Copie des migrations, journal coupé après `last` (ex. « 0020 »). */
function folderUpTo(last: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "t67-mig-"));
  dirs.push(root);
  const copy = path.join(root, "migrations");
  cpSync(MIGRATIONS_FOLDER, copy, { recursive: true });
  const file = path.join(copy, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= last);
  writeFileSync(file, JSON.stringify(journal));
  return copy;
}

it("base déjà remplie : lignes intactes, auteur vide ; compte supprimé → auteur vide, publication gardée", async () => {
  const pg = new PGlite();
  pgs.push(pg);
  const db = drizzle({ client: pg });
  await migrate(db, { migrationsFolder: folderUpTo("0020") });
  await pg.exec(`
    INSERT INTO clients (id, name) VALUES ('ca', 'Le Comptoir');
    INSERT INTO restaurants (id, client_id, name) VALUES ('ra', 'ca', 'Le Comptoir');
    INSERT INTO users (id, email, name, role, client_id) VALUES ('u1', 'u1@example.com', 'Léa', 'client', 'ca');
    INSERT INTO screens (id, client_id, restaurant_id, name, xibo_display_id, published_at)
      VALUES ('s1', 'ca', 'ra', 'Vitrine', 1, '2026-11-01T10:00:00Z');
    INSERT INTO jobs (id, client_id, type, status, payload) VALUES ('j1', 'ca', 'publish', 'waiting', '{"screenId":"s1"}');
  `);
  const rows = async (table: string) => (await pg.query<Record<string, unknown>>(`SELECT * FROM ${table}`)).rows[0]!;
  const before = { screen: await rows("screens"), job: await rows("jobs") };

  const upTo0021 = folderUpTo("0021");
  await migrate(db, { migrationsFolder: upTo0021 });
  await migrate(db, { migrationsFolder: upTo0021 });
  expect(await rows("screens")).toEqual({ ...before.screen, published_by_user_id: null });
  expect(await rows("jobs")).toEqual({ ...before.job, requested_by_user_id: null });

  await pg.exec("UPDATE screens SET published_by_user_id = 'u1'; UPDATE jobs SET requested_by_user_id = 'u1'; DELETE FROM users");
  expect(await rows("screens")).toMatchObject({ published_at: before.screen.published_at, published_by_user_id: null });
  expect(await rows("jobs")).toMatchObject({ status: "waiting", requested_by_user_id: null });
});
