// Jours du calendrier et heures murales de Paris (fonctions pures, T09a).
//
// Un jour s'écrit « AAAA-MM-JJ » et une heure « HH:MM » (« 24:00 » accepté en
// fin = minuit à la fin du jour). Les calculs de jours se font sur le
// calendrier (UTC « fictif »), jamais avec le fuseau de la machine. Le passage
// en instant réel se fait en heure de Paris avec `parisWallCandidates`
// (src/server/publish/period.ts), qui connaît les heures sautées et répétées.
import { parisWallCandidates, toParisInputValue } from "@/server/publish/period";

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** « AAAA-MM-JJ » désigne un jour qui existe (pas de 30/02). */
export function isCalendarDay(value: string): boolean {
  const m = DAY_PATTERN.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/** « HH:MM » de 00:00 à 23:59 ; « 24:00 » en plus si `allowMidnightEnd`. */
export function isWallTime(value: string, allowMidnightEnd = false): boolean {
  return TIME_PATTERN.test(value) || (allowMidnightEnd && value === "24:00");
}

function dayToUtc(day: string): number {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d);
}

/** Jour décalé de `n` jours (calendrier). */
export function addDays(day: string, n: number): string {
  return new Date(dayToUtc(day) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Jour de la semaine : 1 = lundi … 7 = dimanche. */
export function isoWeekday(day: string): number {
  const d = new Date(dayToUtc(day)).getUTCDay();
  return d === 0 ? 7 : d;
}

/** Nombre de jours de `a` à `b` (positif si `b` est après `a`). */
export function daysBetween(a: string, b: string): number {
  return Math.round((dayToUtc(b) - dayToUtc(a)) / 86_400_000);
}

/** Jour de Paris d'un instant, « AAAA-MM-JJ ». */
export function parisDayOf(instant: Date): string {
  return toParisInputValue(instant).slice(0, 10);
}

/**
 * Instants réels d'une heure murale de Paris : 0 (heure sautée de mars), 1 ou
 * 2 (heure répétée d'octobre, la plus ancienne d'abord). « 24:00 » = 00:00 du
 * lendemain (jamais ambiguë : les changements d'heure ont lieu à 02:00/03:00).
 * Lève une erreur si le jour ou l'heure est mal formé, n'existe pas au
 * calendrier ou est avant l'an 2000 : seules les règles validées par
 * `validateCampaignRule` peuvent être calculées.
 */
export function parisInstants(day: string, time: string): Date[] {
  if (time === "24:00" && isCalendarDay(day)) return parisInstants(addDays(day, 1), "00:00");
  const found = parisWallCandidates(`${day}T${time}`);
  if (found === null) {
    throw new Error(
      `Règle de campagne invalide : « ${day} ${time} » n'est pas un jour (AAAA-MM-JJ, à partir de l'an 2000) et une heure (HH:MM) acceptés. Validez la règle avec validateCampaignRule avant de la calculer.`,
    );
  }
  return found;
}

/**
 * Instant d'une heure murale de Paris : heure répétée → la première (heure
 * d'été) ; heure sautée (refusée à la saisie, mais une donnée ancienne
 * pourrait en contenir) → 03:00, le premier instant qui existe ce jour-là.
 * Saisie invalide → erreur (voir `parisInstants`).
 */
export function parisInstant(day: string, time: string): Date {
  const found = parisInstants(day, time);
  if (found.length > 0) return found[0]!;
  // Paris saute toujours de 02:00 à 03:00 : 03:00 existe forcément.
  return parisInstants(day, "03:00")[0]!;
}

/** Heure murale au format Xibo « AAAA-MM-JJ HH:MM:SS » ; « 24:00 » s'écrit « lendemain 00:00:00 ». */
export function xiboWallDate(day: string, time: string): string {
  if (time === "24:00") return `${addDays(day, 1)} 00:00:00`;
  return `${day} ${time}:00`;
}
