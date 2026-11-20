import "server-only";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { alerts } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  assertIdentifier,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { NotFoundError } from "../errors";

export type Alert = typeof alerts.$inferSelect;
type AlertInsert = typeof alerts.$inferInsert;
export type AlertCreate = Pick<AlertInsert, "clientId" | "type" | "message" | "level">;
export type AlertUpdate = Partial<Pick<AlertInsert, "message" | "level" | "resolved" | "resolvedAt">>;

async function findVisibleAlert(tx: Executor, ctx: AccessContext, id: string): Promise<Alert> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "alerte");
  const [row] = await tx
    .select()
    .from(alerts)
    .where(and(eq(alerts.id, id), scopeCondition(scope, alerts.clientId)));
  if (!row) throw new NotFoundError("alerte");
  return row;
}

const alertInScope = (ctx: AccessContext, id: string) =>
  and(eq(alerts.id, id), scopeCondition(resolveScope(ctx), alerts.clientId));

/**
 * Alertes. Le client lit celles de son commerce ; la création et la
 * résolution sont faites par le worker (accès système) ou l'équipe Tevee.
 */
export function alertsRepository(db: Database) {
  return {
    async list(ctx: AccessContext, options: { unresolvedOnly?: boolean } = {}): Promise<Alert[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(alerts)
        .where(
          and(
            scopeCondition(scope, alerts.clientId),
            options.unresolvedOnly ? eq(alerts.resolved, false) : undefined,
          ),
        )
        .orderBy(desc(alerts.createdAt));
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
