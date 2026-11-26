// Textes de la diffusion express pour la page (T10b1) : module pur, sans base.
//
// Statut lisible (sans jargon) à partir du statut enregistré, du numéro
// d'événement et de la dernière tâche `sync_express`, et heures en heure de
// Paris (« jusqu'à 18:30 », « jusqu'à demain 02:00 », « jusqu'au jeudi
// 3 décembre 18:30 »). Correspondance documentée dans docs/decisions.md (T10b1).
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { formatCalendarDay } from "@/server/campaigns/describe";
import { parisWallCandidates, toParisInputValue } from "@/server/publish/period";
import { EXPRESS_MESSAGES, expressSyncFailureMessage } from "./rules";

export type ExpressDisplayStatus =
  | "live"
  | "preparing"
  | "ended"
  | "cancelled"
  | "replaced"
  | "stopping"
  | "failed";

export const EXPRESS_STATUS_LABELS: Record<ExpressDisplayStatus, string> = {
  live: "En cours",
  preparing: "En préparation",
  ended: "Terminée",
  cancelled: "Annulée",
  replaced: "Remplacée",
  stopping: "Arrêt en cours",
  failed: "N'a pas pu être lancée",
};

export interface ExpressStatusInput {
  status: "pending" | "active" | "ended" | "cancelled" | "failed";
  endsAt: Date;
  xiboEventId: number | null;
  /** `replaced` : annulée parce qu'une diffusion plus récente a repris tous ses écrans (T10b1b). */
  cancelReason?: string | null;
}

export interface ExpressJobInput {
  /** Tâche `sync_express` la plus récente (retrait après échec compris). */
  status: "pending" | "running" | "waiting" | "succeeded" | "failed" | string;
  error: string | null;
  /**
   * Dernière tâche hors retrait après échec (`afterFailure`) : `null` s'il n'y
   * en a pas ; absent = la plus récente.
   */
  requestStatus?: string | null;
  /**
   * Erreur de la dernière tâche en échec hors retrait après échec (message de
   * « N'a pas pu être lancée ») ; absent = erreur de la plus récente si elle a échoué.
   */
  failureError?: string | null;
}

const ACTIVE_JOB = new Set(["pending", "running", "waiting"]);

/**
 * Statut affiché :
 * - « en échec » → « N'a pas pu être lancée » + message de la dernière tâche
 *   en échec hors retrait après échec (un retrait après échec réussi ne
 *   remplace pas « visuel plus disponible » par le message générique) ;
 * - « annulée » encore dans Xibo, ou tâche la plus récente en cours ou en
 *   échec → « Arrêt en cours » (jamais « Annulée » tant que l'écran peut
 *   encore la montrer) ; sinon « Annulée » (y compris quand le retrait après
 *   échec a réussi) ;
 * - « terminée » → « Terminée » ;
 * - « en attente » dont la dernière tâche (hors retrait après échec) a échoué
 *   → « N'a pas pu être lancée », même fin passée (jamais « Terminée » : elle
 *   n'a jamais été affichée) ;
 * - en attente / en cours dont la fin est passée → « Terminée » (l'écran
 *   revient de lui-même au contenu habituel à l'heure de fin) ;
 * - « en cours » → « En cours » ; sinon « En préparation ».
 */
export function expressDisplayStatus(
  b: ExpressStatusInput,
  lastJob: ExpressJobInput | undefined,
  now: Date,
): { status: ExpressDisplayStatus; label: string; message: string | null } {
  const jobFailed = lastJob?.status === "failed";
  const jobActive = lastJob !== undefined && ACTIVE_JOB.has(lastJob.status);
  const requestStatus = lastJob?.requestStatus === undefined ? lastJob?.status : lastJob.requestStatus;
  const failureError =
    lastJob?.failureError === undefined ? (jobFailed ? lastJob!.error : null) : lastJob.failureError;
  const failure = () => expressSyncFailureMessage(failureError);
  const result = (status: ExpressDisplayStatus, message: string | null = null) => ({
    status,
    label: EXPRESS_STATUS_LABELS[status],
    message,
  });
  switch (b.status) {
    case "failed":
      return result("failed", failure());
    case "cancelled":
      if (b.xiboEventId !== null || jobActive || jobFailed) {
        return result(
          "stopping",
          jobFailed ? expressSyncFailureMessage(lastJob!.error, EXPRESS_MESSAGES.cancelFailed) : null,
        );
      }
      return result(b.cancelReason === "replaced" ? "replaced" : "cancelled");
    case "ended":
      return result("ended");
    case "pending":
    case "active":
      if (b.status === "pending" && requestStatus === "failed") return result("failed", failure());
      if (b.endsAt.getTime() <= now.getTime()) return result("ended");
      if (b.status === "active") return result("live");
      return result("preparing");
  }
}

