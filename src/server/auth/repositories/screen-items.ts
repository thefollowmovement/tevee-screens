import "server-only";
import { asc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { screenItems } from "@/server/db/schema";
import { writeAudit } from "../audit";
import { allowedFields, assertOnlyFields, type AccessContext, type Executor } from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { findVisibleMedia } from "./media";
import { findVisibleScreen, type Screen } from "./screens";

export type ScreenItem = typeof screenItems.$inferSelect;
type ScreenItemInsert = typeof screenItems.$inferInsert;
export type ScreenItemCreate = Omit<
  ScreenItemInsert,
  "id" | "screenId" | "createdAt" | "updatedAt"
>;
export type ScreenItemUpdate = Partial<Omit<ScreenItemCreate, "mediaId">>;

const ITEM_FIELDS = ["position", "durationSeconds", "fromAt", "toAt"] as const;

/** Élément visible = élément d'un écran visible. Renvoie aussi l'écran. */
async function findVisibleItem(
  tx: Executor,
  ctx: AccessContext,
  itemId: string,
): Promise<{ item: ScreenItem; screen: Screen }> {
  const [item] = await tx.select().from(screenItems).where(eq(screenItems.id, itemId));
  if (!item) throw new NotFoundError("élément");
  try {
    return { item, screen: await findVisibleScreen(tx, ctx, item.screenId) };
  } catch (error) {
    if (error instanceof NotFoundError) throw new NotFoundError("élément");
    throw error;
  }
}

/**
 * « Ce qui passe sur cet écran ». Chaque opération vérifie d'abord que l'écran
 * parent est dans le périmètre ; un média ajouté doit appartenir au même client
 * que l'écran.
 */
export function screenItemsRepository(db: Database) {
  return {
    async list(ctx: AccessContext, screenId: string): Promise<ScreenItem[]> {
      await findVisibleScreen(db, ctx, screenId);
      return db
        .select()
        .from(screenItems)
        .where(eq(screenItems.screenId, screenId))
        .orderBy(asc(screenItems.position));
    },

    async get(ctx: AccessContext, itemId: string): Promise<ScreenItem> {
      return (await findVisibleItem(db, ctx, itemId)).item;
    },

    async add(ctx: AccessContext, screenId: string, input: ScreenItemCreate): Promise<ScreenItem> {
      const screen = await findVisibleScreen(db, ctx, screenId);
      assertOnlyFields(input, allowedFields(ctx, ["mediaId", ...ITEM_FIELDS], ["xiboWidgetId"]));
      if (!screen.clientId) {
        throw new ValidationError("Cet écran n'est attribué à aucun client.");
      }
      const item = await findVisibleMedia(db, ctx, input.mediaId);
      if (item.clientId !== screen.clientId) {
        throw new AccessDeniedError("Ce média n'appartient pas au client de cet écran.");
      }
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(screenItems)
          .values({ ...input, screenId })
          .returning();
        await writeAudit(tx, ctx, {
          action: "screen_item.add",
          targetType: "screen",
          targetId: screenId,
          clientId: screen.clientId,
          details: { itemId: row!.id, mediaId: input.mediaId, position: input.position },
        });
        return row!;
      });
    },

    async update(ctx: AccessContext, itemId: string, patch: ScreenItemUpdate): Promise<ScreenItem> {
      const { screen } = await findVisibleItem(db, ctx, itemId);
      assertOnlyFields(patch, allowedFields(ctx, ITEM_FIELDS, ["xiboWidgetId"]));
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(screenItems)
          .set(patch)
          .where(eq(screenItems.id, itemId))
          .returning();
        await writeAudit(tx, ctx, {
          action: "screen_item.update",
          targetType: "screen",
          targetId: screen.id,
          clientId: screen.clientId,
          details: { itemId, ...patch },
        });
        return row!;
      });
    },

    async remove(ctx: AccessContext, itemId: string): Promise<void> {
      const { item, screen } = await findVisibleItem(db, ctx, itemId);
      await db.transaction(async (tx) => {
        await tx.delete(screenItems).where(eq(screenItems.id, itemId));
        await writeAudit(tx, ctx, {
          action: "screen_item.remove",
          targetType: "screen",
          targetId: screen.id,
          clientId: screen.clientId,
          details: { itemId, mediaId: item.mediaId },
        });
      });
    },
  };
}
