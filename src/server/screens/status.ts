// État affiché d'un écran (« en ligne · à jour », « téléchargement »,
// « hors ligne », « introuvable dans Xibo »). Fonctions pures, partagées par le
// worker (synchro des états) et la page « Mes écrans » (T05b).
//
// Les durées sont calculées en instants (millisecondes depuis 1970), jamais en
// heure de l'horloge murale : un changement d'heure (fin mars, fin octobre)
// ne fausse donc pas le seuil « hors ligne après 10 minutes ».
//
// T65 : le silence du worker ou de Xibo ne dit rien d'un écran. Avec le signe
// de vie du worker (`Heartbeat`), l'état est jugé à l'instant de la dernière
// synchro réussie ; synchro trop vieille, ou tout juste reprise : « inconnu ».
// T70 : un écran déjà hors ligne avant l'interruption le reste.
import {
  DEFAULT_OFFLINE_AFTER_MINUTES,
  isResuming,
  missedContactWindows,
  screenStatesKnown,
  wasOfflineBeforeInterruption,
  type Heartbeat,
} from "@/server/health/rules";

export { DEFAULT_OFFLINE_AFTER_MINUTES };

export type ScreenMediaStatus = "up_to_date" | "downloading" | "out_of_date";

/** `unknown` : le worker ou Xibo ne répond plus (ou revient à peine), on ne sait pas. */
export type ScreenDisplayState = "online" | "downloading" | "offline" | "missing" | "unknown";

/** Libellés en français affichés à l'utilisateur. */
export const SCREEN_STATE_LABELS: Record<ScreenDisplayState, string> = {
  online: "En ligne · à jour",
  downloading: "Téléchargement",
  offline: "Hors ligne",
  missing: "Introuvable dans Xibo",
  unknown: "État inconnu",
};

/**
 * Décalage d'horloge toléré entre le CMS et nous : un dernier contact plus de
 * 5 minutes dans le futur ne prouve pas que l'écran est présent.
 */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/** Le dernier contact est-il trop loin dans le futur (horloge du CMS déréglée) ? */
export function isLastSeenInFuture(lastSeenAt: Date | null, now: Date): boolean {
  return lastSeenAt !== null && lastSeenAt.getTime() - now.getTime() > MAX_CLOCK_SKEW_MS;
}

/** Lit `SCREEN_OFFLINE_AFTER_MIN` (minutes, entier > 0) ; valeur par défaut si absent. */
export function readOfflineAfterMinutes(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.SCREEN_OFFLINE_AFTER_MIN?.trim();
  if (!raw) return DEFAULT_OFFLINE_AFTER_MINUTES;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(
      `SCREEN_OFFLINE_AFTER_MIN doit être un nombre entier de minutes supérieur à 0 (reçu « ${raw} »).`,
    );
  }
  return value;
}

/** Correspondance de `mediaInventoryStatus` (Xibo) : 1 = à jour, 2 = téléchargement, 3 = pas à jour. */
export function mediaStatusFromXibo(value: unknown): ScreenMediaStatus | null {
  switch (Number(value)) {
    case 1:
      return "up_to_date";
    case 2:
      return "downloading";
    case 3:
      return "out_of_date";
    default:
      return null;
  }
}

/**
 * Un écran est en ligne s'il est connecté (`loggedIn = 1` dans Xibo) ET que
 * son dernier contact date de `offlineAfterMinutes` minutes au plus. Un dernier
 * contact inconnu, invalide ou plus de 5 minutes dans le futur (horloge du CMS
 * déréglée) n'est pas une preuve de présence : hors ligne.
 */
export function isScreenOnline(
  input: { loggedIn: boolean; lastSeenAt: Date | null },
  now: Date,
  offlineAfterMinutes = DEFAULT_OFFLINE_AFTER_MINUTES,
): boolean {
  if (!input.loggedIn || !input.lastSeenAt || Number.isNaN(input.lastSeenAt.getTime())) return false;
  if (isLastSeenInFuture(input.lastSeenAt, now)) return false;
  const elapsedMs = now.getTime() - input.lastSeenAt.getTime();
  return elapsedMs <= offlineAfterMinutes * 60_000;
}

/**
 * Un écran qui ne paraît pas en ligne à `judgedAt` l'est-il peut-être quand
 * même ? Oui pendant une reprise, sauf s'il était déjà hors ligne avant
 * l'interruption (T70) ou s'il n'a pas profité de plusieurs périodes de calme
 * entières entre des coupures rapprochées (T74). Règle partagée avec les alertes du worker
 * (`refreshScreenAlerts`), qui y ajoute sa propre trace du retour de Xibo
 * (`resuming`).
 */
