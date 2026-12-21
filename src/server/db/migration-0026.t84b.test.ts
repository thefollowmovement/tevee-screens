// T84b : migration 0026 (heure d'écriture des lignes du journal) sur une base
// déjà remplie : lignes intactes, table pas réécrite (rapide même très grosse).
// Puis, sur un vrai PostgreSQL, l'heure avance bien à chaque ligne écrite.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import postgres from "postgres";
import { afterEach, expect, it } from "vitest";
import { demarrerPostgres, POSTGRES_BIN } from "@/test-utils/postgres-reel";
import { MIGRATIONS_FOLDER } from "./client";
import { migrateDatabase } from "./migrate-database";

const dirs: string[] = [];
const pgs: PGlite[] = [];
afterEach(async () => {
  for (const c of pgs.splice(0)) await c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Copie des migrations, journal coupé après `last` (ex. « 0025 »). */
function folderUpTo(last: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "t84b-mig-"));
  dirs.push(root);
  const copy = path.join(root, "migrations");
  cpSync(MIGRATIONS_FOLDER, copy, { recursive: true });
  const file = path.join(copy, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= last);
  writeFileSync(file, JSON.stringify(journal));
  return copy;
}

const REMPLIR = `
  INSERT INTO users (id, email, name, role) VALUES ('u1', 'u1@example.com', 'Léa', 'admin');
  INSERT INTO audit_log (id, actor_user_id, action, target_type, target_id)
    SELECT 'l' || i, 'u1', 'client.update', 'client', i::text FROM generate_series(1, 5000) i;`;

it("base déjà remplie : lignes intactes, table et index pas réécrits, nouvelles lignes datées à l'écriture", async () => {
  const pg = new PGlite();
  pgs.push(pg);
  const db = drizzle({ client: pg });
  await migrate(db, { migrationsFolder: folderUpTo("0025") });
  await pg.exec(REMPLIR);
  const lignes = async () => (await pg.query("SELECT * FROM audit_log ORDER BY id")).rows;
  const fichiers = async () =>
    (await pg.query("SELECT relname, pg_relation_filenode(oid) AS f FROM pg_class WHERE relname LIKE 'audit_log%' ORDER BY relname")).rows;
  const avant = { lignes: await lignes(), fichiers: await fichiers() };
  expect(avant.lignes).toHaveLength(5000);

  const upTo0026 = folderUpTo("0026");
  await migrate(db, { migrationsFolder: upTo0026 });
  await migrate(db, { migrationsFolder: upTo0026 });
  expect(await lignes()).toEqual(avant.lignes);
  expect(await fichiers()).toEqual(avant.fichiers);

  await pg.exec("BEGIN; SELECT pg_sleep(0.02); INSERT INTO audit_log (id, actor_user_id, action, target_type) VALUES ('n', 'u1', 'x', 'client');");
  const { rows } = await pg.query<{ apres: boolean }>("SELECT created_at > now() AS apres FROM audit_log WHERE id = 'n'");
  await pg.exec("COMMIT");
  expect(rows[0]!.apres).toBe(true);
});

it.skipIf(!POSTGRES_BIN)("vrai PostgreSQL : 3 000 lignes d'une même transaction, toutes à des dates différentes, dans l'ordre d'écriture", async () => {
  const reel = await demarrerPostgres("Mdp-Factice-84");
  try {
    await reel.creerBase("journal");
    await migrateDatabase(reel.url("journal"));
    const client = postgres(reel.url("journal"), { max: 1, onnotice: () => {} });
    try {
      await client`INSERT INTO users (id, email, name, role) VALUES ('u1', 'u1@example.com', 'Léa', 'admin')`;
      await client.begin(async (tx) => {
        for (let i = 0; i < 3000; i++) {
          await tx`INSERT INTO audit_log (id, actor_user_id, action, target_type, target_id) VALUES (gen_random_uuid()::text, 'u1', 'x', 'client', ${String(i)})`;
        }
      });
      const rows = await client<{ n: number }[]>`SELECT target_id::int AS n FROM audit_log ORDER BY created_at DESC, id DESC`;
      expect(rows.map((r) => r.n)).toEqual(Array.from({ length: 3000 }, (_, i) => 2999 - i));
      const [{ differentes }] = (await client`SELECT count(DISTINCT created_at)::int AS differentes FROM audit_log`) as unknown as [{ differentes: number }];
      expect(differentes).toBe(3000);
    } finally {
      await client.end();
    }
  } finally {
    await reel.arreter();
  }
}, 120_000);
