// Textes de la diffusion express pour la page (T10b1) : module pur, sans base.
//
// Statut lisible (sans jargon) à partir du statut enregistré, du numéro
// d'événement et de la dernière tâche `sync_express`, et heures en heure de
// Paris (« jusqu'à 18:30 », « jusqu'à demain 02:00 », « jusqu'au jeudi
// 3 décembre 18:30 »). Correspondance documentée dans docs/decisions.md (T10b1).
//
// T16b3 : langue en option (français par défaut, texte identique). Anglais :
// « until 6:30 PM », « until tomorrow at 2:00 AM », « until Thursday,
// December 3 at 6:30 PM » ; heure toujours de Paris.
import { DEFAULT_LOCALE, sameText, translate, type Locale } from "@/i18n";
import { formatWallTime } from "@/i18n/format";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { formatCalendarDayIn } from "@/server/campaigns/describe";
import { repeatedHourSeason, toParisInputValue } from "@/server/publish/period";
import { EXPRESS_MESSAGES, expressSyncFailureMessage } from "./rules";

export type ExpressDisplayStatus =
  | "live"
  | "preparing"
  | "updating"
  | "uncertain"
  | "ended"
  | "cancelled"
  | "replaced"
  | "stopping"
  | "failed";

/** Libellé d'un statut dans la langue demandée. */
export function expressStatusLabel(status: ExpressDisplayStatus, locale: Locale = DEFAULT_LOCALE): string {
  return translate(locale, `expressStatus.${status}`);
}

/** Libellés français (compatibilité). */
export const EXPRESS_STATUS_LABELS: Record<ExpressDisplayStatus, string> = {
  live: expressStatusLabel("live"),
  preparing: expressStatusLabel("preparing"),
  ended: expressStatusLabel("ended"),
  cancelled: expressStatusLabel("cancelled"),
  replaced: expressStatusLabel("replaced"),
  stopping: expressStatusLabel("stopping"),
  failed: expressStatusLabel("failed"),
  updating: expressStatusLabel("updating"),
  uncertain: expressStatusLabel("uncertain"),
};

export interface ExpressStatusInput {
  status: "pending" | "active" | "ended" | "cancelled" | "failed";
  /** Absent : déjà commencée (une diffusion express démarre toujours tout de suite). */
  startsAt?: Date;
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
  /** T72 : passage peut-être créé sans confirmation, et aucune tâche réussie depuis. */
  eventMaybe?: boolean;
}

const ACTIVE_JOB = new Set(["pending", "running", "waiting"]);

/**
 * Passage peut-être créé sans confirmation (réponse perdue, T72) : la diffusion
 * est peut-être à l'écran. Une seule règle pour l'accueil et la page « Diffusion
 * express » (T74).
 */
export function isExpressUnconfirmed(b: Pick<ExpressStatusInput, "xiboEventId">, lastJob: Pick<ExpressJobInput, "eventMaybe"> | undefined): boolean {
  return b.xiboEventId === null && lastJob?.eventMaybe === true;
}

/** Statut affiché d'une diffusion. */
export interface ExpressDisplayResult {
  status: ExpressDisplayStatus;
  label: string;
  message: string | null;
  /**
   * T182 : présent (vrai) seulement quand une diffusion remplacée reste à
   * l'écran en attendant le démarrage de la nouvelle (« Arrêt en cours » +
   * « Reste à l'écran… ») ; la page propose alors « Arrêter maintenant ».
   */
  waitingReplacement?: true;
}

/**
 * Statut affiché :
 * - T74, entre son début et sa fin, lancement pas confirmé
 *   (`isExpressUnconfirmed`) : « Mise à jour » tant que la tâche continue, puis
 *   « Peut-être en cours », jamais « En préparation » ni « N'a pas pu être
 *   lancée » ;
 * - « en échec » → « N'a pas pu être lancée » + message de la dernière tâche
 *   en échec hors retrait après échec (un retrait après échec réussi ne
 *   remplace pas « visuel plus disponible » par le message générique) ;
 * - « annulée » encore dans Xibo, ou tâche la plus récente en cours ou en
 *   échec → « Arrêt en cours » (jamais « Annulée » tant que l'écran peut
 *   encore la montrer) ; sinon « Annulée » (y compris quand le retrait après
 *   échec a réussi) ; remplacée qui attend le démarrage de la nouvelle (T133)
 *   → « Arrêt en cours » + « Reste à l'écran… » + `waitingReplacement` (T182) ;
 * - « terminée » → « Terminée » ;
 * - « en attente » dont la dernière tâche (hors retrait après échec) a échoué
 *   → « N'a pas pu être lancée », même fin passée (jamais « Terminée » : elle
 *   n'a jamais été affichée) ;
 * - en attente / en cours dont la fin est passée → « Terminée » (l'écran
 *   revient de lui-même au contenu habituel à l'heure de fin) ;
 * - « en cours » → « En cours » ; sinon « En préparation » (avec « Votre visuel
 *   est en cours de préparation… » si la tâche attend que Xibo ait fini de
 *   préparer le visuel, T20).
 */
