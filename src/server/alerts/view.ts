// Alertes vues par les pages (T12), lues via la garde d'accès.
//
// - Commerçant (ou admin « dans l'espace ») : ses alertes, jamais celles d'un
//   autre client ni celles réservées à l'équipe Tevee. Le texte vient de la
//   liste fermée `clientAlertText` (jamais du message technique).
// - Équipe Tevee (hors espace) : toutes les alertes ouvertes avec le détail
//   technique, et le nombre d'alertes ouvertes par client.
import "server-only";
import type { Locale } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import {
  getDataAccess,
  type AccessContext,
  type Alert,
  type ClientAlert,
  type DataAccess,
} from "@/server/auth";
import { adminDateTime, adminScreenName } from "@/server/admin/format";
import { formatPeriodDate } from "@/server/publish/period";
import { offlineDuration } from "@/server/screens/format";
import { offlineThresholdMinutes, resolveHeartbeat, type ScreenStateOptions } from "@/server/screens/overview";
import { computeScreenState } from "@/server/screens/status";
import {
  alertOpenedAtKey,
  alertTypeLabel,
  clientAlertText,
  jobTypeLabel,
  safeId,
  SCREEN_OFFLINE_ALERT,
  teamAlertMessage,
  type AlertOpenedAtKey,
} from "./types";

/** Les alertes résolues restent visibles par le commerçant pendant ce délai (« récentes »). */
export const RECENT_ALERTS_WINDOW_MS = 7 * 24 * 3_600_000;

export interface ClientAlertView {
  id: string;
  type: string;
  level: ClientAlert["level"];
  text: string;
  /** Ouverture, en heure de Paris (« 25/10/2026 02:30 (heure d'été) » : précisé si l'heure existe deux fois), et l'instant exact (ISO). */
  openedAt: string;
  openedAtIso: string;
  resolvedAt: string | null;
  resolvedAtIso: string | null;
  /** Lien utile pour agir (médiathèque, écran), si pertinent. */
  href: string | null;
  /** Écran concerné (alerte « hors ligne »). */
  screenId: string | null;
}

export interface ClientAlerts {
  open: ClientAlertView[];
  recent: ClientAlertView[];
  /**
   * Écrans pour lesquels l'équipe Tevee a VRAIMENT été prévenue par e-mail
   * (alerte « hors ligne » ouverte déjà envoyée, ET e-mails qui partent
   * toujours : ni éteints, ni en échec, T73). Sert à
   * n'afficher « L'équipe Tevee est prévenue. » que si c'est vrai.
   */
  teamNotifiedScreenIds: Set<string>;
}

/** Alertes du commerce du contexte (ouvertes + résolues depuis 7 jours). */
export async function loadClientAlerts(
  ctx: AccessContext,
  now: Date,
  options: ScreenStateOptions & { emailConfigured?: boolean } = {},
): Promise<ClientAlerts> {
  const locale = options.locale ?? "fr";
  const data = options.data ?? getDataAccess();
  const emailConfigured = options.emailConfigured ?? (await data.serviceState.alertEmailsWork(ctx));
  const threshold = options.offlineAfterMinutes ?? offlineThresholdMinutes();
  const heartbeat = await resolveHeartbeat(data, ctx, options.heartbeat);
  const rows = await data.alerts.list(ctx, {
    openOrResolvedSince: new Date(now.getTime() - RECENT_ALERTS_WINDOW_MS),
    limit: 200,
  });
  const screens = new Map((await data.screens.list(ctx)).map((s) => [s.id, s]));
  const needMedia = rows.some((a) => safeId(a.details.mediaId));
  const media = new Map(needMedia ? (await data.media.list(ctx)).map((m) => [m.id, m]) : []);

  const open: ClientAlertView[] = [];
  const recent: ClientAlertView[] = [];
  const teamNotifiedScreenIds = new Set<string>();
  for (const alert of rows) {
    // Ceinture et bretelles : la garde ne renvoie déjà ni les alertes d'un autre client ni les alertes réservées.
    if (alert.adminOnly) continue;
    const screenId = safeId(alert.details.screenId) ?? (alert.targetType === "screen" ? alert.targetId : null);
    const mediaId = safeId(alert.details.mediaId);
    const screen = screenId ? screens.get(screenId) : undefined;
    // Alerte d'un écran qui n'est plus à ce commerce : on ne l'affiche pas.
    if (alert.type === SCREEN_OFFLINE_ALERT && !screen) continue;
    const m = mediaId ? media.get(mediaId) : undefined;
    const state = alert.type === SCREEN_OFFLINE_ALERT && screen ? computeScreenState(screen, now, threshold, heartbeat) : null;
    const offlineFor =
      state === "offline" && screen && !alert.resolved ? offlineDuration(screen.lastSeenAt, now, locale) : null;
    const view: ClientAlertView = {
      id: alert.id,
      type: alert.type,
      level: alert.level,
      text: clientAlertText(
        alert,
        { screenName: screen?.name ?? null, mediaName: m?.name ?? null, offlineFor, stateUnknown: state === "unknown" },
        locale,
      ),
      // Français : format historique « 25/10/2026 02:30 » ; anglais : « Oct 25, 2026, 2:30 AM » (heure de Paris) ;
      // été ou hiver précisé pendant l'heure répétée d'octobre (T44).
      openedAt: formatPeriodDate(alert.createdAt, locale),
      openedAtIso: alert.createdAt.toISOString(),
      resolvedAt: alert.resolvedAt ? formatPeriodDate(alert.resolvedAt, locale) : null,
      resolvedAtIso: alert.resolvedAt ? alert.resolvedAt.toISOString() : null,
      href: mediaId && m ? "/mediatheque" : screen ? `/ecrans/${encodeURIComponent(screen.id)}` : null,
      screenId: screen?.id ?? null,
    };
    if (alert.resolved) {
      recent.push(view);
    } else {
      open.push(view);
      if (emailConfigured && alert.type === SCREEN_OFFLINE_ALERT && alert.notifiedAt && screen) {
        teamNotifiedScreenIds.add(screen.id);
      }
    }
  }
  return { open, recent, teamNotifiedScreenIds };
}

