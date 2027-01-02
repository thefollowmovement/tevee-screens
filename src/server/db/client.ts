import "server-only";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate as migratePostgres } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { checkDatabaseUrl, pgliteDataDir } from "./database-url";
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
/**
 * Dossier `drizzle/` à la racine du dépôt, résolu à partir de l'emplacement de
 * ce fichier (et non du dossier courant) : les migrations sont trouvées quel
 * que soit l'endroit d'où le processus est lancé (tests, worker, scripts).
 * Peut être forcé par `MIGRATIONS_DIR` (utile si l'app est empaquetée).
 * Lu une seule fois, au chargement du module.
 */
const MIGRATIONS_DIR_FROM_ENV = process.env.MIGRATIONS_DIR?.trim() ?? "";

/**
 * T169 : `MIGRATIONS_FOLDER` vient-il de `MIGRATIONS_DIR` ? Calculé au même
 * moment que lui (une variable changée ensuite ne compte plus, comme pour le
 * dossier). Sert au message de `checkMigrationsFolder`.
 */
export const MIGRATIONS_FOLDER_FROM_ENV = MIGRATIONS_DIR_FROM_ENV !== "";

export const MIGRATIONS_FOLDER =
  MIGRATIONS_DIR_FROM_ENV ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "drizzle");

/**
 * Choisit la base à partir de `DATABASE_URL` (vérifiée par `checkDatabaseUrl`) :
 * - absente ou vide, `pglite:` ou `pglite:memory` (hors production) → PGlite en mémoire ;
 * - `pglite:<dossier>` → PGlite stocké dans ce dossier (ex. `pglite:./.pglite/dev`) ;
 *   règle détaillée dans `pgliteDataDir` (même règle que `checkDatabaseUrl`) ;
 * - `postgres://…` ou `postgresql://…` → PostgreSQL.
 * Toute autre valeur, ou une base en mémoire (absente comprise) en production, est refusée
 * (`DatabaseConfigError`, message sans le mot de passe).
 */
export function resolveDatabaseTarget(
  url: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): DatabaseTarget {
  const value = checkDatabaseUrl(url, nodeEnv);
  if (value === "" || value.startsWith(PGLITE_PREFIX)) {
    return { kind: "pglite", dataDir: pgliteDataDir(value) };
  }
  return { kind: "postgres", url: value };
}

/**
 * Tests seulement (T34) : chemin d'une archive PGlite déjà migrée, écrite une
 * fois par lancement de Vitest (`src/test-utils/pglite-instantane.global-setup.ts`).
 * Absente (dev, worker, build, e2e, production) : rien ne change.
 * Attention : les sous-processus lancés par les tests héritent de la variable ;
 * une base `pglite:memory` ouverte dans l'un d'eux partirait donc de l'archive.
 */
export const PGLITE_TEST_SNAPSHOT_ENV = "TEVEE_TESTS_INSTANTANE_PGLITE";

export interface CreateDatabaseOptions {
  /**
   * Tests : base PGlite en mémoire vierge (sans aucune migration appliquée),
   * même quand l'instantané des tests est disponible. Indispensable pour les
   * tests qui appliquent des migrations partielles ou depuis zéro.
   */
  vierge?: boolean;
  /**
   * PostgreSQL seulement (T81) : délai maximum d'une requête, en secondes.
   * Hors transaction, il comprend l'attente d'une connexion libre ; pour une
   * transaction, il compte pour chaque requête à partir de `begin`. Au-delà, la
   * requête est annulée et lève `QUERY_TIMEOUT` ; si la base ne répond pas à
   * l'annulation en 5 s, la connexion est fermée. Sert aussi de délai pour
   * l'attente d'une connexion libre, `begin` compris (T82, `QUEUE_TIMEOUT`).
   * 0 : aucun délai. Absent : ceux de `DATABASE_URL` s'il y en a, sinon aucun.
   */
  queryTimeoutSeconds?: number;
}

const SNAPSHOT_CACHE = Symbol.for("tevee.instantanePgliteTests");
type SnapshotCache = { file: string; archive: Blob };

/**
 * Archive de l'instantané des tests, lue une seule fois par processus
 * (cache sur `globalThis`), ou `undefined` si la variable de test est absente.
 * Archive illisible ou vide : erreur claire, jamais de repli silencieux.
 */
function testSnapshot(): Blob | undefined {
  const file = process.env[PGLITE_TEST_SNAPSHOT_ENV]?.trim();
  if (!file) return undefined;
  const store = globalThis as { [SNAPSHOT_CACHE]?: SnapshotCache };
  const cached = store[SNAPSHOT_CACHE];
  if (cached?.file === file) return cached.archive;
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    throw new Error(`Instantané PGlite des tests illisible (${file}).`, { cause: error });
  }
  if (bytes.byteLength === 0) {
    throw new Error(`Instantané PGlite des tests vide (${file}).`);
  }
  const archive = new Blob([new Uint8Array(bytes)], { type: "application/x-tar" });
  store[SNAPSHOT_CACHE] = { file, archive };
  return archive;
}

/**
 * Ouvre la base désignée par `url` (PGlite ou PostgreSQL).
 */
export function createDatabase(
  url: string | undefined = process.env.DATABASE_URL,
  options: CreateDatabaseOptions = {},
): DatabaseHandle {
  const target = resolveDatabaseTarget(url);

  if (target.kind === "pglite") {
    // Instantané des tests : seulement pour une base EN MÉMOIRE, jamais pour
    // `pglite:<dossier>` ni PostgreSQL, et seulement si la variable est posée.
    const snapshot = target.dataDir === null && !options.vierge ? testSnapshot() : undefined;
    const client = target.dataDir
      ? new PGlite(target.dataDir)
      : snapshot
        ? new PGlite({ loadDataDir: snapshot })
        : new PGlite();
    const db = drizzlePglite({ client, schema });
    return {
      db,
      target,
      migrate: snapshot
        ? async () => {
            try {
              await client.waitReady;
            } catch (error) {
              throw new Error("Chargement de l'instantané PGlite des tests impossible.", { cause: error });
            }
            // N'applique que les migrations ajoutées après l'instantané (mode surveillance).
            await migratePglite(db, { migrationsFolder: MIGRATIONS_FOLDER });
          }
        : () => migratePglite(db, { migrationsFolder: MIGRATIONS_FOLDER }),
      close: () => client.close(),
    };
  }

  // `undefined` : le pilote garde la valeur écrite dans l'adresse (`?query_timeout=…`).
  const client = postgres(target.url, {
    max: 10,
    query_timeout: options.queryTimeoutSeconds,
    queue_timeout: options.queryTimeoutSeconds,
  });
  const db = drizzlePostgres({ client, schema });
  return {
    db,
    target,
    migrate: () => migratePostgres(db, { migrationsFolder: MIGRATIONS_FOLDER }),
    close: () => client.end(),
  };
}
