// Messages de l'action « Rafraîchir la capture » (un fichier "use server" ne
// peut exporter que des fonctions asynchrones).
// La page se rafraîchit seule tant qu'une capture est en cours (voir
// AutoRefresh) : « d'ici une minute » est donc vrai pour un écran connecté.

import { translate } from "@/i18n";

export interface CaptureState {
  status: "idle" | "requested" | "already" | "error";
  message: string | null;
}

export const CAPTURE_IDLE: CaptureState = { status: "idle", message: null };

// Textes en français (tests, historique) ; l'action répond dans la langue de la personne (T16b1).
export const CAPTURE_REQUESTED = translate("fr", "capture.requested");
export const CAPTURE_REQUESTED_OFFLINE = translate("fr", "capture.requestedOffline");
export const CAPTURE_ALREADY = translate("fr", "capture.already");
export const CAPTURE_ALREADY_OFFLINE = translate("fr", "capture.alreadyOffline");
export const CAPTURE_NOT_FOUND = translate("fr", "capture.notFound");
export const CAPTURE_ERROR = translate("fr", "capture.error");
