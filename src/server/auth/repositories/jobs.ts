import "server-only";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { jobs } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertOnlyFields,
  ownerForCreate,
  requireAdmin,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { NotFoundError } from "../errors";

export type Job = typeof jobs.$inferSelect;
type JobInsert = typeof jobs.$inferInsert;
export type JobCreate = Pick<JobInsert, "clientId" | "type" | "payload" | "steps">;
export type JobUpdate = Partial<
  Pick<
    JobInsert,
    "status" | "currentStep" | "steps" | "attempts" | "error" | "startedAt" | "finishedAt"
  >
>;

async function findVisibleJob(tx: Executor, ctx: AccessContext, id: string): Promise<Job> {
  const scope = resolveScope(ctx);
  const [row] = await tx
    .select()
    .from(jobs)
    .where(and(eq(jobs.id, id), scopeCondition(scope, jobs.clientId)));
  if (!row) throw new NotFoundError("tâche");
  return row;
}

/**
 * Jobs (actions longues). Le client voit et crée les siens (ex. « Publier ») ;
 * leur avancement est écrit par le worker (accès système) ou l'équipe Tevee.
 * Les jobs sans client (techniques) ne sont visibles que de l'admin global.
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
      assertOnlyFields(input, ["clientId", "type", "payload", "steps"]);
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
      const existing = await findVisibleJob(db, ctx, id);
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
      return db.transaction(async (tx) => {
        const [row] = await tx.update(jobs).set(patch).where(eq(jobs.id, id)).returning();
        await writeAudit(tx, ctx, {
          action: "job.update",
          targetType: "job",
          targetId: id,
          clientId: existing.clientId,
          details: { status: patch.status, currentStep: patch.currentStep },
        });
        return row!;
      });
    },

    async delete(ctx: AccessContext, id: string): Promise<void> {
      const existing = await findVisibleJob(db, ctx, id);
      requireAdmin(ctx);
      await db.transaction(async (tx) => {
        await tx.delete(jobs).where(eq(jobs.id, id));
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
