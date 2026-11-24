import "server-only";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Database } from "@/server/db";
import { screenItems, screens } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  allowedFields,
  assertIdentifier,
  assertOnlyFields,
  firstOrNotFound,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { findMediaForUse } from "./media";
import { findVisibleScreen, type Screen } from "./screens";

export type ScreenItem = typeof screenItems.$inferSelect;
type ScreenItemInsert = typeof screenItems.$inferInsert;
export type ScreenItemCreate = Omit<
  ScreenItemInsert,
  "id" | "screenId" | "createdAt" | "updatedAt"
>;
export type ScreenItemUpdate = Partial<Omit<ScreenItemCreate, "mediaId">>;

const ITEM_FIELDS = ["position", "durationSeconds", "fromAt", "toAt"] as const;

/** Durée d'affichage maximale d'un élément (24 h). */
export const MAX_ITEM_DURATION_SECONDS = 86_400;

/**
 * Dernier instant accepté pour une période : 1er janvier 2038 à minuit, heure
 * de Paris (= fin du 31 décembre 2037). Xibo stocke les dates des éléments en
 * secondes Unix sur 32 bits (limite 2147483647, 19 janvier 2038) : au-delà,
 * la date ne serait pas enregistrée telle quelle.
 */
export const MAX_ITEM_DATE = new Date("2038-01-01T00:00:00+01:00");

/** Durée et période lisibles avant d'écrire (sinon erreur de base peu claire). */
function assertItemValues(values: { durationSeconds?: number | null; fromAt?: Date | null; toAt?: Date | null }): void {
  const { durationSeconds, fromAt, toAt } = values;
  if (
    durationSeconds !== undefined &&
    durationSeconds !== null &&
    (!Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > MAX_ITEM_DURATION_SECONDS)
  ) {
    throw new ValidationError("La durée doit être un nombre entier de secondes, entre 1 seconde et 24 heures.");
  }
  for (const date of [fromAt, toAt]) {
    if (date !== undefined && date !== null && (!(date instanceof Date) || Number.isNaN(date.getTime()))) {
      throw new ValidationError("Date de la période d'affichage invalide.");
    }
  }
  for (const date of [fromAt, toAt]) {
    if (date && date.getTime() > MAX_ITEM_DATE.getTime()) {
      throw new ValidationError("Les dates de la période d'affichage doivent être au plus tard le 31 décembre 2037.");
    }
  }
  if (fromAt && toAt && toAt.getTime() <= fromAt.getTime()) {
    throw new ValidationError("La fin de la période d'affichage doit être après son début.");
  }
}

/** Élément visible = élément d'un écran visible. Renvoie aussi l'écran. */
async function findVisibleItem(
  tx: Executor,
  ctx: AccessContext,
  itemId: string,
): Promise<{ item: ScreenItem; screen: Screen }> {
  resolveScope(ctx);
  assertIdentifier(itemId, "élément");
  const [item] = await tx.select().from(screenItems).where(eq(screenItems.id, itemId));
  if (!item) throw new NotFoundError("élément");
  try {
    return { item, screen: await findVisibleScreen(tx, ctx, item.screenId) };
  } catch (error) {
    if (error instanceof NotFoundError) throw new NotFoundError("élément");
    throw error;
  }
}

/** Condition « l'élément est sur un écran du périmètre » (pour le WHERE des écritures). */
function itemInScope(tx: Executor, ctx: AccessContext) {
  const condition = scopeCondition(resolveScope(ctx), screens.clientId);
  if (!condition) return undefined;
  return inArray(screenItems.screenId, tx.select({ id: screens.id }).from(screens).where(condition));
}

/**
 * « Ce qui passe sur cet écran ». Chaque opération vérifie d'abord que l'écran
 * parent est dans le périmètre ; un média ajouté doit appartenir au même client
 * que l'écran. Retirer un élément qui a déjà un widget Xibo est permis : c'est
 * une modification du brouillon, que la publication (T08) répercute dans Xibo.
 */
