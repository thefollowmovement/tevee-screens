import "server-only";
import { and, asc, count, desc, eq, gte, inArray, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "@/server/db";
import { alerts, jobs } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  requireGlobalAdmin,
  assertIdentifier,
  isRestricted,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
  type Scope,
} from "../context";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { NotFoundError } from "../errors";
import { isPlainFilter } from "./audit-log";
import { failedDeleteMediaJobsCondition } from "./jobs";
import { restrictedScreenCondition } from "./screen-scope";
import { restrictedSyncJobCondition } from "./shared-scope";

export type Alert = typeof alerts.$inferSelect;
/**
 * Alerte telle que la garde la renvoie hors de la page de l'équipe Tevee :
 * sans le détail technique (`message`), l'épisode, l'auteur du traitement ni
 * la réservation d'e-mail. Le compilateur empêche ainsi une page client
 * d'afficher le texte technique.
 */
export type ClientAlert = Omit<Alert, "message" | "episode" | "handledByUserId" | "notifyClaimedAt">;
type AlertInsert = typeof alerts.$inferInsert;
export type AlertCreate = Pick<AlertInsert, "clientId" | "type" | "message" | "level">;
export type AlertUpdate = Partial<Pick<AlertInsert, "message" | "level" | "resolved" | "resolvedAt">>;

/**
 * Alertes visibles dans le périmètre : celles du client ; dans l'espace d'un
 * client (client ou admin « dans l'espace »), jamais les alertes réservées à
 * l'équipe Tevee (`admin_only`).
 */
function visibleCondition(tx: Executor, scope: Scope): SQL | undefined {
  return scope.kind === "all"
    ? undefined
    : and(scopeCondition(scope, alerts.clientId), eq(alerts.adminOnly, false), restrictedAlertCondition(tx, scope));
}

/** Tâches sans écran dont les alertes sont visibles par un gérant (médiathèque partagée par le client). */
const RESTRICTED_ALERT_JOB_TYPES = ["upload_media", "delete_media"];

/**
 * Compte gérant (T15c1, liste blanche depuis T15c2). Visible seulement :
 * - une alerte qui concerne un de ses écrans (cible « écran », ou
 *   `details.screenId` d'une alerte de tâche) ;
 * - sans écran, l'alerte d'une tâche de la médiathèque ;
 * - sans écran, l'alerte d'une tâche de campagne ou de diffusion express
 *   (cible « tâche ») dont il voit la campagne ou la diffusion.
 * Toute autre alerte (type inconnu, alerte sans cible ni tâche…) est cachée.
 */
function restrictedAlertCondition(tx: Executor, scope: Scope): SQL | undefined {
  if (!isRestricted(scope)) return undefined;
  const detailScreen = sql`(${alerts.details} ->> 'screenId')`;
  const jobType = sql`(${alerts.details} ->> 'jobType')`;
  const withoutScreen = and(sql`${alerts.targetType} IS DISTINCT FROM 'screen'`, sql`${detailScreen} IS NULL`);
  const visibleSyncJobs = tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        // La tâche visée par l'alerte, lue par sa clé (T37) : sans cette ligne, la base
        // relit toutes les tâches du client pour chaque alerte. Même résultat.
        eq(jobs.id, alerts.targetId),
        eq(jobs.clientId, scope.clientId),
        restrictedSyncJobCondition(tx, scope),
        // Le type annoncé par l'alerte est bien celui de la tâche visée.
        sql`${jobs.type}::text = ${jobType}`,
      ),
    );
  return or(
    and(eq(alerts.targetType, "screen"), restrictedScreenCondition(tx, scope, alerts.targetId)),
    and(
      sql`${alerts.targetType} IS DISTINCT FROM 'screen'`,
      sql`${detailScreen} IS NOT NULL`,
      restrictedScreenCondition(tx, scope, detailScreen),
    ),
    and(withoutScreen, inArray(jobType, RESTRICTED_ALERT_JOB_TYPES)),
    and(
      withoutScreen,
      inArray(jobType, ["sync_campaign", "sync_express"]),
      eq(alerts.targetType, "job"),
      inArray(alerts.targetId, visibleSyncJobs),
    ),
  );
}

/**
 * « Débloquer » un média (T14i) : les alertes « tâche en échec » encore
 * ouvertes des tâches de suppression en échec de ce média, pour ce client
 * (cible = la tâche, voir `openJobFailedAlert` du worker), sont marquées
 * résolues par l'équipe Tevee (`handledByUserId`), à la date du déblocage.
 * À appeler dans la transaction du déblocage. Renvoie le nombre d'alertes fermées.
 */
