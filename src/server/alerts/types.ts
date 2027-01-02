// Alertes (T12) : types, libellés et textes du commerçant. Fonctions pures,
// partagées par le worker (création) et les pages (affichage).
//
// Règle : le texte montré au commerçant vient TOUJOURS de la liste fermée
// ci-dessous (d'après le type de l'alerte et le type de tâche), jamais de la
// colonne `message`, qui contient le détail technique pour l'équipe Tevee
// (Xibo, routes, codes HTTP, erreurs internes).
import { translate, type Locale } from "@/i18n";
import { adminTemplate, isAdminKey, translateAdmin, type AdminKey } from "@/i18n/admin";
import type { JobType } from "@/server/db/schema";
import { repeatedHourSeason } from "@/server/publish/period";
import { formatParisDateTime } from "@/server/screens/format";
import { hasForbiddenCharacters } from "@/server/text";

/** Écran attribué sans contact depuis plus que le seuil « hors ligne ». */
export const SCREEN_OFFLINE_ALERT = "screen_offline";
/** Écran introuvable dans Xibo (3 lectures sans lui) : équipe Tevee seulement. */
export const SCREEN_MISSING_ALERT = "screen_missing";
/** Tâche en échec définitif. */
export const JOB_FAILED_ALERT = "job_failed";
/** Xibo injoignable pendant la synchro (T05a) : équipe Tevee seulement. */
export const XIBO_UNREACHABLE_ALERT = "xibo_unreachable";
/**
 * Écart entre notre base et Xibo trouvé par la réconciliation (T13a) :
 * équipe Tevee seulement (`admin_only`), une alerte par écart.
 */
export const RECONCILE_DRIFT_ALERT = "reconcile_drift";
/**
 * Écriture en base d'un écran impossible pendant la synchro, plusieurs tours
 * de suite (T14j) : équipe Tevee seulement (`admin_only`), cible = l'écran.
 */
export const SCREEN_WRITE_FAILED_ALERT = "screen_write_failed";

/** Place libre faible sur le disque des fichiers (T66) : équipe Tevee seulement (`admin_only`, sans client). */
export const STORAGE_LOW_ALERT = "storage_low";
/** Pas de sauvegarde complète récente (T71) : équipe Tevee seulement (`admin_only`, sans client). */
export const BACKUP_LATE_ALERT = "backup_late";

/** Alertes qui déclenchent un e-mail à l'équipe Tevee à leur ouverture. */
export const EMAILED_ALERT_TYPES = [SCREEN_OFFLINE_ALERT, JOB_FAILED_ALERT, STORAGE_LOW_ALERT, BACKUP_LATE_ALERT] as const;

/**
 * Types qui ont un libellé pour l'équipe Tevee (filtres de la page admin) ;
 * `job_internal_error` : alertes d'erreur interne créées avant T12 (remplacé
 * par job_failed). Libellés dans le dictionnaire de l'équipe Tevee (T16c1).
 */
const LABELLED_ALERT_TYPES = [
  SCREEN_OFFLINE_ALERT,
  JOB_FAILED_ALERT,
  SCREEN_MISSING_ALERT,
  XIBO_UNREACHABLE_ALERT,
  RECONCILE_DRIFT_ALERT,
  SCREEN_WRITE_FAILED_ALERT,
  STORAGE_LOW_ALERT,
  BACKUP_LATE_ALERT,
  "job_internal_error",
] as const;

/** Libellés français des types (e-mails à l'équipe Tevee : toujours en français). */
export const ALERT_TYPE_LABELS: Record<string, string> = Object.fromEntries(
  LABELLED_ALERT_TYPES.map((type) => [type, translateAdmin("fr", `admin.alertType.${type}`)]),
);

/** Libellé d'un type d'alerte, français par défaut (e-mails à l'équipe Tevee). */
export function alertTypeLabel(type: string, locale: Locale = "fr"): string {
  const key = `admin.alertType.${type}`;
  return Object.hasOwn(ALERT_TYPE_LABELS, type) && isAdminKey(key)
    ? adminTemplate(locale, key)
    : translateAdmin(locale, "admin.alertType.unknown");
}

