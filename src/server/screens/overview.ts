// Données de la page « Mes écrans », lues via la garde d'accès : un client ne
// reçoit que ses écrans ; un admin dans l'espace d'un client, que ceux de ce
// client. Aucune lecture de Xibo ici : tout vient de notre base (remplie par
// le worker).
import "server-only";
import { getDataAccess, type AccessContext, type DataAccess, type Job, type Screen } from "@/server/auth";
import { isScreenshotPath } from "@/server/storage";
import { formatCaptureTime, formatLastContact, offlineDuration } from "./format";
import {
  computeScreenState,
  DEFAULT_OFFLINE_AFTER_MINUTES,
  readOfflineAfterMinutes,
  type ScreenDisplayState,
} from "./status";

/** Où en est la dernière demande de capture d'un écran. */
export type CaptureRequestStatus =
  /** Tâche en attente ou en cours d'exécution. */
  | { kind: "running"; note: string }
  /** Tâche en attente : l'écran est hors ligne. */
  | { kind: "waiting"; note: string }
  /** Dernière tâche en échec, plus récente que la dernière capture. */
  | { kind: "failed"; note: string }
  | null;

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
  /** État de la dernière demande de capture (visible sur la carte : jamais de faux succès). */
  capture: CaptureRequestStatus;
}

export interface ScreensOverview {
  screens: ScreenCard[];
  total: number;
  upToDate: number;
  offline: number;
  /** Écrans « Indisponible » (introuvables dans Xibo). */
  unavailable: number;
  /** Au moins une capture en attente ou en cours (la page se rafraîchit seule). */
  captureInProgress: boolean;
}

/** Libellés vus par le commerçant (pas de jargon Xibo). */
export const CLIENT_STATE_LABELS: Record<ScreenDisplayState, string> = {
  online: "En ligne · à jour",
  downloading: "Téléchargement",
  offline: "Hors ligne",
  missing: "Indisponible",
};

export const CAPTURE_NOTE_RUNNING = "mise à jour en cours";
export const CAPTURE_NOTE_WAITING = "en attente de connexion de l'écran";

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

const ACTIVE = new Set(["pending", "running", "waiting"]);

/**
 * État de la dernière demande de capture d'un écran, d'après ses tâches
 * `screenshot` (triées de la plus récente à la plus ancienne). Seules les
 * tâches du client actuel de l'écran comptent.
 */
export function captureRequestStatus(screen: Screen, screenJobs: readonly Job[]): CaptureRequestStatus {
  const mine = screenJobs.filter((j) => j.payload.screenId === screen.id && j.clientId === screen.clientId);
  const active = mine.find((j) => ACTIVE.has(j.status));
  if (active) {
    return active.status === "waiting"
      ? { kind: "waiting", note: CAPTURE_NOTE_WAITING }
      : { kind: "running", note: CAPTURE_NOTE_RUNNING };
  }
  const last = mine[0];
  if (last?.status === "failed") {
    const failedAt = (last.finishedAt ?? last.updatedAt ?? last.createdAt).getTime();
    if (!screen.lastScreenshotAt || failedAt > screen.lastScreenshotAt.getTime()) {
      const reason = last.error?.trim() || "raison inconnue.";
      return { kind: "failed", note: `La dernière capture n'a pas pu être prise : ${reason}` };
    }
  }
  return null;
}

function toCard(screen: Screen, itemCount: number, screenJobs: readonly Job[], now: Date, threshold: number): ScreenCard {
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
    capture: captureRequestStatus(screen, screenJobs),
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
  // Tâches de capture du périmètre (via la garde), les plus récentes d'abord.
  const screenJobs = rows.length > 0 ? await data.jobs.list(context, { type: "screenshot" }) : [];
  const cards = await Promise.all(
    rows.map(async (screen) =>
      toCard(screen, (await data.screenItems.list(context, screen.id)).length, screenJobs, now, threshold),
    ),
  );
  return {
    screens: cards,
    total: cards.length,
    upToDate: cards.filter((c) => c.state === "online").length,
    offline: cards.filter((c) => c.state === "offline").length,
    unavailable: cards.filter((c) => c.state === "missing").length,
    captureInProgress: cards.some((c) => c.capture?.kind === "running" || c.capture?.kind === "waiting"),
  };
}
