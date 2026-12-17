// Signe de vie du worker (T65), écrit par la boucle principale à la fin de
// chaque synchro. Jamais depuis une minuterie à part : une boucle bloquée ou
// retenue par une tâche ne doit plus en donner.
import { serviceHeartbeat } from "@/server/db/schema";
import { nextHeartbeat } from "@/server/health/rules";
import type { WorkerDeps } from "./deps";
import { logNamedError } from "./log-text";

/** Enregistre la fin d'une synchro. Une écriture ratée est journalisée et n'arrête rien. */
export async function recordHeartbeat(deps: Pick<WorkerDeps, "db" | "logger" | "now" | "config">, syncOk: boolean): Promise<void> {
  try {
    const [previous] = await deps.db.select().from(serviceHeartbeat).limit(1);
    const next = nextHeartbeat(previous ?? null, deps.now(), syncOk, deps.config.syncIntervalMs);
    await deps.db
      .insert(serviceHeartbeat)
      .values({ id: 1, ...next })
      .onConflictDoUpdate({ target: serviceHeartbeat.id, set: next });
  } catch (error) {
    deps.logger.error(`Signe de vie non enregistré : ${logNamedError(error)}`);
  }
}
