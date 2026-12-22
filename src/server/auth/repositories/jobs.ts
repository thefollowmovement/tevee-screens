import "server-only";
import { and, desc, eq, gte, inArray, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "@/server/db";
import { JOB_TYPES, SYSTEM_JOB_TYPES, jobs, screens, type JobType } from "@/server/db/schema";
import { CAPTURE_ACTIVE_MAX_AGE_MS, CAPTURE_TOO_OLD_REPLACED } from "@/server/screens/capture-errors";
import { writeAudit } from "../audit";
import {
  allowedFields,
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  requireGlobalAdmin,
  assertIdentifier,
  isRestricted,
  resolveScope,
  RESTRICTED_ACCOUNT_DENIED,
  scopeCondition,
  type AccessContext,
  type Executor,
  type Scope,
} from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { restrictedScreenCondition, screenScopeCondition } from "./screen-scope";
import { restrictedSyncJobCondition } from "./shared-scope";

export type Job = typeof jobs.$inferSelect;
type JobInsert = typeof jobs.$inferInsert;
export type JobCreate = Pick<JobInsert, "clientId" | "payload" | "steps"> & { type: JobType };
export type JobUpdate = Partial<
  Pick<
    JobInsert,
    "status" | "currentStep" | "steps" | "attempts" | "error" | "startedAt" | "finishedAt"
  >
>;
export { JOB_TYPES, SYSTEM_JOB_TYPES, type JobType };

/** Statuts d'un job pas encore terminé. */
const ACTIVE_STATUSES = ["pending", "running", "waiting"] as const;

/** Tâches sans écran qu'un compte gérant voit (la médiathèque est partagée par tout le client). */
const RESTRICTED_JOB_TYPES_WITHOUT_SCREEN: readonly JobType[] = ["upload_media", "delete_media"];

/** Tâches des campagnes et diffusions express (créées seulement par leurs services, dans la garde). */
const SYNC_JOB_TYPES: readonly JobType[] = ["sync_campaign", "sync_express"];

/**
 * Compte gérant (T15c1, T15c2) : liste blanche. Une tâche liée à un écran
 * (`payload.screenId`) n'est visible que si l'écran est dans ses restaurants ;
 * sans écran, seules les tâches de la médiathèque, et celles d'une campagne ou
 * d'une diffusion express qu'il voit (`restrictedSyncJobCondition`).
 * Undefined pour tout autre compte.
 */
function restrictedJobCondition(tx: Executor, scope: Scope): SQL | undefined {
  if (!isRestricted(scope)) return undefined;
  const screenKey = sql`(${jobs.payload} ->> 'screenId')`;
  return or(
    and(sql`${screenKey} IS NOT NULL`, restrictedScreenCondition(tx, scope, screenKey)),
    and(
      sql`${screenKey} IS NULL`,
      isNull(sql`(${jobs.payload} -> 'screenIds')`),
      inArray(jobs.type, [...RESTRICTED_JOB_TYPES_WITHOUT_SCREEN]),
    ),
    and(sql`${screenKey} IS NULL`, restrictedSyncJobCondition(tx, scope)),
  );
}

/** Condition « tâche du périmètre » (client, puis restaurants d'un gérant). */
function jobScopeCondition(tx: Executor, scope: Scope): SQL | undefined {
  return and(scopeCondition(scope, jobs.clientId), restrictedJobCondition(tx, scope));
}

async function findVisibleJob(tx: Executor, ctx: AccessContext, id: string): Promise<Job> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "tâche");
  const [row] = await tx
    .select()
    .from(jobs)
    .where(and(eq(jobs.id, id), jobScopeCondition(tx, scope)));
  if (!row) throw new NotFoundError("tâche");
  return row;
}

const jobInScope = (tx: Executor, ctx: AccessContext, id: string) =>
  and(eq(jobs.id, id), jobScopeCondition(tx, resolveScope(ctx)));

/**
 * Compte gérant : une tâche sur un écran hors de ses restaurants est
 * « introuvable » ; sans écran, seules les tâches de la médiathèque sont permises.
 */
