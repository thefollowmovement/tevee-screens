import "server-only";
import { and, count, desc, eq, gte, or, type SQL } from "drizzle-orm";
import type { Database } from "@/server/db";
import { alerts } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  requireGlobalAdmin,
  assertIdentifier,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
  type Scope,
} from "../context";
import { NotFoundError } from "../errors";

export type Alert = typeof alerts.$inferSelect;
type AlertInsert = typeof alerts.$inferInsert;
export type AlertCreate = Pick<AlertInsert, "clientId" | "type" | "message" | "level">;
export type AlertUpdate = Partial<Pick<AlertInsert, "message" | "level" | "resolved" | "resolvedAt">>;

/**
 * Alertes visibles dans le périmètre : celles du client ; dans l'espace d'un
 * client (client ou admin « dans l'espace »), jamais les alertes réservées à
 * l'équipe Tevee (`admin_only`).
 */
function visibleCondition(scope: Scope): SQL | undefined {
  return scope.kind === "all" ? undefined : and(scopeCondition(scope, alerts.clientId), eq(alerts.adminOnly, false));
}

async function findVisibleAlert(tx: Executor, ctx: AccessContext, id: string): Promise<Alert> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "alerte");
  const [row] = await tx
    .select()
    .from(alerts)
    .where(and(eq(alerts.id, id), visibleCondition(scope)));
  if (!row) throw new NotFoundError("alerte");
  return row;
}

const alertInScope = (ctx: AccessContext, id: string) =>
  and(eq(alerts.id, id), visibleCondition(resolveScope(ctx)));

export interface AlertListOptions {
  unresolvedOnly?: boolean;
  /** Ouvertes, plus celles résolues depuis cette date (« récentes »). */
  openOrResolvedSince?: Date;
  type?: string;
  /** Nombre maximal de lignes (1 à 500). */
  limit?: number;
}

/**
 * Alertes. Le client lit celles de son commerce ; la création et la
 * résolution sont faites par le worker (accès système) ou l'équipe Tevee.
 */
export function alertsRepository(db: Database) {
  return {
    async list(ctx: AccessContext, options: AlertListOptions = {}): Promise<Alert[]> {
      const scope = resolveScope(ctx);
      const query = db
        .select()
        .from(alerts)
        .where(
          and(
            visibleCondition(scope),
            options.unresolvedOnly ? eq(alerts.resolved, false) : undefined,
            options.openOrResolvedSince
              ? or(eq(alerts.resolved, false), gte(alerts.resolvedAt, options.openOrResolvedSince))
              : undefined,
            options.type !== undefined ? eq(alerts.type, options.type) : undefined,
          ),
        )
        .orderBy(desc(alerts.createdAt), desc(alerts.id));
      if (options.limit === undefined) return query;
      return query.limit(Math.min(Math.max(Math.trunc(Number(options.limit)) || 1, 1), 500));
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
        if (existing.resolved) return existing;
        const [row] = await tx
          .update(alerts)
          .set({ resolved: true, resolvedAt: new Date(), handledByUserId: ctx.userId })
          .where(and(eq(alerts.id, id), eq(alerts.resolved, false)))
          .returning();
        // Résolue entre-temps (écran revenu…) : rien à tracer.
        if (!row) return findVisibleAlert(tx, ctx, id);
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

    get(ctx: AccessContext, id: string): Promise<Alert> {
      return findVisibleAlert(db, ctx, id);
    },

    async create(ctx: AccessContext, input: AlertCreate): Promise<Alert> {
      const scope = requireAdmin(ctx);
      assertOnlyFields(input, ["clientId", "type", "message", "level"]);
      const clientId = ownerForCreate(scope, input.clientId, { nullable: true });
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(alerts).values({ ...input, clientId }).returning();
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

    async update(ctx: AccessContext, id: string, patch: AlertUpdate): Promise<Alert> {
      return db.transaction(async (tx) => {
        const existing = await findVisibleAlert(tx, ctx, id);
        requireAdmin(ctx);
        assertOnlyFields(patch, ["message", "level", "resolved", "resolvedAt"]);
        const row = firstOrNotFound(
          await tx.update(alerts).set(patch).where(alertInScope(ctx, id)).returning(),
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
        firstOrNotFound(await tx.delete(alerts).where(alertInScope(ctx, id)).returning(), "alerte");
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
