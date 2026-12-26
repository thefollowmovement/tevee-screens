// Création et résolution des alertes par le worker (T12), en accès système.
//
// - Écran hors ligne : une alerte ouverte par écran attribué tant qu'il est
//   hors ligne depuis plus que le seuil (même règle que `computeScreenState`),
//   jamais pour un dernier contact inconnu, ni dans les minutes qui suivent
//   le retour de Xibo après une panne, ou du worker après un long silence (T65),
//   sauf pour un écran déjà hors ligne avant l'interruption (T70) ;
//   résolue quand l'écran revient. Une coupure (« épisode » = client + dernier
//   contact connu) n'ouvre jamais deux alertes, même si l'équipe Tevee a marqué
//   la première comme traitée ; une nouvelle coupure en ouvre une nouvelle.
// - Écran introuvable dans Xibo : alerte réservée à l'équipe Tevee.
// - Tâche en échec définitif : une alerte par tâche (cible = la tâche,
//   `details.jobId`), réservée à l'équipe Tevee pour ses propres tâches.
//   Fermée quand une tâche du même type réussit pour le même sujet du même
//   client (média, écran, campagne ou diffusion express, T14j).
//
// Pas de doublon, même avec deux workers : index uniques partiels en base
// (`alerts_target_open_idx`, `alerts_episode_idx`) et `ON CONFLICT DO NOTHING`.
// Une erreur ici n'interrompt jamais la synchro ni l'exécution des tâches.
import { and, desc, eq, inArray, isNotNull, isNull, lt, max, ne, or, sql, type SQL } from "drizzle-orm";
import { EXPRESS_AFTER_FAILURE_KEY, EXPRESS_AUTO_RETRY_KEY, type Job } from "@/server/auth";
import { JOB_REPLACED_BY_ASSIGNMENT } from "@/server/auth/job-replaced";
import { alerts, expressBroadcasts, jobs, screens, SYSTEM_JOB_TYPES } from "@/server/db/schema";
import {
  JOB_FAILED_ALERT,
  jobTypeLabel,
  safeId,
  SCREEN_MISSING_ALERT,
  SCREEN_OFFLINE_ALERT,
  XIBO_UNREACHABLE_ALERT,
} from "@/server/alerts/types";
import { formatPeriodDate } from "@/server/publish/period";
import { CAPTURE_ACTIVE_MAX_AGE_MS, CAPTURE_TOO_OLD } from "@/server/screens/capture-errors";
import { isResuming } from "@/server/health/rules";
import { isLastSeenInFuture, isOfflineUncertain, isScreenOnline } from "@/server/screens/status";
import type { WorkerDeps } from "./deps";
import { upcomingHeartbeat } from "./heartbeat";
import { logNamedError } from "./log-text";
import { ALERT_MESSAGE_MAX_LENGTH, truncateGraphemes } from "./text";

type AlertDeps = Pick<WorkerDeps, "db" | "logger" | "now" | "config">;
type AlertInsert = typeof alerts.$inferInsert;

/**
 * Instant dans le message d'une alerte (page admin et e-mail) : heure de Paris,
 * pas une date brute (T39) ; été ou hiver précisé quand l'heure existe deux
 * fois, dans la même parenthèse : « (heure d'été, heure de Paris) » (T42).
 */
function parisTime(date: Date): string {
  const text = formatPeriodDate(date);
  return text.endsWith(")") ? `${text.slice(0, -1)}, heure de Paris)` : `${text} (heure de Paris)`;
}

/** Ouvre une alerte si aucune n'est déjà ouverte pour la même cible (ni pour le même épisode). Renvoie true si créée. */
async function openAlert(deps: Pick<AlertDeps, "db">, values: AlertInsert): Promise<boolean> {
  const rows = await deps.db.insert(alerts).values(values).onConflictDoNothing().returning({ id: alerts.id });
  return rows.length > 0;
}

/** Résout les alertes ouvertes qui répondent à la condition. Renvoie le nombre d'alertes résolues. */
async function resolveAlerts(deps: Pick<AlertDeps, "db" | "now">, where: SQL | undefined): Promise<number> {
  const rows = await deps.db
    .update(alerts)
    .set({ resolved: true, resolvedAt: deps.now() })
    .where(and(eq(alerts.resolved, false), where))
    .returning({ id: alerts.id });
  return rows.length;
}

const screenTarget = (screenId: string) => and(eq(alerts.targetType, "screen"), eq(alerts.targetId, screenId));

