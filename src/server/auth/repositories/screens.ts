import "server-only";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Database } from "@/server/db";
import { screens } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  allowedFields,
  assertOnlyFields,
  ownerForCreate,
  requireAdmin,
  requireGlobalAdmin,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { NotFoundError } from "../errors";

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
] as const;

/** Écran visible dans le périmètre du contexte, sinon NotFoundError. */
export async function findVisibleScreen(
  tx: Executor,
  ctx: AccessContext,
  id: string,
): Promise<Screen> {
  const scope = resolveScope(ctx);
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
      const existing = await findVisibleScreen(db, ctx, id);
      assertOnlyFields(patch, allowedFields(ctx, ["name"], XIBO_AND_STATE_FIELDS));
      return db.transaction(async (tx) => {
        const [row] = await tx.update(screens).set(patch).where(eq(screens.id, id)).returning();
        await writeAudit(tx, ctx, {
          action: "screen.update",
          targetType: "screen",
          targetId: id,
          clientId: existing.clientId,
          details: { ...patch },
        });
        return row!;
      });
    },

    /** Attribue l'écran à un client (ou le libère avec `null`). Admin global seulement. */
    async assign(ctx: AccessContext, id: string, clientId: string | null): Promise<Screen> {
      requireGlobalAdmin(ctx);
      const existing = await findVisibleScreen(db, ctx, id);
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(screens)
          .set({ clientId })
          .where(eq(screens.id, id))
          .returning();
        await writeAudit(tx, ctx, {
          action: "screen.assign",
          targetType: "screen",
          targetId: id,
          clientId: clientId ?? existing.clientId,
          details: { from: existing.clientId, to: clientId },
        });
        return row!;
      });
    },

    async delete(ctx: AccessContext, id: string): Promise<void> {
      const existing = await findVisibleScreen(db, ctx, id);
      requireAdmin(ctx);
      await db.transaction(async (tx) => {
        await tx.delete(screens).where(eq(screens.id, id));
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