export async function resolveUnblockedDeleteMediaAlerts(
  tx: Executor,
  clientId: string,
  mediaId: string,
  at: Date,
  handledByUserId: string,
): Promise<number> {
  const failedJobs = tx.select({ id: jobs.id }).from(jobs).where(failedDeleteMediaJobsCondition(clientId, mediaId));
  const rows = await tx
    .update(alerts)
    .set({ resolved: true, resolvedAt: at, handledByUserId })
    .where(
      and(
        eq(alerts.resolved, false),
        eq(alerts.type, JOB_FAILED_ALERT),
        eq(alerts.clientId, clientId),
        eq(alerts.targetType, "job"),
        inArray(alerts.targetId, failedJobs),
      ),
    )
    .returning({ id: alerts.id });
  return rows.length;
}

/** Colonnes renvoyées à tout autre lecteur que la page de l'équipe Tevee. */
const clientColumns = {
  id: alerts.id,
  clientId: alerts.clientId,
  type: alerts.type,
  level: alerts.level,
  resolved: alerts.resolved,
  adminOnly: alerts.adminOnly,
  targetType: alerts.targetType,
  targetId: alerts.targetId,
  details: alerts.details,
  notifiedAt: alerts.notifiedAt,
  createdAt: alerts.createdAt,
  updatedAt: alerts.updatedAt,
  resolvedAt: alerts.resolvedAt,
} satisfies Record<keyof ClientAlert, unknown>;

async function findVisibleAlert(tx: Executor, ctx: AccessContext, id: string): Promise<ClientAlert> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "alerte");
  const [row] = await tx
    .select(clientColumns)
    .from(alerts)
    .where(and(eq(alerts.id, id), visibleCondition(tx, scope)));
  if (!row) throw new NotFoundError("alerte");
  return row;
}

const alertInScope = (tx: Executor, ctx: AccessContext, id: string) =>
  and(eq(alerts.id, id), visibleCondition(tx, resolveScope(ctx)));

function listCondition(tx: Executor, scope: Scope, options: AlertListOptions): SQL | undefined {
  return and(
    visibleCondition(tx, scope),
    options.unresolvedOnly ? eq(alerts.resolved, false) : undefined,
    options.openOrResolvedSince
      ? or(eq(alerts.resolved, false), gte(alerts.resolvedAt, options.openOrResolvedSince))
      : undefined,
    options.type !== undefined ? eq(alerts.type, options.type) : undefined,
  );
}

/**
 * Limite d'affichage (500 alertes) + 1 ligne témoin, lue seulement pour savoir
 * s'il y en a d'autres au-delà de la limite (T14m).
 */
const MAX_ALERT_LIST_LIMIT = 501;
const clampAlertLimit = (limit: number) => Math.min(Math.max(Math.trunc(Number(limit)) || 1, 1), MAX_ALERT_LIST_LIMIT);

export interface AlertListOptions {
  unresolvedOnly?: boolean;
  /** Ouvertes, plus celles résolues depuis cette date (« récentes »). */
  openOrResolvedSince?: Date;
  type?: string;
  /** Nombre maximal de lignes (1 à 501 : limite d'affichage + 1 ligne témoin). */
  limit?: number;
  /** Les plus anciennes d'abord (par défaut : les plus récentes d'abord). */
  oldestFirst?: boolean;
}

/**
 * Alertes. Le client lit celles de son commerce ; la création et la
 * résolution sont faites par le worker (accès système) ou l'équipe Tevee.
 */
