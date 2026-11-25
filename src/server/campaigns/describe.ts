// Phrase « En clair » d'une campagne (T09a), sans aucun mot technique.
//
// Exemples :
// « Tous les jours de 18:00 à 20:00, du mardi 1er décembre 2026 au jeudi 31 décembre 2026, à la place du contenu habituel. »
// « Le samedi et le dimanche, toute la journée, à partir du samedi 5 décembre 2026, sans date de fin, avec le reste du contenu. »
// « Une seule fois, le vendredi 4 décembre 2026 de 10:00 à 12:00, sur Comptoir, à la place du contenu habituel. »
// Les jours et dates viennent du calendrier (pas d'instant) : le résultat ne
// dépend pas du fuseau de la machine.
import { isoWeekday } from "./calendar";
import type { CampaignTiming } from "./rule";

const DAY_NAMES = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"] as const;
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

/** Écrans cités par leur nom jusqu'à 3, au-delà « sur N écrans ». */
const MAX_NAMED_SCREENS = 3;

/** « vendredi 4 décembre 2026 », « mardi 1er décembre 2026 ». */
export function formatCalendarDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return `${DAY_NAMES[isoWeekday(day) - 1]} ${d === 1 ? "1er" : d} ${MONTH_NAMES[m - 1]} ${y}`;
}

/** « A », « A et B », « A, B et C ». */
function joinFrench(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} et ${parts[parts.length - 1]}`;
}

/** « Tous les jours », « Du lundi au vendredi », « Le samedi et le dimanche », « Le mardi ». */
function describeDays(rule: CampaignTiming): string {
  if (rule.frequency === "daily") return "Tous les jours";
  const days = [...new Set(rule.weekdays)].sort((a, b) => a - b);
  if (days.length === 7) return "Tous les jours";
  if (days.join(",") === "1,2,3,4,5") return "Du lundi au vendredi";
  return capitalize(joinFrench(days.map((d) => `le ${DAY_NAMES[d - 1]}`)));
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Heure de fin dans « de … à … » : « 24:00 » se dit « minuit ». */
function spokenEnd(time: string | null): string {
  return time === "24:00" ? "minuit" : (time ?? "");
}

function describeWhen(rule: CampaignTiming): string {
  const start = formatCalendarDay(rule.startDate);
  if (rule.frequency === "once") {
    const endDate = rule.endDate ?? rule.startDate;
    const end = formatCalendarDay(endDate);
    if (rule.allDay) {
      return endDate === rule.startDate
        ? `Une seule fois, le ${start}, toute la journée`
        : `Une seule fois, en continu du ${start} au ${end} inclus`;
    }
    if (endDate === rule.startDate) return `Une seule fois, le ${start} de ${rule.startTime} à ${spokenEnd(rule.endTime)}`;
    // Fin à 24:00 sur un autre jour : « minuit » seul serait ambigu (début ou fin du jour ?).
    return rule.endTime === "24:00"
      ? `Une seule fois, du ${start} à ${rule.startTime} jusqu'à la fin du ${end}`
      : `Une seule fois, du ${start} à ${rule.startTime} au ${end} à ${rule.endTime}`;
  }
  const hours = rule.allDay ? "toute la journée" : `de ${rule.startTime} à ${spokenEnd(rule.endTime)}`;
  // Un seul jour possible : le dire simplement, sans « tous les jours ».
  if (rule.endDate === rule.startDate) return `Le ${start} seulement, ${hours}`;
  const period =
    rule.endDate === null ? `à partir du ${start}, sans date de fin` : `du ${start} au ${formatCalendarDay(rule.endDate)}`;
  return `${describeDays(rule)}${rule.allDay ? ", " : " "}${hours}, ${period}`;
}

function describeWhat(options: { screenNames?: readonly string[]; mediaCount?: number }): string | null {
  const parts: string[] = [];
  const count = options.mediaCount;
  if (count !== undefined && count > 0) parts.push(count === 1 ? "1 design" : `${count} designs`);
  const screens = options.screenNames ?? [];
  if (screens.length > MAX_NAMED_SCREENS) parts.push(`sur ${screens.length} écrans`);
  else if (screens.length > 0) parts.push(`sur ${joinFrench(screens)}`);
  return parts.length > 0 ? parts.join(" ") : null;
}

/** Phrase de résumé en français courant. */
export function describeCampaign(
  rule: CampaignTiming,
  options: { screenNames?: readonly string[]; mediaCount?: number } = {},
): string {
  const how = rule.mode === "replace" ? "à la place du contenu habituel" : "avec le reste du contenu";
  const what = describeWhat(options);
  return `${[describeWhen(rule), what, how].filter((x) => x !== null).join(", ")}.`;
}
