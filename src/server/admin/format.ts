// Dates des pages de l'équipe Tevee (T16c1), toujours à l'heure de Paris.
// Français : format d'avant T16c1, inchangé (« 25/10/2026 02:30 », avec les
// secondes pour le journal) ; anglais : « Oct 25, 2026, 2:30 AM »
// (« Oct 25, 2026, 2:30:05 AM » avec les secondes). Calculé à partir de
// l'instant : juste de part et d'autre des changements d'heure. `adminDateTime`
// ne dit pas si l'heure répétée d'octobre est d'été ou d'hiver : l'afficher
// avec `parisTimeTemplate` (texte qui dit « heure de Paris ») ou
// `withRepeatedHourSeason` (date seule) (T45), et garder l'instant exact dans
// un attribut `dateTime`.
import { interpolate, type Locale } from "@/i18n";
import { adminTemplate, translateAdmin, type AdminKey } from "@/i18n/admin";
import { formatDateTime, PARIS_TIME_ZONE } from "@/i18n/format";
import { unassignedScreenName } from "@/server/auth";
import { repeatedHourSeason } from "@/server/publish/period";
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
  return enWithSeconds.format(date).replace(/[\u202f ](AM|PM)$/, "\u00a0$1");
}

/**
 * Valeur de `{season}`, juste avant « heure de Paris » dans un texte : « heure
 * d'été, » ou « heure d'hiver, » (espace comprise) pendant l'heure d'octobre
 * qui existe deux fois, vide le reste de l'année (T45).
 */
export function repeatedHourPrefix(locale: Locale, date: Date): string {
  const season = repeatedHourSeason(date);
  return season ? `${translateAdmin(locale, season === "summer" ? "admin.summerTime" : "admin.winterTime")}, ` : "";
}

/** Texte d'une clé avec `{season}` rempli d'après l'instant ; les autres `{nom}` restent (pour `interpolateParts`). */
export function parisTimeTemplate(locale: Locale, key: AdminKey, date: Date): string {
  return interpolate(adminTemplate(locale, key), { season: repeatedHourPrefix(locale, date) });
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
