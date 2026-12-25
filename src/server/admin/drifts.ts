// Page « Écarts avec Xibo » de l'équipe Tevee (T13b) : écarts OUVERTS trouvés
// par la réconciliation (alertes `reconcile_drift`, T13a), regroupés par
// écran, et dernière revérification (tâche `reconcile`) de chaque écran.
// Lu via la garde, réservé à l'admin global (hors de l'espace d'un client).
import "server-only";
import type { Locale } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import { RECONCILE_DRIFT_ALERT, reconcileDriftText, safeId } from "@/server/alerts/types";
import {
  getDataAccess,
  requireGlobalAdmin,
  type AccessContext,
  type Alert,
  type DataAccess,
  type Job,
} from "@/server/auth";
import { formatDuration } from "@/server/screens/format";
import { adminDateTime, adminScreenName } from "./format";
import { reconcileCheckView, type ReconcileCheckView } from "./reconcile-check";

/** Nombre maximal d'écarts lus pour la page (les plus anciens). */
export const DRIFTS_PAGE_LIMIT = 500;

/** Un écran dont la revérification est récente reste affiché ce temps-là, même sans écart ouvert. */
export const RECENT_CHECK_WINDOW_MS = 24 * 3_600_000;

export interface DriftItemView {
  id: string;
  /** Phrase lisible (« Le média « Promo.jpg » publié manque dans la playlist. »). */
  text: string;
  level: Alert["level"];
  /** Niveau en toutes lettres (jamais seulement par la couleur) : « Critique », « Avertissement ». */
  levelLabel: string;
  /** Ouverture en heure de Paris (« 27/11/2026 12:30 ») et instant exact. */
  openedAt: string;
  openedAtIso: string;
  /** Durée depuis l'ouverture (« 2 h »). */
  since: string;
  /** Message technique complet (numéros Xibo, marche à suivre). */
  technical: string;
}

export interface DriftScreenGroup {
  screenId: string;
  screenName: string;
  clientName: string;
  /** Restaurant de l'écran, seulement si son client en a plusieurs. */
  restaurantName: string | null;
  /** Fiche admin de l'écran (null : écran introuvable). */
  href: string | null;
  drifts: DriftItemView[];
  hasCritical: boolean;
  /** Dernière revérification demandée (null : aucune). */
  check: ReconcileCheckView | null;
}

export interface DriftsPage {
  groups: DriftScreenGroup[];
  /** Nombre d'écarts ouverts (toutes les cartes). */
  openCount: number;
  /** Une revérification est à faire ou en cours (la page se rafraîchit seule). */
  checking: boolean;
  /** Plus de DRIFTS_PAGE_LIMIT écarts ouverts : les plus récents ne sont pas affichés. */
  truncated: boolean;
  /**
   * Une carte dit « vérification partielle » ou « vérification impossible » :
   * la page n'annonce alors jamais « Aucun écart : Xibo correspond… » (T14m).
   */
  incomplete: boolean;
}

export interface DriftsInput {
  alerts: Alert[];
  /** `xiboDisplayId` (facultatif) : traduit le nom neutre d'un écran retiré (T16c1). */
  screens: { id: string; name: string; clientId: string | null; restaurantId: string | null; xiboDisplayId?: number }[];
  clients: { id: string; name: string }[];
  restaurants: { id: string; clientId: string; name: string }[];
  /** Dernière tâche `reconcile` de chaque écran concerné. */
  checks: Job[];
}

/**
 * Regroupe les écarts par écran. Ordre : écrans avec un écart critique
 * d'abord, puis l'écart le plus ancien d'abord ; les écrans sans écart ouvert
 * (revérification récente) à la fin. Fonction pure.
 */
