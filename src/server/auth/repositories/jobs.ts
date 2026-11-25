import "server-only";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import { JOB_TYPES, SYSTEM_JOB_TYPES, jobs, type JobType } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  allowedFields,
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  assertIdentifier,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";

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

async function findVisibleJob(tx: Executor, ctx: AccessContext, id: string): Promise<Job> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "tâche");
  const [row] = await tx
    .select()
    .from(jobs)
    .where(and(eq(jobs.id, id), scopeCondition(scope, jobs.clientId)));
  if (!row) throw new NotFoundError("tâche");
  return row;
}

const jobInScope = (ctx: AccessContext, id: string) =>
  and(eq(jobs.id, id), scopeCondition(resolveScope(ctx), jobs.clientId));

/**
 * Crée un job dans une transaction en cours, avec les contrôles de la garde :
 * type connu, types réservés à l'équipe Tevee, client imposé par le périmètre,
 * `createdByRole` déduit du contexte, ligne d'audit. Utilisée par
 * `jobs.create`, par l'attribution d'un écran et par la demande de suppression
 * d'un média (la tâche est créée dans la même transaction que l'action).
 */
export async function insertJob(tx: Executor, ctx: AccessContext, input: JobCreate): Promise<Job> {
  const scope = resolveScope(ctx);
  assertOnlyFields(input, allowedFields(ctx, ["clientId", "type", "payload"], ["steps"]));
  if (!(JOB_TYPES as readonly string[]).includes(input.type)) {
    throw new ValidationError("Type de tâche inconnu.");
  }
  if (ctx.role !== "admin" && (SYSTEM_JOB_TYPES as readonly string[]).includes(input.type)) {
    throw new AccessDeniedError("Cette tâche est réservée à l'équipe Tevee.");
  }
  const clientId = ownerForCreate(scope, input.clientId, { nullable: true });
  const createdByRole = ctx.role === "admin" ? "admin" : "client";
  const [row] = await tx
    .insert(jobs)
    .values({ ...input, clientId, createdByRole })
    .returning();
  await writeAudit(tx, ctx, {
    action: "job.create",
    targetType: "job",
    targetId: row!.id,
    clientId,
    details: { type: row!.type },
  });
  return row!;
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
            scopeCondition(scope, jobs.clientId),
            options.type ? eq(jobs.type, options.type) : undefined,
            options.activeOnly ? inArray(jobs.status, [...ACTIVE_STATUSES]) : undefined,
            options.createdSince ? gte(jobs.createdAt, options.createdSince) : undefined,
          ),
        )
        .orderBy(desc(jobs.createdAt));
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
        .where(and(scopeCondition(scope, jobs.clientId), eq(jobs.type, type), inArray(screenKey, [...screenIds])))
        .orderBy(screenKey, desc(jobs.createdAt), desc(jobs.id));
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
          await tx.update(jobs).set(patch).where(jobInScope(ctx, id)).returning(),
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
        firstOrNotFound(await tx.delete(jobs).where(jobInScope(ctx, id)).returning(), "tâche");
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