/**
 * Met à jour les alertes des écrans donnés, d'après leur état en base. À
 * appeler seulement pour les écrans que la synchro vient d'écrire à partir
 * d'une lecture RÉUSSIE de Xibo (jamais après une lecture en panne, jamais
 * pour un écran simplement absent d'une lecture).
 */
export async function refreshScreenAlerts(
  deps: AlertDeps,
  screenIds: readonly string[],
): Promise<{ opened: number; resolved: number }> {
  let opened = 0;
  let resolved = 0;
  if (screenIds.length === 0) return { opened, resolved };
  const now = deps.now();
  const thresholdMs = deps.config.offlineAfterMinutes * 60_000;
  // Après une panne de Xibo (« Xibo injoignable »), les lecteurs n'ont pas pu
  // contacter le CMS : ils paraissent hors ligne depuis le début de la panne.
  // On n'ouvre aucune alerte « hors ligne » tant que le seuil ne s'est pas
  // écoulé depuis le RETOUR de Xibo (les alertes déjà ouvertes suivent leur cours).
  const [recovery] = await deps.db
    .select({ at: max(alerts.resolvedAt) })
    .from(alerts)
    // Seules les résolutions automatiques (retour réel de Xibo) comptent, pas « Marquer comme traitée ».
    .where(and(eq(alerts.type, XIBO_UNREACHABLE_ALERT), isNull(alerts.handledByUserId)));
  const recoveredAt = recovery?.at ? new Date(recovery.at) : null;
  // T65 : de même quand le worker revient d'un long silence (Xibo a pu être
  // arrêté avec lui, sans alerte « Xibo injoignable »).
  const heartbeat = await upcomingHeartbeat(deps);
  const resuming =
    (recoveredAt !== null && now.getTime() - recoveredAt.getTime() < thresholdMs) ||
    isResuming(heartbeat, now, deps.config.offlineAfterMinutes);
  const rows = await deps.db
    .select({
      id: screens.id,
      clientId: screens.clientId,
      name: screens.name,
      online: screens.online,
      lastSeenAt: screens.lastSeenAt,
      xiboMissingAt: screens.xiboMissingAt,
    })
    .from(screens)
    .where(inArray(screens.id, [...screenIds]));

  for (const screen of rows) {
    try {
      const target = screenTarget(screen.id);
      // Écran retiré à son client, ou attribué à un autre : les alertes de l'ancien client sont closes.
      resolved += await resolveAlerts(
        deps,
        and(
          target,
          screen.clientId ? or(ne(alerts.clientId, screen.clientId), sql`${alerts.clientId} IS NULL`) : undefined,
        ),
      );
      if (!screen.clientId) continue;

      if (screen.xiboMissingAt) {
        // Introuvable dans Xibo : ce n'est plus « hors ligne », c'est l'affaire de l'équipe Tevee.
        resolved += await resolveAlerts(deps, and(target, eq(alerts.type, SCREEN_OFFLINE_ALERT)));
        const created = await openAlert(deps, {
          clientId: screen.clientId,
          type: SCREEN_MISSING_ALERT,
          level: "warning",
          adminOnly: true,
          targetType: "screen",
          targetId: screen.id,
          episode: `${screen.clientId}:${screen.xiboMissingAt.toISOString()}`,
          details: { screenId: screen.id },
          message: truncateGraphemes(
            `L'écran « ${screen.name} » est introuvable dans Xibo depuis le ${parisTime(screen.xiboMissingAt)} (3 lectures de la liste des écrans sans lui). Vérifier s'il a été supprimé ou renommé dans Xibo.`,
            ALERT_MESSAGE_MAX_LENGTH,
          ),
        });
        if (created) opened++;
        continue;
      }
      resolved += await resolveAlerts(deps, and(target, eq(alerts.type, SCREEN_MISSING_ALERT)));

      const online = isScreenOnline(
        { loggedIn: screen.online, lastSeenAt: screen.lastSeenAt },
        now,
        deps.config.offlineAfterMinutes,
      );
      if (online) {
        resolved += await resolveAlerts(deps, and(target, eq(alerts.type, SCREEN_OFFLINE_ALERT)));
        continue;
      }
      // Hors ligne : alerte seulement au-delà du seuil depuis le dernier contact.
      // Dernier contact inconnu (jamais vu, valeur illisible) ou dans le futur
      // (horloge du CMS déréglée) : on ne sait pas depuis quand, pas d'alerte.
      const lastSeen = screen.lastSeenAt;
      if (!lastSeen || Number.isNaN(lastSeen.getTime()) || isLastSeenInFuture(lastSeen, now)) continue;
      if (now.getTime() - lastSeen.getTime() <= thresholdMs) continue;
      if (isOfflineUncertain(heartbeat, lastSeen, now, deps.config.offlineAfterMinutes, resuming)) continue;
      const created = await openAlert(deps, {
        clientId: screen.clientId,
        type: SCREEN_OFFLINE_ALERT,
        level: "warning",
        targetType: "screen",
        targetId: screen.id,
        episode: `${screen.clientId}:${lastSeen.toISOString()}`,
        details: { screenId: screen.id, lastSeenAt: lastSeen.toISOString() },
        message: truncateGraphemes(
          `L'écran « ${screen.name} » (Xibo) ne répond plus depuis le ${parisTime(lastSeen)}.`,
          ALERT_MESSAGE_MAX_LENGTH,
        ),
      });
      if (created) opened++;
    } catch (error) {
      deps.logger.error(`Alertes de l'écran ${screen.id} non mises à jour\u00a0: ${logNamedError(error)}`);
    }
  }
  return { opened, resolved };
}

