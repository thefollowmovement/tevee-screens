// Vérification de la base PostgreSQL au démarrage du worker (T63), sortie de
// index.ts pour être testée. T14zd : une base qui gêne la recherche de la
// médiathèque (PostgreSQL < 13, pas en UTF8, LC_CTYPE C ou POSIX) n'empêche
// jamais le démarrage : une ligne d'avertissement par problème.
import {
  compatibilityLogLines,
  describeDatabaseError,
  lateDatabaseMessage,
  NEWER_DATABASE_MESSAGE,
  readPostgresMigrationState,
} from "@/server/db/migration-state";
import type { Logger } from "./deps";

/** Raison de ne pas démarrer sur cette base PostgreSQL, ou `null` (T63). */
export async function checkPostgresDatabase(
  url: string,
  logger: Logger,
  read: typeof readPostgresMigrationState = readPostgresMigrationState,
): Promise<string | null> {
  try {
    const state = await read(url);
    if (state.status === "late") return `Le worker ne démarre pas. ${lateDatabaseMessage(state.missing)}`;
    if (state.status === "newer") logger.warn(NEWER_DATABASE_MESSAGE);
    for (const line of compatibilityLogLines(state.compatibility)) logger.warn(`Attention\u00a0: ${line}`);
    return null;
  } catch (error) {
    return `Le worker ne démarre pas\u00a0: ${describeDatabaseError(error)}`;
  }
}
