// Messages d'échec d'une capture : ce que le worker écrit dans la tâche, et ce
// que le commerçant voit sur sa carte.
//
// La tâche peut contenir un texte technique (erreur Xibo avec la route appelée,
// « vérifier dans Xibo », erreur interne…) : il n'est JAMAIS montré au client.
// Seuls les échecs connus ci-dessous, écrits par le handler de capture, ont
// une explication pour le commerçant ; tout le reste reçoit un texte générique.

/** Écrit par le worker : écran resté hors ligne au-delà du délai d'abandon. */
export const CAPTURE_GAVE_UP_OFFLINE =
  "L'écran est resté hors ligne trop longtemps : la demande de capture est abandonnée.";
/** Écrit par le worker : l'écran n'a pas envoyé son image dans le délai. */
export const CAPTURE_TIMEOUT = "L'écran n'a pas envoyé sa capture à temps ; nouvel essai prévu.";

/** Écrit par le worker : demande restée active plus de 7 jours (worker arrêté longtemps), abandonnée. */
export const CAPTURE_TOO_OLD = "Demande de capture trop ancienne (plus de 7 jours) : abandonnée par l'entretien du worker.";

export const CAPTURE_FAILED_GENERIC = "La dernière capture n'a pas pu être prise. Réessayez dans quelques minutes.";

const CLIENT_MESSAGES: Record<string, string> = {
  [CAPTURE_GAVE_UP_OFFLINE]:
    "La dernière capture n'a pas pu être prise : l'écran est resté hors ligne trop longtemps. Vérifiez qu'il est allumé et connecté, puis réessayez.",
  [CAPTURE_TOO_OLD]:
    "La dernière demande de capture était trop ancienne et a été abandonnée. Demandez une nouvelle capture.",
  [CAPTURE_TIMEOUT]:
    "La dernière capture n'a pas pu être prise : l'écran n'a pas envoyé son image à temps. Réessayez dans quelques minutes.",
};

/** Texte montré au commerçant pour une tâche de capture en échec. */
export function clientCaptureFailure(jobError: string | null | undefined): string {
  return (jobError && Object.hasOwn(CLIENT_MESSAGES, jobError) ? CLIENT_MESSAGES[jobError] : undefined) ?? CAPTURE_FAILED_GENERIC;
}
