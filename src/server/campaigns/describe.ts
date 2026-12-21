// Phrase « En clair » d'une campagne (T09a), sans aucun mot technique. Une
// fonction par langue (T16b2) : l'anglais est écrit pour un lecteur anglais,
// pas traduit mot à mot ; le français est celui de T09a, inchangé.
//
// Exemples :
// « Tous les jours de 18:00 à 20:00, du mardi 1er décembre 2026 au jeudi 31 décembre 2026, à la place du contenu habituel. »
// « Le samedi et le dimanche, toute la journée, à partir du samedi 5 décembre 2026, sans date de fin, avec le reste du contenu. »
// « Une seule fois, le vendredi 4 décembre 2026 de 10:00 à 12:00, sur Comptoir, à la place du contenu habituel. »
// “Every day from 6:00 PM to 8:00 PM, Tuesday, December 1, 2026 through Thursday, December 31, 2026, instead of your usual content.”
// Les jours et dates viennent du calendrier (pas d'instant) : le résultat ne
// dépend pas du fuseau de la machine. Les heures sont des heures murales de
// Paris (en anglais : « 6:00 PM », via `formatWallTime`).
import { DEFAULT_LOCALE, type Locale } from "@/i18n/locales";
import { formatWallTime } from "@/i18n/format";
import { isoWeekday } from "./calendar";
import type { CampaignTiming } from "./rule";

export const DAY_NAMES = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"] as const;
const MONTH_NAMES = [
  "janvier",
  "février",
  "mars",
  "avril",
  "mai",
  "juin",
  "juillet",
  "août",
  "septembre",
  "octobre",
  "novembre",
  "décembre",
] as const;
export const EN_DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
export const EN_MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** Écrans cités par leur nom jusqu'à 3, au-delà « sur N écrans ». */
const MAX_NAMED_SCREENS = 3;

export interface DescribeOptions {
  screenNames?: readonly string[];
  mediaCount?: number;
  /** Langue de la phrase ; français par défaut. */
  locale?: Locale;
}

/**
 * Jour du calendrier en toutes lettres, dans une langue : « vendredi 4
 * décembre 2026 », « mardi 1er décembre 2026 » ; anglais « Friday, December 4, 2026 ».
 */
export function formatCalendarDayIn(locale: Locale, day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  if (locale === "en") return `${EN_DAY_NAMES[isoWeekday(day) - 1]}, ${EN_MONTH_NAMES[m - 1]} ${d}, ${y}`;
  return `${DAY_NAMES[isoWeekday(day) - 1]} ${d === 1 ? "1er" : d} ${MONTH_NAMES[m - 1]} ${y}`;
}

/** « vendredi 4 décembre 2026 », « mardi 1er décembre 2026 » (français). */
export function formatCalendarDay(day: string): string {
  return formatCalendarDayIn("fr", day);
}

/** « A », « A et B », « A, B et C ». */
export function joinFrench(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} et ${parts[parts.length - 1]}`;
}

/** “A”, “A and B”, “A, B, and C”. */
export function joinEnglish(parts: readonly string[]): string {
  if (parts.length <= 2) return parts.join(" and ");
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

/** Liste dans la langue demandée. */
export function joinList(parts: readonly string[], locale: Locale = DEFAULT_LOCALE): string {
  return locale === "en" ? joinEnglish(parts) : joinFrench(parts);
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function sortedDays(rule: CampaignTiming): number[] {
  return [...new Set(rule.weekdays)].sort((a, b) => a - b);
}

// --- Français (T09a, inchangé) ---------------------------------------------------

/** « Tous les jours », « Du lundi au vendredi », « Le samedi et le dimanche », « Le mardi ». */
function describeDaysFr(rule: CampaignTiming): string {
  if (rule.frequency === "daily") return "Tous les jours";
  const days = sortedDays(rule);
  if (days.length === 7) return "Tous les jours";
  if (days.join(",") === "1,2,3,4,5") return "Du lundi au vendredi";
  return capitalize(joinFrench(days.map((d) => `le ${DAY_NAMES[d - 1]}`)));
}

/** Heure de fin dans « de … à … » : « 24:00 » se dit « minuit ». */
function spokenEndFr(time: string | null): string {
  return time === "24:00" ? "minuit" : (time ?? "");
}

function describeWhenFr(rule: CampaignTiming): string {
  const start = formatCalendarDay(rule.startDate);
  if (rule.frequency === "once") {
    const endDate = rule.endDate ?? rule.startDate;
    const end = formatCalendarDay(endDate);
    if (rule.allDay) {
      return endDate === rule.startDate
        ? `Une seule fois, le ${start}, toute la journée`
        : `Une seule fois, en continu du ${start} au ${end} inclus`;
    }
    if (endDate === rule.startDate) return `Une seule fois, le ${start} de ${rule.startTime} à ${spokenEndFr(rule.endTime)}`;
    // Fin à 24:00 sur un autre jour : « minuit » seul serait ambigu (début ou fin du jour ?).
    return rule.endTime === "24:00"
      ? `Une seule fois, du ${start} à ${rule.startTime} jusqu'à la fin du ${end}`
      : `Une seule fois, du ${start} à ${rule.startTime} au ${end} à ${rule.endTime}`;
  }
  const hours = rule.allDay ? "toute la journée" : `de ${rule.startTime} à ${spokenEndFr(rule.endTime)}`;
  // Un seul jour possible : le dire simplement, sans « tous les jours ».
  if (rule.endDate === rule.startDate) return `Le ${start} seulement, ${hours}`;
  const period =
    rule.endDate === null ? `à partir du ${start}, sans date de fin` : `du ${start} au ${formatCalendarDay(rule.endDate)}`;
  return `${describeDaysFr(rule)}${rule.allDay ? ", " : " "}${hours}, ${period}`;
}

