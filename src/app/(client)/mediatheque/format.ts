// Mise en forme des informations d'un média pour l'affichage (heure de Paris).
import type { MediaState } from "@/server/media/library";

const sizeFormat = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 });
const dateFormat = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** Taille lisible : « 420 Ko », « 18,5 Mo ». */
export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
  return `${sizeFormat.format(bytes / (1024 * 1024))} Mo`;
}

/** Durée d'une vidéo : « 0:15 », « 2:05 », « 1:02:03 ». */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Date d'ajout, jour en heure de Paris : « 20 nov. 2026 ». */
export function formatAddedOn(date: Date): string {
  return dateFormat.format(date);
}

/** Libellé de l'état d'un média (jamais de jargon technique). */
export function stateLabel(state: MediaState): string {
  switch (state.kind) {
    case "uploading":
      return "Envoi vers les écrans…";
    case "ready":
      return "Prêt";
    case "not_sent":
      return "Pas encore envoyé vers les écrans";
    case "upload_failed":
      return `Échec de l'envoi : ${state.message}`;
    case "deleting":
      return "Suppression en cours…";
    case "delete_failed":
      return `Échec de la suppression : ${state.message}`;
  }
}
