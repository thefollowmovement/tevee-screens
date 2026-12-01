// Dates des pages de l'équipe Tevee (T16c1), toujours à l'heure de Paris.
// Français : format d'avant T16c1, inchangé (« 25/10/2026 02:30 », avec les
// secondes pour le journal) ; anglais : « Oct 25, 2026, 2:30 AM »
// (« Oct 25, 2026, 2:30:05 AM » avec les secondes). Calculé à partir de
// l'instant : juste de part et d'autre des changements d'heure (l'heure
// répétée d'octobre est affichée deux fois ; garder l'instant exact dans un
// attribut `dateTime`).
import type { Locale } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import { formatDateTime, PARIS_TIME_ZONE } from "@/i18n/format";
import { unassignedScreenName } from "@/server/auth";
import { formatParisDateTime } from "@/server/screens/format";

const enWithSeconds = new Intl.DateTimeFormat("en-US", {
  timeZone: PARIS_TIME_ZONE,
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h12",
});

export function adminDateTime(locale: Locale, date: Date, options: { seconds?: boolean } = {}): string {
  if (locale !== "en") return formatParisDateTime(date, options);
  if (!options.seconds) return formatDateTime("en", date);
  if (Number.isNaN(date.getTime())) return "";
  // Espace fine insécable de certaines versions d'ICU avant AM/PM → espace insécable (comme `formatDateTime`).
  return enWithSeconds.format(date).replace(/[  ](AM|PM)$/, " $1");
}

/**
 * Nom d'un écran montré à l'équipe Tevee (T16c1). Le nom neutre d'un écran
 * retiré (« Écran non attribué n° 3 », enregistré en français) est traduit à
 * l'affichage (« Unassigned screen #3 ») ; un nom saisi par une personne, ou
 * le nom d'un écran attribué, n'est jamais traduit.
 */
export function adminScreenName(
  locale: Locale,
  screen: { name: string; clientId: string | null; xiboDisplayId: number },
): string {
  if (screen.clientId !== null || screen.name !== unassignedScreenName(screen.xiboDisplayId)) return screen.name;
  return translateAdmin(locale, "admin.unassignedScreenName", { id: screen.xiboDisplayId });
}
