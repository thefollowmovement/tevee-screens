// Prochaine fermeture d'un restaurant (T15a1) : règle pure, sans base ni
// horloge cachée (`now` est toujours passé par l'appelant : l'horloge du
// serveur). Servira à la diffusion express « Jusqu'à la fermeture » (T10b2).
//
// Heure de fermeture « HH:MM » en heure de Paris, remplie par le commerçant.
// Journée commerciale : elle bascule à 06:00 (heure murale de Paris, confirmé
// par Mehdi le 2026-11-26). Une fermeture après 06:00 tombe le jour commercial
// même ; une fermeture avant 06:00 (ex. 01:30, restaurant qui ferme après
// minuit) ou pile à 06:00 (le lendemain matin, T15d) tombe le LENDEMAIN
// calendaire de ce jour commercial : 06:00 termine le jour commercial en cours.
//
// Restaurant ouvert 24 h/24 (T15d) : jamais de fermeture, l'heure enregistrée
// est ignorée.
//
// Fermeture à moins de 5 minutes ou déjà passée : « fermé » (même minimum que
// la diffusion express, `validateExpressEnd`).
// Changements d'heure : heure qui n'existe pas (dernier dimanche de mars,
// 02:00–02:59) → 03:00, le premier instant qui existe ; heure répétée (dernier
// dimanche d'octobre) → la première occurrence (`parisInstant`).
import { addDays, isWallTime, parisInstant } from "@/server/campaigns/calendar";
import { EXPRESS_MIN_DURATION_MS } from "@/server/express/rules";
import { toParisInputValue } from "@/server/publish/period";

/** Heure murale de Paris à laquelle la journée commerciale change. */
export const COMMERCIAL_DAY_START = "06:00";

export type NextClosing =
  /** Le restaurant est ouvert et ferme à `endsAt` (au moins 5 min après `now`). */
  | { kind: "open"; endsAt: Date }
  /** Heure de fermeture pas encore remplie (ou illisible). */
  | { kind: "not_set" }
  /** Fermeture déjà passée ou dans moins de 5 minutes. */
  | { kind: "closed" }
  /** Ouvert 24 h/24 : jamais fermé (T15d). */
  | { kind: "open_all_day" };

/** Jour commercial (« AAAA-MM-JJ ») d'un instant : avant 06:00 à Paris, c'est encore la veille. */
export function commercialDayOf(now: Date): string {
  const wall = toParisInputValue(now); // « AAAA-MM-JJTHH:MM », heure de Paris
  const day = wall.slice(0, 10);
  return wall.slice(11, 16) < COMMERCIAL_DAY_START ? addDays(day, -1) : day;
}

/** Prochaine fermeture d'un restaurant, vue à l'instant `now` (`openAllDay` : ouvert 24 h/24). */
export function nextClosing(closingTime: string | null | undefined, now: Date, openAllDay = false): NextClosing {
  if (openAllDay) return { kind: "open_all_day" };
  if (typeof closingTime !== "string" || !isWallTime(closingTime)) return { kind: "not_set" };
  const commercialDay = commercialDayOf(now);
  // 06:00 pile : la fin du jour commercial en cours (le lendemain matin), pas son début.
  const closingDay = closingTime <= COMMERCIAL_DAY_START ? addDays(commercialDay, 1) : commercialDay;
  const endsAt = parisInstant(closingDay, closingTime);
  if (endsAt.getTime() - now.getTime() < EXPRESS_MIN_DURATION_MS) return { kind: "closed" };
  return { kind: "open", endsAt };
}
