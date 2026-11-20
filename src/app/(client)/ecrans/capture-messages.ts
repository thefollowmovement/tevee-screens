// Messages de l'action « Rafraîchir la capture » (un fichier "use server" ne
// peut exporter que des fonctions asynchrones).
// La page se rafraîchit seule tant qu'une capture est en cours (voir
// AutoRefresh) : « d'ici une minute » est donc vrai pour un écran connecté.

export interface CaptureState {
  status: "idle" | "requested" | "already" | "error";
  message: string | null;
}

export const CAPTURE_IDLE: CaptureState = { status: "idle", message: null };

export const CAPTURE_REQUESTED = "Capture demandée — elle apparaîtra d'ici une minute.";
export const CAPTURE_REQUESTED_OFFLINE =
  "Capture demandée — elle sera prise dès que l'écran sera de nouveau connecté.";
export const CAPTURE_ALREADY = "Capture déjà demandée — elle apparaîtra d'ici une minute.";
export const CAPTURE_ALREADY_OFFLINE =
  "Capture déjà demandée — elle sera prise dès que l'écran sera de nouveau connecté.";
export const CAPTURE_NOT_FOUND = "Écran introuvable.";
export const CAPTURE_ERROR = "La demande n'a pas pu être enregistrée. Réessayez dans un instant.";
