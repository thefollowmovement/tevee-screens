// « Jusqu'à la fermeture » (T10b2b) : module pur, utilisé par le service (à
// l'envoi, horloge du serveur) et par le formulaire (récapitulatif, dans le
// navigateur). Chaque écran s'arrête à la prochaine fermeture de SON
// restaurant (`nextClosing` : journée qui bascule à 06:00, moins de 5 min =
// fermé, changements d'heure gérés).
//
// Un restaurant coché sans heure de fermeture, déjà fermé, ou ouvert 24 h/24
// (T15d), bloque tout l'envoi : le message nomme le(s) restaurant(s). Client à un seul
// restaurant : jamais le mot « restaurant » (« votre commerce »).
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

export const CLOSING_MESSAGES = {
  singleNotSet: "Indiquez d'abord l'heure de fermeture de votre commerce.",
  singleClosed: "Le commerce est déjà fermé.",
  singleAllDay: "Ouvert 24 h/24 : choisissez une autre fin.",
} as const;

/** Raison affichée sous l'option quand le commerce est ouvert 24 h/24 (T15d). */
export const OPEN_ALL_DAY_LABEL = "Ouvert 24 h/24";

/** « Bastille », « Bastille et Montmartre », « Bastille, Montmartre et Nation ». */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} et ${names[names.length - 1]}`;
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
export function closingRefusal(plan: ClosingPlan, singleRestaurant: boolean): string | null {
  if (plan.notSet.length === 0 && plan.closed.length === 0 && plan.allDay.length === 0) return null;
  if (singleRestaurant) {
    if (plan.allDay.length > 0) return CLOSING_MESSAGES.singleAllDay;
    return plan.notSet.length > 0 ? CLOSING_MESSAGES.singleNotSet : CLOSING_MESSAGES.singleClosed;
  }
  const parts: string[] = [];
  if (plan.notSet.length === 1) parts.push(`${plan.notSet[0]} n'a pas d'heure de fermeture.`);
  if (plan.notSet.length > 1) parts.push(`${joinNames(plan.notSet)} n'ont pas d'heure de fermeture.`);
  if (plan.closed.length === 1) parts.push(`${plan.closed[0]} est déjà fermé.`);
  if (plan.closed.length > 1) parts.push(`${joinNames(plan.closed)} sont déjà fermés.`);
  if (plan.allDay.length === 1) parts.push(`${plan.allDay[0]} est ouvert 24 h/24.`);
  if (plan.allDay.length > 1) parts.push(`${joinNames(plan.allDay)} sont ouverts 24 h/24.`);
  return parts.join(" ");
}

/** Récapitulatif : « Bastille : jusqu'à 23:30 · Montmartre : jusqu'à demain 01:30 » (un seul restaurant : « jusqu'à 23:30 »). */
export function closingRecap(plan: ClosingPlan, now: Date, singleRestaurant: boolean): string | null {
  if (plan.ends.length === 0) return null;
  if (singleRestaurant) return formatExpressUntil(plan.ends[0]!.endsAt, now);
  return plan.ends.map((e) => `${e.name} : ${formatExpressUntil(e.endsAt, now)}`).join(" · ");
}

/** Heure de fermeture affichée dans l'option (« 23:30 »), heure de Paris. */
export function closingTimeLabel(endsAt: Date): string {
  return toParisInputValue(endsAt).slice(11, 16);
}
