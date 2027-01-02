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
import { processSingleton } from "@/server/db/process-singleton";
import { createDatabase, type DatabaseHandle } from "./client";
import { hideQueryData } from "./errors-without-data";

export {
  createDatabase,
  resolveDatabaseTarget,
  MIGRATIONS_FOLDER,
} from "./client";
export type { Database, DatabaseHandle, DatabaseTarget } from "./client";

/**
 * App web (T81) : une page ou une connexion n'attend jamais sans fin une base
 * qui ne répond plus. Large : ces requêtes prennent quelques millisecondes.
 */
export const WEB_QUERY_TIMEOUT_SECONDS = 15;

export interface SystemDatabaseOptions {
  /**
   * Programme de fond (le worker), qui ne fait attendre personne et a son
   * propre journal : AUCUN DÉLAI sur les requêtes, et l'ERREUR ENTIÈRE, avec la
   * requête et ses valeurs. Jamais dans l'app web (T81, T84a, T85a).
   */
  backgroundProgram?: boolean;
}

/**
 * Base partagée du processus, créée une seule fois à partir de `DATABASE_URL`.
 * Rangée sur `globalThis` sous `Symbol.for("tevee.systemDb")` (voir
 * `processSingleton`) : pages, actions et routes de Next sont compilées dans
 * des paquets séparés et doivent partager la MÊME base (avec PGlite, deux
 * instances sur un même dossier ne voient pas les écritures l'une de l'autre).
 * Ce n'est pas une porte d'entrée : seul ce module, réservé à la garde, au
 * worker et aux scripts, sait la créer ; la règle ESLint reste la protection.
 * Sans option (app web) : délai de `WEB_QUERY_TIMEOUT_SECONDS`, et des erreurs
 * sans aucune donnée (T84a), car Next écrit au journal celles qui sortent d'une
 * page ou d'une route. L'option est prise en compte au premier appel du processus.
 */
export function getSystemDatabase({ backgroundProgram = false }: SystemDatabaseOptions = {}): DatabaseHandle {
  return processSingleton("systemDb", () =>
    backgroundProgram
      ? createDatabase(undefined, { queryTimeoutSeconds: 0 })
      : hideQueryData(createDatabase(undefined, { queryTimeoutSeconds: WEB_QUERY_TIMEOUT_SECONDS })),
  );
}
