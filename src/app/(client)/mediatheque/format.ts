// Mise en forme des informations d'un média pour l'affichage (heure de Paris).
import { translate, type Locale } from "@/i18n";
import { formatDate, formatNumber } from "@/i18n/format";
import { localizeMediaMessage, type MediaState } from "@/server/media/library";

const sizeFormat = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 });
const dateFormat = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  day: "numeric",
  month: "short",
  year: "numeric",
});

const enSizeFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

/** Taille lisible : « 420 Ko », « 18,5 Mo » (anglais : « 420 KB », « 18.5 MB »). */
export function formatSize(bytes: number, locale: Locale = "fr"): string {
  if (bytes < 1024 * 1024) {
    const kb = Math.max(1, Math.round(bytes / 1024));
    // Français : comme avant T16b1, sans séparateur de milliers (« 1023 Ko »).
    return translate(locale, "media.sizeKb", { size: locale === "fr" ? String(kb) : formatNumber(locale, kb) });
  }
  const size = (locale === "fr" ? sizeFormat : enSizeFormat).format(bytes / (1024 * 1024));
  return translate(locale, "media.sizeMb", { size });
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
export function formatAddedOn(date: Date, locale: Locale = "fr"): string {
  return locale === "fr" ? dateFormat.format(date) : formatDate(locale, date);
}

/** Libellé de l'état d'un média (jamais de jargon technique). */
export function stateLabel(state: MediaState, locale: Locale = "fr"): string {
  switch (state.kind) {
    case "uploading":
      return translate(locale, "mediaState.uploading");
    case "ready":
      return translate(locale, "mediaState.ready");
    case "not_sent":
      return translate(locale, "mediaState.notSent");
    case "upload_failed":
      return translate(locale, "mediaState.uploadFailed", { message: localizeMediaMessage(locale, state.message) });
    case "deleting":
      return translate(locale, "mediaState.deleting");
    case "delete_failed":
      return translate(locale, "mediaState.deleteFailed", {
        message: localizeMediaMessage(locale, state.message, "mediaError.deleteFailedGeneric"),
      });
  }
}
