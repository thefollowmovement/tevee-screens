import "server-only";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import { jobs, media, screenItems, screens } from "@/server/db/schema";
import { resolveScope, scopeCondition, assertIdentifier, type AccessContext, type Executor } from "../context";
import { NotFoundError, ValidationError } from "../errors";
import { insertJob, type Job } from "./jobs";

/** Message (client) : l'écran n'est pas encore préparé dans Xibo par l'équipe Tevee. */
export const SCREEN_NOT_READY =
  "Cet écran n'est pas encore prêt : l'équipe Tevee termine sa mise en service. Réessayez un peu plus tard.";

const ACTIVE = ["pending", "running", "waiting"] as const;

/** Écran du périmètre, ligne verrouillée jusqu'à la fin de la transaction. */
async function lockScreen(tx: Executor, ctx: AccessContext, screenId: string) {
  const scope = resolveScope(ctx);
  assertIdentifier(screenId, "écran");
  const [row] = await tx
    .select()
    .from(screens)
    .where(and(eq(screens.id, screenId), scopeCondition(scope, screens.clientId)))
    .for("update");
  if (!row) throw new NotFoundError("écran");
  return row;
}

/** Tâche de publication active (en attente, en cours, ou en pause) de l'écran. */
export async function findActivePublishJob(tx: Executor, screenId: string): Promise<Job | undefined> {
  const [row] = await tx
    .select()
    .from(jobs)
    .where(
      and(eq(jobs.type, "publish"), inArray(jobs.status, [...ACTIVE]), sql`${jobs.payload} ->> 'screenId' = ${screenId}`),
    )
    .limit(1);
  return row;
}

/**
 * Publication de « ce qui passe sur cet écran » (T08a). Tout passe par la
 * garde : écran du périmètre, sinon « introuvable ».
 */
export function publicationsRepository(db: Database) {
  return {
    /**
     * Demande de publication. Refus lisibles : écran pas encore préparé
     * (`prepare_screen` jamais réussi pour son client actuel), média pas
     * encore envoyé à Xibo ou en cours de suppression.
     *
     * Une seule publication active par écran (index unique
     * `jobs_publish_active_idx`) : un double clic renvoie la même tâche. Si
     * la tâche active a déjà commencé (en cours ou en attente), elle est
     * marquée « redemandée » (`payload.requestedAgainAt`) : le worker refait
     * alors l'envoi avec le contenu le plus récent avant de terminer, aucune
     * modification n'est perdue et deux tâches n'écrivent jamais en même temps
     * dans la playlist. (Écriture système sur la tâche : le payload n'est pas
     * modifiable par ailleurs côté client.)
     */
    async request(ctx: AccessContext, screenId: string): Promise<{ job: Job; created: boolean }> {
      return db.transaction(async (tx) => {
        const screen = await lockScreen(tx, ctx, screenId);
        if (!screen.clientId) throw new ValidationError("Cet écran n'est attribué à aucun client.");
        const [prepared] = await tx
          .select({ status: jobs.status, clientId: jobs.clientId })
          .from(jobs)
          .where(and(eq(jobs.type, "prepare_screen"), sql`${jobs.payload} ->> 'screenId' = ${screenId}`))
          .orderBy(desc(jobs.createdAt), desc(jobs.id))
          .limit(1);
        if (
          screen.xiboPlaylistId === null ||
          screen.xiboDisplayGroupId === null ||
          prepared?.status !== "succeeded" ||
          prepared.clientId !== screen.clientId
        ) {
          throw new ValidationError(SCREEN_NOT_READY);
        }
        const rows = await tx
          .select({ name: media.name, clientId: media.clientId, xiboMediaId: media.xiboMediaId, deletingAt: media.deletingAt })
          .from(screenItems)
          .innerJoin(media, eq(media.id, screenItems.mediaId))
          .where(eq(screenItems.screenId, screenId))
          .orderBy(asc(screenItems.position));
        for (const row of rows) {
          if (row.clientId !== screen.clientId) throw new ValidationError("Un média de cet écran appartient à un autre client.");
          if (row.deletingAt !== null) {
            throw new ValidationError(`« ${row.name} » est en cours de suppression : retirez-le de l'écran avant de publier.`);
          }
          if (row.xiboMediaId === null) {
            throw new ValidationError(
              `« ${row.name} » n'est pas encore prêt (envoi en cours ou en échec) : attendez la fin de l'envoi ou retirez-le de l'écran.`,
            );
          }
        }
        const active = await findActivePublishJob(tx, screenId);
        if (active) {
          if (active.status !== "pending") {
            await tx
              .update(jobs)
              .set({
                payload: sql`${jobs.payload} || jsonb_build_object('requestedAgainAt', ${new Date().toISOString()}::text)`,
              })
              .where(eq(jobs.id, active.id));
          }
          return { job: active, created: false };
        }
        const job = await insertJob(tx, ctx, { type: "publish", clientId: screen.clientId, payload: { screenId } });
        return { job, created: true };
      });
    },
  };
}
