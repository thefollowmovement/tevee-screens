// Relevé des requêtes envoyées à une base PGlite de test (T37).
//
// RÉSERVÉ AUX TESTS : second client Drizzle sur la MÊME base en mémoire, qui
// note chaque requête avant de l'envoyer. Rien n'est modifié dans le code testé.
import "server-only";
import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { Database } from "@/server/db";
import * as schema from "@/server/db/schema";

export interface LoggedQuery {
  query: string;
  params: unknown[];
}

/** `db` : même base que `source`, chaque requête est ajoutée à `log` ; `client` : pour un EXPLAIN. */
export function withQueryLog(source: Database, log: LoggedQuery[]): { db: Database; client: PGlite } {
  const client = (source as unknown as { $client: PGlite }).$client;
  const logger = { logQuery: (query: string, params: unknown[]) => void log.push({ query, params }) };
  return { db: drizzle({ client, schema, logger }), client };
}