/** Les tâches de capture n'ouvrent pas d'alerte : l'échec est déjà affiché sur la carte, et l'écran hors ligne a son alerte. */
const JOB_TYPES_WITHOUT_ALERT = new Set<string>(["screenshot"]);
/**
 * « Revérifier » un écran (T13b) : l'échec (Xibo n'a pas répondu) est affiché
 * à l'admin qui l'a demandé, sur la page des écarts ; seule une erreur interne
 * du worker ouvre une alerte (le message de la tâche dit « l'équipe Tevee a
 * été alertée » : il doit rester vrai).
 */
const JOB_TYPES_ALERT_ONLY_IF_INTERNAL = new Set<string>(["reconcile"]);

/**
 * Tâches sans média ni écran (T14j) : clé du payload qui désigne leur sujet,
 * recopiée dans `details` de l'alerte. Une `Map` : un type inattendu
 * (« constructor »…) ne trouve rien.
 */
const SYNC_SUBJECT_KEYS = new Map<string, "campaignId" | "broadcastId">([
  ["sync_campaign", "campaignId"],
  ["sync_express", "broadcastId"],
]);

/**
 * T68 : une préparation (ou un arrêt) plus récente existe-t-elle pour le même
 * écran du même client ? Écran attribué puis client désactivé aussitôt : deux
 * tâches font le même arrêt l'une après l'autre. Les deux sont gardées (la
 * deuxième finit le travail si la première échoue), mais seule la plus récente
 * alerte : c'est elle qui dit l'état final de l'écran. Comparé en base, à la
 * microseconde (T33b). `created_at` est l'heure de début de la transaction, pas
 * toujours l'ordre réel : une tâche qui n'alertera plus (déjà réussie, ou
 * annulée par une attribution) ne fait donc jamais taire l'autre.
 */
export async function hasNewerPrepareJob(
  deps: Pick<AlertDeps, "db">,
  job: Pick<Job, "id" | "type" | "clientId" | "payload">,
): Promise<boolean> {
  const screenId = job.payload?.screenId;
  if (job.type !== "prepare_screen" || job.clientId === null || typeof screenId !== "string") return false;
  const rows = await deps.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, "prepare_screen"),
        eq(jobs.clientId, job.clientId),
        sql`${jobs.payload} ->> 'screenId' = ${screenId}`,
        sql`${jobs.createdAt} > (SELECT self.created_at FROM ${jobs} self WHERE self.id = ${job.id})`,
        ne(jobs.status, "succeeded"),
        sql`${jobs.error} IS DISTINCT FROM ${JOB_REPLACED_BY_ASSIGNMENT}`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** T88 : délai après « Marquer comme traitée » avant que l'alerte d'un retrait toujours en échec revienne. */
export const EXPRESS_ALERT_REOPEN_AFTER_MS = 24 * 3_600_000;

/**
 * T88 : un nouvel essai automatique du retrait d'une diffusion (T53) a encore
 * échoué. Si l'équipe a marqué l'alerte « traitée » il y a plus de 24 h et
 * qu'aucune alerte de cette diffusion n'est ouverte, elle revient (nouvelle
 * alerte, donc nouvel e-mail) : sinon l'écran resterait bloqué en silence.
 * C'est une copie de l'alerte traitée, avec la même cible : la tâche de l'essai
 * automatique est effacée par l'essai suivant, et la cible commune interdit
 * deux alertes ouvertes. Elle se ferme comme l'originale (`resolveJobAlerts`).
 */
