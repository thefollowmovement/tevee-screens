import "server-only";
import { and, asc, desc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import {
  campaignMedia,
  campaignScreens,
  campaignXiboEvents,
  campaigns,
} from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  assertIdentifier,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
  type WithOptionalClient,
} from "../context";
import { NotFoundError } from "../errors";
import { assertMediaOwnedBy, assertScreensOwnedBy } from "./ownership";

export type Campaign = typeof campaigns.$inferSelect;
type CampaignInsert = typeof campaigns.$inferInsert;
type CampaignFields = Omit<CampaignInsert, "id" | "createdAt" | "updatedAt">;
export type CampaignCreate = WithOptionalClient<CampaignFields>;
export type CampaignUpdate = Partial<Omit<CampaignFields, "clientId">>;
export type CampaignXiboEvent = typeof campaignXiboEvents.$inferSelect;

const CAMPAIGN_FIELDS = [
  "name",
  "frequency",
  "weekdays",
  "allDay",
  "startTime",
  "endTime",
  "startDate",
  "endDate",
  "mode",
  "status",
  "priority",
] as const;

async function findVisibleCampaign(
  tx: Executor,
  ctx: AccessContext,
  id: string,
): Promise<Campaign> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "campagne");
  const [row] = await tx
    .select()
    .from(campaigns)
    .where(and(eq(campaigns.id, id), scopeCondition(scope, campaigns.clientId)));
  if (!row) throw new NotFoundError("campagne");
  return row;
}

const campaignInScope = (ctx: AccessContext, id: string) =>
  and(eq(campaigns.id, id), scopeCondition(resolveScope(ctx), campaigns.clientId));