/**
 * Avertissement d'une diffusion affichée « En cours » dont la dernière tâche a
 * échoué (reprise T10b1b) : une mise à jour (par exemple retirer un écran repris
 * par une diffusion plus récente) n'a pas pu se faire, la diffusion peut donc
 * encore passer sur un écran qu'elle ne devrait plus occuper.
 */
export const EXPRESS_LIVE_WARNING =
  "La dernière mise à jour de cette diffusion n'a pas pu se faire sur vos écrans : elle peut encore s'afficher sur un écran repris par une diffusion plus récente. Arrêtez-la si besoin ; l'équipe Tevee est prévenue si le problème persiste.";

/** Avertissement à afficher sous une diffusion « En cours » (sinon `null`). */
export function expressLiveWarning(
  b: ExpressStatusInput,
  lastJob: ExpressJobInput | undefined,
  now: Date,
): string | null {
  if (lastJob?.status !== "failed") return null;
  return expressDisplayStatus(b, lastJob, now).status === "live" ? EXPRESS_LIVE_WARNING : null;
}

/** Repère de jour d'un instant par rapport à maintenant, en heure de Paris. */
function relativeDay(instant: Date, now: Date): "today" | "tomorrow" | "yesterday" | "other" {
  const day = parisDayOf(instant);
  const today = parisDayOf(now);
  if (day === today) return "today";
  if (day === addDays(today, 1)) return "tomorrow";
  if (day === addDays(today, -1)) return "yesterday";
  return "other";
}

/** « 18:30 », avec « (heure d'été) » / « (heure d'hiver) » quand l'heure existe deux fois (fin octobre). */
function parisTime(instant: Date): string {
  const wall = toParisInputValue(instant);
  const time = wall.slice(11, 16);
  const candidates = parisWallCandidates(wall);
  if (candidates && candidates.length > 1) {
    return `${time} (${instant.getTime() === candidates[0]!.getTime() ? "heure d'été" : "heure d'hiver"})`;
  }
  return time;
}

/** « jeudi 3 décembre » (année ajoutée si ce n'est pas l'année en cours à Paris). */
function parisDayText(instant: Date, now: Date): string {
  const day = parisDayOf(instant);
  const text = formatCalendarDay(day);
  return day.slice(0, 4) === parisDayOf(now).slice(0, 4) ? text.replace(/ \d{4}$/, "") : text;
}

/** Moment en heure de Paris : « 14:05 », « hier 23:10 », « demain 02:00 », « mardi 1er décembre 14:05 ». */
export function formatExpressMoment(instant: Date, now: Date): string {
  switch (relativeDay(instant, now)) {
    case "today":
      return parisTime(instant);
    case "tomorrow":
      return `demain ${parisTime(instant)}`;
    case "yesterday":
      return `hier ${parisTime(instant)}`;
    case "other":
      return `${parisDayText(instant, now)} ${parisTime(instant)}`;
  }
}

/** Fin en heure de Paris : « jusqu'à 18:30 », « jusqu'à demain 02:00 », « jusqu'au jeudi 3 décembre 18:30 ». */
export function formatExpressUntil(endsAt: Date, now: Date): string {
  return relativeDay(endsAt, now) === "other"
    ? `jusqu'au ${formatExpressMoment(endsAt, now)}`
    : `jusqu'à ${formatExpressMoment(endsAt, now)}`;
}
