import "server-only";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import {
  campaignMedia,
  campaignScreens,
  campaignXiboEvents,
  campaigns,
  jobs,
  media,
  screens,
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
import { NotFoundError, ValidationError } from "../errors";
import { insertJob, type Job } from "./jobs";
import { assertMediaOwnedBy, assertScreensOwnedBy } from "./ownership";
import { isScreenPrepared, SCREEN_NOT_READY } from "./publications";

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

/** Message (client) : la campagne est en cours de suppression, plus rien n'y est modifiable. */
export const CAMPAIGN_BEING_DELETED = "Cette campagne est en cours de suppression.";

/**
 * Clé du compteur de demandes dans le payload d'une tâche `sync_campaign` :
 * chaque demande sur une tâche active l'incrémente ; le worker ne déclare la
 * synchronisation réussie que si ce compteur n'a pas bougé (sinon il recommence
 * avec l'état le plus récent). Même principe que `publishRequests`.
 */
export const CAMPAIGN_SYNC_REQUESTS_KEY = "syncRequests";

/** Champs de la règle enregistrés en base (déjà validés par `validateCampaignRule`). */
export interface CampaignRuleFields {
  name: string;
  frequency: Campaign["frequency"];
  weekdays: number[];
  allDay: boolean;
  startTime: string | null;
  endTime: string | null;
  startDate: string;
  endDate: string | null;
  mode: Campaign["mode"];
}

export interface CampaignSaveInput {
  rule: CampaignRuleFields;
  mediaIds: readonly string[];
  screenIds: readonly string[];
}

/** Campagne du périmètre, ligne verrouillée jusqu'à la fin de la transaction. */
async function lockCampaign(tx: Executor, ctx: AccessContext, id: string): Promise<Campaign> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "campagne");
  const [row] = await tx
    .select()
    .from(campaigns)
    .where(and(eq(campaigns.id, id), scopeCondition(scope, campaigns.clientId)))
    .for("update");
  if (!row) throw new NotFoundError("campagne");
  return row;
}

async function lockModifiableCampaign(tx: Executor, ctx: AccessContext, id: string): Promise<Campaign> {
  const row = await lockCampaign(tx, ctx, id);
  if (row.deletingAt !== null) throw new ValidationError(CAMPAIGN_BEING_DELETED);
  return row;
}

/** Médias envoyés à Xibo et écrans préparés : sinon refus lisible. */
async function assertReadyForXibo(
  tx: Executor,
  mediaIds: readonly string[],
  screenIds: readonly string[],
): Promise<void> {
  if (mediaIds.length > 0) {
    const rows = await tx
      .select({ id: media.id, name: media.name, xiboMediaId: media.xiboMediaId })
      .from(media)
      .where(inArray(media.id, [...mediaIds]));
    for (const row of rows) {
      if (row.xiboMediaId === null) {
        throw new ValidationError(
          `« ${row.name} » n'est pas encore prêt (envoi en cours ou en échec) : attendez la fin de l'envoi ou retirez-le de la campagne.`,
        );
      }
    }
  }
  if (screenIds.length > 0) {
    const rows = await tx.select().from(screens).where(inArray(screens.id, [...screenIds]));
    for (const row of rows) {
      if (!(await isScreenPrepared(tx, row))) {
        throw new ValidationError(`« ${row.name} » : ${SCREEN_NOT_READY}`);
      }
    }
  }
}

async function replaceMediaAndScreens(
  tx: Executor,
  campaignId: string,
  mediaIds: readonly string[],
  screenIds: readonly string[],
): Promise<void> {
  await tx.delete(campaignMedia).where(eq(campaignMedia.campaignId, campaignId));
  if (mediaIds.length > 0) {
    await tx.insert(campaignMedia).values(mediaIds.map((mediaId, position) => ({ campaignId, mediaId, position })));
  }
  await tx.delete(campaignScreens).where(eq(campaignScreens.campaignId, campaignId));
  if (screenIds.length > 0) {
    await tx.insert(campaignScreens).values(screenIds.map((screenId) => ({ campaignId, screenId })));
  }
}

const ACTIVE_JOB = ["pending", "running", "waiting"] as const;