export function alertsRepository(db: Database) {
  return {
    /** Alertes visibles dans le périmètre, sans le détail technique (voir `ClientAlert`). */
    async list(ctx: AccessContext, options: AlertListOptions = {}): Promise<ClientAlert[]> {
      const scope = resolveScope(ctx);
      // Type de filtre avec un caractère de contrôle (URL piégée) : aucune alerte, sans requête.
      if (options.type !== undefined && !isPlainFilter(options.type)) return [];
      const query = db
        .select(clientColumns)
        .from(alerts)
        .where(listCondition(db, scope, options))
        .orderBy(desc(alerts.createdAt), desc(alerts.id));
      return options.limit === undefined ? query : query.limit(clampAlertLimit(options.limit));
    },

    /** Équipe Tevee hors de l'espace d'un client : alertes complètes, avec le détail technique. */
    async listForTeam(ctx: AccessContext, options: AlertListOptions = {}): Promise<Alert[]> {
      requireGlobalAdmin(ctx);
      if (options.type !== undefined && !isPlainFilter(options.type)) return [];
      const query = db
        .select()
        .from(alerts)
        .where(listCondition(db, { kind: "all" }, options))
        .orderBy(
          ...(options.oldestFirst ? [asc(alerts.createdAt), asc(alerts.id)] : [desc(alerts.createdAt), desc(alerts.id)]),
        );
      return options.limit === undefined ? query : query.limit(clampAlertLimit(options.limit));
    },

    get(ctx: AccessContext, id: string): Promise<ClientAlert> {
      return findVisibleAlert(db, ctx, id);
    },

    /**
     * L'e-mail de l'alerte ouverte par l'échec de cette tâche est-il vraiment
     * parti (T75b) ? Un oui ou un non, pour ne dire « l'équipe Tevee est
     * prévenue » que si c'est vrai. Tâche d'un autre client : non.
     */
    async jobAlertEmailed(ctx: AccessContext, jobId: string): Promise<boolean> {
      const scope = resolveScope(ctx);
      assertIdentifier(jobId, "tâche");
      const [row] = await db
        .select({ notifiedAt: alerts.notifiedAt })
        .from(alerts)
        .where(
          and(
            visibleCondition(db, scope),
            eq(alerts.type, JOB_FAILED_ALERT),
            eq(alerts.targetType, "job"),
            eq(alerts.targetId, jobId),
          ),
        )
        .orderBy(desc(alerts.createdAt), desc(alerts.id))
        .limit(1);
      return row !== undefined && row.notifiedAt !== null;
    },

    /**
     * Équipe Tevee (hors espace) : nombre d'alertes ouvertes par client
     * (clé `null` : alertes sans client, ex. « Xibo injoignable »).
     */
    async countOpenByClient(ctx: AccessContext): Promise<Map<string | null, number>> {
      requireGlobalAdmin(ctx);
      const rows = await db
        .select({ clientId: alerts.clientId, n: count() })
        .from(alerts)
        .where(eq(alerts.resolved, false))
        .groupBy(alerts.clientId);
      return new Map(rows.map((r) => [r.clientId, Number(r.n)]));
    },

    /**
     * « Marquer comme traitée » : équipe Tevee hors de l'espace d'un client
     * seulement (refusé à un client et à un admin « dans l'espace »). Tracé
     * dans l'audit. Une alerte déjà résolue est renvoyée telle quelle.
     */
    async markHandled(ctx: AccessContext, id: string): Promise<Alert> {
      requireGlobalAdmin(ctx);
      return db.transaction(async (tx) => {
        const existing = await findVisibleAlert(tx, ctx, id);
        // Équipe Tevee hors espace : la ligne complète peut lui être rendue.
        const full = async () => firstOrNotFound(await tx.select().from(alerts).where(eq(alerts.id, id)), "alerte");
        if (existing.resolved) return full();
        const [row] = await tx
          .update(alerts)
          .set({ resolved: true, resolvedAt: new Date(), handledByUserId: ctx.userId })
          .where(and(eq(alerts.id, id), eq(alerts.resolved, false)))
          .returning();
        // Résolue entre-temps (écran revenu…) : rien à tracer.
        if (!row) return full();
        await writeAudit(tx, ctx, {
          action: "alert.handle",
          targetType: "alert",
          targetId: id,
          clientId: existing.clientId,
          details: { type: existing.type },
        });
        return row;
      });
    },

    async create(ctx: AccessContext, input: AlertCreate): Promise<ClientAlert> {
      const scope = requireAdmin(ctx);
      assertOnlyFields(input, ["clientId", "type", "message", "level"]);
      const clientId = ownerForCreate(scope, input.clientId, { nullable: true });
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(alerts).values({ ...input, clientId }).returning(clientColumns);
        await writeAudit(tx, ctx, {
          action: "alert.create",
          targetType: "alert",
          targetId: row!.id,
          clientId,
          details: { type: row!.type },
        });
        return row!;
      });
    },

    async update(ctx: AccessContext, id: string, patch: AlertUpdate): Promise<ClientAlert> {
      return db.transaction(async (tx) => {
        const existing = await findVisibleAlert(tx, ctx, id);
        requireAdmin(ctx);
        assertOnlyFields(patch, ["message", "level", "resolved", "resolvedAt"]);
        const row = firstOrNotFound(
          await tx.update(alerts).set(patch).where(alertInScope(tx, ctx, id)).returning(clientColumns),
          "alerte",
        );
        await writeAudit(tx, ctx, {
          action: "alert.update",
          targetType: "alert",
          targetId: id,
          clientId: existing.clientId,
          details: { ...patch },
        });
        return row;
      });
    },

    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisibleAlert(tx, ctx, id);
        requireAdmin(ctx);
        firstOrNotFound(await tx.delete(alerts).where(alertInScope(tx, ctx, id)).returning(), "alerte");
        await writeAudit(tx, ctx, {
          action: "alert.delete",
          targetType: "alert",
          targetId: id,
          clientId: existing.clientId,
        });
      });
    },
  };
}