async function assertRestrictedJobAllowed(tx: Executor, scope: Scope, input: JobCreate): Promise<void> {
  if (!isRestricted(scope)) return;
  // Campagnes et diffusions express (T15c2) : créées seulement par leurs services
  // (`jobs.create` les refuse à un compte client), qui ont déjà fait les contrôles
  // du gérant. Le remplacement d'une diffusion plus ancienne crée aussi la tâche
  // de celle-ci, même si elle ne lui est plus visible ensuite.
  if (SYNC_JOB_TYPES.includes(input.type)) return;
  const payload: Record<string, unknown> =
    input.payload && typeof input.payload === "object" ? input.payload : {};
  if (payload.screenIds !== undefined) throw new AccessDeniedError(RESTRICTED_ACCOUNT_DENIED);
  if (payload.screenId !== undefined) {
    assertIdentifier(payload.screenId, "écran");
    const [screen] = await tx
      .select({ id: screens.id })
      .from(screens)
      .where(and(eq(screens.id, payload.screenId), screenScopeCondition(scope)));
    if (!screen) throw new NotFoundError("écran");
    return;
  }
  if (!RESTRICTED_JOB_TYPES_WITHOUT_SCREEN.includes(input.type)) {
    throw new AccessDeniedError(RESTRICTED_ACCOUNT_DENIED);
  }
}

/**
 * Date de création (T74) : `now()` est la même pour toute une transaction ; les
 * tâches du même client créées ensemble reçoivent donc une microseconde d'écart,
 * dans l'ordre de leur création (le worker les prend dans cet ordre). Exemple :
 * diffusion express remplacée, le retrait de l'ancienne puis la nouvelle.
 */
const nextCreatedAt = (clientId: string | null) => sql`coalesce((
  SELECT max(j.created_at) + interval '1 microsecond' FROM ${jobs} j
  WHERE ${clientId === null ? sql`j.client_id IS NULL` : sql`j.client_id = ${clientId}`}
    AND j.created_at >= now() AND j.created_at < now() + interval '1 millisecond'), now())`;

/**
 * T94 : `ON CONFLICT` qui vise `jobs_express_active_idx` (tâche active d'une
 * diffusion express) et lui seul : mêmes expressions et même condition que
 * l'index du schéma (`src/server/db/schema.ts`). PostgreSQL retrouve l'index
 * par sa définition ; s'il ne la reconnaît pas, il refuse la requête (aucun
 * conflit avalé en silence). Drizzle n'accepte que des colonnes comme cible.
 */
const EXPRESS_ACTIVE_CONFLICT = sql.raw(
  `on conflict ((coalesce(client_id, '')), ((payload ->> 'broadcastId'))) where type = 'sync_express' and status in ('pending', 'running', 'waiting') do nothing returning id`,
);

/**
 * Crée un job dans une transaction en cours, avec les contrôles de la garde :
 * type connu, types réservés à l'équipe Tevee, client imposé par le périmètre,
 * `createdByRole` et `requestedByUserId` déduits du contexte, ligne d'audit. Utilisée par
 * `jobs.create`, par l'attribution d'un écran et par la demande de suppression
 * d'un média (la tâche est créée dans la même transaction que l'action).
 * T92 : `skipIfTaken` : si un index unique refuse la ligne (tâche active déjà
 * créée par le worker au même instant), rien n'est créé ni audité et la
 * réponse est `undefined`, au lieu de faire échouer toute la transaction.
 * T94 : seulement l'index de la tâche active d'une diffusion express
 * (`jobs_express_active_idx`, `EXPRESS_ACTIVE_CONFLICT`). Tout autre refus
 * (autre index unique, clé) fait échouer la création comme sans l'option :
 * il n'est plus avalé.
 */
