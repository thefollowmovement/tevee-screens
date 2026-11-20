import "server-only";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Database } from "@/server/db";
import {
  campaignScreens,
  expressBroadcastScreens,
  screenItems,
  screens,
} from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  allowedFields,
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
} from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";

export type Screen = typeof screens.$inferSelect;
type ScreenInsert = typeof screens.$inferInsert;
export type ScreenCreate = Omit<ScreenInsert, "id" | "createdAt" | "updatedAt">;
export type ScreenUpdate = Partial<Omit<ScreenCreate, "clientId">>;

const XIBO_AND_STATE_FIELDS = [
  "xiboDisplayId",
  "xiboDisplayGroupId",
  "xiboPlaylistId",
  "xiboLayoutId",
  "xiboCampaignId",
  "xiboFolderId",
  "online",
  "mediaStatus",
  "lastSeenAt",
  "lastScreenshotAt",
  "lastScreenshotPath",
  "xiboMissingReads",
  "xiboMissingCountedAt",
  "xiboMissingAt",
] as const;

/**
 * Le chemin de la dernière capture est écrit par le worker uniquement (accès
 * système). Via la garde, même l'équipe Tevee ne peut que le remettre à zéro
 * (`null`, ex. à la réattribution d'un écran) : sinon on pourrait faire lire ou
 * supprimer un fichier quelconque.
 */
function assertScreenshotPathReset(input: { lastScreenshotPath?: string | null }): void {
  if (input.lastScreenshotPath !== undefined && input.lastScreenshotPath !== null) {
    throw new AccessDeniedError("Le chemin de la capture est écrit par le serveur uniquement.");
  }
}

/** Écran visible dans le périmètre du contexte, sinon NotFoundError. */
export async function findVisibleScreen(
  tx: Executor,
  ctx: AccessContext,
  id: string,
): Promise<Screen> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "écran");
  const [row] = await tx
    .select()
    .from(screens)
    .where(and(eq(screens.id, id), scopeCondition(scope, screens.clientId)));
  if (!row) throw new NotFoundError("écran");
  return row;
}

export function screensRepository(db: Database) {
  return {
    /**
     * Écrans du périmètre. Les écrans non attribués ne sont visibles que de
     * l'admin global (`unassignedOnly` pour ne lister qu'eux).
     */
    async list(ctx: AccessContext, options: { unassignedOnly?: boolean } = {}): Promise<Screen[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(screens)
        .where(
          and(
            scopeCondition(scope, screens.clientId),
            options.unassignedOnly ? isNull(screens.clientId) : undefined,
          ),
        )
        .orderBy(asc(screens.name));
    },

    get(ctx: AccessContext, id: string): Promise<Screen> {
      return findVisibleScreen(db, ctx, id);
    },

    /** Équipe Tevee : enregistre un écran (attribué ou non) détecté dans Xibo. */
    async create(ctx: AccessContext, input: ScreenCreate): Promise<Screen> {
      const scope = requireAdmin(ctx);
      assertOnlyFields(input, ["clientId", "name", ...XIBO_AND_STATE_FIELDS]);
      assertScreenshotPathReset(input);
      const clientId = ownerForCreate(scope, input.clientId, { nullable: true });
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(screens).values({ ...input, clientId }).returning();
        await writeAudit(tx, ctx, {
          action: "screen.create",
          targetType: "screen",
          targetId: row!.id,
          clientId,
          details: { name: row!.name, xiboDisplayId: row!.xiboDisplayId },
        });
        return row!;
      });
    },

    /** Le client peut renommer ; identifiants Xibo et état : équipe Tevee seulement. */
    async update(ctx: AccessContext, id: string, patch: ScreenUpdate): Promise<Screen> {
      return db.transaction(async (tx) => {
        const existing = await findVisibleScreen(tx, ctx, id);
        assertOnlyFields(patch, allowedFields(ctx, ["name"], XIBO_AND_STATE_FIELDS));
        assertScreenshotPathReset(patch);
        const row = firstOrNotFound(
          await tx
            .update(screens)
            .set(patch)
            .where(and(eq(screens.id, id), scopeCondition(resolveScope(ctx), screens.clientId)))
            .returning(),
          "écran",
        );
        await writeAudit(tx, ctx, {
          action: "screen.update",
          targetType: "screen",
          targetId: id,
          clientId: existing.clientId,
          details: { ...patch },
        });
        return row;
      });
    },

    /**
     * Attribue l'écran à un client (ou le libère avec `null`). Admin global
     * seulement. Pour qu'aucune donnée de l'ancien client ne reste liée à
     * l'écran :
     * - refusé si l'écran est encore visé par une campagne ou une diffusion
     *   express de son client actuel ;
     * - sinon, la liste de ce qui passe sur l'écran (médias de l'ancien
     *   client) est vidée dans la même transaction.
     * Le journal reçoit une ligne par client concerné, sans révéler l'autre.
     */
    async assign(ctx: AccessContext, id: string, clientId: string | null): Promise<Screen> {
      requireGlobalAdmin(ctx);
      return db.transaction(async (tx) => {
        const existing = await findVisibleScreen(tx, ctx, id);
        if (existing.clientId === clientId) return existing;

        const [inCampaign] = await tx
          .select({ id: campaignScreens.campaignId })
          .from(campaignScreens)
          .where(eq(campaignScreens.screenId, id))
          .limit(1);
        const [inExpress] = await tx
          .select({ id: expressBroadcastScreens.broadcastId })
          .from(expressBroadcastScreens)
          .where(eq(expressBroadcastScreens.screenId, id))
          .limit(1);
        if (inCampaign || inExpress) {
          throw new ValidationError(
            "Retirez d'abord cet écran des campagnes et diffusions de son client actuel.",
          );
        }

        const removed = await tx
          .delete(screenItems)
          .where(eq(screenItems.screenId, id))
          .returning({ id: screenItems.id });
        const row = firstOrNotFound(
          await tx.update(screens).set({ clientId }).where(eq(screens.id, id)).returning(),
          "écran",
        );
        if (existing.clientId) {
          await writeAudit(tx, ctx, {
            action: "screen.unassign",
            targetType: "screen",
            targetId: id,
            clientId: existing.clientId,
            details: { name: existing.name, removedItems: removed.length },
          });
        }
        if (clientId) {
          await writeAudit(tx, ctx, {
            action: "screen.assign",
            targetType: "screen",
            targetId: id,
            clientId,
            details: { name: row.name },
          });
        }
        return row;
      });
    },

    /**
     * Équipe Tevee. Refusé tant que des objets Xibo dédiés à l'écran (display
     * group, playlist, layout, campagne Xibo) sont enregistrés : il faut
     * d'abord les supprimer dans Xibo, sinon on perdrait leur trace.
     */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisibleScreen(tx, ctx, id);
        const scope = requireAdmin(ctx);
        if (
          existing.xiboDisplayGroupId !== null ||
          existing.xiboPlaylistId !== null ||
          existing.xiboLayoutId !== null ||
          existing.xiboCampaignId !== null
        ) {
          throw new ValidationError(
            "Cet écran est encore préparé dans Xibo : supprimez d'abord ses éléments dans Xibo.",
          );
        }
        firstOrNotFound(
          await tx
            .delete(screens)
            .where(and(eq(screens.id, id), scopeCondition(scope, screens.clientId)))
            .returning(),
          "écran",
        );
        await writeAudit(tx, ctx, {
          action: "screen.delete",
          targetType: "screen",
          targetId: id,
          clientId: existing.clientId,
          details: { name: existing.name, xiboDisplayId: existing.xiboDisplayId },
        });
      });
    },
  };
}
