// Dates, heures et nombres selon la langue (T16a). L'heure affichée est
// TOUJOURS celle de Paris (`Europe/Paris`), dans les deux langues : seul le
// format change. Calculé à partir de l'instant : juste de part et d'autre des
// changements d'heure (dernier dimanche de mars et d'octobre).
//
//   français : « 27 nov. 2026, 18:00 »   (24 h)
//   anglais  : « Nov 27, 2026, 6:00 PM » (12 h, usage américain courant)
import { INTL_LOCALE, type Locale } from "./locales";

export const PARIS_TIME_ZONE = "Europe/Paris";

type Kind = "dateTime" | "date" | "time";

const OPTIONS: Readonly<Record<Kind, Intl.DateTimeFormatOptions>> = {
  dateTime: { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" },
  date: { day: "numeric", month: "short", year: "numeric" },
  time: { hour: "numeric", minute: "2-digit" },
};

/** 24 h en français (« 08:05 »), 12 h en anglais (« 8:05 AM »). */
function clockOptions(locale: Locale): Intl.DateTimeFormatOptions {
  return locale === "fr" ? { hourCycle: "h23", hour: "2-digit" } : { hourCycle: "h12" };
}

const formats = new Map<string, Intl.DateTimeFormat>();

function formatter(locale: Locale, kind: Kind, timeZone: string): Intl.DateTimeFormat {
  const cacheKey = `${locale}|${kind}|${timeZone}`;
  let f = formats.get(cacheKey);
  if (!f) {
    const options: Intl.DateTimeFormatOptions = { ...OPTIONS[kind], timeZone };
    if (kind !== "date") Object.assign(options, clockOptions(locale));
    f = new Intl.DateTimeFormat(INTL_LOCALE[locale], options);
    formats.set(cacheKey, f);
  }
  return f;
}

/**
 * Espaces fines insécables (U+202F) que certaines versions d'ICU placent
 * avant « AM/PM » : remplacées par une espace insécable ordinaire (U+00A0)
 * pour un rendu identique quel que soit le serveur, sans retour à la ligne.
 */
function tidy(text: string): string {
  return text.replace(/[\u202f ](AM|PM)$/, "\u00a0$1");
}

function valid(date: Date): boolean {
  return date instanceof Date && !Number.isNaN(date.getTime());
}

/** « 27 nov. 2026, 18:00 » / « Nov 27, 2026, 6:00 PM » (heure de Paris). Date invalide → "". */
export function formatDateTime(locale: Locale, date: Date): string {
  return valid(date) ? tidy(formatter(locale, "dateTime", PARIS_TIME_ZONE).format(date)) : "";
}

/** « 27 nov. 2026 » / « Nov 27, 2026 » (jour de Paris). Date invalide → "". */
export function formatDate(locale: Locale, date: Date): string {
  return valid(date) ? formatter(locale, "date", PARIS_TIME_ZONE).format(date) : "";
}

/** « 18:00 » / « 6:00 PM » (heure de Paris). Date invalide → "". */
export function formatTime(locale: Locale, date: Date): string {
  return valid(date) ? tidy(formatter(locale, "time", PARIS_TIME_ZONE).format(date)) : "";
}

/**
 * Heure « murale » déjà exprimée à Paris (« HH:MM », ex. une heure de
 * fermeture) : « 01:30 » / « 1:30 AM ». Pas de fuseau à appliquer. Texte
 * qui n'est pas une heure valide → rendu tel quel.
 */
export function formatWallTime(locale: Locale, wallTime: string): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(wallTime);
  if (!match) return wallTime;
  const instant = new Date(Date.UTC(2000, 0, 1, Number(match[1]), Number(match[2])));
  return tidy(formatter(locale, "time", "UTC").format(instant));
}

const numbers = new Map<Locale, Intl.NumberFormat>();

/** « 1 234,5 » / « 1,234.5 ». */
export function formatNumber(locale: Locale, value: number): string {
  let f = numbers.get(locale);
  if (!f) {
    f = new Intl.NumberFormat(INTL_LOCALE[locale]);
    numbers.set(locale, f);
  }
  return f.format(value);
}
