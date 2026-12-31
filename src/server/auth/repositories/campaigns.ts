import "server-only";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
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
  assertNoForbiddenCharacters,
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  assertIdentifier,
  isRestricted,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
  type Scope,
  type WithOptionalClient,
} from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { insertJob, type Job } from "./jobs";
import { assertMediaOwnedBy, assertScreensOwnedBy } from "./ownership";
import { isScreenPrepared } from "./publications";
import { screenScopeCondition } from "./screen-scope";
import {
  assertCampaignEditable,
  campaignAccess,
  campaignVisibleCondition,
  keepOwnScreens,
  lockOwnScreens,
  lockScreensOwnedBy,
  screenNotFound,
  type SharedAccess,
} from "./shared-scope";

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

/**
 * Champs texte saisis d'une campagne → code du refus d'un caractère interdit
 * (T14u), les mêmes que le formulaire (`src/server/campaigns/validate.ts`) :
 * écritures brutes `create` et `update` refusées proprement, jamais une
 * erreur de la base.
 */
const CAMPAIGN_TEXT_ERRORS = {
  name: "campaignError.nameInvalid",
  frequency: "campaignError.frequency",
  mode: "campaignError.mode",
  startTime: "campaignError.startTimeInvalid",
  endTime: "campaignError.endTimeInvalid",
  startDate: "campaignError.startDateInvalid",
  endDate: "campaignError.endDateInvalid",
} as const;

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
    .where(campaignVisible(tx, scope, id));
  if (!row) throw new NotFoundError("campagne");
  return row;
}

/**
 * Condition « campagne `id` du périmètre » : du client et, pour un compte
 * gérant (T15c2), qui vise au moins un écran de ses restaurants.
 */
function campaignVisible(tx: Executor, scope: Scope, id: string) {
  return campaignsVisible(tx, scope, [id]);
}

/** Même condition pour plusieurs campagnes. */
function campaignsVisible(tx: Executor, scope: Scope, ids: readonly string[]) {
  return and(
    inArray(campaigns.id, [...new Set(ids)]),
    scopeCondition(scope, campaigns.clientId),
    campaignVisibleCondition(tx, scope),
  );
}

/** Regroupe des lignes (campagne, valeur) par campagne, ordre des lignes conservé. */
function groupByCampaign(rows: readonly { campaignId: string; value: string }[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const { campaignId, value } of rows) {
    const list = result.get(campaignId);
    if (list) list.push(value);
    else result.set(campaignId, [value]);
  }
  return result;
}

/**
 * Message (client) : la campagne est en cours de suppression, plus rien n'y
 * est modifiable. Refus rendus par code (T16b2) : texte français identique.
 */
export const CAMPAIGN_BEING_DELETED = translate("fr", "campaignError.beingDeleted");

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
    .where(campaignVisible(tx, scope, id))
    .for("update");
  if (!row) throw new NotFoundError("campagne");
  return row;
}

/**
 * Campagne du périmètre verrouillée, que ce compte peut modifier : pour un
 * gérant, tous ses écrans doivent être dans ses restaurants (contrôle fait
 * après le verrou, écrans verrouillés en partage : un écran déplacé au même
 * moment ne passe pas entre les mailles). `newScreenIds` (T196) : écrans que
 * la modification va lier ; pour un gérant, verrouillés dans la même requête
 * que les écrans déjà liés (un seul ordre croissant pour toute la transaction,
 * voir `assertCampaignEditable`).
 */
async function lockEditableCampaign(
  tx: Executor,
  ctx: AccessContext,
  id: string,
  newScreenIds: readonly string[] = [],
): Promise<Campaign> {
  const row = await lockCampaign(tx, ctx, id);
  await assertCampaignEditable(tx, resolveScope(ctx), row.id, newScreenIds);
  return row;
}

async function lockModifiableCampaign(
  tx: Executor,
  ctx: AccessContext,
  id: string,
  newScreenIds: readonly string[] = [],
): Promise<Campaign> {
  const row = await lockEditableCampaign(tx, ctx, id, newScreenIds);
  if (row.deletingAt !== null) throw new ValidationError({ key: "campaignError.beingDeleted" });
  return row;
}

/**
 * Nouveaux écrans d'une campagne : du client (sinon « introuvable ») et, pour
 * un gérant, dans ses restaurants et au moins un (une campagne sans écran ne
 * lui serait plus visible). Tous les comptes (T150) : écrans verrouillés en
 * partage et leur client relu sous ce verrou, dans la transaction qui écrit
 * les liens : un écran retiré du client au même moment est « introuvable ».
 * Modification par un gérant (T196) : ces écrans sont déjà verrouillés avec
 * les écrans liés (`lockModifiableCampaign`), le verrou est repris sans attente.
 */
