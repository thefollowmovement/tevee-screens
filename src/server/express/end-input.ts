// Fin d'une diffusion express saisie dans le formulaire (T10b1) : module pur.
//
// « Maintenant » est TOUJOURS l'horloge du serveur, passée par l'appelant
// (jamais une heure envoyée par le navigateur). Trois façons de dire la fin :
// - `duree` : `dureeMinutes` (entier) à partir de maintenant ;
// - `heure` : `heureFin` « HH:MM » en heure de Paris, aujourd'hui si elle est
//   encore à venir, sinon demain ;
// - `date` : `dateFin` « AAAA-MM-JJTHH:MM » en heure de Paris.
// Heure qui n'existe pas (passage à l'heure d'été, dernier dimanche de mars,
// 02:00–02:59) : refusée avec un message sous le champ. Heure qui existe deux
// fois (dernier dimanche d'octobre, 02:00–02:59) : la première encore à venir
// (la diffusion la plus courte). Les bornes (5 min, 7 jours) sont contrôlées
// par le service (`validateExpressEnd`).
// T16b3 : messages dans la langue demandée (français par défaut, identique).
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { formatWallTime } from "@/i18n/format";
import { addDays, isWallTime, parisDayOf } from "@/server/campaigns/calendar";
import { formatCalendarDayIn } from "@/server/campaigns/describe";
import { parisWallCandidates } from "@/server/publish/period";

export type ExpressEndMode = "duree" | "heure" | "date";
export type ExpressEndField = "fin" | "dureeMinutes" | "heureFin" | "dateFin";

export interface ExpressEndInput {
  fin: string;
  dureeMinutes: string;
  heureFin: string;
  dateFin: string;
}

export type ExpressEndResult =
  | { ok: true; endsAt: Date; field: ExpressEndField }
  | { ok: false; field: ExpressEndField; message: string };

type EndProblem = "finMissing" | "durationInvalid" | "timeInvalid" | "dateInvalid";

/** Textes français (compatibilité : tests, journaux). */
export const EXPRESS_END_MESSAGES = {
  finMissing: translate("fr", "expressEnd.finMissing"),
  durationInvalid: translate("fr", "expressEnd.durationInvalid"),
  timeInvalid: translate("fr", "expressEnd.timeInvalid"),
  dateInvalid: translate("fr", "expressEnd.dateInvalid"),
} as const satisfies Record<EndProblem, string>;

const endMessage = (problem: EndProblem, locale: Locale) => translate(locale, `expressEnd.${problem}`);

/** Champ du formulaire qui porte la fin, selon le choix. */
export const END_FIELD: Record<ExpressEndMode, ExpressEndField> = {
  duree: "dureeMinutes",
  heure: "heureFin",
  date: "dateFin",
};

const DATE_INPUT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
/** Au-delà, la durée est absurde (7 jours = 10 080 min) : refusée sans calcul. */
const MAX_DURATION_DIGITS = 6;

export function isExpressEndMode(value: string): value is ExpressEndMode {
  return value === "duree" || value === "heure" || value === "date";
}

/** « Le 29/03/2026 à 02:30 n'existe pas à Paris (…) » ; « Sunday, March 29, 2026 at 2:30 AM doesn't exist in Paris (…) ». */
function skippedMessage(day: string, time: string, locale: Locale): string {
  const [y, m, d] = day.split("-");
  return locale === "fr"
    ? translate("fr", "expressEnd.skipped", { date: `${d}/${m}/${y}`, time })
    : translate(locale, "expressEnd.skipped", { date: formatCalendarDayIn(locale, day), time: formatWallTime(locale, time) });
}

/** Première heure réelle encore à venir parmi les candidates (heure répétée : la plus courte). */
function firstFuture(candidates: readonly Date[], now: Date): Date | undefined {
  return candidates.find((c) => c.getTime() > now.getTime());
}

/** Fin « à HH:MM » : aujourd'hui si elle est encore à venir, sinon demain (heure de Paris). */
function endAtWallTime(time: string, now: Date, locale: Locale): ExpressEndResult {
  const field = "heureFin";
  const today = parisDayOf(now);
  const todayCandidates = parisWallCandidates(`${today}T${time}`) ?? [];
  const todayEnd = firstFuture(todayCandidates, now);
  if (todayEnd) return { ok: true, endsAt: todayEnd, field };
  if (todayCandidates.length === 0) {
    // Heure sautée aujourd'hui : si le saut n'est pas encore passé, l'heure demandée
    // était « à venir » aujourd'hui et n'existe pas.
    const afterJump = parisWallCandidates(`${today}T03:00`)?.[0];
    if (afterJump && now.getTime() < afterJump.getTime()) {
      return { ok: false, field, message: skippedMessage(today, time, locale) };
    }
  }
  const tomorrow = addDays(today, 1);
  const tomorrowCandidates = parisWallCandidates(`${tomorrow}T${time}`) ?? [];
  if (tomorrowCandidates.length === 0) return { ok: false, field, message: skippedMessage(tomorrow, time, locale) };
  return { ok: true, endsAt: tomorrowCandidates[0]!, field };
}

function endAtDate(value: string, now: Date, locale: Locale): ExpressEndResult {
  const field = "dateFin";
  const m = DATE_INPUT.exec(value);
  const candidates = m ? parisWallCandidates(value) : null;
  if (!m || candidates === null) return { ok: false, field, message: endMessage("dateInvalid", locale) };
  if (candidates.length === 0) {
    return { ok: false, field, message: skippedMessage(value.slice(0, 10), value.slice(11, 16), locale) };
  }
  // Heure répétée : la première encore à venir ; sinon la première (le service dira « trop tôt »).
  return { ok: true, endsAt: firstFuture(candidates, now) ?? candidates[0]!, field };
}

/** Lit la fin choisie dans le formulaire. `now` = horloge du serveur ; messages dans `locale`. */
export function parseExpressEnd(input: ExpressEndInput, now: Date, locale: Locale = DEFAULT_LOCALE): ExpressEndResult {
  const mode = input.fin.trim();
  if (!isExpressEndMode(mode)) return { ok: false, field: "fin", message: endMessage("finMissing", locale) };
  if (mode === "duree") {
    const raw = input.dureeMinutes.trim();
    if (!/^\d+$/.test(raw) || raw.length > MAX_DURATION_DIGITS) {
      return { ok: false, field: "dureeMinutes", message: endMessage("durationInvalid", locale) };
    }
    return { ok: true, endsAt: new Date(now.getTime() + Number(raw) * 60_000), field: "dureeMinutes" };
  }
  if (mode === "heure") {
    const time = input.heureFin.trim();
    if (!isWallTime(time)) return { ok: false, field: "heureFin", message: endMessage("timeInvalid", locale) };
    return endAtWallTime(time, now, locale);
  }
  return endAtDate(input.dateFin.trim(), now, locale);
}