/** Nom lisible de chaque type de tâche (T42). Un type ajouté sans nom : la compilation échoue ici. */
const JOB_TYPE_KEYS: Record<JobType, AdminKey> = {
  prepare_screen: "admin.jobType.prepare_screen",
  upload_media: "admin.jobType.upload_media",
  delete_media: "admin.jobType.delete_media",
  publish: "admin.jobType.publish",
  sync_campaign: "admin.jobType.sync_campaign",
  sync_express: "admin.jobType.sync_express",
  sync: "admin.jobType.sync",
  reconcile: "admin.jobType.reconcile",
  screenshot: "admin.jobType.screenshot",
  delete_screen: "admin.jobType.delete_screen",
};

/** Vrai si la valeur (lue dans `details`, donnée non fiable) est un type de tâche connu. */
export const isJobType = (type: unknown): type is JobType => typeof type === "string" && Object.hasOwn(JOB_TYPE_KEYS, type);

/** « Publication d'un écran » pour `publish` ; valeur inattendue (lue dans `details`) : « Type inconnu ». */
export function jobTypeLabel(type: unknown, locale: Locale = "fr"): string {
  return adminTemplate(locale, isJobType(type) ? JOB_TYPE_KEYS[type] : "admin.jobType.unknown");
}

/**
 * Début du message d'une alerte « tâche en échec » ouverte avant T42 : « [tâche …] Tâche « publish » en échec[ sur une erreur interne du worker] : ».
 * Espace avant « : » ordinaire (alertes déjà en base) ou insécable (T102c1) : les deux sont reconnues.
 */
const FORMER_JOB_FAILED_START = /^(\[tâche [^\]]*\] Tâche « )([a-z_]+)( » en échec)( sur une erreur interne du worker)?(?=[ \u00a0\u202f]: )/;

/**
 * Message d'une alerte pour l'équipe Tevee (page et e-mail). Seul le début
 * écrit avant T42 (nom interne de tâche, « du worker ») est remplacé, à
 * l'affichage : la base n'est pas modifiée et le détail technique qui suit
 * reste tel quel.
 */
export function teamAlertMessage(message: string): string {
  return message.replace(FORMER_JOB_FAILED_START, (start, before: string, type: string, failed: string, internal?: string) =>
    isJobType(type)
      ? `${before}${jobTypeLabel(type)}${failed}${internal ? " sur une erreur interne de l'application" : ""}`
      : start,
  );
}

/** Textes « Ouverte le {time} (heure de Paris) » d'une alerte (page de l'équipe Tevee et e-mail). */
export type AlertOpenedAtKey = "admin.alerts.openedAt" | "admin.alerts.openedAtSummer" | "admin.alerts.openedAtWinter";

/**
 * Texte de l'heure d'ouverture d'une alerte : précise l'heure d'été ou d'hiver
 * seulement pendant l'heure d'octobre qui existe deux fois (T44).
 */
export function alertOpenedAtKey(openedAt: Date): AlertOpenedAtKey {
  const season = repeatedHourSeason(openedAt);
  if (!season) return "admin.alerts.openedAt";
  return season === "summer" ? "admin.alerts.openedAtSummer" : "admin.alerts.openedAtWinter";
}

/** « Ouverte le 25/10/2026 02:30 (heure d'été, heure de Paris) » : ligne de l'e-mail, toujours en français. */
export function alertOpenedAtText(openedAt: Date): string {
  return translateAdmin("fr", alertOpenedAtKey(openedAt), { time: formatParisDateTime(openedAt) });
}

/** Ce que l'affichage côté commerçant sait d'une alerte (jamais `message`). */
export interface ClientAlertInput {
  type: string;
  details: Record<string, unknown>;
}

/** Noms lus via la garde au moment de l'affichage (absents si introuvables). */
export interface ClientAlertNames {
  screenName?: string | null;
  mediaName?: string | null;
  /** Durée hors ligne lisible (« 2 h »), si connue. */
  offlineFor?: string | null;
  /** État actuel de l'écran inconnu (T65) : pas de « ne répond plus », pas de « vérifiez… ». */
  stateUnknown?: boolean;
}