export function campaignsRepository(db: Database) {
  const audit = (
    tx: Executor,
    ctx: AccessContext,
    campaign: Campaign,
    action: string,
    details: Record<string, unknown> = {},
  ) =>
    writeAudit(tx, ctx, {
      action: `campaign.${action}`,
      targetType: "campaign",
      targetId: campaign.id,
      clientId: campaign.clientId,
      details,
    });

  return {
    async list(ctx: AccessContext): Promise<Campaign[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(campaigns)
        .where(scopeCondition(scope, campaigns.clientId))
        .orderBy(desc(campaigns.createdAt));
    },

    get(ctx: AccessContext, id: string): Promise<Campaign> {
      return findVisibleCampaign(db, ctx, id);
    },

    async create(ctx: AccessContext, input: CampaignCreate): Promise<Campaign> {
      const scope = resolveScope(ctx);
      assertOnlyFields(input, ["clientId", ...CAMPAIGN_FIELDS]);
      const clientId = ownerForCreate(scope, input.clientId, { nullable: false })!;
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(campaigns).values({ ...input, clientId }).returning();
        await audit(tx, ctx, row!, "create", { name: row!.name });
        return row!;
      });
    },

    async update(ctx: AccessContext, id: string, patch: CampaignUpdate): Promise<Campaign> {
      return db.transaction(async (tx) => {
        const existing = await findVisibleCampaign(tx, ctx, id);
        assertOnlyFields(patch, CAMPAIGN_FIELDS);
        const row = firstOrNotFound(
          await tx.update(campaigns).set(patch).where(campaignInScope(ctx, id)).returning(),
          "campagne",
        );
        await audit(tx, ctx, existing, "update", { ...patch });
        return row;
      });
    },

    /** Refusé par la base tant que des événements Xibo de la campagne sont enregistrés. */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisibleCampaign(tx, ctx, id);
        firstOrNotFound(
          await tx.delete(campaigns).where(campaignInScope(ctx, id)).returning(),
          "campagne",
        );
        await audit(tx, ctx, existing, "delete", { name: existing.name });
      });
    },

    // ── Médias de la campagne (dans l'ordre) ──

    async listMedia(ctx: AccessContext, campaignId: string): Promise<string[]> {
      await findVisibleCampaign(db, ctx, campaignId);
      const rows = await db
        .select({ mediaId: campaignMedia.mediaId })
        .from(campaignMedia)
        .where(eq(campaignMedia.campaignId, campaignId))
        .orderBy(asc(campaignMedia.position));
      return rows.map((r) => r.mediaId);
    },

    /** Remplace la liste ordonnée des médias. Chaque média doit appartenir au client de la campagne. */
    async setMedia(ctx: AccessContext, campaignId: string, mediaIds: readonly string[]): Promise<void> {
      await db.transaction(async (tx) => {
        const campaign = await findVisibleCampaign(tx, ctx, campaignId);
        await assertMediaOwnedBy(tx, ctx, campaign.clientId, mediaIds);
        await tx.delete(campaignMedia).where(eq(campaignMedia.campaignId, campaignId));
        if (mediaIds.length > 0) {
          await tx
            .insert(campaignMedia)
            .values(mediaIds.map((mediaId, position) => ({ campaignId, mediaId, position })));
        }
        await audit(tx, ctx, campaign, "set_media", { mediaIds: [...mediaIds] });
      });
    },

    // ── Écrans visés ──

    async listScreens(ctx: AccessContext, campaignId: string): Promise<string[]> {
      await findVisibleCampaign(db, ctx, campaignId);
      const rows = await db
        .select({ screenId: campaignScreens.screenId })
        .from(campaignScreens)
        .where(eq(campaignScreens.campaignId, campaignId));
      return rows.map((r) => r.screenId);
    },

    /** Remplace la liste des écrans visés. Chaque écran doit appartenir au client de la campagne. */
    async setScreens(ctx: AccessContext, campaignId: string, screenIds: readonly string[]): Promise<void> {
      await db.transaction(async (tx) => {
        const campaign = await findVisibleCampaign(tx, ctx, campaignId);
        await assertScreensOwnedBy(tx, ctx, campaign.clientId, screenIds);
        await tx.delete(campaignScreens).where(eq(campaignScreens.campaignId, campaignId));
        if (screenIds.length > 0) {
          await tx
            .insert(campaignScreens)
            .values(screenIds.map((screenId) => ({ campaignId, screenId })));
        }
        await audit(tx, ctx, campaign, "set_screens", { screenIds: [...screenIds] });
      });
    },

    // ── Événements Xibo (écriture : équipe Tevee / worker seulement) ──

    async listXiboEvents(ctx: AccessContext, campaignId: string): Promise<CampaignXiboEvent[]> {
      await findVisibleCampaign(db, ctx, campaignId);
      return db
        .select()
        .from(campaignXiboEvents)
        .where(eq(campaignXiboEvents.campaignId, campaignId));
    },

    async addXiboEvent(
      ctx: AccessContext,
      campaignId: string,
      event: { xiboEventId: number; displayGroupId: number },
    ): Promise<CampaignXiboEvent> {
      return db.transaction(async (tx) => {
        const campaign = await findVisibleCampaign(tx, ctx, campaignId);
        requireAdmin(ctx);
        assertOnlyFields(event, ["xiboEventId", "displayGroupId"]);
        const [row] = await tx
          .insert(campaignXiboEvents)
          .values({ ...event, campaignId })
          .returning();
        await audit(tx, ctx, campaign, "add_xibo_event", { ...event });
        return row!;
      });
    },

    async removeXiboEvent(ctx: AccessContext, campaignId: string, xiboEventId: number): Promise<void> {
      await db.transaction(async (tx) => {
        const campaign = await findVisibleCampaign(tx, ctx, campaignId);
        requireAdmin(ctx);
        const deleted = await tx
          .delete(campaignXiboEvents)
          .where(
            and(
              eq(campaignXiboEvents.campaignId, campaignId),
              eq(campaignXiboEvents.xiboEventId, xiboEventId),
            ),
          )
          .returning();
        if (deleted.length === 0) throw new NotFoundError("événement");
        await audit(tx, ctx, campaign, "remove_xibo_event", { xiboEventId });
      });
    },
  };
}
