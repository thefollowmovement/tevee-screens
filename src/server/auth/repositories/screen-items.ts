import "server-only";
import { and, asc, count, eq, inArray } from "drizzle-orm";
import type { Database } from "@/server/db";
import { media, screenItems, screens } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  allowedFields,
  assertIdentifier,
  assertOnlyFields,
  firstOrNotFound,
  resolveScope,
  type AccessContext,
  type Executor,
} from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { periodDateRefusalRef } from "../period-limits";
import { findMediaForUse } from "./media";
import { screenScopeCondition } from "./screen-scope";
import { findVisibleScreen, lockVisibleScreen, type Screen } from "./screens";

export type ScreenItem = typeof screenItems.$inferSelect;
type ScreenItemInsert = typeof screenItems.$inferInsert;
export type ScreenItemCreate = Omit<
  ScreenItemInsert,
  "id" | "screenId" | "createdAt" | "updatedAt" | "settingsUpdatedAt"
>;
export type ScreenItemUpdate = Partial<Omit<ScreenItemCreate, "mediaId">>;

const ITEM_FIELDS = ["position", "durationSeconds", "fromAt", "toAt"] as const;

/** Durée d'affichage maximale d'un élément (24 h). */
export const MAX_ITEM_DURATION_SECONDS = 86_400;

/** Résultat de « Annuler les modifications » (`restorePublished`). */
export interface RestoreResult {
  items: ScreenItem[];
  /** Rien n'avait jamais été publié sur cet écran (liste vidée). */
  neverPublished: boolean;
  /**
   * Éléments publiés qui n'ont pas pu être remis : média supprimé de la
   * médiathèque (`name` nul) ou en cours de suppression.
   */
  unavailable: { mediaId: string; name: string | null }[];
}

/** Durée et période lisibles avant d'écrire (sinon erreur de base peu claire). */
function assertItemValues(values: { durationSeconds?: number | null; fromAt?: Date | null; toAt?: Date | null }): void {
  const { durationSeconds, fromAt, toAt } = values;
  if (
    durationSeconds !== undefined &&
    durationSeconds !== null &&
    (!Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > MAX_ITEM_DURATION_SECONDS)
  ) {
    throw new ValidationError({ key: "editor.durationOutOfRange" });
  }
  for (const date of [fromAt, toAt]) {
    if (date !== undefined && date !== null && (!(date instanceof Date) || Number.isNaN(date.getTime()))) {
      throw new ValidationError({ key: "period.invalidDate" });
    }
  }
  // Entre le 01/01/2000 00:00 et le 31/12/2037 23:59 (heure de Paris), voir period-limits.ts.
  for (const date of [fromAt, toAt]) {
    const refusal = date ? periodDateRefusalRef(date) : null;
    if (refusal) throw new ValidationError(refusal);
  }
  if (fromAt && toAt && toAt.getTime() <= fromAt.getTime()) {
    throw new ValidationError({ key: "period.endBeforeStart" });
  }
}

