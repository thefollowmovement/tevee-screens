// Règles de la diffusion express (T10a) : module pur, sans base ni Xibo.
// Réutilisable par l'interface (T10b) pour afficher les bornes et les
// messages, et par le worker pour ses messages au commerçant.
// T16b3 : textes tirés du dictionnaire (français identique), langue en option.
import { DEFAULT_LOCALE, TextMap, translate, type Locale, type MessageKey } from "@/i18n";

/** Durée minimale d'une diffusion express (fin au plus tôt 5 min après maintenant). */
export const EXPRESS_MIN_DURATION_MS = 5 * 60_000;
/** Durée maximale : 7 jours (au-delà, c'est une campagne). */
export const EXPRESS_MAX_DURATION_MS = 7 * 24 * 3_600_000;
/** Priorité Xibo réservée à la diffusion express (0 = habituel, 1 = campagnes « Remplace »). */
export const EXPRESS_PRIORITY = 10;

export type ExpressField = "mediaId" | "screenIds" | "endsAt";
export type ExpressFormErrors = Partial<Record<ExpressField, string>>;

/** Codes des refus de saisie (dictionnaire `expressForm.*`). */
export type ExpressFormProblem = "mediaMissing" | "screensMissing" | "endMissing" | "endTooSoon" | "endTooLate";

const formKey = (problem: ExpressFormProblem) => `expressForm.${problem}` as const satisfies MessageKey;

/** Texte d'un refus de saisie dans la langue demandée. */
export function expressFormMessage(problem: ExpressFormProblem, locale: Locale = DEFAULT_LOCALE): string {
  return translate(locale, formKey(problem));
}

/** Textes français (compatibilité : tests, journaux). */
export const EXPRESS_FORM_MESSAGES = {
  mediaMissing: translate("fr", "expressForm.mediaMissing"),
  screensMissing: translate("fr", "expressForm.screensMissing"),
  endMissing: translate("fr", "expressForm.endMissing"),
  endTooSoon: translate("fr", "expressForm.endTooSoon"),
  endTooLate: translate("fr", "expressForm.endTooLate"),
} as const satisfies Record<ExpressFormProblem, string>;

/** Messages de la tâche `sync_express` visibles du commerçant (sans jargon technique). */
export type ExpressSyncMessage =
  | "failed"
  | "cancelFailed"
  | "mediaNotReady"
  | "screenNotReady"
  | "requestedAgain"
  | "mediaPreparing"
  | "mediaTooLarge"
  | "mediaPreparingTimeout"
  | "waitingReplacement";

/** Le worker écrit toujours ces textes français dans la tâche ; l'affichage les retraduit. */
export const EXPRESS_MESSAGES = {
  failed: translate("fr", "expressSync.failed"),
  cancelFailed: translate("fr", "expressSync.cancelFailed"),
  mediaNotReady: translate("fr", "expressSync.mediaNotReady"),
  screenNotReady: translate("fr", "expressSync.screenNotReady"),
  requestedAgain: translate("fr", "expressSync.requestedAgain"),
  // T20 : visuel en cours de préparation dans Xibo (attente, jamais un échec), trop grand, ou pas prêt à temps.
  mediaPreparing: translate("fr", "expressSync.mediaPreparing"),
  mediaTooLarge: translate("fr", "expressSync.mediaTooLarge"),
  mediaPreparingTimeout: translate("fr", "expressSync.mediaPreparingTimeout"),
  // T133 : diffusion reprise par une nouvelle qui n'est pas encore à l'antenne (attente, jamais un échec).
  waitingReplacement: translate("fr", "expressSync.waitingReplacement"),
} as const satisfies Record<ExpressSyncMessage, string>;

// T100a : reconnus quelle que soit l'espace (ordinaire ou insécable) avant « : ; ? ! ».
const READABLE = new TextMap<ExpressSyncMessage>([
  ...(Object.entries(EXPRESS_MESSAGES) as [ExpressSyncMessage, string][]).map(([code, text]) => [text, code] as const),
  // Textes d'avant T73, encore enregistrés dans d'anciennes tâches : montrés avec le texte actuel.
  ["La diffusion express n'a pas pu être lancée sur vos écrans. L'équipe Tevee est prévenue si le problème persiste.", "failed"],
  ["L'arrêt de la diffusion express n'a pas pu se faire sur vos écrans. L'équipe Tevee est prévenue si le problème persiste.", "cancelFailed"],
  [
    "Votre visuel n'a pas pu être préparé à temps : lancez une nouvelle diffusion dans quelques minutes. L'équipe Tevee est prévenue si le problème persiste.",
    "mediaPreparingTimeout",
  ],
]);

/** Textes d'une tâche qui continue (jamais l'explication d'un échec). */
const WAITING_CODES: ReadonlySet<ExpressSyncMessage> = new Set(["requestedAgain", "mediaPreparing", "waitingReplacement"]);

/**
 * Message d'échec d'une tâche `sync_express` lisible par le commerçant ; sinon
 * (erreur interne, tâche interrompue trop souvent…) message générique selon
 * l'état : `fallback` = `EXPRESS_MESSAGES.cancelFailed` pour une diffusion
 * annulée (c'est l'arrêt qui a échoué), lancement impossible sinon. Texte
 * dans la langue demandée (le texte de la tâche est relu par son code ; un
 * texte inconnu n'est jamais montré tel quel).
 */
export function expressSyncFailureMessage(
  error: string | null,
  fallback: string = EXPRESS_MESSAGES.failed,
  locale: Locale = DEFAULT_LOCALE,
): string {
  const code = READABLE.get(error?.trim() ?? "");
  const chosen =
    code !== undefined && !WAITING_CODES.has(code) ? code : (READABLE.get(fallback) ?? null);
  if (chosen === null) return fallback;
  return translate(locale, `expressSync.${chosen}`);
}

/** Contrôle de l'heure de fin (début = maintenant) : code du refus, ou `null` si elle est acceptable. */
export function checkExpressEnd(endsAt: unknown, now: Date): ExpressFormProblem | null {
  if (!(endsAt instanceof Date) || Number.isNaN(endsAt.getTime())) return "endMissing";
  const duration = endsAt.getTime() - now.getTime();
  if (duration < EXPRESS_MIN_DURATION_MS) return "endTooSoon";
  if (duration > EXPRESS_MAX_DURATION_MS) return "endTooLate";
  return null;
}

/** Contrôle de l'heure de fin (début = maintenant) ; `null` si elle est acceptable, sinon le refus en texte. */
export function validateExpressEnd(endsAt: unknown, now: Date, locale: Locale = DEFAULT_LOCALE): string | null {
  const problem = checkExpressEnd(endsAt, now);
  return problem === null ? null : expressFormMessage(problem, locale);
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
