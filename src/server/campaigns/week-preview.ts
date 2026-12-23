// Aperçu de la semaine d'une campagne (T09d), pour le panneau « En clair ».
//
// Fonction pure, sans base ni Xibo : elle tourne aussi dans le navigateur
// (formulaire de campagne). Les créneaux viennent de `occurrences`, donc des
// mêmes règles que ce qui part dans Xibo : aucune règle de récurrence n'est
// recopiée ici. Chaque jour est décrit en texte (« lun. 30 nov. : 18:00 – 20:00 »,
// « toute la journée », « rien ») en heure murale de Paris.
// Textes par langue (T16b2) : le français de T09d inchangé ; l'anglais écrit
// pour un lecteur anglais (« Mon, Nov 30: 6:00 PM – 8:00 PM », « all day »,
// « nothing »), heures de Paris au format anglais (`formatWallTime`).
import { formatWallTime } from "@/i18n/format";
import { DEFAULT_LOCALE, type Locale } from "@/i18n/locales";
import { toParisInputValue } from "@/server/publish/period";
import { addDays, isoWeekday, parisDayOf, parisInstant } from "./calendar";
import { EN_MONTH_NAMES } from "./describe";
import { campaignState, lastOccurrenceEnd, occurrences, type Occurrence } from "./occurrences";
import type { CampaignTiming } from "./rule";

