// Textes de dates et de durées de la page « Mes écrans » (fonctions pures).
//
// Les DURÉES (« il y a 3 min », « hors ligne depuis 2 h ») sont calculées en
// instants, jamais en heure murale : la nuit d'un changement d'heure (fin mars,
// fin octobre), une heure réelle reste une heure.
// Les HEURES affichées (« Capture de 17:58 ») sont en heure de Paris.

export const BUSINESS_TIME_ZONE = "Europe/Paris";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Durée lisible : « moins d'une minute », « 3 min », « 2 h », « 1 h 05 », « 1 jour », « 3 jours ». */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < MINUTE) return "moins d'une minute";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min`;
  if (ms < DAY) {
    const hours = Math.floor(ms / HOUR);
    const minutes = Math.floor((ms % HOUR) / MINUTE);
    return minutes === 0 ? `${hours} h` : `${hours} h ${String(minutes).padStart(2, "0")}`;
  }
  const days = Math.floor(ms / DAY);
  return days === 1 ? "1 jour" : `${days} jours`;
}

/** Dernier contact en relatif : « à l'instant », « il y a 3 min », « jamais ». */
export function formatLastContact(lastSeenAt: Date | null, now: Date): string {
  if (!lastSeenAt || Number.isNaN(lastSeenAt.getTime())) return "jamais";
  const elapsed = now.getTime() - lastSeenAt.getTime();
  // Horloge du serveur Xibo en avance de plus de 5 min : on ne sait pas.
  if (elapsed < -5 * MINUTE) return "heure inconnue";
  if (elapsed < MINUTE) return "à l'instant";
  return `il y a ${formatDuration(elapsed)}`;
}

/**
 * Durée depuis le dernier contact pour l'alerte « hors ligne », ou null si
 * elle n'est pas connue (jamais vu, horloge déréglée).
 */
export function offlineDuration(lastSeenAt: Date | null, now: Date): string | null {
  if (!lastSeenAt || Number.isNaN(lastSeenAt.getTime())) return null;
  const elapsed = now.getTime() - lastSeenAt.getTime();
  if (elapsed < 0) return null;
  return formatDuration(elapsed);
}

const dayKeyFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: BUSINESS_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const timeFormat = new Intl.DateTimeFormat("fr-FR", {
  timeZone: BUSINESS_TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const dateFormat = new Intl.DateTimeFormat("fr-FR", {
  timeZone: BUSINESS_TIME_ZONE,
  day: "numeric",
  month: "short",
});

/** Jour calendaire à Paris, « AAAA-MM-JJ ». */
function parisDay(date: Date): string {
  return dayKeyFormat.format(date);
}

/** Jour calendaire de Paris qui précède `day` (« AAAA-MM-JJ »). */
function previousDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/** Heure d'une capture, en heure de Paris : « 17:58 », « hier à 17:58 », « 18 nov. à 17:58 ». */
export function formatCaptureTime(takenAt: Date, now: Date): string {
  const time = timeFormat.format(takenAt);
  const day = parisDay(takenAt);
  const today = parisDay(now);
  if (day === today) return time;
  if (day === previousDay(today)) return `hier à ${time}`;
  return `${dateFormat.format(takenAt)} à ${time}`;
}

const dateTimeFormat = new Intl.DateTimeFormat("fr-FR", {
  timeZone: BUSINESS_TIME_ZONE,
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const dateTimeSecondsFormat = new Intl.DateTimeFormat("fr-FR", {
  timeZone: BUSINESS_TIME_ZONE,
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/**
 * Date et heure de Paris : « 25/10/2026 02:30 » (avec les secondes si
 * demandé). Calculée à partir de l'instant : juste de part et d'autre d'un
 * changement d'heure (l'heure de 02:00 à 03:00 du dernier dimanche d'octobre
 * existe deux fois ; garder l'instant exact dans un attribut `dateTime`).
 */
export function formatParisDateTime(date: Date, options: { seconds?: boolean } = {}): string {
  return (options.seconds ? dateTimeSecondsFormat : dateTimeFormat).format(date).replace(",", "");
}
