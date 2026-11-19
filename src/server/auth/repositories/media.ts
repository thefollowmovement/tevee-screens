import "server-only";
import { and, asc, desc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import {
  campaignMedia,
  campaigns,
  expressBroadcasts,
  media,
  screenItems,
  screens,
} from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  allowedFields,
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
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
export type MediaUpdate = Partial<
  Pick<MediaInsert, "name" | "thumbnailPath" | "xiboMediaId" | "durationMs" | "width" | "height">
>;

/** Endroit où un média est utilisé (empêche sa suppression). */
export type MediaUsage =
  | { kind: "screen"; id: string; name: string }
  | { kind: "campaign"; id: string; name: string }
  | { kind: "express"; id: string; startsAt: Date; endsAt: Date; status: string };

/** Champs écrits par le serveur (worker, envoi vers Xibo), jamais par un client. */
const SYSTEM_FIELDS = ["xiboMediaId", "thumbnailPath", "durationMs", "width", "height"] as const;

/** Types MIME acceptés, avec le type de média correspondant (voir src/server/media/formats.ts). */
const MIME_KIND: Record<string, Media["type"]> = {
  "image/jpeg": "image",
  "image/png": "image",
  "image/webp": "image",
  "video/mp4": "video",
};

/** Média dont la suppression est en cours : plus aucune nouvelle utilisation. */
export const MEDIA_BEING_DELETED = "Ce média est en cours de suppression.";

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

/**
 * Média que l'on s'apprête à UTILISER (élément d'écran, campagne, diffusion) :
 * visible, et pas en cours de suppression. La ligne est verrouillée en
 * partage (`FOR SHARE`) jusqu'à la fin de la transaction : une demande de
 * suppression concurrente (qui la verrouille en écriture) attend, puis voit
 * la nouvelle utilisation ; inversement, une utilisation qui arrive après la
 * demande lit `deleting_at` déjà renseigné.
 */
export async function findMediaForUse(tx: Executor, ctx: AccessContext, id: string): Promise<Media> {
  const scope = resolveScope(ctx);
  const [row] = await tx
    .select()
    .from(media)
    .where(and(eq(media.id, id), scopeCondition(scope, media.clientId)))
    .for("share");
  if (!row) throw new NotFoundError("média");
  if (row.deletingAt !== null) throw new ValidationError(MEDIA_BEING_DELETED);
  return row;
}

/**
 * Endroits où le média est utilisé : écrans (liste de diffusion), campagnes,
 * diffusions express (y compris terminées : la base les garde et elles
 * empêchent la suppression). Vide = supprimable. Utilisable dans une
 * transaction (le worker l'appelle sous verrou).
 */
export async function findMediaUsage(tx: Executor, ctx: AccessContext, id: string): Promise<MediaUsage[]> {
  const scope = resolveScope(ctx);
  const existing = await findVisibleMedia(tx, ctx, id);
  const screenRows = await tx
    .selectDistinct({ id: screens.id, name: screens.name })
    .from(screenItems)
    .innerJoin(screens, eq(screens.id, screenItems.screenId))
    .where(and(eq(screenItems.mediaId, existing.id), scopeCondition(scope, screens.clientId)))
    .orderBy(asc(screens.name), asc(screens.id));
  const campaignRows = await tx
    .selectDistinct({ id: campaigns.id, name: campaigns.name })
    .from(campaignMedia)
    .innerJoin(campaigns, eq(campaigns.id, campaignMedia.campaignId))
    .where(and(eq(campaignMedia.mediaId, existing.id), scopeCondition(scope, campaigns.clientId)))
    .orderBy(asc(campaigns.name), asc(campaigns.id));
  const expressRows = await tx
    .select({
      id: expressBroadcasts.id,
      startsAt: expressBroadcasts.startsAt,
      endsAt: expressBroadcasts.endsAt,
      status: expressBroadcasts.status,
    })
    .from(expressBroadcasts)
    .where(and(eq(expressBroadcasts.mediaId, existing.id), scopeCondition(scope, expressBroadcasts.clientId)))
    .orderBy(asc(expressBroadcasts.startsAt));
  return [
    ...screenRows.map((r) => ({ kind: "screen" as const, ...r })),
    ...campaignRows.map((r) => ({ kind: "campaign" as const, ...r })),
    ...expressRows.map((r) => ({ kind: "express" as const, ...r })),
  ];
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
      if (!Object.hasOwn(MIME_KIND, input.mimeType) || MIME_KIND[input.mimeType] !== input.type) {
        throw new ValidationError("Format de média non pris en charge.");
      }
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

    /** Endroits où le média est utilisé (voir `findMediaUsage`). Vide = supprimable. */
    usage(ctx: AccessContext, id: string): Promise<MediaUsage[]> {
      return findMediaUsage(db, ctx, id);
    },

    /**
     * Demande de suppression : sous verrou (`FOR UPDATE`), vérifie que le
     * média n'est utilisé nulle part puis le marque « en cours de
     * suppression » (`deleting_at`). Renvoie les endroits d'utilisation (rien
     * n'est marqué s'il y en a).
     */
    async markDeleting(ctx: AccessContext, id: string): Promise<MediaUsage[]> {
      return db.transaction(async (tx) => {
        const scope = resolveScope(ctx);
        const [row] = await tx
          .select()
          .from(media)
          .where(and(eq(media.id, id), scopeCondition(scope, media.clientId)))
          .for("update");
        if (!row) throw new NotFoundError("média");
        const usage = await findMediaUsage(tx, ctx, id);
        if (usage.length > 0 || row.deletingAt !== null) return usage;
        await tx
          .update(media)
          .set({ deletingAt: new Date() })
          .where(and(eq(media.id, id), scopeCondition(scope, media.clientId)));
        await writeAudit(tx, ctx, {
          action: "media.delete_requested",
          targetType: "media",
          targetId: id,
          clientId: row.clientId,
          details: { name: row.name },
        });
        return [];
      });
    },

    /** Annule l'état « en cours de suppression » (la tâche n'a pas pu être créée). */
    async unmarkDeleting(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisibleMedia(tx, ctx, id);
        if (existing.deletingAt === null) return;
        await tx
          .update(media)
          .set({ deletingAt: null })
          .where(and(eq(media.id, id), scopeCondition(resolveScope(ctx), media.clientId)));
        await writeAudit(tx, ctx, {
          action: "media.delete_cancelled",
          targetType: "media",
          targetId: id,
          clientId: existing.clientId,
          details: { name: existing.name },
        });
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
