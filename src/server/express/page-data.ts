// Données de la page « Diffusion express » (T10b2a), lues par la garde : un
// client ne reçoit que ses visuels, ses écrans, ses restaurants et ses
// diffusions (admin « dans l'espace » : ceux du client ouvert). Rien n'est
// écrit ici ; aucune lecture du serveur des écrans (tout vient de notre base).
import "server-only";
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { getDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { thumbnailUrl } from "@/server/campaigns/overview";
import { listLibrary } from "@/server/media/library";
import { toParisInputValue } from "@/server/publish/period";
import { offlineThresholdMinutes, resolveHeartbeat, type ScreenStateOptions } from "@/server/screens/overview";
import { computeScreenState, type ScreenDisplayState } from "@/server/screens/status";
import { parseExpressEnd } from "./end-input";
import { expressOverview, expressReplacementPreview, type ExpressOverview, type ExpressReplacementView } from "./overview";
import { EXPRESS_MAX_DURATION_MS } from "./rules";

/** Libellés de l'état d'un écran sur cette page (sans jargon). */
export function expressScreenStateLabel(state: ScreenDisplayState, locale: Locale = DEFAULT_LOCALE): string {
  return translate(locale, `express.screenState.${state}`);
}

/** Libellés français (compatibilité). */
export const EXPRESS_SCREEN_STATE_LABELS: Record<ScreenDisplayState, string> = {
  online: expressScreenStateLabel("online"),
  downloading: expressScreenStateLabel("downloading"),
  offline: expressScreenStateLabel("offline"),
  missing: expressScreenStateLabel("missing"),
  unknown: expressScreenStateLabel("unknown"),
};

/** Raison affichée sous un écran qu'une diffusion n'accepterait pas encore. */
export const EXPRESS_SCREEN_NOT_READY = translate("fr", "express.screenNotReadyNote");

export interface ExpressMediaChoice {
  id: string;
  name: string;
  type: "image" | "video";
  thumbnailUrl: string | null;
}

export interface ExpressScreenChoice {
  id: string;
  name: string;
  restaurantId: string | null;
  state: ScreenDisplayState;
  stateLabel: string;
  /** Accepté par le service (écran préparé) : sinon grisé, avec `notReadyReason`. */
  ready: boolean;
  notReadyReason: string | null;
  /** Coché à l'ouverture : prêt ET en ligne, ou d'état inconnu (T65) ; un écran hors ligne est décoché. */
  checkedByDefault: boolean;
}

export interface ExpressRestaurantChoice {
  id: string;
  name: string;
  /** Heure de fermeture « HH:MM » (Paris), ou `null` si pas remplie (« Jusqu'à la fermeture », T10b2b). */
  closingTime: string | null;
  /** Ouvert 24 h/24 (T15d) : « Jusqu'à la fermeture » pas proposé. */
  openAllDay: boolean;
}

export interface ExpressPageData {
  media: ExpressMediaChoice[];
  screens: ExpressScreenChoice[];
  /** Restaurants qui ont au moins un écran, triés par nom. */
  restaurants: ExpressRestaurantChoice[];
  /** Le client a au moins deux restaurants : niveau « restaurant » affiché. */
  multiRestaurant: boolean;
  /** Diffusions à l'antenne qu'un lancement sur ces écrans remplacerait (filtrées dans le navigateur). */
  replacements: ExpressReplacementView[];
  overview: ExpressOverview;
  /** Valeurs proposées pour « Jusqu'à une heure » et « Dates personnalisées » (heure de Paris). */
  defaults: { heureFin: string; dateFin: string; dateMin: string; dateMax: string };
}

const QUARTER_MS = 15 * 60_000;

const HOUR_MS = 3_600_000;

/**
 * Fin proposée : dans au moins 1 h, arrondie au quart d'heure suivant, et
 * telle que l'heure murale affichée, relue par le serveur (`parseExpressEnd`,
 * « Jusqu'à une heure » comme « Dates personnalisées »), donne encore au moins
 * 1 h. Nuit du retour à l'heure d'hiver : une heure répétée (02:30) serait
 * relue comme sa première occurrence (plus tôt) → on avance d'un quart
 * d'heure jusqu'à une heure qui tient la promesse.
 */
export function suggestedEnd(now: Date): Date {
  let end = new Date(Math.ceil((now.getTime() + HOUR_MS) / QUARTER_MS) * QUARTER_MS);
  for (let i = 0; i < 12; i++) {
    const wall = toParisInputValue(end);
    const byTime = parseExpressEnd({ fin: "heure", heureFin: wall.slice(11, 16), dureeMinutes: "", dateFin: "" }, now);
    const byDate = parseExpressEnd({ fin: "date", heureFin: "", dureeMinutes: "", dateFin: wall }, now);
    const long = (r: typeof byTime) => r.ok && r.endsAt.getTime() - now.getTime() >= HOUR_MS;
    if (long(byTime) && long(byDate)) return end;
    end = new Date(end.getTime() + QUARTER_MS);
  }
  return end;
}

export async function loadExpressPage(
  ctx: AccessContext,
  now: Date,
  options: ScreenStateOptions = {},
): Promise<ExpressPageData> {
  const data = options.data ?? getDataAccess();
  const locale = options.locale ?? DEFAULT_LOCALE;
  const threshold = options.offlineAfterMinutes ?? offlineThresholdMinutes();
  const [heartbeat, library, screenRows, restaurantRows, prepared, overview] = await Promise.all([
    resolveHeartbeat(data, ctx, options.heartbeat),
    listLibrary(ctx),
    data.screens.list(ctx),
    data.restaurants.list(ctx),
    data.expressBroadcasts.preparedScreenIds(ctx),
    expressOverview(ctx, { data, now, locale }),
  ]);
  const screens = screenRows
    .map((s): ExpressScreenChoice => {
      const state = computeScreenState(s, now, threshold, heartbeat);
      const ready = prepared.has(s.id);
      return {
        id: s.id,
        name: s.name,
        restaurantId: s.restaurantId,
        state,
        stateLabel: expressScreenStateLabel(state, locale),
        ready,
        notReadyReason: ready ? null : translate(locale, "express.screenNotReadyNote"),
        checkedByDefault: ready && state !== "offline" && state !== "missing",
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "fr"));
  const withScreens = new Set(screens.map((s) => s.restaurantId));
  const replacements =
    screens.length > 0
      ? await expressReplacementPreview(
          ctx,
          screens.map((s) => s.id),
          { data, now, locale },
        )
      : [];
  const end = suggestedEnd(now);
  return {
    media: library
      .filter((m) => m.state.kind === "ready")
      .map((m) => ({ id: m.id, name: m.name, type: m.type, thumbnailUrl: thumbnailUrl(m) })),
    screens,
    restaurants: restaurantRows
      .filter((r) => withScreens.has(r.id))
      .map((r) => ({ id: r.id, name: r.name, closingTime: r.closingTime, openAllDay: r.openAllDay }))
      .sort((a, b) => a.name.localeCompare(b.name, "fr")),
    multiRestaurant: restaurantRows.length >= 2,
    replacements,
    overview,
    defaults: {
      heureFin: toParisInputValue(end).slice(11, 16),
      dateFin: toParisInputValue(end),
      dateMin: toParisInputValue(now),
      dateMax: toParisInputValue(new Date(now.getTime() + EXPRESS_MAX_DURATION_MS)),
    },
  };
}
