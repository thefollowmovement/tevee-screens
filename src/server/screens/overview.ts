// Données de la page « Mes écrans », lues via la garde d'accès : un client ne
// reçoit que ses écrans ; un admin dans l'espace d'un client, que ceux de ce
// client. Aucune lecture de Xibo ici : tout vient de notre base (remplie par
// le worker).
import "server-only";
import { translate, translateRef, type Locale, type MessageKey } from "@/i18n";
import { getDataAccess, type AccessContext, type DataAccess, type Job, type Screen } from "@/server/auth";
import type { Heartbeat } from "@/server/health/rules";
import { restaurantsWithScreens, type RestaurantChoice } from "@/server/restaurants/filter";
import { isScreenshotPath } from "@/server/storage";
import { clientCaptureFailure } from "./capture-errors";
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
  /** Restaurant du client où l'écran est rangé (affiché si le client en a plusieurs). */
  restaurantId: string | null;
  restaurantName: string | null;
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
  /**
   * Identifiant de la demande en échec affichée sur la carte (`capture.kind`
   * « failed »), sinon null : le bouton efface son message « demandée… »
   * quand un nouvel échec s'affiche (T14k).
   */
  captureFailureId: string | null;
}

export interface ScreensOverview {
  screens: ScreenCard[];
  total: number;
  upToDate: number;
  offline: number;
  /** Écrans « Écran introuvable » (introuvables dans Xibo). */
  unavailable: number;
  /** Écrans « État inconnu pour l'instant » (T65) : s'il y en a, les compteurs ci-dessus ne disent pas tout. */
  unknown: number;
  /** Nombre de restaurants du client (au moins 2 : écrans rangés par restaurant). */
  restaurantCount: number;
  /** Restaurants qui ont au moins un écran, triés par nom (sections et filtre, T15b2). */
  restaurants: RestaurantChoice[];
  /**
   * Au moins une capture en cours sur un écran connecté : la page se
   * rafraîchit seule. Pas pour une capture qui attend un écran hors ligne.
   */
  captureInProgress: boolean;
}

/** Clés des libellés vus par le commerçant (pas de jargon Xibo), traduits dans sa langue (T16b1). */
export const CLIENT_STATE_KEYS: Record<ScreenDisplayState, MessageKey> = {
  online: "screenState.online",
  downloading: "screenState.downloading",
  offline: "screenState.offline",
  missing: "screenState.missing",
  unknown: "screenState.unknown",
};

/** Libellé d'un état dans la langue demandée. */
export function clientStateLabel(state: ScreenDisplayState, locale: Locale = "fr"): string {
  return translateRef(locale, { key: CLIENT_STATE_KEYS[state] });
}

/** Libellés en français (historique, tests). */
export const CLIENT_STATE_LABELS: Record<ScreenDisplayState, string> = {
  online: clientStateLabel("online"),
  downloading: clientStateLabel("downloading"),
  offline: clientStateLabel("offline"),
  missing: clientStateLabel("missing"),
  unknown: clientStateLabel("unknown"),
};

export const CAPTURE_NOTE_RUNNING = translate("fr", "capture.noteRunning");
export const CAPTURE_NOTE_WAITING = translate("fr", "capture.noteWaiting");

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

/** Fenêtre de lecture des tâches de capture. */
export const CAPTURE_JOBS_WINDOW_MS = 7 * 24 * 3_600_000;

const ACTIVE = new Set(["pending", "running", "waiting"]);

/**
 * État de la dernière demande de capture d'un écran, d'après ses tâches
 * `screenshot` (triées de la plus récente à la plus ancienne). Seules les
 * tâches du client actuel de l'écran comptent.
 */
