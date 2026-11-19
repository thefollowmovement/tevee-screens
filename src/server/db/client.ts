import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate as migratePostgres } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import * as schema from "./schema";

export type Schema = typeof schema;

/** Type commun aux deux pilotes (PGlite et PostgreSQL). */
export type Database = PgDatabase<PgQueryResultHKT, Schema>;

export type DatabaseTarget =
  | { kind: "pglite"; dataDir: string | null }
  | { kind: "postgres"; url: string };

export interface DatabaseHandle {
  db: Database;
  target: DatabaseTarget;
  /** Applique les migrations du dossier `drizzle/`. */
  migrate: () => Promise<void>;
  close: () => Promise<void>;
}

const PGLITE_PREFIX = "pglite:";
const MIGRATIONS_FOLDER = path.join(process.cwd(), "drizzle");

/**
 * Choisit la base à partir de `DATABASE_URL` :
 * - absente, vide, `pglite:` ou `pglite:memory` → PGlite en mémoire ;
 * - `pglite:<dossier>` → PGlite stocké dans ce dossier (ex. `pglite:./.pglite/dev`) ;
 * - toute autre valeur → PostgreSQL (ex. `postgres://…`).
 */
export function resolveDatabaseTarget(url: string | undefined): DatabaseTarget {
  const value = url?.trim() ?? "";
  if (value === "" || value.startsWith(PGLITE_PREFIX)) {
    const rest = value.slice(PGLITE_PREFIX.length).trim();
    const inMemory = rest === "" || rest === "memory" || rest === "memory://";
    return { kind: "pglite", dataDir: inMemory ? null : rest };
  }
  return { kind: "postgres", url: value };
}

export function createDatabase(
  url: string | undefined = process.env.DATABASE_URL,
): DatabaseHandle {
  const target = resolveDatabaseTarget(url);

  if (target.kind === "pglite") {
    const client = target.dataDir ? new PGlite(target.dataDir) : new PGlite();
    const db = drizzlePglite({ client, schema });
    return {
      db,
      target,
      migrate: () => migratePglite(db, { migrationsFolder: MIGRATIONS_FOLDER }),
      close: () => client.close(),
    };
  }

  const client = postgres(target.url, { max: 10 });
  const db = drizzlePostgres({ client, schema });
  return {
    db,
    target,
    migrate: () => migratePostgres(db, { migrationsFolder: MIGRATIONS_FOLDER }),
    close: () => client.end(),
  };
}
