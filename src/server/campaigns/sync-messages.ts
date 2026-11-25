// Messages de la tâche `sync_campaign` visibles du commerçant (T09b), sans
// jargon technique. Rangés ici (module pur) pour que l'interface (T09c)
// reconnaisse un message lisible sans charger le code du worker.
export const CAMPAIGN_MESSAGES = {
  failed: "La mise à jour de la campagne sur vos écrans n'a pas pu se faire. L'équipe Tevee est prévenue si le problème persiste.",
  mediaNotReady: "Un design de la campagne n'est pas prêt (envoi en cours ou en échec) : retirez-le ou attendez la fin de l'envoi.",
  screenNotReady: "Un écran de la campagne n'est pas encore prêt : l'équipe Tevee termine sa mise en service.",
  requestedAgain: "Nouvelle modification de la campagne : mise à jour en cours.",
} as const;

const READABLE = new Set<string>(Object.values(CAMPAIGN_MESSAGES));

/** Message d'échec d'une tâche `sync_campaign` lisible par le commerçant (sinon message générique). */
export function campaignSyncFailureMessage(error: string | null): string {
  const message = error?.trim() ?? "";
  return READABLE.has(message) && message !== CAMPAIGN_MESSAGES.requestedAgain ? message : CAMPAIGN_MESSAGES.failed;
}