/**
 * Texte d'une alerte pour le commerçant, pris dans une liste fermée. Le type
 * de tâche est relu dans `details.jobType` et comparé à une liste connue :
 * une valeur inattendue donne le texte générique.
 */
export function clientAlertText(alert: ClientAlertInput, names: ClientAlertNames = {}, locale: Locale = "fr"): string {
  // Texte fabriqué à l'affichage par sorte + paramètres, dans la langue du commerçant (T16b1).
  const name = (value: string | null | undefined) => (value ? ` ${translate(locale, "alert.quotedName", { name: value })}` : "");
  if (alert.type === SCREEN_OFFLINE_ALERT) {
    if (names.stateUnknown) return translate(locale, "alert.offlineUnknown", { name: name(names.screenName) });
    return names.offlineFor
      ? translate(locale, "alert.offlineSince", { name: name(names.screenName), duration: names.offlineFor })
      : translate(locale, "alert.offline", { name: name(names.screenName) });
  }
  if (alert.type === JOB_FAILED_ALERT) {
    switch (alert.details.jobType) {
      case "upload_media":
        return translate(locale, "alert.uploadFailed", { name: name(names.mediaName) });
      case "delete_media":
        return translate(locale, "alert.deleteFailed", { name: name(names.mediaName) });
      case "publish":
        return translate(locale, "alert.publishFailed", { name: name(names.screenName) });
      case "sync_campaign":
        return translate(locale, "alert.campaignFailed");
      case "sync_express":
        return translate(locale, "alert.expressFailed");
      default:
        return translate(locale, "alert.jobFailed");
    }
  }
  return translate(locale, "alert.unknownProblem");
}

/** Nom lu dans les détails d'une alerte (donnée non fiable) : texte court sur une ligne, sinon ignoré. */
function safeName(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 200 && !hasForbiddenCharacters(value)
    ? value.trim()
    : undefined;
}

/**
 * Écart avec Xibo (T13a) en une phrase pour la page « Écarts avec Xibo » de
 * l'équipe Tevee (T13b), d'après `details.kind` (liste fermée) et les noms
 * enregistrés dans `details`. Le message technique complet (numéros Xibo,
 * marche à suivre) reste dans la colonne `message`, affiché à part.
 */
export function reconcileDriftText(details: Record<string, unknown>, locale: Locale = "fr"): string {
  const name = (key: string) => {
    const value = safeName(details[key]);
    return value ? translateAdmin(locale, "admin.drift.quotedName", { name: value }) : "";
  };
  switch (details.kind) {
    case "layout_missing":
      // T79a : une mise en page recréée diffuse quand même la liste de l'écran.
      return translateAdmin(locale, details.stillShowing === 1 ? "admin.drift.layout_missing_showing" : "admin.drift.layout_missing");
    case "display_group_missing":
    case "display_not_in_group":
    case "playlist_missing":
    case "always_event_missing":
    case "widget_extra":
    case "orphan_event":
    case "inactive_client_still_showing":
      return translateAdmin(locale, `admin.drift.${details.kind}`);
    case "widget_missing": {
      const missing = details.missing;
      const total = details.expectedCount;
      const part =
        typeof missing === "number" && typeof total === "number" && total > 1
          ? translateAdmin(locale, "admin.drift.widget_missing_part", { missing, total })
          : "";
      return translateAdmin(locale, "admin.drift.widget_missing", { name: name("mediaName"), part });
    }
    case "campaign_event_missing":
      return translateAdmin(locale, "admin.drift.campaign_event_missing", { name: name("campaignName") });
    case "express_event_missing":
      return translateAdmin(locale, "admin.drift.express_event_missing", { name: name("mediaName") });
    default:
      return translateAdmin(locale, "admin.drift.unknown");
  }
}

/** Identifiant lu dans un payload de tâche (donnée non fiable) : texte court, sinon ignoré. */
export function safeId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !hasForbiddenCharacters(value)
    ? value
    : undefined;
}
