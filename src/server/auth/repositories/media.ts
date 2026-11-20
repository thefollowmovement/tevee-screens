import "server-only";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { media } from "@/server/db/schema";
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
import { NotFoundError, ValidationError } from "../errors";

export type Media = typeof media.$inferSelect;
type MediaInsert = typeof media.$inferInsert;
export type MediaCreate = WithOptionalClient<Omit<MediaInsert, "id" | "createdAt" | "updatedAt">>;
export type MediaUpdate = Partial<Pick<MediaInsert, "name" | "thumbnailPath" | "xiboMediaId">>;

/** Champs écrits par le serveur (worker, envoi vers Xibo), jamais par un client. */
const SYSTEM_FIELDS = ["xiboMediaId", "thumbnailPath"] as const;

/** Média visible dans le périmètre du contexte, sinon NotFoundError. */
export async function findVisibleMedia(
  tx: Executor,
  ctx: AccessContext,
  id: string,
): Promise<Media> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "média");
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
        allowedFields(ctx, ["clientId", "name", "type", "sizeBytes", "mimeType"], SYSTEM_FIELDS),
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
      return db.transaction(async (tx) => {
        const existing = await findVisibleMedia(tx, ctx, id);
        assertOnlyFields(patch, allowedFields(ctx, ["name"], SYSTEM_FIELDS));
        const row = firstOrNotFound(
          await tx
            .update(media)
            .set(patch)
            .where(and(eq(media.id, id), scopeCondition(resolveScope(ctx), media.clientId)))
            .returning(),
          "média",
        );
        await writeAudit(tx, ctx, {
          action: "media.update",
          targetType: "media",
          targetId: id,
          clientId: existing.clientId,
          details: { ...patch },
        });
        return row;
      });
    },

    /**
     * Refusé tant que le média est dans la médiathèque Xibo (`xiboMediaId`
     * renseigné : il faut d'abord l'y supprimer), et par la base s'il est encore
     * utilisé (écran, campagne, diffusion).
     */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisibleMedia(tx, ctx, id);
        if (existing.xiboMediaId !== null) {
          throw new ValidationError(
            "Ce média est encore dans Xibo : il doit d'abord y être supprimé.",
          );
        }
        firstOrNotFound(
          await tx
            .delete(media)
            .where(and(eq(media.id, id), scopeCondition(resolveScope(ctx), media.clientId)))
            .returning(),
          "média",
        );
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
