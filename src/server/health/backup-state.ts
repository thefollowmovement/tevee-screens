// Règles de lecture des sauvegardes (T71), pures : utilisées par /admin et par
// le worker. Durées en instants : la nuit de 25 heures d'octobre ne compte que
// 25 heures, pas un jour de retard.
import { isFresh, type ServiceStatus } from "./rules";
import { workerRuns, type ServiceState } from "./service-state";

/** Une sauvegarde par nuit (jusqu'à 25 h entre deux), plus une marge. */
export const BACKUP_MAX_AGE_MS = 26 * 3_600_000;
/** Constat plus ancien (worker : toutes les 15 min) : on ne sait pas. */
export const BACKUP_STALE_AFTER_MS = 45 * 60_000;

/** La dernière sauvegarde, ou à défaut le premier constat d'absence, est-elle trop ancienne ? */
export const isBackupLate = (reference: Date, now: Date) => now.getTime() - reference.getTime() > BACKUP_MAX_AGE_MS;

export type BackupState =
  /** Worker silencieux, ou constat trop vieux. */
  | { kind: "unknown" }
  /** BACKUP_DIR absent. */
  | { kind: "off" }
  | { kind: "unreadable"; lastAt: Date | null; error: string | null }
  | { kind: "none" }
  /** Sauvegarde connue encore récente, mais plus dans le dossier (T75a) : disque débranché, ou dossier changé. */
  | { kind: "missing"; lastAt: Date }
  /** Le dossier ne contient que des sauvegardes datées dans le futur (T77a) : horloge de la machine fausse, maintenant ou avant. */
  | { kind: "clock"; lastAt: Date | null }
  /** `missing` : en plus, la sauvegarde connue n'est plus dans le dossier. `clock` : en plus, l'horloge (voir ci-dessus). */
  | { kind: "late"; lastAt: Date | null; missing: boolean; clock?: true }
  | { kind: "ok"; lastAt: Date };

export function backupState(state: ServiceState | null, service: ServiceStatus, now: Date): BackupState {
  if (!state?.backupStatus || !state.backupCheckedAt || !workerRuns(service) || !isFresh(state.backupCheckedAt, now, BACKUP_STALE_AFTER_MS)) {
    return { kind: "unknown" };
  }
  const { backupLastAt: lastAt } = state;
  if (state.backupStatus === "off") return { kind: "off" };
  if (state.backupStatus === "unreadable") return { kind: "unreadable", lastAt, error: state.backupError };
  const missing = state.backupStatus === "none" && lastAt !== null;
  const clock = state.backupStatus === "future";
  const reference = lastAt ?? state.backupMissingSince;
  if (state.backupLateSince || (reference && isBackupLate(reference, now))) return { kind: "late", lastAt, missing, ...(clock && { clock }) };
  if (clock) return { kind: "clock", lastAt };
  if (!lastAt) return { kind: "none" };
  return { kind: missing ? "missing" : "ok", lastAt };
}
