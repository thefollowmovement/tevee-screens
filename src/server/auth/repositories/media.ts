import "server-only";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { media } from "@/server/db/schema";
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

export type Media = typeof media.$inferSelect;
type MediaInsert = typeof media.$inferInsert;
export type MediaCreate = WithOptionalClient<Omit<MediaInsert, "id" | "createdAt" | "updatedAt">>;
export type MediaUpdate = Partial<Pick<MediaInsert, "name" | "thumbnailPath" | "xiboMediaId">>;

/** Média visible dans le périmètre du contexte, sinon NotFoundError. */
export async function findVisibleMedia(
  tx: Executor,
  ctx: AccessContext,
  id: string,
): Promise<Media> {
  const scope = resolveScope(ctx);
  const [row] = await tx
    .select()
    .from(media)
    .where(and(eq(media.id, id), scopeCondition(scope, media.clientId)));
  if (!row) throw new NotFoundError("média");
  return row;
}

export function mediaRepository(db: Database) {
  return {
    async list(ctx: AccessContext): Promise<Media[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(media)
        .where(scopeCondition(scope, media.clientId))
        .orderBy(desc(media.createdAt));
    },

    get(ctx: AccessContext, id: string): Promise<Media> {
      return findVisibleMedia(db, ctx, id);
    },

    async create(ctx: AccessContext, input: MediaCreate): Promise<Media> {
      const scope = resolveScope(ctx);
      assertOnlyFields(
        input,
        allowedFields(
          ctx,
          ["clientId", "name", "type", "sizeBytes", "mimeType", "thumbnailPath"],
          ["xiboMediaId"],
        ),
      );
      const clientId = ownerForCreate(scope, input.clientId, { nullable: false })!;
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(media).values({ ...input, clientId }).returning();
        await writeAudit(tx, ctx, {
          action: "media.create",
          targetType: "media",
          targetId: row!.id,
          clientId,
          details: { name: row!.name, type: row!.type },
        });
        return row!;
      });
    },

    async update(ctx: AccessContext, id: string, patch: MediaUpdate): Promise<Media> {
      const existing = await findVisibleMedia(db, ctx, id);
      assertOnlyFields(patch, allowedFields(ctx, ["name", "thumbnailPath"], ["xiboMediaId"]));
      return db.transaction(async (tx) => {
        const [row] = await tx.update(media).set(patch).where(eq(media.id, id)).returning();
        await writeAudit(tx, ctx, {
          action: "media.update",
          targetType: "media",
          targetId: id,
          clientId: existing.clientId,
          details: { ...patch },
        });
        return row!;
      });
    },

    /** Refusé par la base si le média est encore utilisé (écran, campagne, diffusion). */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      const existing = await findVisibleMedia(db, ctx, id);
      await db.transaction(async (tx) => {
        await tx.delete(media).where(eq(media.id, id));
        await writeAudit(tx, ctx, {
          action: "media.delete",
          targetType: "media",
          targetId: id,
          clientId: existing.clientId,
          details: { name: existing.name },
        });
      });
    },
  };
}