async function reopenHandledExpressAlert(
  deps: Pick<AlertDeps, "db" | "now">,
  job: Pick<Job, "type" | "clientId" | "payload">,
): Promise<void> {
  const broadcastId = safeId(job.payload.broadcastId);
  if (!broadcastId || !job.clientId) return;
  const ofClient = and(eq(alerts.type, JOB_FAILED_ALERT), eq(alerts.clientId, job.clientId));
  const [open] = await deps.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(ofClient, eq(alerts.resolved, false), syncSubjectCondition(job, "broadcastId", broadcastId, {})))
    .limit(1);
  if (open) return;
  const [handled] = await deps.db
    .select()
    .from(alerts)
    .where(
      and(
        ofClient,
        isNotNull(alerts.handledByUserId),
        isNotNull(alerts.resolvedAt),
        // Seulement une alerte que la réussite de cet essai fermera (pas celle d'un lancement raté).
        syncSubjectCondition(job, "broadcastId", broadcastId, job.payload),
      ),
    )
    .orderBy(desc(alerts.resolvedAt), desc(alerts.id))
    .limit(1);
  if (!handled || deps.now().getTime() - handled.resolvedAt!.getTime() < EXPRESS_ALERT_REOPEN_AFTER_MS) return;
  const { clientId, type, level, adminOnly, targetType, targetId, details, message } = handled;
  await openAlert(deps, { clientId, type, level, adminOnly, targetType, targetId, details, message });
}

/**
 * T89 : retrait d'une diffusion « en échec » redemandé par l'équipe (arrêt d'un
 * client désactivé, ou sa relance) et encore raté : une alerte ouverte pour un
 * retrait précédent de cette diffusion suffit.
 */
async function hasOpenRemovalAlert(
  deps: Pick<AlertDeps, "db">,
  job: Pick<Job, "type" | "clientId">,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const broadcastId = safeId(payload.broadcastId);
  if (job.type !== "sync_express" || payload[EXPRESS_AFTER_FAILURE_KEY] !== true || !broadcastId || !job.clientId) return false;
  const [open] = await deps.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.type, JOB_FAILED_ALERT),
        eq(alerts.clientId, job.clientId),
        eq(alerts.resolved, false),
        syncSubjectCondition(job, "broadcastId", broadcastId, payload),
      ),
    )
    .limit(1);
  return open !== undefined;
}

/**
 * Ouvre l'alerte d'une tâche en échec définitif (une seule ouverte par tâche).
 * `technical` : détail pour l'équipe Tevee (erreur de la tâche, erreur interne).
 * Ne lève jamais d'erreur.
 */
export async function openJobFailedAlert(
  deps: Pick<AlertDeps, "db" | "logger" | "now">,
  job: Pick<Job, "id" | "type" | "clientId" | "payload">,
  technical: string,
  options: { internal?: boolean } = {},
): Promise<void> {
  if (JOB_TYPES_WITHOUT_ALERT.has(job.type)) return;
  if (JOB_TYPES_ALERT_ONLY_IF_INTERNAL.has(job.type) && !options.internal) return;
  try {
    if (!options.internal && (await hasNewerPrepareJob(deps, job))) return;
    let payload = job.payload && typeof job.payload === "object" ? job.payload : {};
    // T92 : un essai automatique devenu une demande de l'équipe pendant qu'il
    // s'exécutait (« Relancer l'arrêt ») a perdu sa marque en base : relu, il
    // a l'alerte d'une relance (T89), pas le silence d'un essai automatique.
    if (job.type === "sync_express" && payload[EXPRESS_AUTO_RETRY_KEY] === true) {
      const [current] = await deps.db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.id, job.id));
      if (current?.payload && typeof current.payload === "object") payload = current.payload;
    }
    // T53 : nouvel essai automatique d'un retrait : l'alerte du premier échec suffit (T88 : tant qu'elle n'est pas « traitée »).
    if (job.type === "sync_express" && payload[EXPRESS_AUTO_RETRY_KEY] === true) {
      return await reopenHandledExpressAlert(deps, job);
    }
    if (!options.internal && (await hasOpenRemovalAlert(deps, job, payload))) return;
    const details: Record<string, unknown> = { jobId: job.id, jobType: job.type };
    const mediaId = safeId(payload.mediaId);
    const screenId = safeId(payload.screenId);
    if (mediaId) details.mediaId = mediaId;
    if (screenId) details.screenId = screenId;
    // Campagne ou diffusion express (T14j) : sert à fermer l'alerte quand une tâche suivante réussit.
    const subjectKey = SYNC_SUBJECT_KEYS.get(job.type);
    const subjectId = subjectKey ? safeId(payload[subjectKey]) : undefined;
    if (subjectKey && subjectId) details[subjectKey] = subjectId;
    if (options.internal) details.internal = true;
    await openAlert(deps, {
      clientId: job.clientId,
      type: JOB_FAILED_ALERT,
      level: options.internal ? "critical" : "warning",
      // Tâches de l'équipe Tevee (préparation d'écran…) ou sans client : réservées à l'équipe.
      adminOnly: !job.clientId || (SYSTEM_JOB_TYPES as readonly string[]).includes(job.type),
      targetType: "job",
      targetId: job.id,
      details,
      message: truncateGraphemes(
        `[tâche ${job.id}] Tâche « ${jobTypeLabel(job.type)} » en échec${options.internal ? " sur une erreur interne de l'application" : ""}\u00a0: ${technical}`,
        ALERT_MESSAGE_MAX_LENGTH,
      ),
    });
  } catch (error) {
    deps.logger.error(`Impossible d'enregistrer l'alerte de la tâche ${job.id}\u00a0: ${logNamedError(error)}`);
  }
}

