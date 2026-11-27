// Créneaux réels d'une campagne et son état (fonctions pures, T09a).
//
// Les créneaux sont calculés en heure de Paris : « 18:00 » reste 18:00 à Paris
// avant et après un changement d'heure (l'instant UTC change). Une journée
// entière du dernier dimanche de mars dure 23 h, celle d'octobre 25 h.
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { MIN_ITEM_DATE } from "@/server/auth/period-limits";
import { BUSINESS_TIME_ZONE } from "@/server/screens/format";
import { addDays, isoWeekday, parisDayOf, parisInstant } from "./calendar";
import { MAX_OCCURRENCES, type CampaignStatus, type CampaignTiming } from "./rule";

export interface Occurrence {
  start: Date;
  end: Date;
}

const DAY_MS = 86_400_000;
/**
 * Bornes des fenêtres de calcul : les jours se comparent comme des textes
 * « AAAA-MM-JJ », valables seulement pour des années à 4 chiffres. Aucune
 * campagne valide ne commence avant 2000 ; au-delà de 9998, la borne de
 * MAX_OCCURRENCES est atteinte bien avant.
 */
const WINDOW_MIN = MIN_ITEM_DATE.getTime();
const WINDOW_MAX = Date.UTC(9999, 0, 1);

/** Créneau d'une campagne « une seule fois ». */
export function onceInterval(rule: CampaignTiming): Occurrence {
  const endDay = rule.endDate ?? rule.startDate;
  if (rule.allDay) {
    return { start: parisInstant(rule.startDate, "00:00"), end: parisInstant(endDay, "24:00") };
  }
  return { start: parisInstant(rule.startDate, rule.startTime ?? "00:00"), end: parisInstant(endDay, rule.endTime ?? "24:00") };
}

/** Créneau d'une campagne répétée, le jour `day`. */
function occurrenceOn(rule: CampaignTiming, day: string): Occurrence {
  if (rule.allDay) return { start: parisInstant(day, "00:00"), end: parisInstant(day, "24:00") };
  return { start: parisInstant(day, rule.startTime ?? "00:00"), end: parisInstant(day, rule.endTime ?? "24:00") };
}

function passesOn(rule: CampaignTiming, day: string): boolean {
  return rule.frequency !== "weekdays" || rule.weekdays.includes(isoWeekday(day));
}

/** Premier jour où la campagne passe (≥ `startDate`), ou null si aucun jour n'est coché. */
export function firstOccurrenceDay(rule: CampaignTiming): string | null {
  for (let i = 0; i < 7; i++) {
    const day = addDays(rule.startDate, i);
    if (passesOn(rule, day)) return day;
  }
  return null;
}

/**
 * Dernier jour où une campagne répétée passe (≤ `endDate`). null : sans date
 * de fin, ou aucun jour coché entre le début et la fin.
 */
export function lastOccurrenceDay(rule: CampaignTiming): string | null {
  if (rule.endDate === null) return null;
  for (let i = 0; i < 7; i++) {
    const day = addDays(rule.endDate, -i);
    if (day < rule.startDate) return null;
    if (passesOn(rule, day)) return day;
  }
  return null;
}

/**
 * Fin du dernier créneau, ou null si la campagne n'a pas de fin. Une campagne
 * répétée dont aucun jour ne tombe dans sa période (refusée à la saisie) est
 * considérée finie dès son premier jour.
 */
export function lastOccurrenceEnd(rule: CampaignTiming): Date | null {
  if (rule.frequency === "once") return onceInterval(rule).end;
  if (rule.endDate === null) return null;
  const last = lastOccurrenceDay(rule);
  return last === null ? parisInstant(rule.startDate, "00:00") : occurrenceOn(rule, last).end;
}

/**
 * Créneaux (instants réels) qui chevauchent `[from, to)`, triés, au plus
 * MAX_OCCURRENCES. Un créneau est `[start, end)` : il ne passe plus à `end`.
 */