export function buildDriftGroups(input: DriftsInput, now: Date, locale: Locale = "fr"): DriftScreenGroup[] {
  const screens = new Map(input.screens.map((s) => [s.id, s]));
  const clientNames = new Map(input.clients.map((c) => [c.id, c.name]));
  const restaurantsByClient = new Map<string, { id: string; name: string }[]>();
  for (const r of input.restaurants) {
    restaurantsByClient.set(r.clientId, [...(restaurantsByClient.get(r.clientId) ?? []), r]);
  }
  const checks = new Map<string, Job>();
  for (const job of input.checks) {
    const screenId = safeId(job.payload.screenId);
    if (screenId && !checks.has(screenId)) checks.set(screenId, job);
  }

  type Acc = { group: DriftScreenGroup; oldest: number };
  const groups = new Map<string, Acc>();
  const groupOf = (screenId: string, alertClientId: string | null): Acc => {
    const existing = groups.get(screenId);
    if (existing) return existing;
    const screen = screens.get(screenId);
    const clientId = alertClientId ?? screen?.clientId ?? null;
    const restaurants = clientId ? (restaurantsByClient.get(clientId) ?? []) : [];
    const restaurant =
      screen && screen.clientId === clientId && restaurants.length > 1
        ? (restaurants.find((r) => r.id === screen.restaurantId)?.name ?? null)
        : null;
    const check = checks.get(screenId);
    const acc: Acc = {
      oldest: Number.POSITIVE_INFINITY,
      group: {
        screenId,
        screenName: screen
          ? screen.xiboDisplayId === undefined
            ? screen.name
            : adminScreenName(locale, { ...screen, xiboDisplayId: screen.xiboDisplayId })
          : translateAdmin(locale, "admin.drifts.screenNotFound"),
        clientName: clientId
          ? (clientNames.get(clientId) ?? translateAdmin(locale, "admin.unknownClient"))
          : translateAdmin(locale, "admin.drifts.noClient"),
        restaurantName: restaurant,
        href: screen ? `/admin/ecrans/${encodeURIComponent(screen.id)}` : null,
        drifts: [],
        hasCritical: false,
        // T103 : noms de campagnes cités seulement si la vérification a été faite
        // pour le client actuel de l'écran (écran libéré ou réattribué : jamais
        // les campagnes de l'ancien client).
        check: check
          ? reconcileCheckView(check, now, locale, {
              showCampaigns: screen !== undefined && screen.clientId !== null && check.clientId === screen.clientId,
            })
          : null,
      },
    };
    groups.set(screenId, acc);
    return acc;
  };

  const sorted = [...input.alerts]
    .filter((a) => a.type === RECONCILE_DRIFT_ALERT && !a.resolved)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  for (const alert of sorted) {
    const screenId = safeId(alert.details.screenId);
    if (!screenId) continue;
    const acc = groupOf(screenId, alert.clientId);
    const critical = alert.level === "critical";
    acc.group.hasCritical ||= critical;
    acc.oldest = Math.min(acc.oldest, alert.createdAt.getTime());
    acc.group.drifts.push({
      id: alert.id,
      text: reconcileDriftText(alert.details, locale),
      level: alert.level,
      levelLabel: translateAdmin(locale, critical ? "admin.drifts.critical" : "admin.drifts.warning"),
      openedAt: adminDateTime(locale, alert.createdAt),
      openedAtIso: alert.createdAt.toISOString(),
      since: formatDuration(now.getTime() - alert.createdAt.getTime(), locale),
      technical: alert.message,
    });
  }
  // Écrans revérifiés récemment sans écart ouvert : le résultat reste visible.
  for (const [screenId, job] of checks) {
    if (groups.has(screenId)) continue;
    const recent = now.getTime() - job.createdAt.getTime() <= RECENT_CHECK_WINDOW_MS;
    const active = job.status === "pending" || job.status === "running" || job.status === "waiting";
    if (recent || active) groupOf(screenId, screens.get(screenId)?.clientId ?? job.clientId);
  }

  // Critiques d'abord (ordre stable sur les autres critères), puis le plus ancien.
  for (const { group } of groups.values()) {
    group.drifts.sort((a, b) => Number(b.level === "critical") - Number(a.level === "critical"));
  }
  return [...groups.values()]
    .sort(
      (a, b) =>
        Number(b.group.hasCritical) - Number(a.group.hasCritical) ||
        a.oldest - b.oldest ||
        a.group.screenName.localeCompare(b.group.screenName, "fr"),
    )
    .map((a) => a.group);
}

/** Données de la page « Écarts avec Xibo » (équipe Tevee hors espace seulement). */
export async function loadDriftsPage(
  ctx: AccessContext,
  now: Date,
  options: { data?: DataAccess; locale?: Locale } = {},
): Promise<DriftsPage> {
  requireGlobalAdmin(ctx);
  const data = options.data ?? getDataAccess();
  // Les plus anciennes d'abord : au-delà de la limite, ce sont les plus récentes qui manquent (signalé sur la page).
  // Une ligne de plus que la limite est lue : elle dit seulement s'il y en a d'autres (500 exactement : pas de mention).
  const read = await data.alerts.listForTeam(ctx, {
    unresolvedOnly: true,
    type: RECONCILE_DRIFT_ALERT,
    limit: DRIFTS_PAGE_LIMIT + 1,
    oldestFirst: true,
  });
  const truncated = read.length > DRIFTS_PAGE_LIMIT;
  const alerts = truncated ? read.slice(0, DRIFTS_PAGE_LIMIT) : read;
  const screens = await data.screens.list(ctx);
  const recentChecks = await data.jobs.list(ctx, {
    type: "reconcile",
    createdSince: new Date(now.getTime() - RECENT_CHECK_WINDOW_MS),
  });
  const active = await data.jobs.list(ctx, { type: "reconcile", activeOnly: true });
  const known = new Set(screens.map((s) => s.id));
  const screenIds = new Set<string>();
  for (const a of alerts) {
    const id = safeId(a.details.screenId);
    if (id && known.has(id)) screenIds.add(id);
  }
  for (const j of [...recentChecks, ...active]) {
    const id = safeId(j.payload.screenId);
    if (id && known.has(id)) screenIds.add(id);
  }
  const checks = await data.jobs.latestPerScreen(ctx, "reconcile", [...screenIds]);
  const groups = buildDriftGroups(
    {
      alerts,
      screens,
      clients: await data.clients.list(ctx),
      restaurants: await data.restaurants.list(ctx),
      checks,
    },
    now,
    options.locale ?? "fr",
  );
  return {
    groups,
    openCount: groups.reduce((n, g) => n + g.drifts.length, 0),
    checking: groups.some((g) => g.check?.active === true),
    truncated,
    incomplete: groups.some((g) => g.check?.state === "partial" || g.check?.state === "failed"),
  };
}
