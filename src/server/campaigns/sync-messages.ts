// Messages de la tâche `sync_campaign` visibles du commerçant (T09b), sans
// jargon technique. Rangés ici (module pur) pour que l'interface (T09c)
// reconnaisse un message lisible sans charger le code du worker.
//
// T16b2 : le worker écrit toujours le texte français dans la tâche (fabriqué
// depuis le dictionnaire, identique à T09b) ; l'affichage retrouve sa clé et
// le traduit dans la langue de la personne. Texte inconnu → message générique.
import { DEFAULT_LOCALE, translate, type Locale, type MessageKey } from "@/i18n";

const KEYS = {
  failed: "campaignSync.failed",
  mediaNotReady: "campaignSync.mediaNotReady",
  screenNotReady: "campaignSync.screenNotReady",
  requestedAgain: "campaignSync.requestedAgain",
} as const satisfies Record<string, MessageKey>;

export const CAMPAIGN_MESSAGES = {
  failed: translate("fr", KEYS.failed),
  mediaNotReady: translate("fr", KEYS.mediaNotReady),
  screenNotReady: translate("fr", KEYS.screenNotReady),
  requestedAgain: translate("fr", KEYS.requestedAgain),
} as const;

type SyncKey = (typeof KEYS)[keyof typeof KEYS];

/** Texte français connu → sa clé (sauf « nouvelle modification », jamais montré comme un échec). */
const READABLE = new Map<string, SyncKey>(
  (["failed", "mediaNotReady", "screenNotReady"] as const).map((name) => [CAMPAIGN_MESSAGES[name], KEYS[name]]),
);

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