function describeWhatFr(options: DescribeOptions): string | null {
  const parts: string[] = [];
  const count = options.mediaCount;
  if (count !== undefined && count > 0) parts.push(count === 1 ? "1 design" : `${count} designs`);
  const screens = options.screenNames ?? [];
  if (screens.length > MAX_NAMED_SCREENS) parts.push(`sur ${screens.length} écrans`);
  else if (screens.length > 0) parts.push(`sur ${joinFrench(screens)}`);
  return parts.length > 0 ? parts.join(" ") : null;
}

function describeCampaignFr(rule: CampaignTiming, options: DescribeOptions): string {
  const how = rule.mode === "replace" ? "à la place du contenu habituel" : "avec le reste du contenu";
  const what = describeWhatFr(options);
  return `${[describeWhenFr(rule), what, how].filter((x) => x !== null).join(", ")}.`;
}

// --- Anglais (T16b2) ----------------------------------------------------------------

/** “6:00 PM” (Paris wall time); the end of the day (“24:00”) is “midnight”. */
function clockEn(time: string | null): string {
  if (time === "24:00") return "midnight";
  return time === null ? "" : formatWallTime("en", time);
}

/** “Every day”, “Monday to Friday”, “Every Saturday and Sunday”, “Every Tuesday”. */
function describeDaysEn(rule: CampaignTiming): string {
  if (rule.frequency === "daily") return "Every day";
  const days = sortedDays(rule);
  if (days.length === 7) return "Every day";
  if (days.join(",") === "1,2,3,4,5") return "Monday to Friday";
  return `Every ${joinEnglish(days.map((d) => EN_DAY_NAMES[d - 1]!))}`;
}

function describeWhenEn(rule: CampaignTiming): string {
  const start = formatCalendarDayIn("en", rule.startDate);
  if (rule.frequency === "once") {
    const endDate = rule.endDate ?? rule.startDate;
    const end = formatCalendarDayIn("en", endDate);
    if (rule.allDay) {
      return endDate === rule.startDate ? `Just once, on ${start}, all day` : `Just once, non-stop from ${start} through ${end}`;
    }
    if (endDate === rule.startDate) {
      return `Just once, on ${start} from ${clockEn(rule.startTime)} to ${clockEn(rule.endTime)}`;
    }
    // Ends at 24:00 on a later day: “midnight” alone would be unclear (start or end of that day?).
    return rule.endTime === "24:00"
      ? `Just once, from ${start} at ${clockEn(rule.startTime)} until the end of ${end}`
      : `Just once, from ${start} at ${clockEn(rule.startTime)} to ${end} at ${clockEn(rule.endTime)}`;
  }
  const hours = rule.allDay ? "all day" : `from ${clockEn(rule.startTime)} to ${clockEn(rule.endTime)}`;
  // Only one possible day: say so plainly.
  if (rule.endDate === rule.startDate) return `Only on ${start}, ${hours}`;
  const period =
    rule.endDate === null
      ? `starting ${start}, with no end date`
      : // “from” only once in the sentence (T16c2): the hours already say “from … to …”.
        `${rule.allDay ? "from " : ""}${start} through ${formatCalendarDayIn("en", rule.endDate)}`;
  return `${describeDaysEn(rule)}${rule.allDay ? ", " : " "}${hours}, ${period}`;
}

function describeWhatEn(options: DescribeOptions): string | null {
  const parts: string[] = [];
  const count = options.mediaCount;
  if (count !== undefined && count > 0) parts.push(count === 1 ? "1 design" : `${count} designs`);
  const screens = options.screenNames ?? [];
  if (screens.length > MAX_NAMED_SCREENS) parts.push(`on ${screens.length} screens`);
  else if (screens.length > 0) parts.push(`on ${joinEnglish(screens)}`);
  return parts.length > 0 ? parts.join(" ") : null;
}

function describeCampaignEn(rule: CampaignTiming, options: DescribeOptions): string {
  const how = rule.mode === "replace" ? "instead of your usual content" : "along with the rest of your content";
  const what = describeWhatEn(options);
  return `${[describeWhenEn(rule), what, how].filter((x) => x !== null).join(", ")}.`;
}

/** Phrase de résumé en langage courant, dans la langue demandée (français par défaut). */
export function describeCampaign(rule: CampaignTiming, options: DescribeOptions = {}): string {
  return options.locale === "en" ? describeCampaignEn(rule, options) : describeCampaignFr(rule, options);
}
