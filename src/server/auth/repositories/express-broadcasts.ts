import "server-only";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { expressBroadcastScreens, expressBroadcasts } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  allowedFields,
  assertOnlyFields,
  ownerForCreate,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
  type WithOptionalClient,
} from "../context";
import { NotFoundError } from "../errors";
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
  const [row] = await tx
    .select()
    .from(expressBroadcasts)
    .where(and(eq(expressBroadcasts.id, id), scopeCondition(scope, expressBroadcasts.clientId)));
  if (!row) throw new NotFoundError("diffusion express");
  return row;
}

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
      const clientId = ownerForCreate(scope, input.clientId, { nullable: false })!;
      const { screenIds, ...values } = input;
      await assertMediaOwnedBy(db, ctx, clientId, [values.mediaId]);
      await assertScreensOwnedBy(db, ctx, clientId, screenIds);
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(expressBroadcasts)
          .values({ ...values, clientId })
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
      const existing = await findVisibleBroadcast(db, ctx, id);
      assertOnlyFields(patch, allowedFields(ctx, ["startsAt", "endsAt", "status"], ["xiboEventId"]));
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(expressBroadcasts)
          .set(patch)
          .where(eq(expressBroadcasts.id, id))
          .returning();
        await writeAudit(tx, ctx, {
          action: "express.update",
          targetType: "express_broadcast",
          targetId: id,
          clientId: existing.clientId,
          details: { ...patch },
        });
        return row!;
      });
    },

    async delete(ctx: AccessContext, id: string): Promise<void> {
      const existing = await findVisibleBroadcast(db, ctx, id);
      await db.transaction(async (tx) => {
        await tx.delete(expressBroadcasts).where(eq(expressBroadcasts.id, id));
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