export function occurrences(rule: CampaignTiming, from: Date, to: Date): Occurrence[] {
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) return [];
  const overlaps = (o: Occurrence) => o.end > from && o.start < to;
  if (rule.frequency === "once") {
    const interval = onceInterval(rule);
    return overlaps(interval) ? [interval] : [];
  }
  // Fenêtre ramenée dans des années à 4 chiffres (les créneaux, eux, y sont tous).
  const fromMs = Math.min(Math.max(from.getTime(), WINDOW_MIN), WINDOW_MAX);
  const toMs = Math.min(Math.max(to.getTime(), WINDOW_MIN), WINDOW_MAX);
  if (fromMs >= toMs) return [];
  // Un créneau répété ne déborde jamais sur le lendemain (fin au plus à 24:00) :
  // les jours avant celui de `from` ne peuvent pas chevaucher.
  const fromDay = parisDayOf(new Date(fromMs));
  const toDay = parisDayOf(new Date(toMs));
  let day = fromDay > rule.startDate ? fromDay : rule.startDate;
  const lastDay = rule.endDate !== null && rule.endDate < toDay ? rule.endDate : toDay;
  const result: Occurrence[] = [];
  // Borne aussi le nombre de jours parcourus (un seul jour coché par semaine).
  for (let steps = 0; day <= lastDay && result.length < MAX_OCCURRENCES && steps < MAX_OCCURRENCES * 7; steps++) {
    if (passesOn(rule, day)) {
      const o = occurrenceOn(rule, day);
      if (overlaps(o)) result.push(o);
    }
    day = addDays(day, 1);
  }
  return result;
}

export type CampaignState =
  | { kind: "paused" }
  | { kind: "live"; until: Date }
  | { kind: "next"; at: Date }
  | { kind: "ended" };

/**
 * État d'une campagne à `now`. « live » : un créneau est en cours (`until` =
 * fin de ce créneau) ; « next » : prochain début ; « ended » : dernier créneau
 * fini (jamais pour une campagne sans date de fin).
 */
export function campaignState(rule: CampaignTiming, status: CampaignStatus, now: Date): CampaignState {
  if (status === "paused") return { kind: "paused" };
  const lastEnd = lastOccurrenceEnd(rule);
  if (lastEnd !== null && lastEnd.getTime() <= now.getTime()) return { kind: "ended" };
  // Le prochain créneau commence au plus tard 7 jours après le début de la
  // campagne ou après maintenant (un jour coché revient chaque semaine).
  const begin = Math.max(now.getTime(), parisInstant(rule.startDate, "00:00").getTime());
  const [first] = occurrences(rule, now, new Date(begin + 8 * DAY_MS));
  if (!first) return { kind: "ended" };
  if (first.start.getTime() <= now.getTime()) return { kind: "live", until: first.end };
  return { kind: "next", at: first.start };
}

const nextFormat = new Intl.DateTimeFormat("fr-FR", {
  timeZone: BUSINESS_TIME_ZONE,
  year: "numeric",
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const nextFormatEn = new Intl.DateTimeFormat("en-US", {
  timeZone: BUSINESS_TIME_ZONE,
  year: "numeric",
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
  hourCycle: "h12",
});

/**
 * « En pause », « En diffusion maintenant », « Prochaine : dim. 22 nov. 10:00 »
 * (heure de Paris), « Terminée ». Avec `now` : l'année est ajoutée quand elle
 * n'est pas l'année en cours à Paris (« Prochaine : jeu. 7 janv. 2027 10:00 »).
 * Anglais (T16b2) : « Paused », « Playing now », « Next: Sun, Nov 22, 10:00 AM »
 * (heure de Paris), « Next: Thu, Jan 7, 2027, 10:00 AM », « Finished ».
 */
export function formatCampaignState(state: CampaignState, now?: Date, locale: Locale = DEFAULT_LOCALE): string {
  switch (state.kind) {
    case "paused":
      return translate(locale, "campaignState.paused");
    case "live":
      return translate(locale, "campaignState.live");
    case "ended":
      return translate(locale, "campaignState.ended");
    case "next": {
      const format = locale === "en" ? nextFormatEn : nextFormat;
      const p = Object.fromEntries(format.formatToParts(state.at).map((x) => [x.type, x.value]));
      const showYear = now !== undefined && !Number.isNaN(now.getTime()) && parisDayOf(now).slice(0, 4) !== p.year;
      const when =
        locale === "en"
          ? `${p.weekday}, ${p.month} ${p.day}${showYear ? `, ${p.year}` : ""}, ${p.hour}:${p.minute}\u00a0${p.dayPeriod}`
          : `${p.weekday} ${p.day} ${p.month}${showYear ? ` ${p.year}` : ""} ${p.hour}:${p.minute}`;
      return translate(locale, "campaignState.next", { when });
    }
  }
}
