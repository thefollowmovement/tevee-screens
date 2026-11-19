// ⚠ ACCÈS BRUT À LA BASE, SANS GARDE D'ISOLATION ENTRE CLIENTS.
//
// Ce module donne le client Drizzle tel quel : aucune requête n'y est filtrée
// par client. Il est réservé :
//   - à la garde d'accès elle-même (`src/server/auth/`) ;
//   - au worker (`src/worker/` : synchro des états, exécution des jobs) ;
//   - aux scripts d'administration système (`scripts/` : seed, création d'admin)
//     et aux tests.
// Le code de l'application (pages, actions serveur, routes) ne doit JAMAIS
// l'importer : il passe par `@/server/auth`. Une règle ESLint
// (`no-restricted-imports`, voir `eslint.config.mjs`) le fait respecter.
import "server-only";
import { createDatabase, type DatabaseHandle } from "./client";

export {
  createDatabase,
  resolveDatabaseTarget,
  MIGRATIONS_FOLDER,
} from "./client";
export type { Database, DatabaseHandle, DatabaseTarget } from "./client";

const globalForDb = globalThis as typeof globalThis & {
  __teveeSystemDb?: DatabaseHandle;
};

/**
 * Base partagée du processus (créée une seule fois à partir de `DATABASE_URL`,
 * conservée entre les rechargements à chaud de `next dev`).
 */
export function getSystemDatabase(): DatabaseHandle {
  globalForDb.__teveeSystemDb ??= createDatabase();
  return globalForDb.__teveeSystemDb;
}
