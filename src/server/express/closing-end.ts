// « Jusqu'à la fermeture » (T10b2b) : module pur, utilisé par le service (à
// l'envoi, horloge du serveur) et par le formulaire (récapitulatif, dans le
// navigateur). Chaque écran s'arrête à la prochaine fermeture de SON
// restaurant (`nextClosing` : journée qui bascule à 06:00, moins de 5 min =
// fermé, changements d'heure gérés).
//
// Un restaurant coché sans heure de fermeture, déjà fermé, ou ouvert 24 h/24
// (T15d), bloque tout l'envoi : le message nomme le(s) restaurant(s). Client à un seul
// restaurant : jamais le mot « restaurant » (« votre commerce »).
// T16b3 : langue en option (français par défaut, texte identique).
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { formatWallTime } from "@/i18n/format";
import { joinList } from "@/server/campaigns/describe";
import { toParisInputValue } from "@/server/publish/period";
import { nextClosing } from "@/server/restaurants/closing";
import { formatExpressUntil } from "./display";

/** Valeur du champ `fin` pour « Jusqu'à la fermeture ». */
export const CLOSING_END = "fermeture";

export interface ClosingRestaurant {
  id: string;
  name: string;
  closingTime: string | null;
  /** Ouvert 24 h/24 (T15d) : pas de fermeture. Absent : faux. */
  openAllDay?: boolean;
}

export interface ClosingEnd {
  restaurantId: string;
  name: string;
  endsAt: Date;
}

export interface ClosingPlan {
  /** Restaurants cochés qui ferment plus tard, dans l'ordre reçu. */
  ends: ClosingEnd[];
  /** Noms des restaurants cochés sans heure de fermeture. */
  notSet: string[];
  /** Noms des restaurants cochés déjà fermés (ou dans moins de 5 min). */
  closed: string[];
  /** Noms des restaurants cochés ouverts 24 h/24 (T15d). */
  allDay: string[];
}

/** Textes français (compatibilité : tests). */
export const CLOSING_MESSAGES = {
  singleNotSet: translate("fr", "expressClosing.singleNotSet"),
  singleClosed: translate("fr", "expressClosing.singleClosed"),
  singleAllDay: translate("fr", "expressClosing.singleAllDay"),
} as const;

/** Raison affichée sous l'option quand le commerce est ouvert 24 h/24 (T15d). */
export const OPEN_ALL_DAY_LABEL = translate("fr", "expressClosing.openAllDay");

/** Même raison, dans la langue demandée. */
export function openAllDayLabel(locale: Locale = DEFAULT_LOCALE): string {
  return translate(locale, "expressClosing.openAllDay");
}

/** « Bastille », « Bastille et Montmartre », « Bastille, Montmartre et Nation » ; anglais « A, B, and C ». */
export function joinNames(names: readonly string[], locale: Locale = DEFAULT_LOCALE): string {
  return joinList(names, locale);
}

/** Fin de chaque restaurant coché, vue à l'instant `now` (horloge du serveur à l'envoi). */
export function closingPlan(restaurants: readonly ClosingRestaurant[], now: Date): ClosingPlan {
  const plan: ClosingPlan = { ends: [], notSet: [], closed: [], allDay: [] };
  for (const r of restaurants) {
    const next = nextClosing(r.closingTime, now, r.openAllDay === true);
    if (next.kind === "open") plan.ends.push({ restaurantId: r.id, name: r.name, endsAt: next.endsAt });
    else if (next.kind === "open_all_day") plan.allDay.push(r.name);
    else if (next.kind === "not_set") plan.notSet.push(r.name);
    else plan.closed.push(r.name);
  }
  return plan;
}

/**
 * Message de refus sous le champ de fin, ou `null` si tous les restaurants
 * cochés ferment plus tard. `singleRestaurant` : le client n'a qu'un
 * restaurant (on parle de « votre commerce », jamais de « restaurant »).
 */
export function closingRefusal(
  plan: ClosingPlan,
  singleRestaurant: boolean,
  locale: Locale = DEFAULT_LOCALE,
): string | null {
  if (plan.notSet.length === 0 && plan.closed.length === 0 && plan.allDay.length === 0) return null;
  if (singleRestaurant) {
    if (plan.allDay.length > 0) return translate(locale, "expressClosing.singleAllDay");
    return translate(locale, plan.notSet.length > 0 ? "expressClosing.singleNotSet" : "expressClosing.singleClosed");
  }
  const parts: string[] = [];
  const add = (names: readonly string[], kind: "notSet" | "closed" | "allDay") => {
    if (names.length === 0) return;
    const key = names.length === 1 ? (`expressClosing.${kind}.single` as const) : (`expressClosing.${kind}.several` as const);
    parts.push(translate(locale, key, { names: joinNames(names, locale) }));
  };
  add(plan.notSet, "notSet");
  add(plan.closed, "closed");
  add(plan.allDay, "allDay");
  return parts.join(" ");
}

/**
 * Récapitulatif : « Bastille : jusqu'à 23:30 · Montmartre : jusqu'à demain 01:30 »
 * (un seul restaurant : « jusqu'à 23:30 ») ; anglais « Bastille: until 11:30 PM · … ».
 */
export function closingRecap(
  plan: ClosingPlan,
  now: Date,
  singleRestaurant: boolean,
  locale: Locale = DEFAULT_LOCALE,
): string | null {
  if (plan.ends.length === 0) return null;
  if (singleRestaurant) return formatExpressUntil(plan.ends[0]!.endsAt, now, locale);
  const separator = locale === "en" ? ": " : "\u00a0: ";
  return plan.ends.map((e) => `${e.name}${separator}${formatExpressUntil(e.endsAt, now, locale)}`).join(" · ");
}

/** Heure de fermeture affichée dans l'option (« 23:30 » / « 11:30 PM »), heure de Paris. */
export function closingTimeLabel(endsAt: Date, locale: Locale = DEFAULT_LOCALE): string {
  const time = toParisInputValue(endsAt).slice(11, 16);
  return locale === "fr" ? time : formatWallTime(locale, time);
}