export async function insertJob(tx: Executor, ctx: AccessContext, input: JobCreate): Promise<Job>;
export async function insertJob(
  tx: Executor,
  ctx: AccessContext,
  input: JobCreate,
  options: { skipIfTaken: true },
): Promise<Job | undefined>;
export async function insertJob(
  tx: Executor,
  ctx: AccessContext,
  input: JobCreate,
  options: { skipIfTaken?: boolean } = {},
): Promise<Job | undefined> {
  const scope = resolveScope(ctx);
  assertOnlyFields(input, allowedFields(ctx, ["clientId", "type", "payload"], ["steps"]));
  if (!(JOB_TYPES as readonly string[]).includes(input.type)) {
    throw new ValidationError("Type de tâche inconnu.");
  }
  if (ctx.role !== "admin" && (SYSTEM_JOB_TYPES as readonly string[]).includes(input.type)) {
    throw new AccessDeniedError("Cette tâche est réservée à l'équipe Tevee.");
  }
  const clientId = ownerForCreate(scope, input.clientId, { nullable: true });
  await assertRestrictedJobAllowed(tx, scope, input);
  const createdByRole: Job["createdByRole"] = ctx.role === "admin" ? "admin" : "client";
  const values = { ...input, clientId, createdByRole, requestedByUserId: ctx.userId, createdAt: nextCreatedAt(clientId) };
  let row: Job | undefined;
  if (options.skipIfTaken) {
    const result = await tx.execute(sql`${tx.insert(jobs).values(values).getSQL()} ${EXPRESS_ACTIVE_CONFLICT}`);
    // PGlite rend `{ rows }`, postgres.js (production) un tableau.
    const ids = (Array.isArray(result) ? result : (result as unknown as { rows: unknown[] }).rows) as { id: string }[];
    if (ids.length === 0) return undefined;
    [row] = await tx.select().from(jobs).where(eq(jobs.id, ids[0]!.id));
  } else {
    [row] = await tx.insert(jobs).values(values).returning();
  }
  if (!row) throw new Error("Tâche non créée.");
  await writeAudit(tx, ctx, {
    action: "job.create",
    targetType: "job",
    targetId: row.id,
    clientId,
    details: { type: row.type },
  });
  return row;
}

/**
 * Clé du payload d'une tâche `upload_media` qui ne fait que redonner une chance
 * à la vignette d'un média déjà envoyé (T73). Tâche interne : elle n'empêche pas
 * de supprimer le média et ne compte pas dans son état (T75b).
 */
export const THUMBNAIL_RETRY_KEY = "thumbnailRetry";
const isThumbnailRetry = sql`${jobs.payload} ->> ${THUMBNAIL_RETRY_KEY}::text = 'true'`;

/**
 * Demande de suppression d'un média déjà envoyé (T75b) : retire sa tâche de
 * vignette encore active, même prise par le worker. Celui-ci n'écrit alors plus
 * rien dans la tâche, et ne pose pas de vignette sur un média en suppression.
 * Si la suppression échoue, la vignette pourra être redemandée.
 */
export async function dropActiveThumbnailRetry(tx: Executor, clientId: string, mediaId: string): Promise<void> {
  await tx
    .delete(jobs)
    .where(
      and(
        eq(jobs.type, "upload_media"),
        eq(jobs.clientId, clientId),
        inArray(jobs.status, [...ACTIVE_STATUSES]),
        sql`${jobs.payload} ->> 'mediaId' = ${mediaId}`,
        isThumbnailRetry,
      ),
    );
}

