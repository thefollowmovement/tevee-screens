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
  /**
   * Dernière synchro réussie AVANT cette interruption (T70), quand on savait
   * vraiment où en étaient les écrans : jamais une synchro faite pendant une
   * reprise encore en cours (elle ne prouve rien d'un écran pas encore revu).
   * Absent ou nul : inconnu, aucun écran n'est dit « hors ligne » pendant la reprise.
   */
  okBeforeInterruptionAt?: Date | null;
  /**
   * Coupures rapprochées (T74) : débuts des dernières « fenêtres » pendant
   * lesquelles Xibo a répondu sans arrêt assez longtemps pour que tout écran
   * allumé le recontacte, du plus ancien au plus récent ; le dernier élément est
   * le début de la période de calme en cours, pas encore assez longue. Absent ou
   * nul : rien depuis `resumedAt`.
   */
  contactWindows?: Date[] | null;
}

/** Seuil par défaut : un écran sans contact depuis plus de 10 minutes est hors ligne. */
export const DEFAULT_OFFLINE_AFTER_MINUTES = 10;

/** Un écran allumé contacte Xibo toutes les 5 minutes (« Collect interval », SCREEN_COLLECT_INTERVAL_MIN). */
export const DEFAULT_COLLECT_INTERVAL_MINUTES = 5;
/**
 * Fenêtres manquées d'affilée avant de dire un écran « hors ligne » pendant une
 * série de coupures. Une seule suffirait en théorie ; trois, parce qu'une
 * coupure de moins d'une minute ne se voit pas et qu'un contact peut tarder.
 */
export const MISSED_WINDOWS = 3;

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
 * Xibo (ou le worker) revient-il d'une interruption ? Les écrans n'ont pas pu
 * contacter Xibo pendant ce temps : on leur laisse le seuil « hors ligne »
 * (5 minutes au moins) pour le refaire.
 */
export function isResuming(
  heartbeat: Pick<Heartbeat, "resumedAt">,
  judgedAt: Date,
  offlineAfterMinutes = DEFAULT_OFFLINE_AFTER_MINUTES,
): boolean {
  if (!heartbeat.resumedAt) return false;
  const graceMs = Math.max(offlineAfterMinutes * 60_000, STATES_UNKNOWN_AFTER_MS);
  return isFresh(heartbeat.resumedAt, judgedAt, graceMs);
}

/**
 * L'écran était-il DÉJÀ hors ligne avant l'interruption, et pas revu depuis
 * (T70) ? Son silence ne vient alors pas du nôtre : il reste « hors ligne »
 * pendant la reprise. Un contact plus récent, ou trop proche de l'interruption
 * pour conclure : non. Jamais vu du tout : oui.
 */
export function wasOfflineBeforeInterruption(
  heartbeat: Heartbeat,
  lastSeenAt: Date | null,
  judgedAt: Date,
  offlineAfterMinutes = DEFAULT_OFFLINE_AFTER_MINUTES,
): boolean {
  const before = heartbeat.okBeforeInterruptionAt;
  // Dans le futur (horloge corrigée entre-temps) : ne prouve rien.
  if (!before || before.getTime() > judgedAt.getTime()) return false;
  if (!lastSeenAt) return true;
  return before.getTime() - lastSeenAt.getTime() > offlineAfterMinutes * 60_000;
}

/**
 * L'écran a-t-il laissé passer les `MISSED_WINDOWS` dernières fenêtres entières
 * sans contacter Xibo (T74) ? Il est alors « hors ligne », même si les coupures
 * continuent. Le temps joignable n'est PAS additionné d'une coupure à l'autre :
 * des coupures courtes qui tombent chaque fois à l'heure du contact feraient
 * accuser un écran allumé.
 */
export function missedContactWindows(heartbeat: Heartbeat, lastSeenAt: Date | null, judgedAt: Date): boolean {
  const windows = heartbeat.contactWindows;
  if (!windows || windows.length <= MISSED_WINDOWS) return false;
  // Dans le futur (horloge corrigée entre-temps) : ne prouve rien.
  if (windows[windows.length - 1]!.getTime() > judgedAt.getTime()) return false;
  return !lastSeenAt || lastSeenAt.getTime() < windows[windows.length - 1 - MISSED_WINDOWS]!.getTime();
}

