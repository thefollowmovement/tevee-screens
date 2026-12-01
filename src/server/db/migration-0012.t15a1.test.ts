// T15a1 : la migration 0012 appliquée sur une base existante (déjà migrée
// jusqu'à 0011) qui contient des clients et des écrans : chaque client reçoit
// un restaurant par défaut (son nom) qui reprend ses écrans attribués ; l'écran
// libre reste sans restaurant ; les nouvelles règles de la base s'appliquent.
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

function folderUpTo0011(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "t15a1-mig-"));
  dirs.push(root);
  const before = path.join(root, "avant");
  cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
  const journalPath = path.join(before, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= "0011");
  expect(journal.entries.at(-1)!.tag).toBe("0011_diffusion_express_remplacee");
  writeFileSync(journalPath, JSON.stringify(journal));
  return before;
}

describe("migration 0012 (restaurants) sur une base qui contient déjà des clients et des écrans", () => {
  it("un restaurant par défaut par client, qui reprend ses écrans ; l'écran libre reste sans restaurant", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = drizzle({ client, schema });
    await migrate(db, { migrationsFolder: folderUpTo0011() });

    await client.exec(`
      INSERT INTO clients (id, name) VALUES ('c1', 'Boulangerie Martin'), ('c2', 'Le Comptoir'), ('c3', 'Sans écran');
      INSERT INTO screens (id, client_id, name, xibo_display_id) VALUES
        ('s1', 'c1', 'Caisse', 1),
        ('s2', 'c1', 'Vitrine', 2),
        ('s3', 'c2', 'Terrasse', 3),
        ('s4', NULL, 'Nouvel écran', 4);
    `);

    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

    const restos = await client.query<{ id: string; client_id: string; name: string; closing_time: string | null }>(
      "SELECT id, client_id, name, closing_time FROM restaurants ORDER BY client_id",
    );
    expect(restos.rows.map((r) => [r.client_id, r.name, r.closing_time])).toEqual([
      ["c1", "Boulangerie Martin", null],
      ["c2", "Le Comptoir", null],
      ["c3", "Sans écran", null],
    ]);
    const restaurantOf = (clientId: string) => restos.rows.find((r) => r.client_id === clientId)!.id;

    const rows = await client.query<{ id: string; client_id: string | null; restaurant_id: string | null }>(
      "SELECT id, client_id, restaurant_id FROM screens ORDER BY id",
    );
    expect(rows.rows).toEqual([
      { id: "s1", client_id: "c1", restaurant_id: restaurantOf("c1") },
      { id: "s2", client_id: "c1", restaurant_id: restaurantOf("c1") },
      { id: "s3", client_id: "c2", restaurant_id: restaurantOf("c2") },
      { id: "s4", client_id: null, restaurant_id: null },
    ]);

    // Nouvelles règles : restaurant d'un autre client refusé…
    await expect(client.exec(`UPDATE screens SET restaurant_id = '${restaurantOf("c2")}' WHERE id = 's1'`)).rejects.toThrow();
    // … nom en double chez le même client refusé (majuscules et espaces ignorés)…
    await expect(
      client.exec(`INSERT INTO restaurants (id, client_id, name) VALUES ('r-dup', 'c1', '  boulangerie martin ')`),
    ).rejects.toThrow();
    // … deuxième restaurant : un écran attribué sans restaurant est refusé…
    await client.exec(`INSERT INTO restaurants (id, client_id, name) VALUES ('r-2', 'c1', 'Martin Gare')`);
    await expect(client.exec(`UPDATE screens SET client_id = 'c1' WHERE id = 's4'`)).rejects.toThrow();
    // … mais accepté avec un restaurant du client.
    await client.exec(`UPDATE screens SET client_id = 'c1', restaurant_id = 'r-2' WHERE id = 's4'`);
    // Un restaurant qui a des écrans ne peut pas être supprimé, ni son client.
    await expect(client.exec(`DELETE FROM restaurants WHERE id = 'r-2'`)).rejects.toThrow();
    await expect(client.exec(`DELETE FROM clients WHERE id = 'c3'`)).rejects.toThrow();
  });
});
