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
import { formatParisDateTime } from "@/server/screens/format";

const TIME_ZONE = "Europe/Paris";
const INPUT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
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
 * répétée au retour à l'heure d'hiver). `null` si la saisie est mal formée ou
 * n'est pas une date du calendrier.
 */
export function parisWallCandidates(value: string): Date[] | null {
  const m = INPUT_PATTERN.exec(value);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59) return null;
  if (d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const offsets = new Set([parisOffset(wall - DAY_MS), parisOffset(wall), parisOffset(wall + DAY_MS)]);
  const found = new Set<number>();
  for (const offset of offsets) {
    const instant = wall - offset;
    if (toParisInputValue(new Date(instant)) === value) found.add(instant);
  }
  return [...found].sort((a, b) => a - b).map((t) => new Date(t));
}

export type ParsedPeriodDate = { ok: true; date: Date | null } | { ok: false; message: string };

/**
 * Lit la saisie d'un champ « date et heure » comme une heure de Paris. Vide →
 * pas de limite (`null`). `label` : « début » ou « fin », pour le message.
 */
export function parseParisInput(raw: string, label: "début" | "fin"): ParsedPeriodDate {
  const value = raw.trim();
  if (value === "") return { ok: true, date: null };
  const candidates = parisWallCandidates(value);
  if (!candidates) {
    return { ok: false, message: `La date de ${label} de la période n'est pas valide : choisissez une date et une heure.` };
  }
  if (candidates.length === 0) {
    const [day, time] = value.split("T") as [string, string];
    const [y, mo, d] = day.split("-");
    return {
      ok: false,
      message: `Le ${d}/${mo}/${y} à ${time} n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00) : choisissez 03:00 ou plus tard pour la ${label} de la période.`,
    };
  }
  // Heure répétée en octobre : la première (heure d'été).
  return { ok: true, date: candidates[0]! };
}

/** Date et heure de Paris lisibles, précisant l'heure d'été ou d'hiver quand elle existe deux fois. */
export function formatPeriodDate(date: Date): string {
  const text = formatParisDateTime(date);
  const candidates = parisWallCandidates(toParisInputValue(date));
  if (candidates && candidates.length > 1) {
    return `${text} (${date.getTime() === candidates[0]!.getTime() ? "heure d'été" : "heure d'hiver"})`;
  }
  return text;
}

/** Période d'affichage en clair : « Tout le temps », « Du … au … », « À partir du … », « Jusqu'au … ». */
export function formatPeriod(fromAt: Date | null, toAt: Date | null): string {
  if (fromAt && toAt) return `Du ${formatPeriodDate(fromAt)} au ${formatPeriodDate(toAt)}`;
  if (fromAt) return `À partir du ${formatPeriodDate(fromAt)}`;
  if (toAt) return `Jusqu'au ${formatPeriodDate(toAt)}`;
  return "Tout le temps";
}
