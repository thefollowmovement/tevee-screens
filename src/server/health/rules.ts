// Règle unique « le service va-t-il bien ? » (T65), pure : d'après le signe de
// vie écrit par le worker, dit si le worker tourne et si Xibo répond. Utilisée
// par les pages du commerçant, celles de l'équipe Tevee et la route de santé.
//
// Durées en instants (millisecondes), jamais en heure murale : un changement
// d'heure ne change rien.

/** Signe de vie du worker, tel qu'enregistré (table `service_heartbeat`). */
export interface Heartbeat {
  /** Dernière synchro terminée, réussie ou non. */
  lastRunAt: Date;
  /** Dernière synchro réussie (Xibo a répondu), nul si jamais. */
  lastSyncOkAt: Date | null;
  /** Première synchro réussie après la dernière interruption, nul si aucune interruption connue. */
  resumedAt: Date | null;
}

/** Au-delà, l'état des écrans est dit « inconnu ». */
export const STATES_UNKNOWN_AFTER_MS = 5 * 60_000;
/** Au-delà, l'équipe Tevee est avertie (bandeau) et la route de santé répond « en panne ». */
export const SERVICE_DOWN_AFTER_MS = 10 * 60_000;
/** Une date plus loin que cela dans le futur (horloge déréglée) ne prouve rien. */
const MAX_FUTURE_MS = 5 * 60_000;

export type ServiceStatus =
  | { kind: "ok" }
  /** Aucune ligne : le worker n'a jamais fini une synchro sur cette base. */
  | { kind: "never_started" }
  /** Le worker est arrêté, bloqué, ou retenu par une très longue tâche. */
  | { kind: "worker_silent"; since: Date }
  /** Le worker tourne, mais ses synchros échouent. `since` nul : aucune n'a jamais réussi. */
  | { kind: "xibo_unreachable"; since: Date | null };

/** `at` date-t-il de `afterMs` au plus (et pas trop loin dans le futur) ? */
export function isFresh(at: Date, now: Date, afterMs: number): boolean {
  const elapsed = now.getTime() - at.getTime();
  return elapsed <= afterMs && elapsed >= -MAX_FUTURE_MS;
}

export function serviceStatus(heartbeat: Heartbeat | null, now: Date, afterMs: number): ServiceStatus {
  if (!heartbeat) return { kind: "never_started" };
  if (!isFresh(heartbeat.lastRunAt, now, afterMs)) return { kind: "worker_silent", since: heartbeat.lastRunAt };
  if (!heartbeat.lastSyncOkAt || !isFresh(heartbeat.lastSyncOkAt, now, afterMs)) {
    return { kind: "xibo_unreachable", since: heartbeat.lastSyncOkAt };
  }
  return { kind: "ok" };
}

/** Sait-on où en sont les écrans ? Sans signe de vie du tout (base sans worker) : on s'en tient à la base. */
export function screenStatesKnown(heartbeat: Heartbeat | null, now: Date): boolean {
  const { kind } = serviceStatus(heartbeat, now, STATES_UNKNOWN_AFTER_MS);
  return kind === "ok" || kind === "never_started";
}

/**
 * Signe de vie à enregistrer après une synchro. Une synchro réussie après un
 * échec, ou après un long silence, marque une reprise. Long silence : plus de
 * 5 minutes, et plus d'un intervalle de synchro et demi (des synchros volontairement
 * espacées ne sont pas des interruptions, sinon un écran éteint n'aurait
 * jamais d'alerte).
 */
export function nextHeartbeat(previous: Heartbeat | null, at: Date, syncOk: boolean, syncIntervalMs = 0): Heartbeat {
  if (!syncOk) {
    return { lastRunAt: at, lastSyncOkAt: previous?.lastSyncOkAt ?? null, resumedAt: previous?.resumedAt ?? null };
  }
  const lastOk = previous?.lastSyncOkAt ?? null;
  const interrupted =
    previous !== null &&
    (lastOk === null ||
      previous.lastRunAt.getTime() > lastOk.getTime() ||
      at.getTime() - lastOk.getTime() > Math.max(STATES_UNKNOWN_AFTER_MS, 1.5 * syncIntervalMs));
  return { lastRunAt: at, lastSyncOkAt: at, resumedAt: interrupted ? at : (previous?.resumedAt ?? null) };
}