export function captureRequestStatus(
  screen: Screen,
  screenJobs: readonly Job[],
  state?: ScreenDisplayState,
  locale: Locale = "fr",
): CaptureRequestStatus {
  const mine = screenJobs.filter((j) => j.payload.screenId === screen.id && j.clientId === screen.clientId);
  const active = mine.find((j) => ACTIVE.has(j.status));
  if (active) {
    // T65 : on ne sait ni si l'écran est connecté, ni quand la demande sera prise.
    if (state === "unknown") return { kind: "waiting", note: translate(locale, "capture.noteUnknown") };
    // Tâche « waiting », ou tâche pas encore prise mais écran hors ligne ou
    // indisponible : la capture attend l'écran.
    const waitsForScreen = active.status === "waiting" || state === "offline" || state === "missing";
    return waitsForScreen
      ? { kind: "waiting", note: translate(locale, "capture.noteWaiting") }
      : { kind: "running", note: translate(locale, "capture.noteRunning") };
  }
  const failed = shownCaptureFailure(screen, mine);
  // Jamais le texte brut de la tâche (jargon Xibo, routes techniques…).
  // T65 : état inconnu, pas de « vérifiez qu'il est allumé » : texte général.
  return failed ? { kind: "failed", note: clientCaptureFailure(state === "unknown" ? null : failed.error, locale) } : null;
}

/**
 * Demande de capture en échec affichée sur la carte : la dernière tâche du
 * client actuel de l'écran, s'il n'y en a pas d'active et si l'échec est plus
 * récent que la dernière capture. Sinon null.
 */
function shownCaptureFailure(screen: Screen, screenJobs: readonly Job[]): Job | null {
  const mine = screenJobs.filter((j) => j.payload.screenId === screen.id && j.clientId === screen.clientId);
  if (mine.some((j) => ACTIVE.has(j.status))) return null;
  const last = mine[0];
  if (last?.status !== "failed") return null;
  const failedAt = (last.finishedAt ?? last.updatedAt ?? last.createdAt).getTime();
  return !screen.lastScreenshotAt || failedAt > screen.lastScreenshotAt.getTime() ? last : null;
}

function toCard(
  screen: Screen,
  itemCount: number,
  screenJobs: readonly Job[],
  now: Date,
  threshold: number,
  restaurantNames: ReadonlyMap<string, string>,
  heartbeat: Heartbeat | null,
  locale: Locale = "fr",
): ScreenCard {
  const state = computeScreenState(screen, now, threshold, heartbeat);
  const hasScreenshot = screen.lastScreenshotAt !== null && isScreenshotPath(screen.lastScreenshotPath);
  return {
    id: screen.id,
    name: screen.name,
    restaurantId: screen.restaurantId,
    restaurantName: screen.restaurantId ? (restaurantNames.get(screen.restaurantId) ?? null) : null,
    state,
    stateLabel: clientStateLabel(state, locale),
    itemCount,
    // T65 : le dernier contact enregistré est dépassé quand l'état est inconnu.
    lastContact: state === "unknown" ? translate(locale, "lastContact.unknown") : formatLastContact(screen.lastSeenAt, now, locale),
    offlineFor: state === "offline" ? offlineDuration(screen.lastSeenAt, now, locale) : null,
    screenshot: hasScreenshot
      ? {
          url: screenshotUrl(screen.id, screen.lastScreenshotAt!),
          takenAt: formatCaptureTime(screen.lastScreenshotAt!, now, locale),
        }
      : null,
    capture: captureRequestStatus(screen, screenJobs, state, locale),
    captureFailureId: shownCaptureFailure(screen, screenJobs)?.id ?? null,
  };
}

/** Noms des restaurants du périmètre (lus via la garde). */
async function loadRestaurantNames(data: DataAccess, context: AccessContext): Promise<Map<string, string>> {
  return new Map((await data.restaurants.list(context)).map((r) => [r.id, r.name]));
}

/** Écrans rangés par restaurant (« Mes écrans », client à plusieurs restaurants). */
export interface ScreenGroup {
  /** Restaurant de la section ; null : écrans sans restaurant connu (« Autres écrans »). */
  restaurant: RestaurantChoice | null;
  screens: ScreenCard[];
}

/**
 * Une section par restaurant qui a des écrans (ordre de `restaurants`, déjà
 * trié par nom), puis les écrans sans restaurant connu. Ordre des cartes
 * conservé dans chaque section.
 */
export function groupScreensByRestaurant(
  screens: readonly ScreenCard[],
  restaurants: readonly RestaurantChoice[],
): ScreenGroup[] {
  const known = new Set(restaurants.map((r) => r.id));
  const groups: ScreenGroup[] = restaurants
    .map((restaurant) => ({ restaurant, screens: screens.filter((s) => s.restaurantId === restaurant.id) }))
    .filter((g) => g.screens.length > 0);
  const others = screens.filter((s) => s.restaurantId === null || !known.has(s.restaurantId));
  if (others.length > 0) groups.push({ restaurant: null, screens: others });
  return groups;
}