/**
 * Une tâche a réussi : les alertes « tâche en échec » ouvertes pour cette
 * tâche (relancée), ou pour une tâche du même type sur le même média ou le
 * même écran du même client, sont résolues. Une suppression de média réussie
 * résout aussi les alertes d'envoi de ce média. Campagne et diffusion express
 * (T14j) : même règle avec la même campagne / la même diffusion, sauf pour un
 * retrait après échec (`afterFailure`) : il ferme les alertes des retraits
 * après échec (la sienne et, T89, celles d'avant) ; si la diffusion est « en
 * échec », jamais celle du lancement, qui reste à traiter. Nouvel essai
 * automatique d'un retrait (T53) : il n'a pas d'alerte à lui, il ferme celles
 * des retraits ratés avant lui. Pour les deux, si la diffusion n'est pas « en
 * échec » (annulée : arrêt du commerçant ou client désactivé), toutes celles de
 * la diffusion (T130 pour le retrait après échec). Ne lève jamais d'erreur.
 */
export async function resolveJobAlerts(
  deps: Pick<AlertDeps, "db" | "logger" | "now">,
  job: Pick<Job, "id" | "type" | "clientId" | "payload">,
): Promise<void> {
  try {
    const payload = job.payload && typeof job.payload === "object" ? job.payload : {};
    const mediaId = safeId(payload.mediaId);
    const screenId = safeId(payload.screenId);
    const sameClient = job.clientId ? eq(alerts.clientId, job.clientId) : sql`${alerts.clientId} IS NULL`;
    const subjectKey = SYNC_SUBJECT_KEYS.get(job.type);
    const sameSubject = subjectKey
      ? syncSubjectCondition(job, subjectKey, safeId(payload[subjectKey]), payload, /* resolving : seule la fermeture élargit la condition */ true)
      : mediaId
      ? and(
          sql`${alerts.details} ->> 'mediaId' = ${mediaId}`,
          job.type === "delete_media"
            ? undefined
            : sql`${alerts.details} ->> 'jobType' = ${job.type}`,
        )
      : screenId
        ? and(sql`${alerts.details} ->> 'screenId' = ${screenId}`, sql`${alerts.details} ->> 'jobType' = ${job.type}`)
        : undefined;
    await resolveAlerts(
      deps,
      and(
        eq(alerts.type, JOB_FAILED_ALERT),
        or(
          and(eq(alerts.targetType, "job"), eq(alerts.targetId, job.id)),
          sameSubject ? and(sameClient, sameSubject) : undefined,
        ),
      ),
    );
  } catch (error) {
    deps.logger.error(`Alertes de la tâche ${job.id} non résolues\u00a0: ${logNamedError(error)}`);
  }
}

