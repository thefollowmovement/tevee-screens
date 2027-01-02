// T56 : migration 0019 (index des tâches par client et diffusion express) appliquée sur
// une base déjà remplie : aucune ligne changée, l'index existe, rien d'autre
// n'a bougé. Même méthode que pour 0018 (migration-0018.t37.qa.test.ts).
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

/** Copie des migrations, journal coupé après `last` (ex. « 0018 »). */
function folderUpTo(last: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "t56-mig-"));
  dirs.push(root);
  const copy = path.join(root, "migrations");
  cpSync(MIGRATIONS_FOLDER, copy, { recursive: true });
  const journal = readJournal(copy);
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= last);
  writeFileSync(path.join(copy, "meta", "_journal.json"), JSON.stringify(journal));
  return copy;
}

const indexes = async (pg: PGlite) =>
  (await pg.query<{ name: string; def: string }>("SELECT indexname AS name, indexdef AS def FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1")).rows;

it("base déjà remplie : tâches intactes, un seul index en plus, double migration sans effet", async () => {
  const pg = new PGlite();
  pgs.push(pg);
  const db = drizzle({ client: pg, schema });
  await migrate(db, { migrationsFolder: folderUpTo("0018") });
  // Tâches de tout genre, dont des tâches express sans client ou sans diffusion.
  await pg.exec(`
    INSERT INTO clients (id, name) VALUES ('ca', 'Le Comptoir'), ('cb', 'Boulangerie');
    INSERT INTO jobs (id, client_id, type, status, payload)
      SELECT 'j' || n, CASE n % 3 WHEN 0 THEN 'ca' WHEN 1 THEN 'cb' END,
        (ARRAY['sync_express', 'publish', 'sync_campaign'])[1 + n % 3 * (n % 2)],
        (ARRAY['succeeded', 'failed'])[1 + n % 2]::job_status,
        CASE n % 10 WHEN 0 THEN '{}'::jsonb ELSE jsonb_build_object('broadcastId', 'd' || n % 7) END
      FROM generate_series(1, 300) n;
  `);
  const before = await pg.query("SELECT * FROM jobs ORDER BY id");
  expect(before.rows).toHaveLength(300);
  const indexesBefore = await indexes(pg);

  const upTo0019 = folderUpTo("0019");
  await migrate(db, { migrationsFolder: upTo0019 });
  await migrate(db, { migrationsFolder: upTo0019 });
  expect((await pg.query("SELECT * FROM jobs ORDER BY id")).rows).toEqual(before.rows);
  const added = (await indexes(pg)).filter((i) => !indexesBefore.some((b) => b.name === i.name && b.def === i.def));
  expect(added).toEqual([
    {
      name: "jobs_client_broadcast_type_idx",
      def: expect.stringMatching(/^CREATE INDEX .* btree \(client_id, \(\(payload ->> 'broadcastId'::text\)\), type\)$/),
    },
  ]);
  expect(await indexes(pg)).toHaveLength(indexesBefore.length + 1);

  // Encore là après les migrations suivantes, et non unique : l'historique d'une diffusion compte plusieurs tâches.
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  expect((await indexes(pg)).map((i) => i.name)).toContain("jobs_client_broadcast_type_idx");
  await pg.exec(`INSERT INTO jobs (id, client_id, type, status, payload) VALUES
    ('x1', 'ca', 'sync_express', 'succeeded', '{"broadcastId":"d1"}'), ('x2', 'ca', 'sync_express', 'failed', '{"broadcastId":"d1"}')`);
});

it("journal des migrations : 0019 est datée après les précédentes (sinon elle serait sautée sur une base existante)", () => {
  const { entries } = readJournal(MIGRATIONS_FOLDER);
  const at = entries.find((e) => e.tag.startsWith("0019"))!.when;
  expect(at).toBeGreaterThan(Math.max(...entries.filter((e) => e.tag.slice(0, 4) < "0019").map((e) => e.when)));
});