/** Tâche de synchronisation active (en attente, en cours, ou en pause) de la campagne. */
export async function findActiveCampaignJob(tx: Executor, campaignId: string): Promise<Job | undefined> {
  const [row] = await tx
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.type, "sync_campaign"),
        inArray(jobs.status, [...ACTIVE_JOB]),
        sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`,
      ),
    )
    .limit(1);
  return row;
}

/**
 * Demande une synchronisation dans la transaction en cours. Une seule tâche
 * active par campagne (index `jobs_campaign_active_idx`) : si elle existe, son
 * compteur est incrémenté (le worker recommencera avec l'état le plus récent).
 */
async function requestSync(tx: Executor, ctx: AccessContext, campaign: Campaign): Promise<Job> {
  const active = await findActiveCampaignJob(tx, campaign.id);
  if (active) {
    const counter = sql`(${jobs.payload} -> ${CAMPAIGN_SYNC_REQUESTS_KEY}::text)`;
    const [marked] = await tx
      .update(jobs)
      .set({
        payload: sql`${jobs.payload} || jsonb_build_object(${CAMPAIGN_SYNC_REQUESTS_KEY}::text, (CASE WHEN jsonb_typeof(${counter}) = 'number' THEN (${counter})::text::numeric ELSE 0 END) + 1)`,
      })
      .where(and(eq(jobs.id, active.id), inArray(jobs.status, [...ACTIVE_JOB])))
      .returning();
    if (marked) return marked;
  }
  return insertJob(tx, ctx, {
    type: "sync_campaign",
    clientId: campaign.clientId,
    payload: { campaignId: campaign.id, [CAMPAIGN_SYNC_REQUESTS_KEY]: 0 },
  });
}

const campaignInScope = (ctx: AccessContext, id: string) =>
  and(eq(campaigns.id, id), scopeCondition(resolveScope(ctx), campaigns.clientId));

const NAME_MAX = 80;

function pickRule(rule: CampaignRuleFields): CampaignRuleFields {
  return {
    name: rule.name,
    frequency: rule.frequency,
    weekdays: [...rule.weekdays],
    allDay: rule.allDay,
    startTime: rule.startTime,
    endTime: rule.endTime,
    startDate: rule.startDate,
    endDate: rule.endDate,
    mode: rule.mode,
  };
}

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
        const existing = await lockModifiableCampaign(tx, ctx, id);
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


    // ── Service des campagnes (T09b) : chaque action crée sa tâche dans la même transaction ──

    /** Crée la campagne (règle validée), ses médias et écrans, et la tâche de synchronisation. */
    async createWithSyncJob(
      ctx: AccessContext,
      input: CampaignSaveInput & { clientId?: string },
    ): Promise<{ campaign: Campaign; job: Job }> {
      const scope = resolveScope(ctx);
      const clientId = ownerForCreate(scope, input.clientId, { nullable: false })!;
      return db.transaction(async (tx) => {
        await assertMediaOwnedBy(tx, ctx, clientId, input.mediaIds);
        await assertScreensOwnedBy(tx, ctx, clientId, input.screenIds);
        await assertReadyForXibo(tx, input.mediaIds, input.screenIds);
        const [row] = await tx
          .insert(campaigns)
          .values({ ...pickRule(input.rule), clientId, status: "active" })
          .returning();
        const campaign = row!;
        await replaceMediaAndScreens(tx, campaign.id, input.mediaIds, input.screenIds);
        await audit(tx, ctx, campaign, "create", {
          name: campaign.name,
          mediaIds: [...input.mediaIds],
          screenIds: [...input.screenIds],
        });
        return { campaign, job: await requestSync(tx, ctx, campaign) };
      });
    },

    /** Modifie la règle, les médias et les écrans, et demande la synchronisation. */
    async updateWithSyncJob(
      ctx: AccessContext,
      id: string,
      input: CampaignSaveInput,
    ): Promise<{ campaign: Campaign; job: Job }> {
      return db.transaction(async (tx) => {
        const existing = await lockModifiableCampaign(tx, ctx, id);
        await assertMediaOwnedBy(tx, ctx, existing.clientId, input.mediaIds);
        await assertScreensOwnedBy(tx, ctx, existing.clientId, input.screenIds);
        if (existing.status === "active") await assertReadyForXibo(tx, input.mediaIds, input.screenIds);
        const campaign = firstOrNotFound(
          await tx.update(campaigns).set(pickRule(input.rule)).where(campaignInScope(ctx, id)).returning(),
          "campagne",
        );
        await replaceMediaAndScreens(tx, id, input.mediaIds, input.screenIds);
        await audit(tx, ctx, campaign, "update", {
          ...pickRule(input.rule),
          mediaIds: [...input.mediaIds],
          screenIds: [...input.screenIds],
        });
        return { campaign, job: await requestSync(tx, ctx, campaign) };
      });
    },

    /** Pause (événements retirés de Xibo, campagne gardée) ou reprise (événements recréés). */
    async setStatusWithSyncJob(
      ctx: AccessContext,
      id: string,
      status: "active" | "paused",
    ): Promise<{ campaign: Campaign; job: Job | null }> {
      return db.transaction(async (tx) => {
        const existing = await lockModifiableCampaign(tx, ctx, id);
        if (existing.status === status) return { campaign: existing, job: null };
        if (status === "active") {
          const mediaIds = (
            await tx.select({ id: campaignMedia.mediaId }).from(campaignMedia).where(eq(campaignMedia.campaignId, id))
          ).map((r) => r.id);
          const screenIds = (
            await tx
              .select({ id: campaignScreens.screenId })
              .from(campaignScreens)
              .where(eq(campaignScreens.campaignId, id))
          ).map((r) => r.id);
          if (mediaIds.length === 0) throw new ValidationError("Choisissez au moins un design avant de reprendre.");
          if (screenIds.length === 0) throw new ValidationError("Choisissez au moins un écran avant de reprendre.");
          await assertReadyForXibo(tx, mediaIds, screenIds);
        }
        const campaign = firstOrNotFound(
          await tx.update(campaigns).set({ status }).where(campaignInScope(ctx, id)).returning(),
          "campagne",
        );
        await audit(tx, ctx, campaign, status === "paused" ? "pause" : "resume", { name: campaign.name });
        return { campaign, job: await requestSync(tx, ctx, campaign) };
      });
    },

    /** Copie « Copie de … », créée en pause : aucun effet dans Xibo. */
    async duplicate(ctx: AccessContext, id: string): Promise<Campaign> {
      return db.transaction(async (tx) => {
        const source = await lockModifiableCampaign(tx, ctx, id);
        const mediaIds = (
          await tx
            .select({ id: campaignMedia.mediaId })
            .from(campaignMedia)
            .where(eq(campaignMedia.campaignId, id))
            .orderBy(asc(campaignMedia.position))
        ).map((r) => r.id);
        const screenIds = (
          await tx.select({ id: campaignScreens.screenId }).from(campaignScreens).where(eq(campaignScreens.campaignId, id))
        ).map((r) => r.id);
        const name = [...`Copie de ${source.name}`].slice(0, NAME_MAX).join("");
        const [row] = await tx
          .insert(campaigns)
          .values({ ...pickRule({ ...source, name }), clientId: source.clientId, status: "paused" })
          .returning();
        const copy = row!;
        await replaceMediaAndScreens(tx, copy.id, mediaIds, screenIds);
        await audit(tx, ctx, copy, "duplicate", { name: copy.name, sourceId: source.id });
        return copy;
      });
    },

    /**
     * Demande de suppression : la campagne est marquée « en cours de
     * suppression » (plus aucune modification possible) ; la tâche retire tout
     * de Xibo puis supprime la ligne.
     */
    async requestDeletion(ctx: AccessContext, id: string): Promise<{ campaign: Campaign; job: Job }> {
      return db.transaction(async (tx) => {
        const existing = await lockCampaign(tx, ctx, id);
        if (existing.deletingAt !== null) {
          const active = await findActiveCampaignJob(tx, id);
          return { campaign: existing, job: active ?? (await requestSync(tx, ctx, existing)) };
        }
        const campaign = firstOrNotFound(
          await tx.update(campaigns).set({ deletingAt: new Date() }).where(campaignInScope(ctx, id)).returning(),
          "campagne",
        );
        await audit(tx, ctx, campaign, "request_deletion", { name: campaign.name });
        return { campaign, job: await requestSync(tx, ctx, campaign) };
      });
    },

    // ── Écritures du worker (accès équipe Tevee / système) ──

    /** Enregistre le contenu Xibo de la campagne (campagne Xibo, layouts, signature). */
    async setXiboContent(
      ctx: AccessContext,
      id: string,
      content: { xiboCampaignId: number | null; xiboLayoutIds: number[]; xiboContentKey: string | null },
    ): Promise<Campaign> {
      return db.transaction(async (tx) => {
        await findVisibleCampaign(tx, ctx, id);
        requireAdmin(ctx);
        assertOnlyFields(content, ["xiboCampaignId", "xiboLayoutIds", "xiboContentKey"]);
        return firstOrNotFound(
          await tx.update(campaigns).set(content).where(campaignInScope(ctx, id)).returning(),
          "campagne",
        );
      });
    },

    /** Fin de la suppression : plus aucun événement enregistré, la ligne est supprimée. */
    async finalizeDeletion(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await lockCampaign(tx, ctx, id);
        requireAdmin(ctx);
        if (existing.deletingAt === null) throw new ValidationError("Suppression non demandée.");
        const [left] = await tx
          .select({ id: campaignXiboEvents.id })
          .from(campaignXiboEvents)
          .where(eq(campaignXiboEvents.campaignId, id))
          .limit(1);
        if (left) throw new ValidationError("Des événements de cette campagne sont encore enregistrés.");
        firstOrNotFound(await tx.delete(campaigns).where(campaignInScope(ctx, id)).returning(), "campagne");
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
        const campaign = await lockModifiableCampaign(tx, ctx, campaignId);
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
        const campaign = await lockModifiableCampaign(tx, ctx, campaignId);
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