async function loadCaptureJobs(data: DataAccess, context: AccessContext, now: Date): Promise<Job[]> {
  const [recent, active] = await Promise.all([
    data.jobs.list(context, { type: "screenshot", createdSince: new Date(now.getTime() - CAPTURE_JOBS_WINDOW_MS) }),
    data.jobs.list(context, { type: "screenshot", activeOnly: true }),
  ]);
  const byId = new Map<string, Job>();
  for (const job of [...recent, ...active]) byId.set(job.id, job);
  // Même milliseconde : ordre de la base gardé (tri stable), elle connaît la microseconde (T84b).
  return [...byId.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

/** Réglages communs des lectures d'état ; `heartbeat` : signe de vie déjà lu par la page (T65), sinon relu ici. */
export interface ScreenStateOptions {
  data?: DataAccess;
  offlineAfterMinutes?: number;
  locale?: Locale;
  heartbeat?: Heartbeat | null;
}

/** Signe de vie du worker fourni par la page, sinon lu en base (une requête). */
export async function resolveHeartbeat(
  data: DataAccess,
  context: AccessContext,
  given: Heartbeat | null | undefined,
): Promise<Heartbeat | null> {
  return given === undefined ? data.serviceHeartbeat.get(context) : given;
}

export async function loadScreensOverview(
  context: AccessContext,
  now: Date,
  options: ScreenStateOptions = {},
): Promise<ScreensOverview> {
  const data = options.data ?? getDataAccess();
  const threshold = options.offlineAfterMinutes ?? offlineThresholdMinutes();
  const heartbeat = await resolveHeartbeat(data, context, options.heartbeat);
  const rows = await data.screens.list(context);
  // Tâches de capture du périmètre (via la garde), les plus récentes d'abord :
  // celles des 7 derniers jours, plus toute tâche encore active quel que soit
  // son âge (T12 : une vieille demande qui bloque l'anti-rebond doit se voir ;
  // le worker l'abandonne après 7 jours et efface les tâches terminées).
  const screenJobs = rows.length > 0 ? await loadCaptureJobs(data, context, now) : [];
  const restaurantNames = await loadRestaurantNames(data, context);
  // T37 : une seule requête pour tous les écrans (aucune s'il n'y en a pas, T38).
  const itemCounts = rows.length > 0 ? await data.screenItems.countByScreen(context) : new Map<string, number>();
  const cards = rows.map((screen) =>
    toCard(screen, itemCounts.get(screen.id) ?? 0, screenJobs, now, threshold, restaurantNames, heartbeat, options.locale),
  );
  return {
    screens: cards,
    total: cards.length,
    upToDate: cards.filter((c) => c.state === "online").length,
    offline: cards.filter((c) => c.state === "offline").length,
    unavailable: cards.filter((c) => c.state === "missing").length,
    unknown: cards.filter((c) => c.state === "unknown").length,
    restaurantCount: restaurantNames.size,
    restaurants: restaurantsWithScreens(
      [...restaurantNames].map(([id, name]) => ({ id, name })),
      rows,
    ),
    captureInProgress: cards.some((c) => c.capture?.kind === "running"),
  };
}

/**
 * Carte d'UN écran (page « Modifier un écran ») : état, dernière capture et
 * demande de capture en cours. Garde : écran hors périmètre → NotFoundError.
 */
export async function loadScreenCard(
  context: AccessContext,
  screenId: string,
  now: Date,
  options: ScreenStateOptions = {},
): Promise<ScreenCard> {
  const data = options.data ?? getDataAccess();
  const threshold = options.offlineAfterMinutes ?? offlineThresholdMinutes();
  const screen = await data.screens.get(context, screenId);
  const [heartbeat, items, screenJobs, restaurantNames] = await Promise.all([
    resolveHeartbeat(data, context, options.heartbeat),
    data.screenItems.list(context, screen.id),
    loadCaptureJobs(data, context, now),
    loadRestaurantNames(data, context),
  ]);
  return toCard(screen, items.length, screenJobs, now, threshold, restaurantNames, heartbeat, options.locale);
}