/**
 * Fenêtres après une synchro réussie. Durée d'une fenêtre : l'intervalle de
 * contact des écrans, et la moitié au moins du seuil « hors ligne » (réglage
 * oublié). Une synchro sautée coupe la fenêtre : on ne sait pas ce que faisait Xibo.
 */
function nextContactWindows(
  previous: Heartbeat,
  at: Date,
  interrupted: boolean,
  syncIntervalMs: number,
  offlineAfterMinutes: number,
  collectIntervalMinutes: number,
): Date[] | undefined {
  const lastOk = previous.lastSyncOkAt;
  const known = previous.contactWindows ?? (previous.resumedAt ? [previous.resumedAt] : []);
  if (!lastOk || lastOk > at) return interrupted ? [at] : undefined;
  const current = known[known.length - 1];
  if (!current) return undefined;
  if (interrupted || at.getTime() - lastOk.getTime() > 1.5 * syncIntervalMs) return [...known.slice(0, -1), at];
  const windowMs = Math.max(collectIntervalMinutes, offlineAfterMinutes / 2) * 60_000;
  if (at.getTime() - current.getTime() < windowMs) return previous.contactWindows ?? undefined;
  return [...known, at].slice(-(MISSED_WINDOWS + 1));
}

/**
 * Signe de vie à enregistrer après une synchro. Une synchro réussie après un
 * échec, ou après un long silence, marque une reprise. Long silence : plus de
 * 5 minutes, et plus d'un intervalle de synchro et demi (des synchros volontairement
 * espacées ne sont pas des interruptions, sinon un écran éteint n'aurait
 * jamais d'alerte).
 *
 * Coupures rapprochées (T70) : si la synchro d'avant la coupure était encore
 * dans le délai de la reprise précédente, on garde la référence d'avant la
 * PREMIÈRE coupure ; sinon un écran allumé, pas encore revu, passerait pour
 * « déjà hors ligne ». Les fenêtres de calme (T74) sont gardées de même, et
 * repartent de zéro avec une nouvelle référence.
 */
export function nextHeartbeat(
  previous: Heartbeat | null,
  at: Date,
  syncOk: boolean,
  syncIntervalMs = 0,
  offlineAfterMinutes = DEFAULT_OFFLINE_AFTER_MINUTES,
  collectIntervalMinutes = DEFAULT_COLLECT_INTERVAL_MINUTES,
): Heartbeat {
  const okBeforeInterruptionAt = previous?.okBeforeInterruptionAt ?? undefined;
  if (!syncOk) {
    return {
      lastRunAt: at,
      lastSyncOkAt: previous?.lastSyncOkAt ?? null,
      resumedAt: previous?.resumedAt ?? null,
      okBeforeInterruptionAt,
      contactWindows: previous?.contactWindows ?? undefined,
    };
  }
  const lastOk = previous?.lastSyncOkAt ?? null;
  const interrupted =
    previous !== null &&
    (lastOk === null ||
      previous.lastRunAt.getTime() > lastOk.getTime() ||
      at.getTime() - lastOk.getTime() > Math.max(STATES_UNKNOWN_AFTER_MS, 1.5 * syncIntervalMs));
  const contactWindows =
    previous && nextContactWindows(previous, at, interrupted, syncIntervalMs, offlineAfterMinutes, collectIntervalMinutes);
  if (!interrupted) {
    return {
      lastRunAt: at,
      lastSyncOkAt: at,
      resumedAt: previous?.resumedAt ?? null,
      okBeforeInterruptionAt,
      contactWindows: contactWindows ?? undefined,
    };
  }
  const statesWereSure = lastOk !== null && lastOk <= at && !isResuming(previous, lastOk, offlineAfterMinutes);
  return {
    lastRunAt: at,
    lastSyncOkAt: at,
    resumedAt: at,
    okBeforeInterruptionAt: statesWereSure ? lastOk : okBeforeInterruptionAt,
    contactWindows: statesWereSure ? undefined : (contactWindows ?? undefined),
  };
}
