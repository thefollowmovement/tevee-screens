// Règles de la diffusion express (T10a) : module pur, sans base ni Xibo.
// Réutilisable par l'interface (T10b) pour afficher les bornes et les
// messages, et par le worker pour ses messages au commerçant.

/** Durée minimale d'une diffusion express (fin au plus tôt 5 min après maintenant). */
export const EXPRESS_MIN_DURATION_MS = 5 * 60_000;
/** Durée maximale : 7 jours (au-delà, c'est une campagne). */
export const EXPRESS_MAX_DURATION_MS = 7 * 24 * 3_600_000;
/** Priorité Xibo réservée à la diffusion express (0 = habituel, 1 = campagnes « Remplace »). */
export const EXPRESS_PRIORITY = 10;

export type ExpressField = "mediaId" | "screenIds" | "endsAt";
export type ExpressFormErrors = Partial<Record<ExpressField, string>>;

export const EXPRESS_FORM_MESSAGES = {
  mediaMissing: "Choisissez le visuel à diffuser.",
  screensMissing: "Choisissez au moins un écran.",
  endMissing: "Choisissez l'heure de fin de la diffusion.",
  endTooSoon: "La diffusion doit durer au moins 5 minutes.",
  endTooLate: "Une diffusion express dure 7 jours au plus : pour plus long, créez une campagne.",
} as const;

/** Messages de la tâche `sync_express` visibles du commerçant (sans jargon technique). */
export const EXPRESS_MESSAGES = {
  failed: "La diffusion express n'a pas pu être lancée sur vos écrans. L'équipe Tevee est prévenue si le problème persiste.",
  cancelFailed: "L'arrêt de la diffusion express n'a pas pu se faire sur vos écrans. L'équipe Tevee est prévenue si le problème persiste.",
  mediaNotReady: "Le visuel de cette diffusion n'est plus disponible : choisissez-en un autre.",
  screenNotReady: "Un écran de cette diffusion n'est plus prêt : l'équipe Tevee termine sa mise en service.",
  requestedAgain: "Nouvelle demande sur cette diffusion : mise à jour en cours.",
} as const;

const READABLE = new Set<string>(Object.values(EXPRESS_MESSAGES));

/**
 * Message d'échec d'une tâche `sync_express` lisible par le commerçant ; sinon
 * (erreur interne, tâche interrompue trop souvent…) message générique selon
 * l'état : `fallback` = `EXPRESS_MESSAGES.cancelFailed` pour une diffusion
 * annulée (c'est l'arrêt qui a échoué), lancement impossible sinon.
 */
export function expressSyncFailureMessage(
  error: string | null,
  fallback: string = EXPRESS_MESSAGES.failed,
): string {
  const message = error?.trim() ?? "";
  return READABLE.has(message) && message !== EXPRESS_MESSAGES.requestedAgain ? message : fallback;
}

/** Contrôle de l'heure de fin (début = maintenant) ; `null` si elle est acceptable. */
export function validateExpressEnd(endsAt: unknown, now: Date): string | null {
  if (!(endsAt instanceof Date) || Number.isNaN(endsAt.getTime())) return EXPRESS_FORM_MESSAGES.endMissing;
  const duration = endsAt.getTime() - now.getTime();
  if (duration < EXPRESS_MIN_DURATION_MS) return EXPRESS_FORM_MESSAGES.endTooSoon;
  if (duration > EXPRESS_MAX_DURATION_MS) return EXPRESS_FORM_MESSAGES.endTooLate;
  return null;
}

export type ExpressGroup = "current" | "upcoming" | "recent";

/**
 * Rangement d'une diffusion pour la liste : « en cours » (en attente ou en
 * cours, période commencée et pas finie), « à venir » (période pas encore
 * commencée), « récente » (terminée, annulée, en échec, ou fin passée — même
 * si le worker n'a pas encore écrit « terminée »).
 */
export function expressGroup(
  b: { status: string; startsAt: Date; endsAt: Date },
  now: Date,
): ExpressGroup {
  const live = b.status === "pending" || b.status === "active";
  if (!live || b.endsAt.getTime() <= now.getTime()) return "recent";
  return b.startsAt.getTime() > now.getTime() ? "upcoming" : "current";
}