/** L'écriture touche-t-elle un réglage visible (durée, période) ? */
function touchesSettings(patch: ScreenItemUpdate): boolean {
  return patch.durationSeconds !== undefined || patch.fromAt !== undefined || patch.toAt !== undefined;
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

/** Média publié de l'élément `itemId` dans l'instantané (`undefined` s'il n'y est pas). */
function keepMedia(published: readonly { itemId: string; mediaId: string }[], itemId: string): string | undefined {
  return published.find((p) => p.itemId === itemId)?.mediaId;
}

/** Condition « l'élément est sur un écran du périmètre » (pour le WHERE des écritures). */
/** Insère un élément dans une transaction (écran déjà lu dans le périmètre). */
async function insertItem(tx: Executor, ctx: AccessContext, screen: Screen, input: ScreenItemCreate): Promise<ScreenItem> {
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
    .values({ ...input, screenId: screen.id })
    .returning();
  await writeAudit(tx, ctx, {
    action: "screen_item.add",
    targetType: "screen",
    targetId: screen.id,
    clientId: screen.clientId,
    details: { itemId: row!.id, mediaId: input.mediaId, position: input.position },
  });
  return row!;
}

function itemInScope(tx: Executor, ctx: AccessContext) {
  const condition = screenScopeCondition(resolveScope(ctx));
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

    /**
     * Nombre d'éléments de chaque écran du périmètre, en une seule requête
     * (T37, page « Mes écrans »). Un écran vide est absent du résultat ; un
     * écran hors périmètre n'y est jamais.
     */
    async countByScreen(ctx: AccessContext): Promise<Map<string, number>> {
      const scope = resolveScope(ctx);
      const rows = await db
        .select({ screenId: screenItems.screenId, n: count() })
        .from(screenItems)
        .innerJoin(screens, eq(screens.id, screenItems.screenId))
        .where(screenScopeCondition(scope))
        .groupBy(screenItems.screenId);
      return new Map(rows.map((r) => [r.screenId, Number(r.n)]));
    },

    async get(ctx: AccessContext, itemId: string): Promise<ScreenItem> {
      return (await findVisibleItem(db, ctx, itemId)).item;
    },

    async add(ctx: AccessContext, screenId: string, input: ScreenItemCreate): Promise<ScreenItem> {
      return db.transaction(async (tx) => insertItem(tx, ctx, await findVisibleScreen(tx, ctx, screenId), input));
    },

    /**
     * Dépôt d'un fichier (T08d) : ajoute le média à la fin de la liste de
     * l'écran SAUF s'il y est déjà (`added: false`, élément existant). La ligne
     * de l'écran est verrouillée : deux appels simultanés (deux onglets, réponse
     * perdue puis rejouée) n'ajoutent le média qu'une fois.
     */
    async addOnce(ctx: AccessContext, screenId: string, mediaId: string): Promise<{ item: ScreenItem; added: boolean }> {
      return db.transaction(async (tx) => {
        const screen = await lockVisibleScreen(tx, ctx, screenId);
        assertIdentifier(mediaId, "média");
        const current = await tx.select().from(screenItems).where(eq(screenItems.screenId, screenId));
        const existing = current.find((i) => i.mediaId === mediaId);
        if (existing) {
          // Même périmètre que l'ajout : le média doit être visible (sinon « introuvable »).
          await findMediaForUse(tx, ctx, mediaId);
          return { item: existing, added: false };
        }
        const position = current.reduce((max, i) => Math.max(max, i.position + 1), 0);
        return { item: await insertItem(tx, ctx, screen, { mediaId, position }), added: true };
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
            .set(touchesSettings(patch) ? { ...patch, settingsUpdatedAt: new Date() } : patch)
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

    /**
     * « Annuler les modifications » : remet la liste de l'écran exactement
     * comme à la dernière publication (`screens.published_items`) — mêmes
     * éléments (mêmes identifiants), même ordre, mêmes durées et périodes ;
     * liste vide si rien n'a jamais été publié. Un élément encore présent
     * garde son widget connu ; un élément retiré depuis est recréé avec son
     * identifiant. Un média publié qui n'est plus utilisable (supprimé, en
     * cours de suppression, ou d'un autre client) n'est pas remis : il est
     * renvoyé dans `unavailable`. Le tout dans une transaction, ligne de
     * l'écran verrouillée (le worker écrit `published_items` sur cette ligne).
     */
    async restorePublished(ctx: AccessContext, screenId: string): Promise<RestoreResult> {
      return db.transaction(async (tx) => {
        resolveScope(ctx);
        assertIdentifier(screenId, "écran");
        const screen = await lockVisibleScreen(tx, ctx, screenId);
        if (!screen.clientId) throw new ValidationError("Cet écran n'est attribué à aucun client.");
        const current = await tx
          .select()
          .from(screenItems)
          .where(eq(screenItems.screenId, screenId))
          .orderBy(asc(screenItems.position), asc(screenItems.createdAt), asc(screenItems.id))
          .for("update");
        const published = screen.publishedItems ?? [];
        const mediaIds = [...new Set(published.map((p) => p.mediaId))];
        // Médias du client de l'écran, verrouillés en partage (pas de
        // suppression qui démarre pendant la remise en place).
        const mediaRows =
          mediaIds.length === 0
            ? []
            : await tx
                .select({ id: media.id, name: media.name, deletingAt: media.deletingAt })
                .from(media)
                .where(and(inArray(media.id, mediaIds), eq(media.clientId, screen.clientId)))
                .for("share");
        const mediaById = new Map(mediaRows.map((m) => [m.id, m]));
        const keep = published.filter((p) => mediaById.get(p.mediaId)?.deletingAt === null);
        const unavailable = published
          .filter((p) => mediaById.get(p.mediaId)?.deletingAt !== null)
          .map((p) => ({ mediaId: p.mediaId, name: mediaById.get(p.mediaId)?.name ?? null }));

        const keepIds = new Set(keep.map((p) => p.itemId));
        const currentById = new Map(current.map((i) => [i.id, i]));
        const removed = current.filter((i) => !keepIds.has(i.id) || i.mediaId !== keepMedia(keep, i.id));
        if (removed.length > 0) {
          await tx.delete(screenItems).where(
            and(
              eq(screenItems.screenId, screenId),
              inArray(
                screenItems.id,
                removed.map((i) => i.id),
              ),
            ),
          );
        }
        for (const [position, p] of keep.entries()) {
          const values = {
            position,
            durationSeconds: p.durationSeconds,
            fromAt: p.fromAt === null ? null : new Date(p.fromAt),
            toAt: p.toAt === null ? null : new Date(p.toAt),
          };
          const existing = currentById.get(p.itemId);
          if (existing && existing.mediaId === p.mediaId) {
            await tx
              .update(screenItems)
              // Réglages remis par « Annuler » : nouvelle version visible de l'élément.
              .set({ ...values, settingsUpdatedAt: new Date() })
              .where(and(eq(screenItems.id, p.itemId), eq(screenItems.screenId, screenId)));
          } else {
            await tx.insert(screenItems).values({ ...values, id: p.itemId, screenId, mediaId: p.mediaId });
          }
        }
        await writeAudit(tx, ctx, {
          action: "screen_item.discard",
          targetType: "screen",
          targetId: screenId,
          clientId: screen.clientId,
          details: {
            restored: keep.length,
            removed: removed.filter((i) => !keepIds.has(i.id)).map((i) => i.id),
            unavailableMediaIds: unavailable.map((u) => u.mediaId),
          },
        });
        const items = await tx
          .select()
          .from(screenItems)
          .where(eq(screenItems.screenId, screenId))
          .orderBy(asc(screenItems.position), asc(screenItems.createdAt), asc(screenItems.id));
        return { items, unavailable, neverPublished: screen.publishedItems === null };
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
