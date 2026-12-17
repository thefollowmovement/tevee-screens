// Période d'affichage d'un élément (page « Modifier un écran », T08b) : saisie
// et affichage en heure de Paris (fonctions pures).
//
// Le champ « date et heure » du navigateur envoie une heure murale
// (« 2026-10-25T02:30 ») sans fuseau : on la lit TOUJOURS comme une heure de
// Paris, quel que soit le fuseau du serveur ou du navigateur.
// - Passage à l'heure d'été (dernier dimanche de mars) : de 02:00 à 02:59,
//   l'heure n'existe pas → refus avec un message clair.
// - Retour à l'heure d'hiver (dernier dimanche d'octobre) : de 02:00 à 02:59,
//   l'heure existe deux fois → on retient la première (heure d'été) ; à
//   l'affichage, ces heures-là sont suivies de « (heure d'été) » ou
//   « (heure d'hiver) ».
import { MAX_ITEM_YEAR, MIN_ITEM_YEAR, PERIOD_TOO_LATE } from "@/server/auth/period-limits";
import { translate, type Locale } from "@/i18n";
import { formatDateTime, formatWallTime } from "@/i18n/format";
import { formatParisDateTime } from "@/server/screens/format";

const TIME_ZONE = "Europe/Paris";
// Secondes « :00 » facultatives (certains navigateurs les envoient).
const INPUT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::00)?$/;
/**
 * Années acceptées à la saisie (src/server/auth/period-limits.ts) : avant
 * 2000, faute de frappe (« 0026 », 1970…) ; après 2037, limite des dates de
 * Xibo (32 bits). La garde applique les mêmes bornes.
 */
const MIN_YEAR = MIN_ITEM_YEAR;
const DAY_MS = 86_400_000;

const wallFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Heure murale de Paris d'un instant, au format du champ « date et heure » : « AAAA-MM-JJTHH:MM ». */
export function toParisInputValue(date: Date | null): string {
  if (!date || Number.isNaN(date.getTime())) return "";
  const p = Object.fromEntries(wallFormat.formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** Décalage de Paris par rapport à UTC (ms) à un instant donné. */
function parisOffset(instant: number): number {
  const p = Object.fromEntries(wallFormat.formatToParts(new Date(instant)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
  return asUtc - Math.floor(instant / 60_000) * 60_000;
}

/**
 * Instants qui correspondent à une heure murale de Paris, du plus ancien au
 * plus récent : 0 (heure sautée au passage à l'heure d'été), 1, ou 2 (heure
 * répétée au retour à l'heure d'hiver). `null` si la saisie est mal formée,
 * n'est pas une date du calendrier ou est avant l'an 2000.
 */
export function parisWallCandidates(value: string): Date[] | null {
  const m = INPUT_PATTERN.exec(value);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (y < MIN_YEAR || mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59) return null;
  if (d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const wanted = value.slice(0, 16);
  const offsets = new Set([parisOffset(wall - DAY_MS), parisOffset(wall), parisOffset(wall + DAY_MS)]);
  const found = new Set<number>();
  for (const offset of offsets) {
    const instant = wall - offset;
    if (toParisInputValue(new Date(instant)) === wanted) found.add(instant);
  }
  return [...found].sort((a, b) => a - b).map((t) => new Date(t));
}

export type ParsedPeriodDate = { ok: true; date: Date | null } | { ok: false; message: string };

/**
 * Lit la saisie d'un champ « date et heure » comme une heure de Paris. Vide →
 * pas de limite (`null`). `label` : « début » ou « fin », pour le message.
 */
export function parseParisInput(raw: string, label: "début" | "fin", locale: Locale = "fr"): ParsedPeriodDate {
  const value = raw.trim();
  if (value === "") return { ok: true, date: null };
  // Messages dans la langue de la personne (T16b1) ; « début » / « fin » choisit la phrase.
  const side = label === "début" ? "start" : "end";
  const m = INPUT_PATTERN.exec(value);
  if (!m) return { ok: false, message: translate(locale, side === "start" ? "period.invalid.start" : "period.invalid.end") };
  const [y, mo, d] = [m[1]!, m[2]!, m[3]!];
  // Heure saisie : « 02:30 » en français (inchangé), « 2:30 AM » en anglais.
  const time = locale === "fr" ? `${m[4]}:${m[5]}` : formatWallTime(locale, `${m[4]}:${m[5]}`);
  // Date telle que saisie, écrite à la manière de la langue (jour/mois/année ou mois/jour/année).
  const date = locale === "fr" ? `${d}/${mo}/${y}` : `${mo}/${d}/${y}`;
  // L'an 2000 ou 2037 n'est cité que si c'est la vraie raison du refus.
  if (Number(y) < MIN_YEAR) {
    return {
      ok: false,
      message: translate(locale, side === "start" ? "period.tooEarly.start" : "period.tooEarly.end", { year: String(MIN_YEAR) }),
    };
  }
  if (Number(y) > MAX_ITEM_YEAR) return { ok: false, message: locale === "fr" ? PERIOD_TOO_LATE : translate(locale, "period.tooLate") };
  const candidates = parisWallCandidates(value);
  if (!candidates) {
    return {
      ok: false,
      message: translate(locale, side === "start" ? "period.impossible.start" : "period.impossible.end", { date, time }),
    };
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      message: translate(locale, side === "start" ? "period.skipped.start" : "period.skipped.end", { date, time }),
    };
  }
  // Heure répétée en octobre : la première (heure d'été).
  return { ok: true, date: candidates[0]! };
}

/**
 * Heure d'été ou d'hiver quand l'heure de Paris existe deux fois (fin octobre),
 * sinon `null`. Seul endroit qui arrondit à la minute (T40) : une alerte ou un
 * début de diffusion express a des secondes.
 */
export function repeatedHourSeason(date: Date): "summer" | "winter" | null {
  const candidates = parisWallCandidates(toParisInputValue(date));
  if (!candidates || candidates.length < 2) return null;
  const minute = Math.floor(date.getTime() / 60_000) * 60_000;
  return minute === candidates[0]!.getTime() ? "summer" : "winter";
}

/** Ajoute « (heure d'été) » ou « (heure d'hiver) » à une date déjà écrite, seulement quand l'heure existe deux fois. */
export function withRepeatedHourSeason(text: string, date: Date, locale: Locale): string {
  const season = repeatedHourSeason(date);
  if (!season) return text;
  return translate(locale, season === "summer" ? "period.summerTime" : "period.winterTime", { date: text });
}

/** Date et heure de Paris lisibles, précisant l'heure d'été ou d'hiver quand elle existe deux fois. */
export function formatPeriodDate(date: Date, locale: Locale = "fr"): string {
  return withRepeatedHourSeason(locale === "fr" ? formatParisDateTime(date) : formatDateTime(locale, date), date, locale);
}

/** Période d'affichage en clair : « Tout le temps », « Du … au … », « À partir du … », « Jusqu'au … ». */
export function formatPeriod(fromAt: Date | null, toAt: Date | null, locale: Locale = "fr"): string {
  if (fromAt && toAt) {
    return translate(locale, "period.fromTo", { from: formatPeriodDate(fromAt, locale), to: formatPeriodDate(toAt, locale) });
  }
  if (fromAt) return translate(locale, "period.from", { from: formatPeriodDate(fromAt, locale) });
  if (toAt) return translate(locale, "period.until", { to: formatPeriodDate(toAt, locale) });
  return translate(locale, "period.always");
}
