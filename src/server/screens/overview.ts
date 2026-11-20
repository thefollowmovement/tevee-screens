// Données de la page « Mes écrans », lues via la garde d'accès : un client ne
// reçoit que ses écrans ; un admin dans l'espace d'un client, que ceux de ce
// client. Aucune lecture de Xibo ici : tout vient de notre base (remplie par
// le worker).
import "server-only";
import { getDataAccess, type AccessContext, type DataAccess, type Screen } from "@/server/auth";
import { isScreenshotPath } from "@/server/storage";
import { formatCaptureTime, formatLastContact, offlineDuration } from "./format";
import {
  computeScreenState,
  DEFAULT_OFFLINE_AFTER_MINUTES,
  readOfflineAfterMinutes,
  type ScreenDisplayState,
} from "./status";

export interface ScreenCard {
  id: string;
  name: string;
  state: ScreenDisplayState;
  /** Texte du voyant (jamais une couleur seule). */
  stateLabel: string;
  /** Nombre d'éléments de la playlist de l'écran. */
  itemCount: number;
  /** « il y a 3 min », « à l'instant », « jamais ». */
  lastContact: string;
  /** Durée hors ligne lisible (« 2 h »), null si inconnue ou si l'écran est en ligne. */
  offlineFor: string | null;
  /** Dernière capture, avec un lien versionné (heure de capture) pour éviter le cache. */
  screenshot: { url: string; takenAt: string } | null;
}

export interface ScreensOverview {
  screens: ScreenCard[];
  total: number;
  upToDate: number;
  offline: number;
}

/** Libellés vus par le commerçant (pas de jargon Xibo). */
export const CLIENT_STATE_LABELS: Record<ScreenDisplayState, string> = {
  online: "En ligne · à jour",
  downloading: "Téléchargement",
  offline: "Hors ligne",
  missing: "Indisponible",
};

/** Lien de l'image de la dernière capture (servie par `/ecrans/[id]/capture`). */
export function screenshotUrl(screenId: string, takenAt: Date): string {
  return `/ecrans/${encodeURIComponent(screenId)}/capture?v=${takenAt.getTime()}`;
}

/** Seuil « hors ligne » réglé (SCREEN_OFFLINE_AFTER_MIN) ; valeur par défaut si invalide. */
export function offlineThresholdMinutes(): number {
  try {
    return readOfflineAfterMinutes();
  } catch {
    return DEFAULT_OFFLINE_AFTER_MINUTES;
  }
}

function toCard(screen: Screen, itemCount: number, now: Date, threshold: number): ScreenCard {
  const state = computeScreenState(screen, now, threshold);
  const hasScreenshot = screen.lastScreenshotAt !== null && isScreenshotPath(screen.lastScreenshotPath);
  return {
    id: screen.id,
    name: screen.name,
    state,
    stateLabel: CLIENT_STATE_LABELS[state],
    itemCount,
    lastContact: formatLastContact(screen.lastSeenAt, now),
    offlineFor: state === "offline" ? offlineDuration(screen.lastSeenAt, now) : null,
    screenshot: hasScreenshot
      ? {
          url: screenshotUrl(screen.id, screen.lastScreenshotAt!),
          takenAt: formatCaptureTime(screen.lastScreenshotAt!, now),
        }
      : null,
  };
}

export async function loadScreensOverview(
  context: AccessContext,
  now: Date,
  options: { data?: DataAccess; offlineAfterMinutes?: number } = {},
): Promise<ScreensOverview> {
  const data = options.data ?? getDataAccess();
  const threshold = options.offlineAfterMinutes ?? offlineThresholdMinutes();
  const rows = await data.screens.list(context);
  const cards = await Promise.all(
    rows.map(async (screen) => toCard(screen, (await data.screenItems.list(context, screen.id)).length, now, threshold)),
  );
  return {
    screens: cards,
    total: cards.length,
    upToDate: cards.filter((c) => c.state === "online").length,
    offline: cards.filter((c) => c.state === "offline").length,
  };
}
