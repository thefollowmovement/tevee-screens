// Alertes (T12) : types, libellés et textes du commerçant. Fonctions pures,
// partagées par le worker (création) et les pages (affichage).
//
// Règle : le texte montré au commerçant vient TOUJOURS de la liste fermée
// ci-dessous (d'après le type de l'alerte et le type de tâche), jamais de la
// colonne `message`, qui contient le détail technique pour l'équipe Tevee
// (Xibo, routes, codes HTTP, erreurs internes).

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

/** Alertes qui déclenchent un e-mail à l'équipe Tevee à leur ouverture. */
export const EMAILED_ALERT_TYPES = [SCREEN_OFFLINE_ALERT, JOB_FAILED_ALERT] as const;

/** Libellés des types pour l'équipe Tevee (filtres de la page admin). */
export const ALERT_TYPE_LABELS: Record<string, string> = {
  [SCREEN_OFFLINE_ALERT]: "Écran hors ligne",
  [JOB_FAILED_ALERT]: "Tâche en échec",
  [SCREEN_MISSING_ALERT]: "Écran introuvable dans Xibo",
  [XIBO_UNREACHABLE_ALERT]: "Xibo injoignable",
  [RECONCILE_DRIFT_ALERT]: "Écart avec Xibo",
  // Type des alertes d'erreur interne créées avant T12 (remplacé par job_failed).
  job_internal_error: "Erreur interne d'une tâche",
};

export function alertTypeLabel(type: string): string {
  return Object.hasOwn(ALERT_TYPE_LABELS, type) ? ALERT_TYPE_LABELS[type]! : "Autre alerte";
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
}

const quoted = (name: string | null | undefined) => (name ? ` « ${name} »` : "");

/**
 * Texte d'une alerte pour le commerçant, pris dans une liste fermée. Le type
 * de tâche est relu dans `details.jobType` et comparé à une liste connue :
 * une valeur inattendue donne le texte générique.
 */
export function clientAlertText(alert: ClientAlertInput, names: ClientAlertNames = {}): string {
  if (alert.type === SCREEN_OFFLINE_ALERT) {
    const head = names.offlineFor
      ? `L'écran${quoted(names.screenName)} ne répond plus depuis ${names.offlineFor}`
      : `L'écran${quoted(names.screenName)} ne répond plus`;
    return `${head} — vérifiez qu'il est allumé et connecté.`;
  }
  if (alert.type === JOB_FAILED_ALERT) {
    switch (alert.details.jobType) {
      case "upload_media":
        return `L'envoi du média${quoted(names.mediaName)} vers vos écrans n'a pas abouti. Vous pouvez réessayer depuis la médiathèque.`;
      case "delete_media":
        return `La suppression du média${quoted(names.mediaName)} n'a pas abouti. Vous pouvez réessayer depuis la médiathèque.`;
      case "publish":
        return `La publication sur l'écran${quoted(names.screenName)} n'a pas abouti. Réessayez dans quelques minutes.`;
      case "sync_campaign":
        return "Une campagne n'a pas pu être mise à jour sur vos écrans. Réessayez dans quelques minutes.";
      case "sync_express":
        return "Une diffusion express n'a pas pu être lancée. Réessayez dans quelques minutes.";
      default:
        return "Une opération sur vos écrans n'a pas abouti. Réessayez dans quelques minutes.";
    }
  }
  return "Un problème a été détecté sur vos écrans. Si cela continue, contactez l'équipe Tevee.";
}

/** Nom lu dans les détails d'une alerte (donnée non fiable) : texte court sur une ligne, sinon ignoré. */
function safeName(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value)
    ? value.trim()
    : undefined;
}

/**
 * Écart avec Xibo (T13a) en une phrase pour la page « Écarts avec Xibo » de
 * l'équipe Tevee (T13b), d'après `details.kind` (liste fermée) et les noms
 * enregistrés dans `details`. Le message technique complet (numéros Xibo,
 * marche à suivre) reste dans la colonne `message`, affiché à part.
 */
export function reconcileDriftText(details: Record<string, unknown>): string {
  const name = (key: string) => quoted(safeName(details[key]));
  switch (details.kind) {
    case "display_group_missing":
      return "Le groupe d'écrans dédié a disparu de Xibo : l'écran ne reçoit plus son planning.";
    case "display_not_in_group":
      return "L'écran n'est plus dans son groupe d'écrans dédié : il ne reçoit plus son planning.";
    case "playlist_missing":
      return "La playlist de l'écran a disparu de Xibo.";
    case "layout_missing":
      return "La mise en page plein écran de l'écran a disparu de Xibo.";
    case "always_event_missing":
      return "L'événement « toujours » de l'écran a disparu : l'écran n'affiche plus sa liste.";
    case "widget_missing": {
      const missing = details.missing;
      const total = details.expectedCount;
      const part =
        typeof missing === "number" && typeof total === "number" && total > 1 ? ` (${missing} sur ${total})` : "";
      return `Le média${name("mediaName")} publié manque dans la playlist${part}.`;
    }
    case "widget_extra":
      return "La playlist contient un élément que Tevee n'a pas publié.";
    case "campaign_event_missing":
      return `La campagne${name("campaignName")} est active mais son passage sur l'écran manque dans le planning.`;
    case "express_event_missing":
      return `La diffusion express${name("mediaName")} est en cours mais manque dans le planning de l'écran.`;
    case "orphan_event":
      return "Un événement inconnu de Tevee est programmé sur l'écran.";
    default:
      return "Un écart avec Xibo a été trouvé sur l'écran.";
  }
}

/** Identifiant lu dans un payload de tâche (donnée non fiable) : texte court, sinon ignoré. */
export function safeId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined;
}
