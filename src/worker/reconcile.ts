// Réconciliation base ↔ Xibo (T13a) : vérification périodique, LECTURE SEULE
// côté Xibo, qui signale chaque écart à l'équipe Tevee par une alerte.
//
// Pour chaque écran attribué ET préparé (dernière tâche `prepare_screen`
// réussie pour son client actuel, aucune en cours) :
//   1. lecture de ce que notre base attend (`readExpected`) ;
//   2. lecture de Xibo, uniquement des GET (`readObserved`, client enveloppé
//      par `readOnlyXibo` : toute écriture est refusée avant d'être envoyée) ;
//   3. relecture de la base : si l'attendu a changé pendant la lecture de
//      Xibo (tâche finie entre-temps, publication…), l'écran est sauté cette
//      fois-ci (sinon : faux écart) ;
//   4. comparaison pure (`compareScreen`, reconcile-compare.ts) ;
//   5. alertes : une par écart (type `reconcile_drift`, réservée à l'équipe
//      Tevee), dédoublonnée par l'index unique `alerts_target_open_idx`
//      (cible `reconcile` / `<écran>:<clé de l'écart>`) ; une alerte dont
//      l'écart a disparu est fermée automatiquement, sauf si sa portée n'a pas
//      été vérifiée cette fois (tâche en cours).
//
// AUCUNE correction dans Xibo. Une erreur sur un écran (Xibo lent, 500,
// réponse illisible) est journalisée : l'écran est sauté (ni ouverture ni
// fermeture d'alerte) et la vérification continue avec les suivants.
import { and, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { translate } from "@/i18n";
import { spaceSpellings } from "@/i18n/spaces";
import { RECONCILE_DRIFT_ALERT } from "@/server/alerts/types";
import { campaignState } from "@/server/campaigns";
import {
  alerts,
  campaignScreens,
  campaignXiboEvents,
  campaigns,
  clients,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  media,
  screens,
} from "@/server/db/schema";
import type { XiboClient, XiboLayoutUsage, XiboScheduleEvent } from "@/server/xibo";
import type { WorkerDeps } from "./deps";
import { logNamedError } from "./log-text";
import { isScreenLayout, screenObjectName } from "./jobs/prepare-screen";
import { guardXiboWrites } from "./jobs/screen-guard";
import { loneUntimedItem } from "./jobs/video-loop";
import { ALERT_MESSAGE_MAX_LENGTH, truncateGraphemes } from "./text";
import {
  compareScreen,
  isScopeSkipped,
  type Drift,
  type ExpectedCampaign,
  type ExpectedExpress,
  type ExpectedPublishedItem,
  type ExpectedScreen,
  type ObservedEvent,
  type ObservedScreen,
} from "./reconcile-compare";

export { RECONCILE_DRIFT_ALERT };

/** Type de cible des alertes de réconciliation (`target_id` = `<écran>:<clé de l'écart>`). */
export const RECONCILE_TARGET_TYPE = "reconcile";

type ReconcileDeps = Pick<WorkerDeps, "db" | "xibo" | "logger" | "now">;
type Db = WorkerDeps["db"];

const ACTIVE_JOB_STATUSES = ["pending", "running", "waiting"] as const;

/**
 * Client Xibo en lecture seule : même règle que `guardXiboWrites`
 * (screen-guard.ts) — toute méthode qui n'est pas `list…`, `get…` ou `is…`
 * est refusée AVANT d'envoyer quoi que ce soit (une méthode d'écriture
 * ajoutée plus tard au client est donc refusée par défaut).
 */
export function readOnlyXibo(xibo: XiboClient): XiboClient {
  return guardXiboWrites(xibo, () => Promise.reject(new Error("Réconciliation\u00a0: écriture Xibo refusée (lecture seule).")));
}

// --- Ce que notre base attend -----------------------------------------------------

const payloadKey = (key: string) => sql<string>`${jobs.payload} ->> ${key}`;

/**
 * Attendu pour un écran, lu en accès système. `null` = écran à ne pas vérifier
 * maintenant : pas attribué, introuvable dans Xibo (alerte dédiée), pas
 * entièrement préparé, ou préparation en cours / en échec.
 * Résultat déterministe (listes triées) : deux lectures se comparent en JSON.
 */
export async function readExpected(db: Db, screenId: string, now: Date): Promise<ExpectedScreen | null> {
  const [screen] = await db
    .select({
      id: screens.id,
      clientId: screens.clientId,
      clientName: clients.name,
      clientActive: clients.active,
      name: screens.name,
      xiboDisplayId: screens.xiboDisplayId,
      displayGroupId: screens.xiboDisplayGroupId,
      playlistId: screens.xiboPlaylistId,
      layoutId: screens.xiboLayoutId,
      layoutCampaignId: screens.xiboCampaignId,
      xiboMissingAt: screens.xiboMissingAt,
      publishedItems: screens.publishedItems,
      publishedAt: screens.publishedAt,
    })
    .from(screens)
    .innerJoin(clients, eq(clients.id, screens.clientId))
    .where(eq(screens.id, screenId))
    .limit(1);
  if (!screen || screen.clientId === null || screen.xiboMissingAt !== null) return null;
  const { displayGroupId, playlistId, layoutId, layoutCampaignId } = screen;
  if (displayGroupId === null || playlistId === null || layoutId === null || layoutCampaignId === null) return null;
  const clientId = screen.clientId;

  // Préparation : la plus récente doit avoir réussi, pour le client actuel.
  const [prepared] = await db
    .select({ status: jobs.status, clientId: jobs.clientId })
    .from(jobs)
    .where(and(eq(jobs.type, "prepare_screen"), sql`${payloadKey("screenId")} = ${screen.id}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  if (prepared?.status !== "succeeded" || prepared.clientId !== clientId) return null;

  // Contenu publié : inconnu pendant une publication (en cours, à faire, en
  // attente) ou si la dernière publication de ce client a échoué après le
  // dernier envoi réussi (la playlist a pu être modifiée en partie).
  const publishOfScreen = and(eq(jobs.type, "publish"), sql`${payloadKey("screenId")} = ${screen.id}`);
  const publishing =
    (
      await db
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(publishOfScreen, inArray(jobs.status, [...ACTIVE_JOB_STATUSES])))
        .limit(1)
    ).length > 0;
  const [lastOfClient] = await db
    .select({ status: jobs.status, finishedAt: jobs.finishedAt })
    .from(jobs)
    .where(and(publishOfScreen, eq(jobs.clientId, clientId)))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  const failedAfterSnapshot =
    lastOfClient?.status === "failed" &&
    (screen.publishedAt === null ||
      lastOfClient.finishedAt === null ||
      lastOfClient.finishedAt.getTime() > screen.publishedAt.getTime());
  let publishedItems: ExpectedPublishedItem[] | null = null;
  if (!publishing && !failedAfterSnapshot) {
    const items = screen.publishedItems ?? [];
    const mediaIds = [...new Set(items.map((i) => i.mediaId))];
    const rows =
      mediaIds.length === 0
        ? []
        : await db
            .select({ id: media.id, name: media.name, xiboMediaId: media.xiboMediaId, loopXiboMediaId: media.loopXiboMediaId })
            .from(media)
            .where(and(inArray(media.id, mediaIds), eq(media.clientId, clientId)));
    const byId = new Map(rows.map((r) => [r.id, r]));
    publishedItems = [];
    for (const item of items) {
      const m = byId.get(item.mediaId);
      // Média publié introuvable ou sans identifiant Xibo : contenu attendu inconnu.
      if (!m || m.xiboMediaId === null) {
        publishedItems = null;
        break;
      }
      // T19a : une vidéo seule, sans durée choisie, peut être publiée avec sa version longue.
      const loop = loneUntimedItem(items) === item ? m.loopXiboMediaId : null;
      publishedItems.push({ xiboMediaId: m.xiboMediaId, mediaName: m.name, loopXiboMediaId: loop });
    }
  }

  // Tâches de synchro actives du client (campagnes, diffusions express).
  const activeSyncs = await db
    .select({ type: jobs.type, campaignId: payloadKey("campaignId"), broadcastId: payloadKey("broadcastId") })
    .from(jobs)
    .where(
      and(
        eq(jobs.clientId, clientId),
        inArray(jobs.type, ["sync_campaign", "sync_express"]),
        inArray(jobs.status, [...ACTIVE_JOB_STATUSES]),
      ),
    );
  const campaignSyncing = new Set(activeSyncs.filter((j) => j.type === "sync_campaign").map((j) => j.campaignId));
  const expressSyncing = new Set(activeSyncs.filter((j) => j.type === "sync_express").map((j) => j.broadcastId));

  // Campagnes : celles qui visent l'écran, et celles qui ont un événement enregistré sur son groupe.
  const allRecorded = await db
    .select({
      campaignId: campaignXiboEvents.campaignId,
      eventId: campaignXiboEvents.xiboEventId,
      displayGroupId: campaignXiboEvents.displayGroupId,
    })
    .from(campaignXiboEvents)
    .innerJoin(campaigns, eq(campaigns.id, campaignXiboEvents.campaignId))
    .where(eq(campaigns.clientId, clientId));
  const onGroup = allRecorded.filter((r) => r.displayGroupId === displayGroupId);
  const targeted = new Set(
    (
      await db
        .select({ id: campaignScreens.campaignId })
        .from(campaignScreens)
        .innerJoin(campaigns, eq(campaigns.id, campaignScreens.campaignId))
        .where(and(eq(campaignScreens.screenId, screen.id), eq(campaigns.clientId, clientId)))
    ).map((r) => r.id),
  );
  const campaignIds = [...new Set([...targeted, ...onGroup.map((r) => r.campaignId)])].sort();
  const campaignRows =
    campaignIds.length === 0
      ? []
      : await db
          .select({
            id: campaigns.id,
            name: campaigns.name,
            status: campaigns.status,
            deletingAt: campaigns.deletingAt,
            frequency: campaigns.frequency,
            weekdays: campaigns.weekdays,
            allDay: campaigns.allDay,
            startTime: campaigns.startTime,
            endTime: campaigns.endTime,
            startDate: campaigns.startDate,
            endDate: campaigns.endDate,
            mode: campaigns.mode,
          })
          .from(campaigns)
          .where(and(inArray(campaigns.id, campaignIds), eq(campaigns.clientId, clientId)))
          .orderBy(campaigns.id);
  // Dernière tâche `sync_campaign` de chaque campagne, toutes lues en une
  // requête (T103 : seulement la dernière de chacune, quel que soit leur nombre).
  // Clé écrite en toutes lettres (pas en paramètre) : DISTINCT ON et ORDER BY
  // doivent porter sur la même expression.
  const campaignKey = sql<string>`(${jobs.payload} ->> 'campaignId')`;
  const campaignJobs =
    campaignIds.length === 0
      ? []
      : await db
          .selectDistinctOn([campaignKey], { campaignId: campaignKey, status: jobs.status })
          .from(jobs)
          .where(and(eq(jobs.type, "sync_campaign"), eq(jobs.clientId, clientId), inArray(campaignKey, campaignIds)))
          .orderBy(campaignKey, desc(jobs.createdAt), desc(jobs.id));
  const lastSyncStatus = new Map(campaignJobs.map((j) => [j.campaignId, j.status]));
  const expectedCampaigns: ExpectedCampaign[] = campaignRows.map((c) => ({
    campaignId: c.id,
    name: c.name,
    // Campagne terminée (même règle que l'état « Terminée » affiché, heure de
    // Paris, même `now` que le reste de la vérification) : plus rien d'attendu.
    // T32 : client désactivé → ses campagnes sont retirées des écrans.
    expected:
      screen.clientActive &&
      c.status === "active" &&
      c.deletingAt === null &&
      targeted.has(c.id) &&
      campaignState(c, c.status, now).kind !== "ended",
    syncInProgress: campaignSyncing.has(c.id),
    lastSyncSucceeded: lastSyncStatus.get(c.id) === "succeeded",
    lastSyncFailed: lastSyncStatus.get(c.id) === "failed",
    recordedEventIds: onGroup
      .filter((r) => r.campaignId === c.id)
      .map((r) => r.eventId)
      .sort((a, b) => a - b),
  }));

  // Diffusions express liées à l'écran, encore à l'antenne ou encore enregistrées dans Xibo.
  const expressRows = await db
    .select({
      id: expressBroadcasts.id,
      status: expressBroadcasts.status,
      endsAt: expressBroadcasts.endsAt,
      xiboEventId: expressBroadcasts.xiboEventId,
      releasedAt: expressBroadcastScreens.releasedAt,
      mediaName: media.name,
    })
    .from(expressBroadcastScreens)
    .innerJoin(expressBroadcasts, eq(expressBroadcasts.id, expressBroadcastScreens.broadcastId))
    // T112 : `leftJoin` : une diffusion dont le visuel a été supprimé reste vérifiée.
    .leftJoin(media, eq(media.id, expressBroadcasts.mediaId))
    .where(
      and(
        eq(expressBroadcastScreens.screenId, screen.id),
        eq(expressBroadcasts.clientId, clientId),
        or(inArray(expressBroadcasts.status, ["pending", "active"]), isNotNull(expressBroadcasts.xiboEventId)),
      ),
    )
    .orderBy(expressBroadcasts.id);
  const expectedExpress: ExpectedExpress[] = expressRows.map((x) => ({
    broadcastId: x.id,
    mediaName: x.mediaName ?? translate("fr", "express.mediaGone"),
    expected:
      screen.clientActive &&
      (x.status === "pending" || x.status === "active") &&
      x.endsAt.getTime() > now.getTime() &&
      x.releasedAt === null &&
      x.xiboEventId !== null,
    syncInProgress: expressSyncing.has(x.id),
    xiboEventId: x.xiboEventId,
  }));

  // Tous les événements connus du client (pas seulement ceux de cet écran).
  const expressEventIds = await db
    .select({ id: expressBroadcasts.xiboEventId })
    .from(expressBroadcasts)
    .where(and(eq(expressBroadcasts.clientId, clientId), isNotNull(expressBroadcasts.xiboEventId)));
  const knownEventIds = [
    ...new Set([...allRecorded.map((r) => r.eventId), ...expressEventIds.map((r) => r.id!)]),
  ].sort((a, b) => a - b);

  return {
    screenId: screen.id,
    clientId,
    screenName: screen.name,
    clientName: screen.clientName,
    xiboDisplayId: screen.xiboDisplayId,
    displayGroupId,
    playlistId,
    layoutId,
    layoutCampaignId,
    publishedItems,
    campaigns: expectedCampaigns,
    express: expectedExpress,
    knownEventIds,
    eventsSyncInProgress: activeSyncs.length > 0,
    clientActive: screen.clientActive,
  };
}

/**
 * Une tâche en cours ou à faire touche l'écran (T13b, « Revérifier ») :
 * préparation ou publication de l'écran, ou synchro d'une campagne ou d'une
 * diffusion express de son client (son planning peut bouger). La
 * revérification est alors reportée plutôt que faite en partie.
 */
export async function isScreenBusy(db: Db, screenId: string): Promise<boolean> {
  const [screen] = await db.select({ clientId: screens.clientId }).from(screens).where(eq(screens.id, screenId)).limit(1);
  const [active] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        inArray(jobs.status, [...ACTIVE_JOB_STATUSES]),
        or(
          and(inArray(jobs.type, ["prepare_screen", "publish"]), sql`${payloadKey("screenId")} = ${screenId}`),
          screen?.clientId
            ? and(inArray(jobs.type, ["sync_campaign", "sync_express"]), eq(jobs.clientId, screen.clientId))
            : undefined,
        ),
      ),
    )
    .limit(1);
  return active !== undefined;
}

// --- Ce que Xibo contient (GET seulement) -----------------------------------------

/** Valeur numérique lue dans une réponse Xibo (peut arriver en texte), `null` si absente. */
const optionalNumber = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

function toObservedEvent(e: XiboScheduleEvent): ObservedEvent {
  return {
    eventId: Number(e.eventId),
    eventTypeId: Number(e.eventTypeId),
    campaignId: optionalNumber(e.campaignId),
    dayPartId: Number(e.dayPartId),
    isAlways: optionalNumber(e.isAlways),
    isPriority: Number(e.isPriority),
    displayGroupIds: Array.isArray(e.displayGroups) ? e.displayGroups.map((g) => Number(g.displayGroupId)) : null,
  };
}

/** Créneau « Always » de Xibo (`null` s'il n'existe pas). */
export async function readAlwaysDayPartId(xibo: XiboClient): Promise<number | null> {
  return (await xibo.listDayParts()).find((d) => Number(d.isAlways) === 1)?.dayPartId ?? null;
}

/**
 * Le layout plein écran de l'écran existe-t-il ? (T23) Le vrai Xibo 4.5.6 le
 * cache de `GET /layout`, même filtré par `layoutId` : on ne s'y fie jamais
 * (faux écart « layout introuvable »).
 *   1. Le rapport d'utilisation de la playlist dédiée (confirmé sur le vrai
 *      Xibo) le liste : il existe.
 *   2. Sinon (playlist absente, ou layout qui ne la diffuse plus) :
 *      `GET /layout/status/{layoutId}` (404 → absent).
 * Une réponse illisible lève une erreur : l'écran est sauté, aucun écart.
 * `using` : le rapport d'utilisation (vide si la playlist est absente).
 */
async function isScreenLayoutPresent(xibo: XiboClient, layoutId: number, using: XiboLayoutUsage[]): Promise<boolean> {
  return using.some((l) => l.layoutId === layoutId) || xibo.isLayoutPresent(layoutId);
}

/** Lit dans Xibo les objets dédiés d'un écran. Lève une erreur si une lecture échoue (écran sauté). */
export async function readObserved(
  xibo: XiboClient,
  expected: Pick<ExpectedScreen, "screenId" | "displayGroupId" | "playlistId" | "layoutId" | "xiboDisplayId">,
  alwaysDayPartId: number | null,
): Promise<ObservedScreen> {
  const { screenId, displayGroupId, playlistId, layoutId, xiboDisplayId } = expected;
  const groupFound = (await xibo.listDisplayGroups({ displayGroupId })).some(
    (g) => Number(g.displayGroupId) === displayGroupId,
  );
  let displayInGroup: boolean | null = null;
  let events: ObservedEvent[] | null = null;
  if (groupFound) {
    displayInGroup = (await xibo.listDisplays({ displayGroupId })).some((d) => Number(d.displayId) === xiboDisplayId);
    events = (await xibo.listScheduleEvents({ displayGroupIds: [displayGroupId] })).map(toObservedEvent);
  }
  const playlist = (await xibo.listPlaylists({ playlistId, withWidgets: true })).find(
    (p) => Number(p.playlistId) === playlistId,
  );
  const using = playlist ? await xibo.listLayoutsUsingPlaylist(playlistId) : [];
  const layoutFound = await isScreenLayoutPresent(xibo, layoutId, using);
  return {
    displayGroupFound: groupFound,
    displayInGroup,
    playlistWidgets: playlist
      ? (playlist.widgets ?? []).map((w) => ({
          widgetId: Number(w.widgetId),
          mediaIds: Array.isArray(w.mediaIds) ? w.mediaIds.map(Number) : [],
        }))
      : null,
    layoutFound,
    // T77a : même lecture que ci-dessus, aucun appel de plus.
    playlistLayouts: using.map((l) => ({
      campaignId: l.campaignId ?? null,
      layoutId: l.layoutId,
      own: isScreenLayout(l, layoutId, screenObjectName(screenId), playlist!.name),
    })),
    events,
    alwaysDayPartId,
  };
}

// --- Alertes ------------------------------------------------------------------------

const driftTargetId = (screenId: string, key: string) => `${screenId}:${key}`;

/**
 * Ouvre une alerte par écart (pas de doublon : index unique sur la cible
 * tant que l'alerte est ouverte) et ferme celles de l'écran dont l'écart a
 * disparu, sauf sur les portées non vérifiées cette fois.
 */
async function applyAlerts(
  deps: Pick<ReconcileDeps, "db" | "now">,
  expected: ExpectedScreen,
  drifts: Drift[],
  skipped: string[],
): Promise<{ opened: number; resolved: number }> {
  const { db } = deps;
  let opened = 0;
  for (const drift of drifts) {
    const targetId = driftTargetId(expected.screenId, drift.key);
    const details = { ...drift.details, screenId: expected.screenId, kind: drift.kind, key: drift.key, scope: drift.scope };
    const message = truncateGraphemes(drift.message, ALERT_MESSAGE_MAX_LENGTH);
    const rows = await db
      .insert(alerts)
      .values({
        clientId: expected.clientId,
        type: RECONCILE_DRIFT_ALERT,
        // Objet dédié ou diffusion permanente absents : l'écran n'affiche plus son contenu.
        level: drift.scope === "objects" || drift.scope === "events:always" ? "critical" : "warning",
        adminOnly: true,
        targetType: RECONCILE_TARGET_TYPE,
        targetId,
        details,
        message,
      })
      .onConflictDoNothing()
      .returning({ id: alerts.id });
    opened += rows.length;
    if (rows.length > 0) continue;
    // T79a : même écart, mais ce qu'il faut en dire a changé (mise en page
    // recréée qui diffuse, nombre de médias manquants…) : le texte de l'alerte
    // ouverte est réécrit. Pas une nouvelle alerte : rien n'est renvoyé par e-mail.
    await db
      .update(alerts)
      .set({ message, details })
      .where(
        and(
          eq(alerts.type, RECONCILE_DRIFT_ALERT),
          eq(alerts.resolved, false),
          eq(alerts.clientId, expected.clientId),
          eq(alerts.targetType, RECONCILE_TARGET_TYPE),
          eq(alerts.targetId, targetId),
          // T102c2 : même texte à la sorte d'espace près avant « ; : ? ! » (ancien texte
          // en base à espace ordinaire) : rien à réécrire.
          notInArray(alerts.message, [...new Set([message, ...spaceSpellings(message)])]),
        ),
      );
  }

  const current = new Set(drifts.map((d) => driftTargetId(expected.screenId, d.key)));
  const open = await db
    .select({ id: alerts.id, targetId: alerts.targetId, details: alerts.details })
    .from(alerts)
    .where(
      and(
        eq(alerts.type, RECONCILE_DRIFT_ALERT),
        eq(alerts.resolved, false),
        eq(alerts.clientId, expected.clientId),
        sql`${alerts.details} ->> 'screenId' = ${expected.screenId}`,
      ),
    );
  const gone = open
    .filter((a) => {
      if (a.targetId !== null && current.has(a.targetId)) return false;
      const scope = typeof a.details.scope === "string" ? a.details.scope : "";
      return !isScopeSkipped(scope, skipped);
    })
    .map((a) => a.id);
  if (gone.length === 0) return { opened, resolved: 0 };
  const resolved = await db
    .update(alerts)
    .set({ resolved: true, resolvedAt: deps.now() })
    .where(and(inArray(alerts.id, gone), eq(alerts.resolved, false)))
    .returning({ id: alerts.id });
  return { opened, resolved: resolved.length };
}

/**
 * Ferme les alertes d'écart d'un écran qui n'est plus attribué au même client
 * (ou qui n'existe plus). `screenIds` : seulement ces écrans (revérification
 * d'un écran, T13b) ; absent : tous.
 */
export async function resolveAlertsOfReleasedScreens(
  deps: Pick<ReconcileDeps, "db" | "now">,
  screenIds?: readonly string[],
): Promise<number> {
  if (screenIds?.length === 0) return 0;
  const open = await deps.db
    .select({ id: alerts.id, clientId: alerts.clientId, screenClientId: screens.clientId, screenId: screens.id })
    .from(alerts)
    .leftJoin(screens, sql`${screens.id} = ${alerts.details} ->> 'screenId'`)
    .where(
      and(
        eq(alerts.type, RECONCILE_DRIFT_ALERT),
        eq(alerts.resolved, false),
        screenIds ? inArray(sql<string>`${alerts.details} ->> 'screenId'`, [...screenIds]) : undefined,
      ),
    );
  const gone = open.filter((a) => a.screenId === null || a.screenClientId !== a.clientId).map((a) => a.id);
  if (gone.length === 0) return 0;
  const rows = await deps.db
    .update(alerts)
    .set({ resolved: true, resolvedAt: deps.now() })
    .where(and(inArray(alerts.id, gone), eq(alerts.resolved, false)))
    .returning({ id: alerts.id });
  return rows.length;
}

// --- Vérification ---------------------------------------------------------------------

/** Résultat de la vérification d'un écran candidat. */
export type ScreenReconcileOutcome =
  /**
   * Comparé : `drifts` écarts trouvés (alertes ouvertes ou gardées ouvertes).
   * `skipped` : portées NON comparées cette fois (dernière publication en
   * échec, média sans identifiant Xibo, groupe absent, tâche en cours…) — leurs
   * alertes déjà ouvertes restent ouvertes sans être comptées dans `drifts`.
   */
  | {
      screenId: string;
      status: "checked";
      drifts: number;
      skipped: string[];
      /** T103 : campagnes plus attendues dont la dernière mise à jour a échoué (voir `compareScreen`). */
      stoppedCampaigns?: string[];
    }
  /**
   * Pas comparé : `not_ready` = pas attribué ou pas préparé (préparation en
   * cours ou en échec) ; `changed` = l'attendu a changé pendant la lecture de
   * Xibo (une tâche a fini entre-temps).
   */
  | { screenId: string; status: "skipped"; reason: "not_ready" | "changed" }
  /** Lecture Xibo (ou écriture des alertes) en échec : ni ouverture ni fermeture d'alerte. */
  | { screenId: string; status: "failed" };

export interface ReconcileResult {
  /** Écrans attribués et préparés candidats. */
  screens: number;
  /** Écrans réellement comparés. */
  checked: number;
  /** Écrans sautés (préparation en cours, attendu modifié pendant la lecture…). */
  skipped: number;
  /** Écrans dont la lecture Xibo (ou l'écriture des alertes) a échoué. */
  failed: number;
  drifts: number;
  opened: number;
  resolved: number;
  /** Détail par écran candidat, dans l'ordre de vérification. */
  outcomes: ScreenReconcileOutcome[];
  /** La liste des écrans à vérifier n'a pas pu être lue (erreur de base) : rien n'a été vérifié. */
  readFailed?: true;
}

/**
 * Une vérification. Ne lève jamais d'erreur. `signal` : arrêt demandé (arrêt
 * du worker) — la vérification s'arrête entre deux écrans. `screenIds` :
 * seulement ces écrans (bouton « Revérifier » de T13b, mêmes règles) ;
 * absent : tous les écrans attribués et préparés (vérification périodique).
 */
export async function reconcileScreens(
  deps: ReconcileDeps,
  options: { signal?: AbortSignal; screenIds?: readonly string[] } = {},
): Promise<ReconcileResult> {
  const { db, logger } = deps;
  const { screenIds } = options;
  const xibo = readOnlyXibo(deps.xibo);
  const result: ReconcileResult = {
    screens: 0,
    checked: 0,
    skipped: 0,
    failed: 0,
    drifts: 0,
    opened: 0,
    resolved: 0,
    outcomes: [],
  };
  if (screenIds?.length === 0) return result;
  try {
    result.resolved += await resolveAlertsOfReleasedScreens(deps, screenIds);
  } catch (error) {
    logger.error(`Réconciliation\u00a0: alertes des écrans libérés non fermées (${logNamedError(error)}).`);
  }

  let candidates: { id: string }[];
  try {
    candidates = await db
      .select({ id: screens.id })
      .from(screens)
      .where(
        and(
          isNotNull(screens.clientId),
          isNull(screens.xiboMissingAt),
          isNotNull(screens.xiboDisplayGroupId),
          isNotNull(screens.xiboPlaylistId),
          isNotNull(screens.xiboLayoutId),
          isNotNull(screens.xiboCampaignId),
          screenIds ? inArray(screens.id, [...screenIds]) : undefined,
        ),
      )
      .orderBy(screens.id);
  } catch (error) {
    logger.error(`Réconciliation impossible\u00a0: lecture des écrans en échec (${logNamedError(error)}).`);
    result.readFailed = true;
    return result;
  }
  result.screens = candidates.length;

  // Créneau « Always » : lu une fois par vérification (nouvel essai à l'écran suivant si la lecture échoue).
  let alwaysDayPartId: number | null | undefined;
  for (const { id } of candidates) {
    if (options.signal?.aborted) break;
    try {
      const now = deps.now();
      const before = await readExpected(db, id, now);
      if (!before) {
        result.skipped++;
        result.outcomes.push({ screenId: id, status: "skipped", reason: "not_ready" });
        continue;
      }
      if (before.clientActive === false) {
        logger.info(
          `Réconciliation de l'écran ${id}\u00a0: client désactivé, diffusion permanente, campagnes et diffusion express non attendues.`,
        );
      }
      if (alwaysDayPartId === undefined) alwaysDayPartId = await readAlwaysDayPartId(xibo);
      const observed = await readObserved(xibo, before, alwaysDayPartId);
      // Une tâche a pu modifier Xibo et notre base pendant la lecture : on ne
      // compare que si l'attendu n'a pas bougé (sinon faux écart possible).
      const after = await readExpected(db, id, now);
      if (!after || JSON.stringify(after) !== JSON.stringify(before)) {
        result.skipped++;
        result.outcomes.push({ screenId: id, status: "skipped", reason: "changed" });
        continue;
      }
      const { drifts, skipped, stoppedCampaigns } = compareScreen(before, observed);
      const applied = await applyAlerts(deps, before, drifts, skipped);
      result.outcomes.push({
        screenId: id,
        status: "checked",
        drifts: drifts.length,
        skipped,
        ...(stoppedCampaigns ? { stoppedCampaigns } : {}),
      });
      result.checked++;
      result.drifts += drifts.length;
      result.opened += applied.opened;
      result.resolved += applied.resolved;
    } catch (error) {
      result.failed++;
      result.outcomes.push({ screenId: id, status: "failed" });
      logger.warn(
        `Réconciliation de l'écran ${id} impossible, aucun écart signalé\u00a0; nouvel essai à la prochaine vérification. ${logNamedError(error)}`,
      );
    }
  }
  if (result.drifts > 0 || result.opened > 0 || result.resolved > 0 || result.failed > 0) {
    logger.info(
      `Réconciliation\u00a0: ${result.checked} écran(s) vérifié(s), ${result.drifts} écart(s), ${result.opened} alerte(s) ouverte(s), ${result.resolved} fermée(s), ${result.failed} en échec.`,
    );
  }
  return result;
}
