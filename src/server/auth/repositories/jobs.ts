import "server-only";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { JOB_TYPES, jobs, type JobType } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  allowedFields,
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { NotFoundError, ValidationError } from "../errors";

export type Job = typeof jobs.$inferSelect;
type JobInsert = typeof jobs.$inferInsert;
export type JobCreate = Pick<JobInsert, "clientId" | "payload" | "steps"> & { type: JobType };
export type JobUpdate = Partial<
  Pick<
    JobInsert,
    "status" | "currentStep" | "steps" | "attempts" | "error" | "startedAt" | "finishedAt"
  >
>;
export { JOB_TYPES, type JobType };

async function findVisibleJob(tx: Executor, ctx: AccessContext, id: string): Promise<Job> {
  const scope = resolveScope(ctx);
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
 * Jobs (actions longues). Le client voit et crée les siens (ex. « Publier »),
 * avec un type pris dans `JOB_TYPES` ; il n'écrit jamais ni les étapes ni le
 * statut : l'avancement est écrit par le worker (accès système) ou l'équipe
 * Tevee. Les jobs sans client (techniques) ne sont visibles que de l'admin
 * global.
 *
 * RÈGLE POUR LE WORKER : le payload et les étapes d'un job sont des données
 * non fiables. Le worker relit chaque identifiant (écran, média, campagne…)
 * via la garde avec un contexte limité à `job.clientId` avant d'agir dans Xibo.
 */
export function jobsRepository(db: Database) {
  return {
    async list(ctx: AccessContext): Promise<Job[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(jobs)
        .where(scopeCondition(scope, jobs.clientId))
        .orderBy(desc(jobs.createdAt));
    },

    get(ctx: AccessContext, id: string): Promise<Job> {
      return findVisibleJob(db, ctx, id);
    },

    async create(ctx: AccessContext, input: JobCreate): Promise<Job> {
      const scope = resolveScope(ctx);
      assertOnlyFields(input, allowedFields(ctx, ["clientId", "type", "payload"], ["steps"]));
      if (!(JOB_TYPES as readonly string[]).includes(input.type)) {
        throw new ValidationError("Type de tâche inconnu.");
      }
      const clientId = ownerForCreate(scope, input.clientId, { nullable: true });
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(jobs).values({ ...input, clientId }).returning();
        await writeAudit(tx, ctx, {
          action: "job.create",
          targetType: "job",
          targetId: row!.id,
          clientId,
          details: { type: row!.type },
        });
        return row!;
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