/** Suppression de ce média en cours (tâche `delete_media` active) ? */
export async function hasActiveDeleteMediaJob(tx: Executor, clientId: string, mediaId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, "delete_media"),
        eq(jobs.clientId, clientId),
        inArray(jobs.status, [...ACTIVE_STATUSES]),
        sql`${jobs.payload} ->> 'mediaId' = ${mediaId}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * « Débloquer » un média (T14h) : ses tâches de suppression en échec sont
 * marquées `payload.unblockedAt` (date du déblocage, texte ISO). Une tâche
 * ainsi marquée ne fait plus afficher « Suppression en échec » au commerçant :
 * l'équipe Tevee a vérifié et rendu le média utilisable.
 */
export async function markDeleteMediaJobsUnblocked(
  tx: Executor,
  clientId: string,
  mediaId: string,
  at: Date,
): Promise<void> {
  await tx
    .update(jobs)
    .set({ payload: sql`${jobs.payload} || jsonb_build_object('unblockedAt', ${at.toISOString()}::text)` })
    .where(failedDeleteMediaJobsCondition(clientId, mediaId));
}

/** Tâches de suppression en échec de ce média, pour ce client (T14h, T14i). */
export function failedDeleteMediaJobsCondition(clientId: string, mediaId: string): SQL | undefined {
  return and(
    eq(jobs.type, "delete_media"),
    eq(jobs.clientId, clientId),
    eq(jobs.status, "failed"),
    sql`${jobs.payload} ->> 'mediaId' = ${mediaId}`,
  );
}

/**
 * Jobs (actions longues). Le client voit et crée les siens (ex. « Publier »),
 * avec un type pris dans `JOB_TYPES` ; il n'écrit jamais ni les étapes ni le
 * statut : l'avancement est écrit par le worker (accès système) ou l'équipe
 * Tevee. Les jobs sans client (techniques) ne sont visibles que de l'admin
 * global.
 *
 * RÈGLE POUR LE WORKER : le payload et les étapes d'un job sont des données
 * non fiables. Le worker relit chaque identifiant (écran, média, campagne…)
 * via la garde avec un contexte limité à `job.clientId` avant d'agir dans Xibo.
 * Les types de `SYSTEM_JOB_TYPES` ne sont pas créables par un client, et le
 * worker ne les exécute que si `createdByRole` (écrit ici, d'après le
 * contexte) n'est pas « client ».
 */
export function jobsRepository(db: Database) {
  return {
    /** De la plus récente à la plus ancienne, à la microseconde (T84b) : ne pas retrier avec `createdAt`, une `Date` s'arrête à la milliseconde. */
    async list(
      ctx: AccessContext,
      options: { type?: JobType; activeOnly?: boolean; createdSince?: Date } = {},
    ): Promise<Job[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(jobs)
        .where(
          and(
            jobScopeCondition(db, scope),
            options.type ? eq(jobs.type, options.type) : undefined,
            options.activeOnly ? inArray(jobs.status, [...ACTIVE_STATUSES]) : undefined,
            options.createdSince ? gte(jobs.createdAt, options.createdSince) : undefined,
          ),
        )
        .orderBy(desc(jobs.createdAt), desc(jobs.id));
    },

    get(ctx: AccessContext, id: string): Promise<Job> {
      return findVisibleJob(db, ctx, id);
    },

    /**
     * Dernière tâche du type donné pour chacun des écrans (`payload.screenId`),
     * dans le périmètre du contexte. Même ordre que l'attribution
     * (`assignWithXiboJob`) : date de création puis identifiant, décroissants.
     */
    async latestPerScreen(ctx: AccessContext, type: JobType, screenIds: readonly string[]): Promise<Job[]> {
      const scope = resolveScope(ctx);
      if (screenIds.length === 0) return [];
      for (const id of screenIds) assertIdentifier(id, "écran");
      const screenKey = sql<string>`(${jobs.payload} ->> 'screenId')`;
      return db
        .selectDistinctOn([screenKey])
        .from(jobs)
        .where(and(jobScopeCondition(db, scope), eq(jobs.type, type), inArray(screenKey, [...screenIds])))
        .orderBy(screenKey, desc(jobs.createdAt), desc(jobs.id));
    },

    /**
     * Médiathèque (T14g) : pour chacun des médias donnés (`payload.mediaId`),
     * sa dernière tâche d'envoi ou de suppression, et sa dernière tâche
     * active de ces types, dans le périmètre du contexte. Au plus deux lignes
     * par (client, média), quel que soit l'historique. Triées de la plus
     * récente à la plus ancienne (date de création puis identifiant).
     * `type` (T14h) : seulement les tâches de ce type (ex. la dernière tâche de
     * suppression et la tâche de suppression active, pour l'équipe Tevee).
     * Sans les tâches qui ne refont que la vignette (T75b) : elles cacheraient
     * l'échec d'une suppression.
     * Regroupement par (client de la tâche, média) (T14i) : pour l'équipe
     * Tevee (tous les clients), une tâche d'un autre client qui citerait le
     * même identifiant de média ne remplace jamais celle du propriétaire.
     * L'appelant associe une tâche à un média seulement si `job.clientId` est
     * le client du média.
     */
    async latestMediaJobs(
      ctx: AccessContext,
      mediaIds: readonly string[],
      options: { type?: "upload_media" | "delete_media" } = {},
    ): Promise<Job[]> {
      const scope = resolveScope(ctx);
      if (mediaIds.length === 0) return [];
      for (const id of mediaIds) assertIdentifier(id, "média");
      const types = options.type === undefined ? ["upload_media", "delete_media"] : [options.type];
      if (!types.every((type) => type === "upload_media" || type === "delete_media")) {
        throw new ValidationError("Type de tâche inconnu.");
      }
      const mediaKey = sql<string>`(${jobs.payload} ->> 'mediaId')`;
      const base = and(
        jobScopeCondition(db, scope),
        inArray(jobs.type, types),
        // Comme la médiathèque : seul un identifiant écrit en texte compte.
        sql`jsonb_typeof(${jobs.payload} -> 'mediaId') = 'string'`,
        inArray(mediaKey, [...mediaIds]),
        sql`(${isThumbnailRetry}) IS NOT TRUE`,
      );
      const latestOf = (condition: SQL | undefined) =>
        db
          .selectDistinctOn([jobs.clientId, mediaKey])
          .from(jobs)
          .where(condition)
          .orderBy(jobs.clientId, mediaKey, desc(jobs.createdAt), desc(jobs.id));
      const [latest, active] = await Promise.all([
        latestOf(base),
        latestOf(and(base, inArray(jobs.status, [...ACTIVE_STATUSES]))),
      ]);
      const byId = new Map<string, Job>();
      for (const job of [...latest, ...active]) byId.set(job.id, job);
      // Même milliseconde : ordre d'arrivée gardé (tri stable), la dernière tâche avant la tâche active plus ancienne (T84b).
      return [...byId.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    create(ctx: AccessContext, input: JobCreate): Promise<Job> {
      // Synchronisation d'une campagne (T09b) ou d'une diffusion express (T10a) :
      // créée seulement par son service, dans la transaction de la modification.
      return db.transaction((tx) => {
        resolveScope(ctx); // contexte invalide : refusé par la garde avant tout le reste
        if (ctx.role !== "admin" && (input?.type === "sync_campaign" || input?.type === "sync_express")) {
          throw new AccessDeniedError("Cette tâche est créée automatiquement par l'application.");
        }
        return insertJob(tx, ctx, input);
      });
    },

    /**
     * « Revérifier » un écran (T13b) : tâche `reconcile` (payload : `screenId`)
     * pour le client actuel de l'écran. Équipe Tevee hors de l'espace d'un
     * client seulement. Anti-doublon : ligne de l'écran verrouillée, puis une
     * tâche `reconcile` active (à faire / en cours) de cet écran, pour son
     * client actuel, est rendue
     * telle quelle (`created: false`). Audit : `job.create` (dans `insertJob`).
     */
    async requestReconcile(ctx: AccessContext, screenId: string): Promise<{ job: Job; created: boolean }> {
      requireGlobalAdmin(ctx);
      assertIdentifier(screenId, "écran");
      return db.transaction(async (tx) => {
        const [screen] = await tx
          .select({ id: screens.id, clientId: screens.clientId })
          .from(screens)
          .where(and(eq(screens.id, screenId), screenScopeCondition(resolveScope(ctx))))
          .for("update");
        if (!screen) throw new NotFoundError("écran");
        const [active] = await tx
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.type, "reconcile"),
              inArray(jobs.status, [...ACTIVE_STATUSES]),
              sql`${jobs.payload} ->> 'screenId' = ${screen.id}`,
              // Tâche du client ACTUEL de l'écran : jamais celle d'un ancien client (réattribution).
              screen.clientId === null ? isNull(jobs.clientId) : eq(jobs.clientId, screen.clientId),
            ),
          )
          .orderBy(desc(jobs.createdAt), desc(jobs.id))
          .limit(1);
        if (active) return { job: active, created: false };
        const job = await insertJob(tx, ctx, { type: "reconcile", clientId: screen.clientId, payload: { screenId: screen.id } });
        return { job, created: true };
      });
    },

    /**
     * « Rafraîchir la capture » (T14k) : la demande de capture encore active
     * de cet écran (pour son client actuel), créée il y a plus de 7 jours
     * (worker arrêté longtemps), passe en échec pour ne plus bloquer une
     * nouvelle demande. Mêmes règles que l'entretien du worker : une tâche en
     * cours dont le bail court encore n'est pas touchée. Écran hors périmètre
     * → « introuvable ». `now` : horloge du serveur, jamais une valeur reçue
     * du navigateur. Renvoie le nombre de demandes abandonnées.
     */
    async abandonStaleScreenshot(ctx: AccessContext, screenId: string, now: Date): Promise<number> {
      const scope = resolveScope(ctx);
      assertIdentifier(screenId, "écran");
      return db.transaction(async (tx) => {
        const [screen] = await tx
          .select({ id: screens.id, clientId: screens.clientId })
          .from(screens)
          .where(and(eq(screens.id, screenId), screenScopeCondition(scope)));
        if (!screen) throw new NotFoundError("écran");
        const rows = await tx
          .update(jobs)
          .set({ status: "failed", error: CAPTURE_TOO_OLD_REPLACED, finishedAt: now, runAfter: null })
          .where(
            and(
              jobScopeCondition(tx, scope),
              eq(jobs.type, "screenshot"),
              inArray(jobs.status, [...ACTIVE_STATUSES]),
              sql`${jobs.payload} ->> 'screenId' = ${screen.id}`,
              screen.clientId === null ? isNull(jobs.clientId) : eq(jobs.clientId, screen.clientId),
              lt(jobs.createdAt, new Date(now.getTime() - CAPTURE_ACTIVE_MAX_AGE_MS)),
              or(ne(jobs.status, "running"), isNull(jobs.runAfter), lt(jobs.runAfter, now)),
            ),
          )
          .returning({ id: jobs.id });
        for (const row of rows) {
          await writeAudit(tx, ctx, {
            action: "job.update",
            targetType: "job",
            targetId: row.id,
            clientId: screen.clientId,
            details: { status: "failed", reason: "capture_too_old" },
          });
        }
        return rows.length;
      });
    },

    async update(ctx: AccessContext, id: string, patch: JobUpdate): Promise<Job> {
      return db.transaction(async (tx) => {
        const existing = await findVisibleJob(tx, ctx, id);
        requireAdmin(ctx);
        assertOnlyFields(patch, [
          "status",
          "currentStep",
          "steps",
          "attempts",
          "error",
          "startedAt",
          "finishedAt",
        ]);
        const row = firstOrNotFound(
          await tx.update(jobs).set(patch).where(jobInScope(tx, ctx, id)).returning(),
          "tâche",
        );
        await writeAudit(tx, ctx, {
          action: "job.update",
          targetType: "job",
          targetId: id,
          clientId: existing.clientId,
          details: { status: patch.status, currentStep: patch.currentStep },
        });
        return row;
      });
    },

    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisibleJob(tx, ctx, id);
        requireAdmin(ctx);
        firstOrNotFound(await tx.delete(jobs).where(jobInScope(tx, ctx, id)).returning(), "tâche");
        await writeAudit(tx, ctx, {
          action: "job.delete",
          targetType: "job",
          targetId: id,
          clientId: existing.clientId,
          details: { type: existing.type },
        });
      });
    },
  };
}
