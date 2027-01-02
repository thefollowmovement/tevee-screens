// Tests QA (T10a) : la migration 0010 appliquée sur une base existante (déjà
// migrée jusqu'à 0009) qui contient des tâches de tous types, dont d'anciennes
// tâches « express_broadcast » jamais exécutées.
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

function folderUpTo0009(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "t10a-mig-"));
  dirs.push(root);
  const before = path.join(root, "avant");
  cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
  const journalPath = path.join(before, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= "0009");
  expect(journal.entries.at(-1)!.tag).toBe("0009_synchro_campagnes");
  writeFileSync(journalPath, JSON.stringify(journal));
  return before;
}

describe("migration 0010 sur une base qui contient déjà des tâches", () => {
  it("supprime seulement les anciennes tâches express_broadcast, garde les autres, et pose les nouvelles règles", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = drizzle({ client, schema });
    await migrate(db, { migrationsFolder: folderUpTo0009() });

    await client.exec(`
      INSERT INTO clients (id, name) VALUES ('c1', 'Boulangerie'), ('c2', 'Fleuriste');
      INSERT INTO jobs (id, client_id, type, payload, status) VALUES
        ('j1', 'c1', 'express_broadcast', '{"broadcastId":"x1"}', 'pending'),
        ('j2', 'c1', 'express_broadcast', '{"broadcastId":"x1"}', 'failed'),
        ('j3', 'c1', 'publish', '{"screenId":"s1"}', 'pending'),
        ('j4', 'c1', 'sync_campaign', '{"campaignId":"k1"}', 'running'),
        ('j5', NULL, 'sync', '{}', 'succeeded'),
        ('j6', 'c2', 'upload_media', '{"mediaId":"m1"}', 'failed'),
        ('j7', 'c1', 'screenshot', '{}', 'waiting');
    `);

    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

    const rows = await client.query<{ id: string; type: string; status: string }>(
      "SELECT id, type, status FROM jobs ORDER BY id",
    );
    expect(rows.rows).toEqual([
      { id: "j3", type: "publish", status: "pending" },
      { id: "j4", type: "sync_campaign", status: "running" },
      { id: "j5", type: "sync", status: "succeeded" },
      { id: "j6", type: "upload_media", status: "failed" },
      { id: "j7", type: "screenshot", status: "waiting" },
    ]);

    // L'ancien type est refusé, le nouveau accepté.
    await expect(
      client.exec(`INSERT INTO jobs (id, client_id, type, payload) VALUES ('bad', 'c1', 'express_broadcast', '{}')`),
    ).rejects.toThrow();
    await client.exec(
      `INSERT INTO jobs (id, client_id, type, payload) VALUES ('e1', 'c1', 'sync_express', '{"broadcastId":"b1","syncRequests":0}')`,
    );
    // Une seule tâche active par diffusion et par client…
    await expect(
      client.exec(
        `INSERT INTO jobs (id, client_id, type, payload, status) VALUES ('e2', 'c1', 'sync_express', '{"broadcastId":"b1"}', 'waiting')`,
      ),
    ).rejects.toThrow();
    // … mais une tâche terminée, une autre diffusion ou un autre client ne gênent pas.
    await client.exec(`
      INSERT INTO jobs (id, client_id, type, payload, status) VALUES
        ('e3', 'c1', 'sync_express', '{"broadcastId":"b1"}', 'failed'),
        ('e4', 'c1', 'sync_express', '{"broadcastId":"b1"}', 'succeeded'),
        ('e5', 'c1', 'sync_express', '{"broadcastId":"b2"}', 'pending'),
        ('e6', 'c2', 'sync_express', '{"broadcastId":"b1"}', 'pending');
    `);

    // Rejouer les migrations ne change rien.
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    const count = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM jobs");
    expect(count.rows[0]!.n).toBe(10);
  });
});
