// Dépendances communes des fonctions du worker (injectées : testables sans la boucle).
import type { AccessContext, Job } from "@/server/auth";
import type { Database } from "@/server/db";
import type { XiboClient } from "@/server/xibo";
import type { WorkerConfig } from "./config";

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** Journal sur la console, préfixé et horodaté. Ne jamais y écrire de secret. */
export const consoleLogger: Logger = {
  info: (m) => console.log(`[worker] ${new Date().toISOString()} ${m}`),
  warn: (m) => console.warn(`[worker] ${new Date().toISOString()} ${m}`),
  error: (m) => console.error(`[worker] ${new Date().toISOString()} ${m}`),
};

export interface WorkerDeps {
  /** Base brute (accès système) : le worker écrit l'état des écrans et l'avancement des jobs. */
  db: Database;
  xibo: XiboClient;
  config: WorkerConfig;
  logger: Logger;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}

/** Identifiant (fictif) de l'utilisateur « worker » dans les contextes d'accès. */
export const WORKER_USER_ID = "systeme:worker";

/**
 * Contexte d'accès avec lequel le worker relit les identifiants d'un job via
 * la garde, limité au client du job :
 * - job créé par un client : contexte « client » de ce client (les mêmes
 *   droits que l'auteur, pas plus) ;
 * - job créé par l'équipe Tevee ou le système pour un client : équipe Tevee
 *   « dans l'espace » de ce client ;
 * - job sans client : admin global (accepté seulement si l'auteur n'est pas
 *   un client, vérifié avant par l'exécuteur).
 *
 * Ce contexte sert aux LECTURES : `WORKER_USER_ID` n'existe pas dans `users`,
 * une écriture via la garde (qui journalise l'auteur) échouerait.
 */
export function jobAccessContext(job: Pick<Job, "clientId" | "createdByRole">): AccessContext {
  if (job.clientId && job.createdByRole === "client") {
    return { userId: WORKER_USER_ID, role: "client", clientId: job.clientId };
  }
  return job.clientId
    ? { userId: WORKER_USER_ID, role: "admin", clientId: null, actingAsClientId: job.clientId }
    : { userId: WORKER_USER_ID, role: "admin", clientId: null };
}

/** Message d'une erreur sans détails techniques superflus (pas de pile). */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
