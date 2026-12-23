// Messages d'échec d'une capture : ce que le worker écrit dans la tâche, et ce
// que le commerçant voit sur sa carte.
//
// La tâche peut contenir un texte technique (erreur Xibo avec la route appelée,
// « vérifier dans Xibo », erreur interne…) : il n'est JAMAIS montré au client.
// Seuls les échecs connus ci-dessous, écrits par le handler de capture, ont
// une explication pour le commerçant ; tout le reste reçoit un texte générique.
// Ces textes (montrés au commerçant) passent par le dictionnaire (T16b1).
import { TextMap, translate, translateRef, type Locale, type MessageKey } from "@/i18n";

/** Écrit par le worker : écran resté hors ligne au-delà du délai d'abandon. */
export const CAPTURE_GAVE_UP_OFFLINE =
  "L'écran est resté hors ligne trop longtemps\u00a0: la demande de capture est abandonnée.";
/** Écrit par le worker : l'écran n'a pas envoyé son image dans le délai. */
export const CAPTURE_TIMEOUT = "L'écran n'a pas envoyé sa capture à temps\u00a0; nouvel essai prévu.";

/** Écrit par le worker : demande restée active plus de 7 jours (worker arrêté longtemps), abandonnée. */
export const CAPTURE_TOO_OLD = "Demande de capture trop ancienne (plus de 7 jours)\u00a0: abandonnée par l'entretien du worker.";
/**
 * Écrit par « Rafraîchir la capture » (T14k) : la demande encore active avait
 * plus de 7 jours (worker arrêté longtemps), elle est remplacée par une nouvelle.
 */
export const CAPTURE_TOO_OLD_REPLACED =
  "Demande de capture trop ancienne (plus de 7 jours)\u00a0: remplacée par une nouvelle demande du commerçant.";

/**
 * Âge au-delà duquel une demande de capture encore active est abandonnée :
 * par l'entretien du worker, ou par une nouvelle demande du commerçant (T14k).
 */
export const CAPTURE_ACTIVE_MAX_AGE_MS = 7 * 24 * 3_600_000;

export const CAPTURE_FAILED_GENERIC = translate("fr", "capture.failed.generic");

/** T100a : reconnus quelle que soit l'espace (ordinaire ou insécable) avant « : ; ». */
const CLIENT_MESSAGES = new TextMap<MessageKey>([
  [CAPTURE_GAVE_UP_OFFLINE, "capture.failed.offline"],
  [CAPTURE_TOO_OLD, "capture.failed.tooOld"],
  [CAPTURE_TOO_OLD_REPLACED, "capture.failed.tooOld"],
  [CAPTURE_TIMEOUT, "capture.failed.timeout"],
]);

/** Texte montré au commerçant (dans sa langue) pour une tâche de capture en échec. */
export function clientCaptureFailure(jobError: string | null | undefined, locale: Locale = "fr"): string {
  const key = jobError ? CLIENT_MESSAGES.get(jobError) : undefined;
  return translateRef(locale, { key: key ?? "capture.failed.generic" });
}
