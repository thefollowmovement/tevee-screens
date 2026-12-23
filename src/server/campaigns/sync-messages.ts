// Messages de la tâche `sync_campaign` visibles du commerçant (T09b), sans
// jargon technique. Rangés ici (module pur) pour que l'interface (T09c)
// reconnaisse un message lisible sans charger le code du worker.
//
// T16b2 : le worker écrit toujours le texte français dans la tâche (fabriqué
// depuis le dictionnaire, identique à T09b) ; l'affichage retrouve sa clé et
// le traduit dans la langue de la personne. Texte inconnu → message générique.
import { DEFAULT_LOCALE, sameText, TextMap, translate, type Locale, type MessageKey } from "@/i18n";

const KEYS = {
  failed: "campaignSync.failed",
  mediaNotReady: "campaignSync.mediaNotReady",
  screenNotReady: "campaignSync.screenNotReady",
  requestedAgain: "campaignSync.requestedAgain",
  // T20 : design en cours de préparation dans Xibo (attente), trop grand, ou pas prêt à temps.
  mediaPreparing: "campaignSync.mediaPreparing",
  mediaTooLarge: "campaignSync.mediaTooLarge",
  mediaPreparingTimeout: "campaignSync.mediaPreparingTimeout",
} as const satisfies Record<string, MessageKey>;

export const CAMPAIGN_MESSAGES = {
  failed: translate("fr", KEYS.failed),
  mediaNotReady: translate("fr", KEYS.mediaNotReady),
  screenNotReady: translate("fr", KEYS.screenNotReady),
  requestedAgain: translate("fr", KEYS.requestedAgain),
  mediaPreparing: translate("fr", KEYS.mediaPreparing),
  mediaTooLarge: translate("fr", KEYS.mediaTooLarge),
  mediaPreparingTimeout: translate("fr", KEYS.mediaPreparingTimeout),
} as const;

type SyncKey = (typeof KEYS)[keyof typeof KEYS];

/**
 * Texte français connu → sa clé (sauf « nouvelle modification » et « en
 * préparation », jamais montrés comme un échec). T100a : reconnu quelle que
 * soit l'espace (ordinaire ou insécable) avant « : ; ? ! ».
 */
const READABLE = new TextMap<SyncKey>([
  ...(["failed", "mediaNotReady", "screenNotReady", "mediaTooLarge", "mediaPreparingTimeout"] as const).map(
    (name) => [CAMPAIGN_MESSAGES[name], KEYS[name]] as const,
  ),
  // Textes d'avant T73, encore enregistrés dans d'anciennes tâches : montrés avec le texte actuel.
  ["La mise à jour de la campagne sur vos écrans n'a pas pu se faire. L'équipe Tevee est prévenue si le problème persiste.", KEYS.failed],
  [
    "Un design de la campagne n'a pas pu être préparé à temps : réessayez dans quelques minutes. L'équipe Tevee est prévenue si le problème persiste.",
    KEYS.mediaPreparingTimeout,
  ],
]);

/** Clé du message d'échec d'une tâche `sync_campaign` (message générique si inconnu). */
export function campaignSyncFailureKey(error: string | null): SyncKey {
  return READABLE.get(error?.trim() ?? "") ?? KEYS.failed;
}

/**
 * Message d'échec d'une tâche `sync_campaign` lisible par le commerçant, dans
 * sa langue (sinon message générique ; jamais le texte brut de la tâche).
 */
export function campaignSyncFailureMessage(error: string | null, locale: Locale = DEFAULT_LOCALE): string {
  return translate(locale, campaignSyncFailureKey(error));
}

/**
 * T20 : message d'attente d'une tâche `sync_campaign` « en attente » parce
 * qu'un design est encore en préparation dans Xibo (sinon null).
 */
export function campaignSyncWaitingMessage(
  job: { status: string; error: string | null },
  locale: Locale = DEFAULT_LOCALE,
): string | null {
  if (job.status !== "waiting" || !sameText(job.error?.trim(), CAMPAIGN_MESSAGES.mediaPreparing)) return null;
  return translate(locale, KEYS.mediaPreparing);
}
