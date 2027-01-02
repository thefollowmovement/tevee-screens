// T94 : `insertJob(..., { skipIfTaken })` sur un vrai PostgreSQL, avec le
// pilote de la production (postgres.js) : il nomme l'index refusé autrement
// que PGlite (`constraint_name`). Le refus de la tâche active d'une diffusion
// express est toléré, la transaction continue ; un autre index unique fait
// toujours échouer.
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AccessContext } from "@/server/auth";
import { insertJob } from "@/server/auth/repositories/jobs";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createDatabase, MIGRATIONS_FOLDER } from "./client";
import { jobs } from "./schema";

const DELAI = 180_000;
const admin: AccessContext = { userId: "u-admin", role: "admin", clientId: null };

describe.skipIf(!POSTGRES_BIN)("T94 : insertJob skipIfTaken, vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let handle: ReturnType<typeof createDatabase>;
  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-94");
    await pg.creerBase("t94");
    const client = postgres(pg.url("t94"), { max: 1, onnotice: () => {} });
    try {
      await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER });
      await client.unsafe(`
        insert into clients (id, name) values ('cA', 'Le Comptoir');
        insert into users (id, email, name, role, client_id) values ('u-admin', 'admin@example.com', 'Admin', 'admin', null);`);
    } finally {
      await client.end();
    }
    handle = createDatabase(pg.url("t94"));
  }, DELAI);
  afterAll(async () => {
    await handle?.close();
    await pg?.arreter();
  });

  const express = { type: "sync_express" as const, clientId: "cA", payload: { broadcastId: "diffusion-t94", syncRequests: 0 } };
  const capture = { type: "screenshot" as const, clientId: "cA", payload: { screenId: "s1" } };

  it("tâche express active déjà là : rien créé, la transaction continue ; autre index : erreur", async () => {
    const db = handle.db;
    await db.transaction(async (tx) => insertJob(tx, admin, express));
    const result = await db.transaction(async (tx) => {
      const skipped = await insertJob(tx, admin, express, { skipIfTaken: true });
      const after = await insertJob(tx, admin, capture);
      return { skipped, after };
    });
    expect(result.skipped).toBeUndefined();
    expect(result.after).toMatchObject({ type: "screenshot" });
    await expect(db.transaction(async (tx) => insertJob(tx, admin, capture, { skipIfTaken: true }))).rejects.toThrow();
    const rows = await db.select().from(jobs);
    expect(rows.map((r) => r.type).toSorted()).toEqual(["screenshot", "sync_express"]);
  });
});