/**
 * Alertes d'une tâche de campagne ou de diffusion express pour le même sujet
 * (même type de tâche, même campagne ou diffusion). Les alertes ouvertes avant
 * T14j n'ont pas le sujet dans `details` : il est relu dans le payload de leur
 * tâche (`details.jobId`). `undefined` (rien d'autre que la tâche elle-même)
 * sans identifiant valide. Retrait après échec : seulement les alertes d'autres
 * retraits après échec (T89), ou, pour un nouvel essai automatique (T53), aussi
 * toutes celles d'une diffusion qui n'est pas « en échec ». T130 : de même pour
 * un retrait après échec qui réussit (`resolving`, depuis `resolveJobAlerts`) ;
 * la recherche d'une alerte déjà ouverte avant d'en créer une ne change pas.
 */
function syncSubjectCondition(
  job: Pick<Job, "type">,
  key: "campaignId" | "broadcastId",
  subjectId: string | undefined,
  payload: Record<string, unknown>,
  resolving = false,
): SQL | undefined {
  if (!subjectId) return undefined;
  const express = job.type === "sync_express";
  const autoRetry = express && payload[EXPRESS_AUTO_RETRY_KEY] === true;
  const afterFailure = express && payload[EXPRESS_AFTER_FAILURE_KEY] === true;
  const ofRemoval = sql`EXISTS (SELECT 1 FROM ${jobs} j WHERE j.id = ${alerts.details} ->> 'jobId'
      AND j.payload ->> ${EXPRESS_AFTER_FAILURE_KEY}::text = 'true')`;
  const removalAlert = autoRetry || (afterFailure && resolving)
    ? or(ofRemoval, sql`EXISTS (SELECT 1 FROM ${expressBroadcasts} b WHERE b.id = ${subjectId} AND b.status <> 'failed')`)
    : afterFailure
      ? ofRemoval
      : undefined;
  const legacy = sql`EXISTS (
    SELECT 1 FROM ${jobs} j
    WHERE j.id = ${alerts.details} ->> 'jobId' AND j.type = ${job.type} AND j.payload ->> ${key}::text = ${subjectId}
      AND j.client_id IS NOT DISTINCT FROM ${alerts.clientId})`;
  return and(
    sql`${alerts.details} ->> 'jobType' = ${job.type}`,
    or(
      sql`${alerts.details} ->> ${key}::text = ${subjectId}`,
      and(sql`${alerts.details} ->> ${key}::text IS NULL`, legacy),
    ),
    removalAlert,
  );
}

/** Au-delà de ce délai, une demande de capture encore active est abandonnée et les tâches de capture terminées sont effacées. */
export const SCREENSHOT_JOBS_MAX_AGE_MS = CAPTURE_ACTIVE_MAX_AGE_MS;

/**
 * Entretien des tâches de capture (reprise T05b/T14) :
 * - une demande encore active créée il y a plus de 7 jours (worker arrêté
 *   longtemps…) passe en échec : elle ne bloque plus une nouvelle demande ;
 * - les tâches de capture terminées depuis plus de 7 jours sont effacées (la
 *   page « Mes écrans » ne lit que les 7 derniers jours).
 * Ne lève jamais d'erreur.
 */
export async function maintainScreenshotJobs(deps: Pick<AlertDeps, "db" | "logger" | "now">): Promise<{ expired: number; purged: number }> {
  const now = deps.now();
  const limit = new Date(now.getTime() - SCREENSHOT_JOBS_MAX_AGE_MS);
  try {
    const expired = await deps.db
      .update(jobs)
      .set({ status: "failed", error: CAPTURE_TOO_OLD, finishedAt: now, runAfter: null })
      .where(
        and(
          eq(jobs.type, "screenshot"),
          inArray(jobs.status, ["pending", "waiting", "running"]),
          lt(jobs.createdAt, limit),
          // Une tâche en cours dont le bail court encore n'est pas touchée.
          or(ne(jobs.status, "running"), sql`${jobs.runAfter} IS NULL`, lt(jobs.runAfter, now)),
        ),
      )
      .returning({ id: jobs.id });
    const purged = await deps.db
      .delete(jobs)
      .where(
        and(
          eq(jobs.type, "screenshot"),
          inArray(jobs.status, ["succeeded", "failed"]),
          sql`coalesce(${jobs.finishedAt}, ${jobs.updatedAt}) < ${limit.toISOString()}::timestamptz`,
        ),
      )
      .returning({ id: jobs.id });
    if (expired.length > 0) deps.logger.info(`${expired.length} demande(s) de capture trop ancienne(s) abandonnée(s).`);
    return { expired: expired.length, purged: purged.length };
  } catch (error) {
    deps.logger.error(`Entretien des tâches de capture impossible\u00a0: ${logNamedError(error)}`);
    return { expired: 0, purged: 0 };
  }
}