export function expressDisplayStatus(
  b: ExpressStatusInput,
  lastJob: ExpressJobInput | undefined,
  now: Date,
  locale: Locale = DEFAULT_LOCALE,
): ExpressDisplayResult {
  const jobFailed = lastJob?.status === "failed";
  const jobActive = lastJob !== undefined && ACTIVE_JOB.has(lastJob.status);
  const requestStatus = lastJob?.requestStatus === undefined ? lastJob?.status : lastJob.requestStatus;
  const failureError =
    lastJob?.failureError === undefined ? (jobFailed ? lastJob!.error : null) : lastJob.failureError;
  const failure = () => expressSyncFailureMessage(failureError, EXPRESS_MESSAGES.failed, locale);
  const result = (status: ExpressDisplayStatus, message: string | null = null) => ({
    status,
    label: expressStatusLabel(status, locale),
    message,
  });
  const airing = (!b.startsAt || b.startsAt.getTime() <= now.getTime()) && now.getTime() < b.endsAt.getTime();
  if (airing && (b.status === "pending" || b.status === "failed") && isExpressUnconfirmed(b, lastJob)) {
    return b.status === "failed" || requestStatus === "failed"
      ? result("uncertain", translate(locale, "express.uncertain"))
      : result("updating", translate(locale, "express.unconfirmed"));
  }
  switch (b.status) {
    case "failed":
      return result("failed", failure());
    case "cancelled":
      if (b.xiboEventId !== null || jobActive || jobFailed) {
        // T133 : remplacée, mais gardée à l'écran jusqu'au démarrage de la nouvelle.
        // T182 : même condition pour le message et pour « Arrêter maintenant » (une seule source).
        if (lastJob?.status === "waiting" && sameText(lastJob.error?.trim(), EXPRESS_MESSAGES.waitingReplacement)) {
          return { ...result("stopping", translate(locale, "expressSync.waitingReplacement")), waitingReplacement: true };
        }
        return result(
          "stopping",
          jobFailed ? expressSyncFailureMessage(lastJob!.error, EXPRESS_MESSAGES.cancelFailed, locale) : null,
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
      // T20 : visuel en cours de préparation dans Xibo (la tâche attend) : message d'attente, jamais un échec.
      // T100a : texte reconnu quelle que soit l'espace (ordinaire ou insécable).
      if (lastJob?.status === "waiting" && sameText(lastJob.error?.trim(), EXPRESS_MESSAGES.mediaPreparing)) {
        return result("preparing", translate(locale, "expressSync.mediaPreparing"));
      }
      return result("preparing");
  }
}

/**
 * Avertissement d'une diffusion affichée « En cours » dont la dernière tâche a
 * échoué (reprise T10b1b) : une mise à jour (par exemple retirer un écran repris
 * par une diffusion plus récente) n'a pas pu se faire, la diffusion peut donc
 * encore passer sur un écran qu'elle ne devrait plus occuper.
 */
export const EXPRESS_LIVE_WARNING = translate("fr", "express.liveWarning");

/** Avertissement à afficher sous une diffusion « En cours » (sinon `null`). */
export function expressLiveWarning(
  b: ExpressStatusInput,
  lastJob: ExpressJobInput | undefined,
  now: Date,
  locale: Locale = DEFAULT_LOCALE,
): string | null {
  if (lastJob?.status !== "failed") return null;
  return expressDisplayStatus(b, lastJob, now).status === "live" ? translate(locale, "express.liveWarning") : null;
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

/**
 * « 18:30 » / « 6:30 PM », avec « (heure d'été) » / « (heure d'hiver) »
 * (« (summer time) » / « (winter time) ») quand l'heure existe deux fois (fin octobre).
 */
function parisTime(instant: Date, locale: Locale): string {
  const wall = toParisInputValue(instant);
  const time = locale === "fr" ? wall.slice(11, 16) : formatWallTime(locale, wall.slice(11, 16));
  const season = repeatedHourSeason(instant);
  if (!season) return time;
  if (locale === "en") return `${time} (${season} time)`;
  return `${time} (${season === "summer" ? "heure d'été" : "heure d'hiver"})`;
}

/** « jeudi 3 décembre » / « Thursday, December 3 » (année ajoutée si ce n'est pas l'année en cours à Paris). */
function parisDayText(instant: Date, now: Date, locale: Locale): string {
  const day = parisDayOf(instant);
  const text = formatCalendarDayIn(locale, day);
  if (day.slice(0, 4) !== parisDayOf(now).slice(0, 4)) return text;
  return locale === "en" ? text.replace(/, \d{4}$/, "") : text.replace(/ \d{4}$/, "");
}

/**
 * Moment en heure de Paris : « 14:05 », « hier 23:10 », « demain 02:00 »,
 * « mardi 1er décembre 14:05 » ; anglais « 2:05 PM », « yesterday at 11:10 PM »,
 * « tomorrow at 2:00 AM », « Tuesday, December 1 at 2:05 PM ».
 */
export function formatExpressMoment(instant: Date, now: Date, locale: Locale = DEFAULT_LOCALE): string {
  const time = parisTime(instant, locale);
  const relative = relativeDay(instant, now);
  if (locale === "en") {
    switch (relative) {
      case "today":
        return time;
      case "tomorrow":
        return `tomorrow at ${time}`;
      case "yesterday":
        return `yesterday at ${time}`;
      case "other":
        return `${parisDayText(instant, now, locale)} at ${time}`;
    }
  }
  switch (relative) {
    case "today":
      return time;
    case "tomorrow":
      return `demain ${time}`;
    case "yesterday":
      return `hier ${time}`;
    case "other":
      return `${parisDayText(instant, now, locale)} ${time}`;
  }
}

/**
 * Fin en heure de Paris : « jusqu'à 18:30 », « jusqu'à demain 02:00 »,
 * « jusqu'au jeudi 3 décembre 18:30 » ; anglais « until 6:30 PM », « until
 * tomorrow at 2:00 AM », « until Thursday, December 3 at 6:30 PM ».
 */
export function formatExpressUntil(endsAt: Date, now: Date, locale: Locale = DEFAULT_LOCALE): string {
  const moment = formatExpressMoment(endsAt, now, locale);
  if (locale === "en") return `until ${moment}`;
  return relativeDay(endsAt, now) === "other" ? `jusqu'au ${moment}` : `jusqu'à ${moment}`;
}
