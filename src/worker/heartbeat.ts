// Signe de vie du worker (T65), écrit par la boucle principale à la fin de
// chaque synchro. Jamais depuis une minuterie à part : une boucle bloquée ou
// retenue par une tâche ne doit plus en donner.
import { serviceHeartbeat } from "@/server/db/schema";
import { nextHeartbeat, type Heartbeat } from "@/server/health/rules";
import type { WorkerDeps } from "./deps";
import { logNamedError } from "./log-text";

type HeartbeatDeps = Pick<WorkerDeps, "db" | "logger" | "now" | "config">;

/**
 * Dernier signe de vie calculé, par worker (l'objet `deps` de sa boucle) : si
 * son écriture échoue, la ligne figée en base ne fait pas prendre chaque
 * synchro pour une reprise (les alertes « hors ligne » ne s'ouvriraient plus).
 */
const remembered = new WeakMap<object, Heartbeat>();

/** Dernier signe de vie connu : le plus récent entre la mémoire et la base. Base illisible : la mémoire seule. Ne lève jamais. */
async function lastHeartbeat(deps: HeartbeatDeps): Promise<Heartbeat | null> {
  const known = remembered.get(deps) ?? null;
  try {
    const [row] = await deps.db.select().from(serviceHeartbeat).limit(1);
    return row && (!known || row.lastRunAt > known.lastRunAt) ? row : known;
  } catch (error) {
    deps.logger.error(`Signe de vie illisible en base\u00a0: ${logNamedError(error)}`);
    return known;
  }
}

/** Signe de vie qui suit `previous`, avec les réglages du worker. */
function following(deps: HeartbeatDeps, previous: Heartbeat | null, syncOk: boolean): Heartbeat {
  const { syncIntervalMs, offlineAfterMinutes, collectIntervalMinutes } = deps.config;
  return nextHeartbeat(previous, deps.now(), syncOk, syncIntervalMs, offlineAfterMinutes, collectIntervalMinutes);
}

/**
 * Signe de vie de la synchro réussie en cours, calculé avant d'être écrit (il ne
 * l'est qu'à la fin) : sert aux alertes à reconnaître une reprise. Ne lève jamais.
 */
export async function upcomingHeartbeat(deps: HeartbeatDeps): Promise<Heartbeat> {
  return following(deps, await lastHeartbeat(deps), true);
}

/** Enregistre la fin d'une synchro. Une écriture ratée est journalisée et n'arrête rien. */
export async function recordHeartbeat(deps: HeartbeatDeps, syncOk: boolean): Promise<void> {
  const next = following(deps, await lastHeartbeat(deps), syncOk);
  remembered.set(deps, next);
  // Absent = effacé : sans ce `null`, la base garderait les anciennes fenêtres (T74).
  const row = { ...next, contactWindows: next.contactWindows ?? null };
  try {
    await deps.db
      .insert(serviceHeartbeat)
      .values({ id: 1, ...row })
      .onConflictDoUpdate({ target: serviceHeartbeat.id, set: row });
  } catch (error) {
    deps.logger.error(`Signe de vie non enregistré\u00a0: ${logNamedError(error)}`);
  }
}
