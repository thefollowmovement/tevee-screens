import "server-only";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { expressBroadcastScreens, expressBroadcasts } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  allowedFields,
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  assertIdentifier,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
  type WithOptionalClient,
} from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { assertMediaOwnedBy, assertScreensOwnedBy } from "./ownership";

export type ExpressBroadcast = typeof expressBroadcasts.$inferSelect;
type ExpressInsert = typeof expressBroadcasts.$inferInsert;
export type ExpressBroadcastCreate = WithOptionalClient<
  Omit<ExpressInsert, "id" | "createdAt" | "updatedAt">
> & {
  screenIds: string[];
};
export type ExpressBroadcastUpdate = Partial<
  Pick<ExpressInsert, "startsAt" | "endsAt" | "status" | "xiboEventId">
>;

async function findVisibleBroadcast(
  tx: Executor,
  ctx: AccessContext,
  id: string,
): Promise<ExpressBroadcast> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "diffusion express");
  const [row] = await tx
    .select()
    .from(expressBroadcasts)
    .where(and(eq(expressBroadcasts.id, id), scopeCondition(scope, expressBroadcasts.clientId)));
  if (!row) throw new NotFoundError("diffusion express");
  return row;
}

const broadcastInScope = (ctx: AccessContext, id: string) =>
  and(eq(expressBroadcasts.id, id), scopeCondition(resolveScope(ctx), expressBroadcasts.clientId));

/**
 * Diffusions express. Le statut suit ce que Xibo a réellement fait : il est
 * écrit par le worker ou l'équipe Tevee. Un client crée une diffusion
 * « en attente » et peut seulement l'annuler (`cancelled`).
 */
export function expressBroadcastsRepository(db: Database) {
  return {
    async list(ctx: AccessContext): Promise<ExpressBroadcast[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(expressBroadcasts)
        .where(scopeCondition(scope, expressBroadcasts.clientId))
        .orderBy(desc(expressBroadcasts.startsAt));
    },

    get(ctx: AccessContext, id: string): Promise<ExpressBroadcast> {
      return findVisibleBroadcast(db, ctx, id);
    },

    /** Le média et les écrans doivent appartenir au client de la diffusion. */
    async create(ctx: AccessContext, input: ExpressBroadcastCreate): Promise<ExpressBroadcast> {
      const scope = resolveScope(ctx);
      assertOnlyFields(
        input,
        allowedFields(
          ctx,
          ["clientId", "mediaId", "startsAt", "endsAt", "status", "screenIds"],
          ["xiboEventId"],
        ),
      );
      if (ctx.role !== "admin" && input.status !== undefined && input.status !== "pending") {
        throw new AccessDeniedError("Une nouvelle diffusion démarre toujours « en attente ».");
      }
      const clientId = ownerForCreate(scope, input.clientId, { nullable: false })!;
      const { screenIds, ...values } = input;
      return db.transaction(async (tx) => {
        await assertMediaOwnedBy(tx, ctx, clientId, [values.mediaId]);
        await assertScreensOwnedBy(tx, ctx, clientId, screenIds);
        const [row] = await tx
          .insert(expressBroadcasts)
          .values({
            ...values,
            clientId,
            status: ctx.role === "admin" ? values.status : "pending",
          })
          .returning();
        if (screenIds.length > 0) {
          await tx
            .insert(expressBroadcastScreens)
            .values(screenIds.map((screenId) => ({ broadcastId: row!.id, screenId })));
        }
        await writeAudit(tx, ctx, {
          action: "express.create",
          targetType: "express_broadcast",
          targetId: row!.id,
          clientId,
          details: { mediaId: values.mediaId, screenIds, startsAt: row!.startsAt, endsAt: row!.endsAt },
        });
        return row!;
      });
    },

    async listScreens(ctx: AccessContext, id: string): Promise<string[]> {
      await findVisibleBroadcast(db, ctx, id);
      const rows = await db
        .select({ screenId: expressBroadcastScreens.screenId })
        .from(expressBroadcastScreens)
        .where(eq(expressBroadcastScreens.broadcastId, id));
      return rows.map((r) => r.screenId);
    },

    async update(
      ctx: AccessContext,
      id: string,
      patch: ExpressBroadcastUpdate,
    ): Promise<ExpressBroadcast> {
      return db.transaction(async (tx) => {
        const existing = await findVisibleBroadcast(tx, ctx, id);
        assertOnlyFields(patch, allowedFields(ctx, ["startsAt", "endsAt", "status"], ["xiboEventId"]));
        if (ctx.role !== "admin" && patch.status !== undefined && patch.status !== "cancelled") {
          throw new AccessDeniedError("Vous pouvez seulement annuler une diffusion.");
        }
        const row = firstOrNotFound(
          await tx.update(expressBroadcasts).set(patch).where(broadcastInScope(ctx, id)).returning(),
          "diffusion express",
        );
        await writeAudit(tx, ctx, {
          action: "express.update",
          targetType: "express_broadcast",
          targetId: id,
          clientId: existing.clientId,
          details: { ...patch },
        });
        return row;
      });
    },

    /** Refusé tant qu'un événement Xibo est enregistré : il faut d'abord le retirer de Xibo. */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisibleBroadcast(tx, ctx, id);
        if (existing.xiboEventId !== null) {
          throw new ValidationError(
            "Cette diffusion est encore programmée dans Xibo : annulez-la d'abord.",
          );
        }
        firstOrNotFound(
          await tx.delete(expressBroadcasts).where(broadcastInScope(ctx, id)).returning(),
          "diffusion express",
        );
        await writeAudit(tx, ctx, {
          action: "express.delete",
          targetType: "express_broadcast",
          targetId: id,
          clientId: existing.clientId,
        });
      });
    },
  };
}