export interface AdminAlertView {
  id: string;
  type: string;
  typeLabel: string;
  level: Alert["level"];
  adminOnly: boolean;
  clientId: string | null;
  clientName: string | null;
  /** Cible lisible : « Écran Terrasse », « Tâche « Publication d'un écran » 1234… », « Média … ». */
  target: string | null;
  /** Détail technique (texte brut : affiché échappé). */
  message: string;
  details: string;
  openedAt: string;
  openedAtIso: string;
  /** Texte autour de `openedAt` : précise l'heure d'été ou d'hiver quand elle existe deux fois (T44). */
  openedAtKey: AlertOpenedAtKey;
  emailed: boolean;
}

/** Types proposés dans le filtre de la page admin. */
export const ADMIN_ALERT_FILTERS = [
  "screen_offline",
  "job_failed",
  "screen_missing",
  "xibo_unreachable",
  "reconcile_drift",
  "screen_write_failed",
  "storage_low",
  "backup_late",
] as const;

/**
 * Équipe Tevee hors espace : alertes ouvertes (filtrables par type) et nombre
 * d'alertes ouvertes par client.
 */
export async function loadAdminAlerts(
  ctx: AccessContext,
  options: { type?: string; data?: DataAccess; locale?: Locale } = {},
): Promise<{
  alerts: AdminAlertView[];
  openByClient: Map<string | null, number>;
  totalOpen: number;
  /** Filtre appliqué (type connu), ou undefined. */
  type: string | undefined;
}> {
  const data = options.data ?? getDataAccess();
  const locale = options.locale ?? "fr";
  const openByClient = await data.alerts.countOpenByClient(ctx);
  const type = options.type && (ADMIN_ALERT_FILTERS as readonly string[]).includes(options.type) ? options.type : undefined;
  const rows = await data.alerts.listForTeam(ctx, { unresolvedOnly: true, type, limit: 300 });
  const clientNames = new Map((await data.clients.list(ctx)).map((c) => [c.id, c.name]));
  const screenNames = new Map((await data.screens.list(ctx)).map((s) => [s.id, adminScreenName(locale, s)]));
  const totalOpen = [...openByClient.values()].reduce((a, b) => a + b, 0);
  return {
    openByClient,
    totalOpen,
    type,
    alerts: rows.map((a) => ({
      id: a.id,
      type: a.type,
      typeLabel: alertTypeLabel(a.type, locale),
      level: a.level,
      adminOnly: a.adminOnly,
      clientId: a.clientId,
      clientName: a.clientId ? (clientNames.get(a.clientId) ?? translateAdmin(locale, "admin.unknownClient")) : null,
      target: targetLabel(a, screenNames, locale),
      message: teamAlertMessage(a.message),
      details: JSON.stringify(a.details),
      openedAt: adminDateTime(locale, a.createdAt),
      openedAtIso: a.createdAt.toISOString(),
      openedAtKey: alertOpenedAtKey(a.createdAt),
      emailed: a.notifiedAt !== null,
    })),
  };
}

function targetLabel(alert: Alert, screenNames: Map<string, string>, locale: Locale): string | null {
  if (!alert.targetType || !alert.targetId) return null;
  if (alert.targetType === "screen") {
    return translateAdmin(locale, "admin.alertTarget.screen", { name: screenNames.get(alert.targetId) ?? alert.targetId });
  }
  if (alert.targetType === "job") {
    const mediaId = safeId(alert.details.mediaId);
    const screenId = safeId(alert.details.screenId);
    const subject = screenId
      ? translateAdmin(locale, "admin.alertTarget.jobScreen", { name: screenNames.get(screenId) ?? screenId })
      : mediaId
        ? translateAdmin(locale, "admin.alertTarget.jobMedia", { id: mediaId })
        : "";
    return translateAdmin(locale, "admin.alertTarget.job", {
      type: jobTypeLabel(alert.details.jobType, locale),
      id: alert.targetId,
      subject,
    });
  }
  if (alert.targetType === "reconcile") {
    // Écart trouvé par la réconciliation (T13a) : cible = « <écran>:<écart> ».
    const screenId = safeId(alert.details.screenId);
    return screenId
      ? translateAdmin(locale, "admin.alertTarget.driftScreen", { name: screenNames.get(screenId) ?? screenId })
      : translateAdmin(locale, "admin.alertTarget.drift");
  }
  if (alert.targetType === "storage") return translateAdmin(locale, "admin.alertTarget.storage");
  if (alert.targetType === "backup") return translateAdmin(locale, "admin.alertTarget.backup");
  return `${alert.targetType} ${alert.targetId}`;
}
