// Tests QA (T08c) : la migration 0008 appliquée sur une base existante (déjà
// migrée jusqu'à 0007, avec des éléments d'écran) : colonne ajoutée sans
// perte, version des réglages = dernière écriture connue, nouvelles lignes
// remplies d'office.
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
const clients: PGlite[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Copie du dossier de migrations limitée aux entrées 0000 → 0007. */
function foldersUpTo0007(): { before: string; full: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), "t08c-mig-"));
  dirs.push(root);
  const before = path.join(root, "avant");
  cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
  const journalPath = path.join(before, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  // Toutes les migrations après 0007 sont retirées (0008 et les suivantes, ex. 0009 de T09b).
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= "0007");
  expect(journal.entries.at(-1)!.tag).toBe("0007_publication");
  writeFileSync(journalPath, JSON.stringify(journal));
  return { before, full: MIGRATIONS_FOLDER };
}

describe("migration 0008 sur une base existante", () => {
  it("ajoute settings_updated_at = updated_at pour les éléments existants, sans toucher au reste", async () => {
    const { before, full } = foldersUpTo0007();
    const client = new PGlite();
    clients.push(client);
    const db = drizzle({ client, schema });
    await migrate(db, { migrationsFolder: before });

    await client.exec(`
      INSERT INTO clients (id, name) VALUES ('c1', 'Boulangerie');
      INSERT INTO screens (id, name, xibo_display_id, client_id) VALUES ('s1', 'Vitrine', 1, 'c1');
      INSERT INTO media (id, client_id, name, type, size_bytes, mime_type) VALUES ('m1', 'c1', 'a.png', 'image', 10, 'image/png');
      INSERT INTO screen_items (id, screen_id, media_id, position, duration_seconds, created_at, updated_at)
        VALUES ('i1', 's1', 'm1', 0, 12, '2026-01-01T09:00:00Z', '2026-03-29T00:30:00Z'),
               ('i2', 's1', 'm1', 1, NULL, '2025-10-26T00:00:00Z', '2025-10-26T01:30:00Z');
    `);
    const colsBefore = await client.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'screen_items' AND column_name = 'settings_updated_at'",
    );
    expect(colsBefore.rows).toHaveLength(0);

    await migrate(db, { migrationsFolder: full });

    const rows = await client.query<{ id: string; position: number; duration_seconds: number | null; s: Date; u: Date }>(
      "SELECT id, position, duration_seconds, settings_updated_at AS s, updated_at AS u FROM screen_items ORDER BY id",
    );
    expect(rows.rows.map((r) => [r.id, r.position, r.duration_seconds])).toEqual([
      ["i1", 0, 12],
      ["i2", 1, null],
    ]);
    for (const r of rows.rows) expect(new Date(r.s).getTime()).toBe(new Date(r.u).getTime());
    expect(new Date(rows.rows[0]!.s).toISOString()).toBe("2026-03-29T00:30:00.000Z");

    // Nouvelle ligne après migration : remplie d'office (NOT NULL DEFAULT now()).
    await client.exec("INSERT INTO screen_items (id, screen_id, media_id, position) VALUES ('i3', 's1', 'm1', 2)");
    const fresh = await client.query<{ s: Date | null }>("SELECT settings_updated_at AS s FROM screen_items WHERE id = 'i3'");
    expect(fresh.rows[0]!.s).not.toBeNull();
    await expect(client.exec("UPDATE screen_items SET settings_updated_at = NULL WHERE id = 'i1'")).rejects.toThrow();

    // Rejouer les migrations ne fait rien de plus (déjà appliquées).
    await migrate(db, { migrationsFolder: full });
    const again = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM screen_items");
    expect(again.rows[0]!.n).toBe(3);
  });
});
