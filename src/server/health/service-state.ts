// Règles de lecture de l'état du service (T66), pures : e-mails d'alerte,
// e-mail d'essai et place libre. Utilisées par /admin et par la garde (demande
// d'essai). Durées en instants, jamais en heure murale.
import type { serviceState } from "@/server/db/schema";
import { isFresh, type ServiceStatus } from "./rules";

export type ServiceState = typeof serviceState.$inferSelect;

/** Une demande d'essai jamais prise par le worker n'est plus envoyée après ce délai. */
export const EMAIL_TEST_EXPIRES_MS = 10 * 60_000;
/** Essai pris par le worker : temps laissé en plus pour finir (l'envoi est abandonné après 60 s). */
const EMAIL_TEST_SENDING_MS = EMAIL_TEST_EXPIRES_MS + 2 * 60_000;
/** Au plus une demande d'essai par minute. */
export const EMAIL_TEST_INTERVAL_MS = 60_000;
/** Le résultat d'un essai reste affiché pendant ce délai. */
export const EMAIL_TEST_SHOWN_MS = 60 * 60_000;
/** Mesure du disque plus ancienne (worker : toutes les 5 min) : place « inconnue ». */
export const DISK_STALE_AFTER_MS = 15 * 60_000;

/** Le worker tourne-t-il (même si Xibo ne répond pas) ? */
export const workerRuns = (service: ServiceStatus) => service.kind === "ok" || service.kind === "xibo_unreachable";

export type EmailState =
  /** On ne sait pas : worker jamais démarré, ou silencieux. */
  | { kind: "unknown"; reason: "never_started" | "worker_silent" }
  | { kind: "off"; reason: string | null }
  | { kind: "failing"; since: Date; error: string | null }
  | { kind: "active"; lastOkAt: Date | null };

export function emailState(state: ServiceState | null, service: ServiceStatus): EmailState {
  if (!state || state.emailEnabled === null || service.kind === "never_started") {
    return { kind: "unknown", reason: "never_started" };
  }
  if (!state.emailEnabled) return { kind: "off", reason: state.emailDisabledReason };
  // Un échec constaté reste vrai même si le worker s'est arrêté depuis.
  if (state.emailFailingSince) return { kind: "failing", since: state.emailFailingSince, error: state.emailLastError };
  if (!workerRuns(service)) return { kind: "unknown", reason: "worker_silent" };
  return { kind: "active", lastOkAt: state.emailLastOkAt };
}

export type EmailTestState =
  | { kind: "waiting" }
  | { kind: "sent"; at: Date }
  /** Accepté pour une partie des destinataires ; `rejected` : adresses refusées (T73). */
  | { kind: "partial"; at: Date; rejected: string }
  | { kind: "failed"; at: Date; error: string | null }
  /** Jamais pris par le worker : ne partira plus. */
  | { kind: "expired"; requestedAt: Date }
  /** Worker coupé net pendant l'envoi : on ne sait pas si l'e-mail est parti. */
  | { kind: "interrupted"; requestedAt: Date };

/** Dernier essai à afficher, nul si aucun ou trop ancien. */
export function emailTestState(state: ServiceState | null, now: Date): EmailTestState | null {
  const requestedAt = state?.emailTestRequestedAt;
  if (!state || !requestedAt || !isFresh(requestedAt, now, EMAIL_TEST_SHOWN_MS)) return null;
  const doneAt = state.emailTestFinishedAt ?? requestedAt;
  switch (state.emailTestStatus) {
    case "sent":
      return state.emailTestError ? { kind: "partial", at: doneAt, rejected: state.emailTestError } : { kind: "sent", at: doneAt };
    case "failed":
      return { kind: "failed", at: doneAt, error: state.emailTestError };
    case "sending":
      return isFresh(requestedAt, now, EMAIL_TEST_SENDING_MS) ? { kind: "waiting" } : { kind: "interrupted", requestedAt };
    case "pending":
      return isFresh(requestedAt, now, EMAIL_TEST_EXPIRES_MS) ? { kind: "waiting" } : { kind: "expired", requestedAt };
    default:
      return null;
  }
}

export type EmailTestRefusal = "unknown" | "off" | "busy" | "too_soon";

/** Pourquoi un essai ne peut pas être demandé maintenant, ou nul. */
export function emailTestRefusal(state: ServiceState | null, service: ServiceStatus, now: Date): EmailTestRefusal | null {
  const email = emailState(state, service);
  if (email.kind === "off") return "off";
  if (email.kind === "unknown" || !workerRuns(service)) return "unknown";
  if (emailTestState(state, now)?.kind === "waiting") return "busy";
  const last = state?.emailTestRequestedAt;
  return last && isFresh(last, now, EMAIL_TEST_INTERVAL_MS - 1) ? "too_soon" : null;
}

/** Place libre, nulle si elle n'a pas été mesurée récemment. `low` : période « place faible » en cours. */
export function diskState(state: ServiceState | null, now: Date): { freeBytes: number | null; low: boolean } {
  const known = state?.diskCheckedAt && isFresh(state.diskCheckedAt, now, DISK_STALE_AFTER_MS);
  return known ? { freeBytes: state.diskFreeBytes, low: state.diskLowSince !== null } : { freeBytes: null, low: false };
}
