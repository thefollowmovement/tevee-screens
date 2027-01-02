// QA T37 : migration 0018 (index des tâches par type et client) appliquée sur
// une base qui a déjà des tâches : aucune ligne changée, l'index existe, et
// les règles d'unicité des tâches actives restent en place.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "./client";
import * as schema from "./schema";

interface Journal {
  entries: { idx: number; when: number; tag: string }[];
}
const readJournal = (folder: string) => JSON.parse(readFileSync(path.join(folder, "meta", "_journal.json"), "utf8")) as Journal;

const dirs: string[] = [];
const pgs: PGlite[] = [];
afterEach(async () => {
  for (const c of pgs.splice(0)) await c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folderUpTo0017(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "t37-qa-mig-"));
  dirs.push(root);
  const before = path.join(root, "avant");
  cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
  const journal = readJournal(before);
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= "0017");
  writeFileSync(path.join(before, "meta", "_journal.json"), JSON.stringify(journal));
  return before;
}

const indexes = async (pg: PGlite) =>
  (await pg.query<{ name: string; def: string }>("SELECT indexname AS name, indexdef AS def FROM pg_indexes WHERE tablename = 'jobs' ORDER BY 1")).rows;

it("base déjà remplie : tâches intactes, un seul index en plus, double migration sans effet", async () => {
  const pg = new PGlite();
  pgs.push(pg);
  const db = drizzle({ client: pg, schema });
  await migrate(db, { migrationsFolder: folderUpTo0017() });
  await pg.exec(`
    INSERT INTO clients (id, name) VALUES ('ca', 'Le Comptoir'), ('cb', 'Boulangerie');
    INSERT INTO jobs (id, client_id, type, status, payload)
      SELECT 'j' || n, CASE n % 3 WHEN 0 THEN 'ca' WHEN 1 THEN 'cb' END,
        (ARRAY['publish', 'screenshot', 'upload_media', 'prepare_screen', 'sync_campaign'])[1 + n % 5],
        (ARRAY['succeeded', 'failed'])[1 + n % 2]::job_status, jsonb_build_object('screenId', 's' || n % 7)
      FROM generate_series(1, 500) n;
    INSERT INTO jobs (id, client_id, type, status, payload) VALUES ('actif', 'ca', 'publish', 'pending', '{"screenId":"s1"}');
  `);
  const before = await pg.query("SELECT * FROM jobs ORDER BY id");
  const indexesBefore = await indexes(pg);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  // Toutes les migrations suivantes sont passées aussi : la 0021 (T67) ajoute une colonne, vide pour les tâches existantes.
  expect((await pg.query("SELECT * FROM jobs ORDER BY id")).rows).toEqual(
    before.rows.map((row) => ({ ...(row as object), requested_by_user_id: null })),
  );
  expect(before.rows).toHaveLength(501);
  const after = await indexes(pg);
  // Les migrations suivantes pourront ajouter des index : celui de T37 est là, aucun n'a disparu.
  expect(after).toEqual(expect.arrayContaining(indexesBefore));
  expect(after.find((i) => i.name === "jobs_type_client_idx")?.def).toMatch(/btree \(type, client_id\)$/);
  // Index non unique : deux tâches du même type pour un client restent possibles, deux publications actives d'un écran non.
  await pg.exec(`INSERT INTO jobs (id, client_id, type, status, payload) VALUES ('autre', 'ca', 'publish', 'pending', '{"screenId":"s2"}')`);
  await expect(
    pg.exec(`INSERT INTO jobs (id, client_id, type, status, payload) VALUES ('double', 'ca', 'publish', 'pending', '{"screenId":"s1"}')`),
  ).rejects.toThrow();
});

it("journal des migrations : 0018 est datée après 0017 (sinon elle serait sautée sur une base existante)", () => {
  const { entries } = readJournal(MIGRATIONS_FOLDER);
  const at = (prefix: string) => entries.find((e) => e.tag.startsWith(prefix))!.when;
  expect(at("0018")).toBeGreaterThan(Math.max(...entries.filter((e) => e.tag.slice(0, 4) < "0018").map((e) => e.when)));
});