const SHORT_DAYS = ["lun.", "mar.", "mer.", "jeu.", "ven.", "sam.", "dim."] as const;
const SHORT_MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."] as const;
const LONG_MONTHS = [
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
const EN_SHORT_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const EN_SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * Lundis extrêmes affichables : une semaine entière doit tenir dans les
 * années où les heures de Paris se calculent (à partir du 01/01/2000) et où
 * une campagne peut exister (jusqu'au 31/12/2037).
 */
export const FIRST_PREVIEW_MONDAY = "2000-01-03";
export const LAST_PREVIEW_MONDAY = "2037-12-28";

export interface PreviewSegment {
  /** Minutes depuis 00:00 (heure murale de Paris), de 0 à 1440. */
  from: number;
  to: number;
}

export interface PreviewDay {
  /** « AAAA-MM-JJ ». */
  day: string;
  /** « lun. 30 nov. » */
  label: string;
  /** « 18:00 – 20:00 », « toute la journée », « à partir de 22:00 », « jusqu'à 06:00 ». */
  slots: string[];
  /** Ligne complète, lisible seule : « lun. 30 nov. : 18:00 – 20:00 » ou « dim. 6 déc. : rien ». */
  text: string;
  /** Position des créneaux dans la journée (barre décorative). */
  segments: PreviewSegment[];
}

export interface WeekPreview {
  /** Lundi de la semaine affichée. */
  monday: string;
  /** « Semaine du 30 novembre 2026 » */
  title: string;
  /** La semaine affichée contient `now`. */
  current: boolean;
  /** La campagne est terminée à `now` (semaine de départ = sa dernière semaine). */
  ended: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  days: PreviewDay[];
}

function mondayOf(day: string): string {
  return addDays(day, 1 - isoWeekday(day));
}

function dayNumber(day: string): string {
  const d = Number(day.slice(8, 10));
  return d === 1 ? "1er" : String(d);
}

/**
 * « lun. 30 nov. », « mar. 1er déc. » ; anglais « Mon, Nov 30 » (calendrier :
 * ne dépend pas du fuseau de la machine).
 */
export function formatShortDay(day: string, locale: Locale = DEFAULT_LOCALE): string {
  const month = Number(day.slice(5, 7)) - 1;
  if (locale === "en") return `${EN_SHORT_DAYS[isoWeekday(day) - 1]}, ${EN_SHORT_MONTHS[month]} ${Number(day.slice(8, 10))}`;
  return `${SHORT_DAYS[isoWeekday(day) - 1]} ${dayNumber(day)} ${SHORT_MONTHS[month]}`;
}

/** « Semaine du 30 novembre 2026 » ; anglais « Week of November 30, 2026 ». */
export function formatWeekTitle(monday: string, locale: Locale = DEFAULT_LOCALE): string {
  const month = Number(monday.slice(5, 7)) - 1;
  if (locale === "en") return `Week of ${EN_MONTH_NAMES[month]} ${Number(monday.slice(8, 10))}, ${monday.slice(0, 4)}`;
  return `Semaine du ${dayNumber(monday)} ${LONG_MONTHS[month]} ${monday.slice(0, 4)}`;
}

/** Textes d'un créneau dans une journée, par langue (heures : « HH:MM » de Paris). */
interface SlotWords {
  allDay: string;
  until: (time: string) => string;
  from: (time: string) => string;
  range: (from: string, to: string | null) => string;
  nothing: string;
  line: (label: string, slots: string) => string;
}

const SLOT_WORDS: Readonly<Record<Locale, SlotWords>> = {
  fr: {
    allDay: "toute la journée",
    until: (time) => `jusqu'à ${time}`,
    from: (time) => `à partir de ${time}`,
    range: (from, to) => `${from} – ${to ?? "minuit"}`,
    nothing: "rien",
    line: (label, slots) => `${label}\u00a0: ${slots}`,
  },
  en: {
    allDay: "all day",
    until: (time) => `until ${formatWallTime("en", time)}`,
    from: (time) => `from ${formatWallTime("en", time)}`,
    range: (from, to) => `${formatWallTime("en", from)} – ${to === null ? "midnight" : formatWallTime("en", to)}`,
    nothing: "nothing",
    line: (label, slots) => `${label}: ${slots}`,
  },
};

/** « HH:MM » à Paris d'un instant. */
function wallTime(instant: Date): string {
  return toParisInputValue(instant).slice(11, 16);
}

function minutesOf(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

/**
 * Jour où l'aperçu commence (réponse 3 de Mehdi, T09e) : la semaine en cours
 * dès que la campagne y a au moins un créneau, même passé ; sinon la semaine
 * de son prochain créneau ; terminée → dernier jour diffusé (T09d).
 */
function anchorDay(rule: CampaignTiming, now: Date): { day: string; ended: boolean } {
  const state = campaignState(rule, "active", now);
  const today = parisDayOf(now);
  if (state.kind === "live") return { day: today, ended: false };
  if (state.kind === "next") {
    const monday = mondayOf(today);
    const thisWeek = occurrences(rule, parisInstant(monday, "00:00"), parisInstant(addDays(monday, 6), "24:00"));
    return { day: thisWeek.length > 0 ? today : parisDayOf(state.at), ended: false };
  }
  const lastEnd = lastOccurrenceEnd(rule);
  // Dernier instant diffusé (le créneau ne passe plus à sa fin).
  return { day: lastEnd ? parisDayOf(new Date(lastEnd.getTime() - 1)) : rule.startDate, ended: true };
}

function describeDay(day: string, list: readonly Occurrence[], locale: Locale): PreviewDay {
  const words = SLOT_WORDS[locale] ?? SLOT_WORDS.fr;
  const dayStart = parisInstant(day, "00:00");
  const dayEnd = parisInstant(day, "24:00");
  const slots: string[] = [];
  const segments: PreviewSegment[] = [];
  for (const o of list) {
    if (!(o.end > dayStart && o.start < dayEnd)) continue;
    const fromBefore = o.start <= dayStart;
    const untilAfter = o.end >= dayEnd;
    const from = fromBefore ? 0 : minutesOf(wallTime(o.start));
    const to = untilAfter ? 1440 : minutesOf(wallTime(o.end));
    segments.push({ from, to: Math.max(from, to) });
    if (fromBefore && untilAfter) slots.push(words.allDay);
    else if (o.start < dayStart) slots.push(words.until(wallTime(o.end)));
    else if (o.end > dayEnd) slots.push(words.from(wallTime(o.start)));
    else slots.push(words.range(wallTime(o.start), o.end.getTime() === dayEnd.getTime() ? null : wallTime(o.end)));
  }
  const label = formatShortDay(day, locale);
  return { day, label, slots, segments, text: words.line(label, slots.length > 0 ? slots.join(", ") : words.nothing) };
}

/**
 * Aperçu d'une semaine (lundi → dimanche) d'une campagne validée par
 * `validateCampaignRule`. Semaine de départ (`weekOffset` = 0) : celle de
 * maintenant si la campagne y a au moins un créneau (même passé) ou est en
 * cours, sinon celle de son prochain créneau, ou celle de son dernier créneau
 * si elle est terminée.
 * `weekOffset` décale de ± n semaines, borné entre 2000 et 2037.
 * Règle non calculable (non validée : jour ou heure impossible, avant 2000…)
 * ou `now` invalide → null, jamais d'erreur : l'aperçu suit une saisie en cours.
 * `locale` : langue des textes (français par défaut).
 */
export function weekPreview(
  rule: CampaignTiming,
  now: Date,
  weekOffset = 0,
  locale: Locale = DEFAULT_LOCALE,
): WeekPreview | null {
  if (Number.isNaN(now.getTime())) return null;
  try {
    return computeWeek(rule, now, weekOffset, locale);
  } catch {
    // Seules les règles validées se calculent (`parisInstants` lève une erreur sinon).
    return null;
  }
}

function computeWeek(rule: CampaignTiming, now: Date, weekOffset: number, locale: Locale): WeekPreview {
  const anchor = anchorDay(rule, now);
  // 2 100 semaines couvrent déjà 2000 → 2037 : au-delà, inutile (et évite des dates hors calendrier).
  const offset = Number.isFinite(weekOffset) ? Math.max(-2100, Math.min(2100, Math.trunc(weekOffset))) : 0;
  let monday = addDays(mondayOf(anchor.day), 7 * offset);
  if (monday < FIRST_PREVIEW_MONDAY) monday = FIRST_PREVIEW_MONDAY;
  if (monday > LAST_PREVIEW_MONDAY) monday = LAST_PREVIEW_MONDAY;
  const sunday = addDays(monday, 6);
  const list = occurrences(rule, parisInstant(monday, "00:00"), parisInstant(sunday, "24:00"));
  const today = parisDayOf(now);
  return {
    monday,
    title: formatWeekTitle(monday, locale),
    current: today >= monday && today <= sunday,
    ended: anchor.ended,
    canGoBack: monday > FIRST_PREVIEW_MONDAY,
    canGoForward: monday < LAST_PREVIEW_MONDAY,
    days: Array.from({ length: 7 }, (_, i) => describeDay(addDays(monday, i), list, locale)),
  };
}
