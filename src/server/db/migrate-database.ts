// Mise à jour de la base (`npm run db:migrate`, T63). Réservé aux scripts.
import "server-only";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { createDatabase, MIGRATIONS_FOLDER, resolveDatabaseTarget } from "./client";
import { checkPersistentDatabaseUrl, DatabaseConfigError } from "./database-url";
import { readMigrationState, type MigrationState, type QueryRows } from "./migration-state";
import { ensurePgliteParentDir } from "./pglite-dir";

/**
 * Verrou consultatif « une seule mise à jour à la fois » : 0x746d6967, les
 * octets ASCII de « tmig ». Différent de celui du worker (`WORKER_LOCK_KEY`).
 */
export const MIGRATION_LOCK_KEY = 1_953_327_463;

export type MigrateResult = { status: "applied"; count: number } | { status: "current" } | { status: "newer" };

/**
 * Une migration a échoué et, vérification faite, RIEN n'a été enregistré (tout
 * passe dans une seule transaction). L'erreur d'origine est dans `cause`.
 */
export class NothingMigratedError extends Error {
  constructor(cause: unknown) {
    super("La mise à jour de la base a échoué, rien n'a été enregistré.", { cause });
    this.name = "NothingMigratedError";
  }
}

/** Applique les migrations manquantes. Relançable ; deux lancements en même temps passent l'un après l'autre. */
export async function migrateDatabase(
  url: string | undefined,
  onWait: () => void = () => {},
): Promise<MigrateResult> {
  const target = resolveDatabaseTarget(checkPersistentDatabaseUrl(url));

  if (target.kind === "pglite") {
    ensurePgliteParentDir(url);
    const handle = createDatabase(url);
    try {
      const query: QueryRows = async (text) =>
        ((await handle.db.execute(sql.raw(text))) as unknown as { rows: Record<string, unknown>[] }).rows;
      return await applyMissing(query, handle.migrate);
    } finally {
      await handle.close();
    }
  }

  // Une seule connexion, jamais renouvelée : elle porte le verrou ET les migrations.
  const client = postgres(target.url, {
    max: 1,
    max_lifetime: null,
    idle_timeout: null,
    connect_timeout: 10,
    onnotice: () => {},
  });
  try {
    const [free] = await client`select pg_try_advisory_lock(${MIGRATION_LOCK_KEY}::bigint) as locked`;
    if (free?.locked !== true) {
      onWait();
      await client`select pg_advisory_lock(${MIGRATION_LOCK_KEY}::bigint)`;
    }
    return await applyMissing(
      async (text) => [...(await client.unsafe(text))],
      () => migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER }),
    );
  } finally {
    // Fermer la connexion relâche le verrou.
    await client.end({ timeout: 5 }).catch(() => {});
  }
}

async function applyMissing(query: QueryRows, migrateAll: () => Promise<void>): Promise<MigrateResult> {
  const before: MigrationState = await readMigrationState(query);
  if (before.status !== "late") return before;
  try {
    await migrateAll();
  } catch (error) {
    // Ne l'affirmer que si la base le confirme (connexion perdue : on ne sait pas).
    const after = await readMigrationState(query).catch(() => null);
    const unchanged = after?.status === "late" && after.missing === before.missing;
    throw unchanged ? new NothingMigratedError(error) : error;
  }
  if ((await readMigrationState(query)).status === "late") {
    // Dossier des migrations (MIGRATIONS_DIR) plus ancien que le code.
    throw new DatabaseConfigError(
      "Il manque encore des mises à jour\u00a0: le dossier des migrations ne correspond pas à cette version de l'application (vérifiez MIGRATIONS_DIR, à laisser vide en général).",
    );
  }
  return { status: "applied", count: before.missing };
}