export function screenItemsRepository(db: Database) {
  return {
    async list(ctx: AccessContext, screenId: string): Promise<ScreenItem[]> {
      await findVisibleScreen(db, ctx, screenId);
      return db
        .select()
        .from(screenItems)
        .where(eq(screenItems.screenId, screenId))
        .orderBy(asc(screenItems.position), asc(screenItems.createdAt), asc(screenItems.id));
    },

    async get(ctx: AccessContext, itemId: string): Promise<ScreenItem> {
      return (await findVisibleItem(db, ctx, itemId)).item;
    },

    async add(ctx: AccessContext, screenId: string, input: ScreenItemCreate): Promise<ScreenItem> {
      return db.transaction(async (tx) => {
        const screen = await findVisibleScreen(tx, ctx, screenId);
        assertOnlyFields(input, allowedFields(ctx, ["mediaId", ...ITEM_FIELDS], ["xiboWidgetId"]));
        assertItemValues(input);
        if (!screen.clientId) {
          throw new ValidationError("Cet écran n'est attribué à aucun client.");
        }
        // Refusé si le média est en cours de suppression (ligne verrouillée en partage).
        const item = await findMediaForUse(tx, ctx, input.mediaId);
        if (item.clientId !== screen.clientId) {
          throw new AccessDeniedError("Ce média n'appartient pas au client de cet écran.");
        }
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
      return db.transaction(async (tx) => {
        const { item, screen } = await findVisibleItem(tx, ctx, itemId);
        assertOnlyFields(patch, allowedFields(ctx, ITEM_FIELDS, ["xiboWidgetId"]));
        assertItemValues({
          durationSeconds: patch.durationSeconds,
          fromAt: patch.fromAt === undefined ? item.fromAt : patch.fromAt,
          toAt: patch.toAt === undefined ? item.toAt : patch.toAt,
        });
        const row = firstOrNotFound(
          await tx
            .update(screenItems)
            .set(patch)
            .where(and(eq(screenItems.id, itemId), itemInScope(tx, ctx)))
            .returning(),
          "élément",
        );
        await writeAudit(tx, ctx, {
          action: "screen_item.update",
          targetType: "screen",
          targetId: screen.id,
          clientId: screen.clientId,
          details: { itemId, ...patch },
        });
        return row;
      });
    },

    /**
     * Nouvel ordre de « ce qui passe sur cet écran » : `itemIds` doit contenir
     * TOUS les éléments de l'écran, chacun une fois (sinon refus : une liste
     * périmée, affichée avant un ajout ailleurs, ne doit rien perdre).
     */
    async reorder(ctx: AccessContext, screenId: string, itemIds: readonly string[]): Promise<ScreenItem[]> {
      return db.transaction(async (tx) => {
        const screen = await findVisibleScreen(tx, ctx, screenId);
        if (!Array.isArray(itemIds)) throw new ValidationError("Ordre invalide.");
        for (const id of itemIds) assertIdentifier(id, "élément");
        const current = await tx
          .select()
          .from(screenItems)
          .where(eq(screenItems.screenId, screenId))
          .orderBy(asc(screenItems.position), asc(screenItems.createdAt), asc(screenItems.id))
          .for("update");
        const known = new Set(current.map((i) => i.id));
        if (
          new Set(itemIds).size !== itemIds.length ||
          itemIds.length !== current.length ||
          itemIds.some((id) => !known.has(id))
        ) {
          throw new ValidationError(
            "La liste a changé entre-temps (élément ajouté ou retiré ailleurs) : rechargez la page puis recommencez.",
          );
        }
        for (const [position, id] of itemIds.entries()) {
          await tx
            .update(screenItems)
            .set({ position })
            .where(and(eq(screenItems.id, id), eq(screenItems.screenId, screenId), itemInScope(tx, ctx)));
        }
        await writeAudit(tx, ctx, {
          action: "screen_item.reorder",
          targetType: "screen",
          targetId: screenId,
          clientId: screen.clientId,
          details: { itemIds: [...itemIds] },
        });
        return tx
          .select()
          .from(screenItems)
          .where(eq(screenItems.screenId, screenId))
          .orderBy(asc(screenItems.position), asc(screenItems.createdAt), asc(screenItems.id));
      });
    },

    async remove(ctx: AccessContext, itemId: string): Promise<void> {
      await db.transaction(async (tx) => {
        const { item, screen } = await findVisibleItem(tx, ctx, itemId);
        firstOrNotFound(
          await tx
            .delete(screenItems)
            .where(and(eq(screenItems.id, itemId), itemInScope(tx, ctx)))
            .returning(),
          "élément",
        );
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