export function isOfflineUncertain(
  heartbeat: Heartbeat,
  lastSeenAt: Date | null,
  judgedAt: Date,
  offlineAfterMinutes: number,
  resuming = isResuming(heartbeat, judgedAt, offlineAfterMinutes),
): boolean {
  return (
    resuming &&
    !wasOfflineBeforeInterruption(heartbeat, lastSeenAt, judgedAt, offlineAfterMinutes) &&
    !missedContactWindows(heartbeat, lastSeenAt, judgedAt)
  );
}

/**
 * État à afficher pour un écran enregistré en base. Le seuil est revérifié à
 * l'affichage, à l'instant de la dernière synchro réussie (`heartbeat`, T65) :
 * le temps passé sans nouvelles du worker ou de Xibo ne compte jamais contre
 * l'écran. Sans signe de vie du tout (`null`) : à l'instant `now`. « Introuvable »
 * ne dépend pas du temps : gardé même quand les autres états sont inconnus.
 */
export function computeScreenState(
  screen: {
    online: boolean;
    mediaStatus: ScreenMediaStatus | null;
    lastSeenAt: Date | null;
    xiboMissingAt?: Date | null;
  },
  now: Date,
  offlineAfterMinutes = DEFAULT_OFFLINE_AFTER_MINUTES,
  heartbeat: Heartbeat | null = null,
): ScreenDisplayState {
  if (screen.xiboMissingAt) return "missing";
  if (!screenStatesKnown(heartbeat, now)) return "unknown";
  const judgedAt = heartbeat?.lastSyncOkAt && heartbeat.lastSyncOkAt < now ? heartbeat.lastSyncOkAt : now;
  if (!isScreenOnline({ loggedIn: screen.online, lastSeenAt: screen.lastSeenAt }, judgedAt, offlineAfterMinutes)) {
    return heartbeat && isOfflineUncertain(heartbeat, screen.lastSeenAt, judgedAt, offlineAfterMinutes) ? "unknown" : "offline";
  }
  // On n'affiche « à jour » que si Xibo l'a confirmé (statut 1).
  return screen.mediaStatus === "up_to_date" ? "online" : "downloading";
}

/**
 * Convertit le `lastAccessed` renvoyé par Xibo en instant. Le swagger le décrit
 * comme un entier (horodatage Unix en secondes) ; on accepte aussi un texte
 * « AAAA-MM-JJ HH:MM:SS » en heure du CMS (à vérifier sur le vrai Xibo).
 * Renvoie null si la valeur est absente, illisible ou hors limites ; ne lève
 * jamais d'erreur.
 */
export function parseXiboLastAccessed(
  value: unknown,
  timeZone = "Europe/Paris",
): Date | null {
  try {
    const date = parseLastAccessed(value, timeZone);
    return date && Number.isFinite(date.getTime()) ? date : null;
  } catch {
    return null;
  }
}

function parseLastAccessed(value: unknown, timeZone: string): Date | null {
  if (value === null || value === undefined || value === "" || value === 0) return null;
  if (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) {
    const seconds = Number(value);
    return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : null;
  }
  if (typeof value === "string") {
    const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
    if (!match) return null;
    const [, y, mo, d, h, mi, s] = match.map(Number) as [number, ...number[]];
    return wallTimeToInstant({ year: y!, month: mo!, day: d!, hour: h!, minute: mi!, second: s! }, timeZone);
  }
  return null;
}

interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Décalage (ms) du fuseau par rapport à UTC à un instant donné. */
function offsetMs(instant: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(instant))
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>;
  const asUtc = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return asUtc - instant;
}

/**
 * Heure murale d'un fuseau → instant. Heure qui existe deux fois (fin
 * octobre) : la première occurrence. Heure qui n'existe pas (fin mars) :
 * l'instant juste après le saut. Date impossible : null.
 */
function wallTimeToInstant(w: WallTime, timeZone: string): Date | null {
  const naive = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  const check = new Date(naive);
  if (
    check.getUTCFullYear() !== w.year ||
    check.getUTCMonth() !== w.month - 1 ||
    check.getUTCDate() !== w.day ||
    check.getUTCHours() !== w.hour
  ) {
    return null;
  }
  const candidates = new Set<number>();
  for (const probe of [naive - 3 * 3_600_000, naive + 3 * 3_600_000]) {
    candidates.add(naive - offsetMs(probe, timeZone));
  }
  const exact = [...candidates]
    .filter((c) => c + offsetMs(c, timeZone) === naive)
    .sort((a, b) => a - b);
  if (exact.length > 0) return new Date(exact[0]!);
  // Heure sautée au printemps : on prend le décalage d'avant le saut.
  return new Date(naive - offsetMs(naive - 3 * 3_600_000, timeZone));
}
