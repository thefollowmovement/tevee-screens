import "server-only";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import { jobs, media, screenItems, screens } from "@/server/db/schema";
import { resolveScope, assertIdentifier, type AccessContext, type Executor } from "../context";
import { NotFoundError, ValidationError } from "../errors";
import { insertJob, type Job } from "./jobs";
import { screenScopeCondition } from "./screen-scope";
import { SCREEN_NOT_READY } from "@/server/publish/state";

/** Message (client) : l'écran n'est pas encore préparé dans Xibo (partagé avec le worker). */
export { SCREEN_NOT_READY };

const ACTIVE = ["pending", "running", "waiting"] as const;

/**
 * Clé du compteur de demandes dans le payload d'une tâche `publish` : chaque
 * demande sur une tâche active l'incrémente ; le worker ne déclare la
 * publication réussie que si ce compteur n'a pas bougé depuis sa lecture de
 * la liste demandée (voir src/worker/jobs/publish.ts).
 */
export const PUBLISH_REQUESTS_KEY = "publishRequests";

/** Écran du périmètre, ligne verrouillée jusqu'à la fin de la transaction. */
async function lockScreen(tx: Executor, ctx: AccessContext, screenId: string) {
  const scope = resolveScope(ctx);
  assertIdentifier(screenId, "écran");
  const [row] = await tx
    .select()
    .from(screens)
    .where(and(eq(screens.id, screenId), screenScopeCondition(scope)))
    .for("update");
  if (!row) throw new NotFoundError("écran");
  return row;
}

/**
 * Écran préparé dans Xibo pour son client actuel : display group et playlist
 * enregistrés, et dernière tâche `prepare_screen` réussie pour ce client.
 * Utilisé par la publication et par les campagnes (T09b).
 */
export async function isScreenPrepared(tx: Executor, screen: PreparableScreen): Promise<boolean> {
  return (await preparedAmong(tx, [screen])).has(screen.id);
}

type PreparableScreen = Pick<
  typeof screens.$inferSelect,
  "id" | "clientId" | "xiboPlaylistId" | "xiboDisplayGroupId"
>;

/**
 * Identifiants des écrans préparés (règle de `isScreenPrepared`) parmi des
 * écrans déjà lus dans le périmètre, en une seule requête (T37).
 */
export async function preparedAmong(tx: Executor, rows: readonly PreparableScreen[]): Promise<Set<string>> {
  const candidates = rows.filter((s) => s.clientId && s.xiboPlaylistId !== null && s.xiboDisplayGroupId !== null);
  if (candidates.length === 0) return new Set();
  const screenKey = sql<string>`(${jobs.payload} ->> 'screenId')`;
  // La dernière préparation compte quel que soit son client (écran réattribué : pas encore prêt).
  const latest = await tx
    .selectDistinctOn([screenKey], { screenId: screenKey, status: jobs.status, clientId: jobs.clientId })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, "prepare_screen"),
        inArray(
          screenKey,
          candidates.map((s) => s.id),
        ),
      ),
    )
    .orderBy(screenKey, desc(jobs.createdAt), desc(jobs.id));
  const byScreen = new Map(latest.map((j) => [j.screenId, j]));
  return new Set(
    candidates
      .filter((s) => {
        const prepared = byScreen.get(s.id);
        return prepared?.status === "succeeded" && prepared.clientId === s.clientId;
      })
      .map((s) => s.id),
  );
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
     * `jobs_publish_active_idx`) : un double clic renvoie la même tâche. Le
     * compteur `payload.publishRequests` de la tâche active est incrémenté,
     * dans une écriture conditionnée à ce qu'elle soit TOUJOURS active : le
     * worker refait alors l'envoi avec le contenu le plus récent avant de
     * terminer (sa réussite est conditionnée au compteur inchangé). Si la
     * tâche vient de se terminer entre-temps, une nouvelle tâche est créée.
     * Aucune modification n'est perdue et deux tâches n'écrivent jamais en
     * même temps dans la playlist. (Écriture système sur la tâche.)
     */
    async request(ctx: AccessContext, screenId: string): Promise<{ job: Job; created: boolean }> {
      return db.transaction(async (tx) => {
        const screen = await lockScreen(tx, ctx, screenId);
        if (!screen.clientId) throw new ValidationError("Cet écran n'est attribué à aucun client.");
        if (!(await isScreenPrepared(tx, screen))) throw new ValidationError({ key: "publication.screenNotReady" });
        const rows = await tx
          .select({ name: media.name, clientId: media.clientId, xiboMediaId: media.xiboMediaId, deletingAt: media.deletingAt })
          .from(screenItems)
          .innerJoin(media, eq(media.id, screenItems.mediaId))
          .where(eq(screenItems.screenId, screenId))
          .orderBy(asc(screenItems.position), asc(screenItems.createdAt), asc(screenItems.id));
        for (const row of rows) {
          if (row.clientId !== screen.clientId) throw new ValidationError("Un média de cet écran appartient à un autre client.");
          if (row.deletingAt !== null) {
            throw new ValidationError({ key: "publication.itemBeingDeleted", params: { name: row.name } });
          }
          if (row.xiboMediaId === null) {
            throw new ValidationError({ key: "publication.itemNotReady", params: { name: row.name } });
          }
        }
        const active = await findActivePublishJob(tx, screenId);
        if (active) {
          const counter = sql`(${jobs.payload} -> ${PUBLISH_REQUESTS_KEY}::text)`;
          const [marked] = await tx
            .update(jobs)
            .set({
              // T67 : la publication est désormais la sienne.
              requestedByUserId: ctx.userId,
              payload: sql`${jobs.payload} || jsonb_build_object(${PUBLISH_REQUESTS_KEY}::text, (CASE WHEN jsonb_typeof(${counter}) = 'number' THEN (${counter})::text::numeric ELSE 0 END) + 1)`,
            })
            .where(and(eq(jobs.id, active.id), inArray(jobs.status, [...ACTIVE])))
            .returning();
          // Terminée entre la lecture et l'écriture : on en crée une nouvelle.
          if (marked) return { job: marked, created: false };
        }
        const job = await insertJob(tx, ctx, { type: "publish", clientId: screen.clientId, payload: { screenId } });
        return { job, created: true };
      });
    },
  };
}