async function assertNewScreens(
  tx: Executor,
  ctx: AccessContext,
  clientId: string,
  screenIds: readonly string[],
): Promise<void> {
  await assertScreensOwnedBy(tx, ctx, clientId, screenIds);
  const scope = resolveScope(ctx);
  if (isRestricted(scope) && screenIds.length === 0) throw new ValidationError({ key: "campaignError.screensMissing" });
  await lockScreensOwnedBy(tx, scope, clientId, screenIds, screenNotFound);
}

/** Médias envoyés à Xibo et écrans préparés : sinon refus lisible. */
async function assertReadyForXibo(
  tx: Executor,
  mediaIds: readonly string[],
  screenIds: readonly string[],
): Promise<void> {
  if (mediaIds.length > 0) {
    const rows = await tx
      .select({ id: media.id, name: media.name, xiboMediaId: media.xiboMediaId, deletingAt: media.deletingAt })
      .from(media)
      .where(inArray(media.id, [...mediaIds]));
    for (const row of rows) {
      if (row.deletingAt !== null) {
        throw new ValidationError({ key: "campaignError.mediaBeingDeleted", params: { name: row.name } });
      }
      if (row.xiboMediaId === null) {
        throw new ValidationError({ key: "campaignError.mediaNotReady", params: { name: row.name } });
      }
    }
  }
  if (screenIds.length > 0) {
    const rows = await tx.select().from(screens).where(inArray(screens.id, [...screenIds]));
    for (const row of rows) {
      if (!(await isScreenPrepared(tx, row))) {
        throw new ValidationError({ key: "campaignError.screenNotReady", params: { name: row.name } });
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

/**
 * Tâche de synchronisation active (en attente, en cours, ou en pause) de la
 * campagne, du client de la campagne seulement (une tâche d'un autre client
 * n'est jamais réutilisée).
 */
export async function findActiveCampaignJob(tx: Executor, campaign: Pick<Campaign, "id" | "clientId">): Promise<Job | undefined> {
  const campaignId = campaign.id;
  const [row] = await tx
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.type, "sync_campaign"),
        eq(jobs.clientId, campaign.clientId),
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
async function requestSync(
  tx: Executor,
  ctx: AccessContext,
  campaign: Campaign,
  extra: Record<string, string> = {},
): Promise<Job> {
  const active = await findActiveCampaignJob(tx, campaign);
  if (active) {
    const counter = sql`(${jobs.payload} -> ${CAMPAIGN_SYNC_REQUESTS_KEY}::text)`;
    const [marked] = await tx
      .update(jobs)
      .set({
        payload: sql`${jobs.payload} || jsonb_build_object(${CAMPAIGN_SYNC_REQUESTS_KEY}::text, (CASE WHEN jsonb_typeof(${counter}) = 'number' THEN (${counter})::text::numeric ELSE 0 END) + 1) || ${JSON.stringify(extra)}::jsonb`,
      })
      .where(and(eq(jobs.id, active.id), inArray(jobs.status, [...ACTIVE_JOB])))
      .returning();
    if (marked) return marked;
  }
  return insertJob(tx, ctx, {
    type: "sync_campaign",
    clientId: campaign.clientId,
    payload: { campaignId: campaign.id, [CAMPAIGN_SYNC_REQUESTS_KEY]: 0, ...extra },
  });
}

/**
 * T32 : demande de synchronisation d'une campagne pour la désactivation ou la
 * réactivation de son client (même mécanisme qu'une pause ou une reprise :
 * tâche active réutilisée, compteur incrémenté). `marker` : marqueur de suivi
 * écrit dans le payload (`clientState`, `clientStateAt`).
 */
export function requestCampaignSync(
  tx: Executor,
  ctx: AccessContext,
  campaign: Campaign,
  marker: Record<string, string>,
): Promise<Job> {
  return requestSync(tx, ctx, campaign, marker);
}

const campaignInScope = (tx: Executor, ctx: AccessContext, id: string) => campaignVisible(tx, resolveScope(ctx), id);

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

/**
 * Campagnes. Compte gérant (T15c2) : voit les campagnes qui visent au moins
 * un écran de ses restaurants (seulement ces écrans dans `listScreens`, les
 * autres comptés par `accessInfo`), ne modifie que celles entièrement dans
 * ses restaurants (`CAMPAIGN_SHARED_DENIED` sinon), ne crée et ne copie que
 * sur ses écrans.
 */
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
        .where(and(scopeCondition(scope, campaigns.clientId), campaignVisibleCondition(db, scope)))
        .orderBy(desc(campaigns.createdAt), asc(campaigns.id));
    },

    get(ctx: AccessContext, id: string): Promise<Campaign> {
      return findVisibleCampaign(db, ctx, id);
    },

    /**
     * Pour chaque campagne visible parmi `ids` : modifiable par ce compte
     * (gérant : tous ses écrans dans ses restaurants) et nombre d'écrans
     * d'autres restaurants. Les identifiants invisibles sont ignorés. Toujours
     * modifiable, 0 écran d'ailleurs, pour un compte non limité.
     */
    async accessInfo(ctx: AccessContext, ids: readonly string[]): Promise<Map<string, SharedAccess>> {
      const scope = resolveScope(ctx);
      if (ids.length === 0) return new Map();
      for (const id of ids) assertIdentifier(id, "campagne");
      const visible = await db
        .select({ id: campaigns.id })
        .from(campaigns)
        .where(
          and(inArray(campaigns.id, [...new Set(ids)]), scopeCondition(scope, campaigns.clientId), campaignVisibleCondition(db, scope)),
        );
      return campaignAccess(
        db,
        scope,
        visible.map((r) => r.id),
      );
    },

    async create(ctx: AccessContext, input: CampaignCreate): Promise<Campaign> {
      const scope = resolveScope(ctx);
      // Gérant : une campagne sans écran ne lui serait pas visible ; il passe par `createWithSyncJob`.
      if (isRestricted(scope)) throw new AccessDeniedError();
      assertOnlyFields(input, ["clientId", ...CAMPAIGN_FIELDS]);
      const clientId = ownerForCreate(scope, input.clientId, { nullable: false })!;
      assertNoForbiddenCharacters(input, CAMPAIGN_TEXT_ERRORS);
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
        assertNoForbiddenCharacters(patch, CAMPAIGN_TEXT_ERRORS);
        const row = firstOrNotFound(
          await tx.update(campaigns).set(patch).where(campaignInScope(tx, ctx, id)).returning(),
          "campagne",
        );
        await audit(tx, ctx, existing, "update", { ...patch });
        return row;
      });
    },

    /** Refusé par la base tant que des événements Xibo de la campagne sont enregistrés. */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await lockEditableCampaign(tx, ctx, id);
        firstOrNotFound(
          await tx.delete(campaigns).where(campaignInScope(tx, ctx, id)).returning(),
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
        await assertNewScreens(tx, ctx, clientId, input.screenIds);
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
        const existing = await lockModifiableCampaign(tx, ctx, id, input.screenIds);
        await assertMediaOwnedBy(tx, ctx, existing.clientId, input.mediaIds);
        await assertNewScreens(tx, ctx, existing.clientId, input.screenIds);
        if (existing.status === "active") await assertReadyForXibo(tx, input.mediaIds, input.screenIds);
        const campaign = firstOrNotFound(
          await tx.update(campaigns).set(pickRule(input.rule)).where(campaignInScope(tx, ctx, id)).returning(),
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

    /**
     * Pause (événements retirés de Xibo, campagne gardée) ou reprise (événements recréés).
     * `assertResumable` (T28) : contrôle du service des campagnes, fait sous verrou
     * sur la campagne en pause à reprendre, après les contrôles d'accès ; s'il
     * refuse, rien n'est écrit (ni statut, ni tâche, ni audit).
     */
    async setStatusWithSyncJob(
      ctx: AccessContext,
      id: string,
      status: "active" | "paused",
      options: { assertResumable?: (campaign: Campaign) => void } = {},
    ): Promise<{ campaign: Campaign; job: Job }> {
      return db.transaction(async (tx) => {
        const existing = await lockModifiableCampaign(tx, ctx, id);
        if (status === "active" && existing.status === "paused") options.assertResumable?.(existing);
        // Déjà dans ce statut (nouveau clic après un échec) : on relance quand même la
        // synchronisation (tâche idempotente ; la tâche active est réutilisée).
        if (status === "active") {
          const mediaIds = (
            await tx.select({ id: campaignMedia.mediaId }).from(campaignMedia).where(eq(campaignMedia.campaignId, id))
          ).map((r) => r.id);
          // T150 : seulement les écrans du client de la campagne (un lien vers l'écran d'un autre client est ignoré).
          // T196 : filtre par ce seul client, pour tous les comptes ; un gérant n'arrive
          // ici que si tous ces écrans sont dans ses restaurants (`lockModifiableCampaign`).
          const screenIds = (
            await tx
              .select({ id: campaignScreens.screenId })
              .from(campaignScreens)
              .innerJoin(screens, and(eq(screens.id, campaignScreens.screenId), eq(screens.clientId, existing.clientId)))
              .where(eq(campaignScreens.campaignId, id))
          ).map((r) => r.id);
          if (mediaIds.length === 0) throw new ValidationError({ key: "campaignError.mediaMissingResume" });
          if (screenIds.length === 0) throw new ValidationError({ key: "campaignError.screensMissingResume" });
          await assertReadyForXibo(tx, mediaIds, screenIds);
        }
        const campaign =
          existing.status === status
            ? existing
            : firstOrNotFound(
                await tx.update(campaigns).set({ status }).where(campaignInScope(tx, ctx, id)).returning(),
                "campagne",
              );
        await audit(tx, ctx, campaign, status === "paused" ? "pause" : "resume", { name: campaign.name });
        return { campaign, job: await requestSync(tx, ctx, campaign) };
      });
    },

    /**
     * Copie « Copie de … », créée en pause : aucun effet dans Xibo. Gérant
     * (T15c2) : la copie ne garde que les écrans de ses restaurants (jamais
     * un écran d'autrui), même si la campagne d'origine passe aussi ailleurs.
     * `locale` (T16b2) : langue du nom de la copie (« Copy of … » en anglais).
     */
    async duplicate(ctx: AccessContext, id: string, options: { locale?: Locale } = {}): Promise<Campaign> {
      return db.transaction(async (tx) => {
        const source = await lockCampaign(tx, ctx, id);
        if (source.deletingAt !== null) throw new ValidationError({ key: "campaignError.beingDeleted" });
        const mediaIds = (
          await tx
            .select({ id: campaignMedia.mediaId })
            .from(campaignMedia)
            .where(eq(campaignMedia.campaignId, id))
            .orderBy(asc(campaignMedia.position))
        ).map((r) => r.id);
        const scope = resolveScope(ctx);
        const sourceScreenIds = (
          await tx.select({ id: campaignScreens.screenId }).from(campaignScreens).where(eq(campaignScreens.campaignId, id))
        ).map((r) => r.id);
        const candidates = await keepOwnScreens(tx, scope, source.clientId, sourceScreenIds);
        if (isRestricted(scope) && candidates.length === 0) throw new NotFoundError("campagne");
        // T150 : écrans verrouillés, client relu sous le verrou (tous les comptes) ;
        // un écran parti chez un autre client entre-temps n'est pas copié.
        const screenIds = await lockOwnScreens(tx, scope, source.clientId, candidates);
        if (isRestricted(scope) && screenIds.length !== candidates.length) throw new NotFoundError("campagne");
        const copyName = translate(options.locale ?? DEFAULT_LOCALE, "campaigns.copyName", { name: source.name });
        const name = [...copyName].slice(0, NAME_MAX).join("");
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
        const existing = await lockEditableCampaign(tx, ctx, id);
        if (existing.deletingAt !== null) {
          const active = await findActiveCampaignJob(tx, existing);
          return { campaign: existing, job: active ?? (await requestSync(tx, ctx, existing)) };
        }
        const campaign = firstOrNotFound(
          await tx.update(campaigns).set({ deletingAt: new Date() }).where(campaignInScope(tx, ctx, id)).returning(),
          "campagne",
        );
        await audit(tx, ctx, campaign, "request_deletion", { name: campaign.name });
        return { campaign, job: await requestSync(tx, ctx, campaign) };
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

    /**
     * Médias (dans l'ordre) de plusieurs campagnes, en une seule requête (T37,
     * page « Campagnes »). Mêmes règles que `listMedia` ; une campagne hors du
     * périmètre est ignorée (absente du résultat).
     */
    async mediaByCampaign(ctx: AccessContext, campaignIds: readonly string[]): Promise<Map<string, string[]>> {
      const scope = resolveScope(ctx);
      if (campaignIds.length === 0) return new Map();
      for (const id of campaignIds) assertIdentifier(id, "campagne");
      const rows = await db
        .select({ campaignId: campaignMedia.campaignId, value: campaignMedia.mediaId })
        .from(campaignMedia)
        .innerJoin(campaigns, eq(campaigns.id, campaignMedia.campaignId))
        .where(campaignsVisible(db, scope, campaignIds))
        .orderBy(asc(campaignMedia.campaignId), asc(campaignMedia.position));
      return groupByCampaign(rows);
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

    /**
     * Écrans visés, triés par identifiant, seulement ceux du client de la
     * campagne (T150, tous les comptes : un lien vers l'écran d'un autre
     * client est ignoré, y compris par le worker). Gérant : seulement ceux de
     * ses restaurants (les autres : `accessInfo`).
     */
    async listScreens(ctx: AccessContext, campaignId: string): Promise<string[]> {
      const campaign = await findVisibleCampaign(db, ctx, campaignId);
      const rows = await db
        .select({ screenId: campaignScreens.screenId })
        .from(campaignScreens)
        .where(eq(campaignScreens.campaignId, campaign.id))
        .orderBy(asc(campaignScreens.screenId));
      return keepOwnScreens(
        db,
        resolveScope(ctx),
        campaign.clientId,
        rows.map((r) => r.screenId),
      );
    },

    /**
     * Écrans visés par plusieurs campagnes (T37, pages « Campagnes » et
     * « Planning ») : nombre de requêtes fixe. Mêmes règles que `listScreens`
     * (gérant : seulement ses écrans) ; une campagne hors du périmètre est
     * ignorée (absente du résultat). Écrans triés par identifiant (T38).
     */
    async screensByCampaign(ctx: AccessContext, campaignIds: readonly string[]): Promise<Map<string, string[]>> {
      const scope = resolveScope(ctx);
      if (campaignIds.length === 0) return new Map();
      for (const id of campaignIds) assertIdentifier(id, "campagne");
      // T150 : seulement les écrans du client de chaque campagne (et du périmètre).
      const rows = await db
        .select({ campaignId: campaignScreens.campaignId, value: campaignScreens.screenId })
        .from(campaignScreens)
        .innerJoin(campaigns, eq(campaigns.id, campaignScreens.campaignId))
        .innerJoin(screens, and(eq(screens.id, campaignScreens.screenId), eq(screens.clientId, campaigns.clientId)))
        .where(and(campaignsVisible(db, scope, campaignIds), screenScopeCondition(scope)))
        .orderBy(asc(campaignScreens.campaignId), asc(campaignScreens.screenId));
      return groupByCampaign(rows);
    },

    /** Remplace la liste des écrans visés. Chaque écran doit appartenir au client de la campagne. */
    async setScreens(ctx: AccessContext, campaignId: string, screenIds: readonly string[]): Promise<void> {
      await db.transaction(async (tx) => {
        const campaign = await lockModifiableCampaign(tx, ctx, campaignId, screenIds);
        await assertNewScreens(tx, ctx, campaign.clientId, screenIds);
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

    /** Événements Xibo. Gérant : seulement ceux des écrans de ses restaurants. */
    async listXiboEvents(ctx: AccessContext, campaignId: string): Promise<CampaignXiboEvent[]> {
      await findVisibleCampaign(db, ctx, campaignId);
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(campaignXiboEvents)
        .where(
          and(
            eq(campaignXiboEvents.campaignId, campaignId),
            isRestricted(scope)
              ? inArray(
                  campaignXiboEvents.displayGroupId,
                  db.select({ id: screens.xiboDisplayGroupId }).from(screens).where(screenScopeCondition(scope)),
                )
              : undefined,
          ),
        );
    },

    /**
     * Écrans où chaque campagne a encore un passage enregistré (T69) : une
     * version précédente peut y passer tant que la mise à jour n'a pas abouti.
     * Une seule requête. Seulement les campagnes et les écrans du périmètre
     * (gérant : ses écrans) ; une campagne invisible est absente du résultat.
     */
    async scheduledScreensByCampaign(ctx: AccessContext, campaignIds: readonly string[]): Promise<Map<string, string[]>> {
      const scope = resolveScope(ctx);
      if (campaignIds.length === 0) return new Map();
      for (const id of campaignIds) assertIdentifier(id, "campagne");
      const rows = await db
        .selectDistinct({ campaignId: campaignXiboEvents.campaignId, value: screens.id })
        .from(campaignXiboEvents)
        .innerJoin(campaigns, eq(campaigns.id, campaignXiboEvents.campaignId))
        .innerJoin(screens, and(eq(screens.xiboDisplayGroupId, campaignXiboEvents.displayGroupId), eq(screens.clientId, campaigns.clientId)))
        .where(and(campaignsVisible(db, scope, campaignIds), screenScopeCondition(scope)));
      return groupByCampaign(rows);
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
