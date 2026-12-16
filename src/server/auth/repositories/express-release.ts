import "server-only";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { expressBroadcastScreens, expressBroadcasts, jobs } from "@/server/db/schema";
import type { Executor } from "../context";
import { EXPRESS_AFTER_FAILURE_KEY, EXPRESS_SYNC_REQUESTS_KEY } from "../express-job-keys";

// T53 : un écran qui quitte son client, et ses diffusions express (tous les
// liens comptent, même « repris » par une diffusion plus récente).
// À appeler sous le verrou de la ligne de l'écran : un lancement verrouille
// aussi ses écrans, donc aucune diffusion ne peut viser l'écran entre le
// contrôle et le changement de client. Les diffusions ne sont PAS verrouillées
// (l'arrêt verrouille la diffusion puis les écrans : ordre inverse, risque
// d'interblocage) ; c'est sans danger, une diffusion finie ne redevient jamais
// vivante (« Réessayer l'arrêt » ne fait que la retirer).

const ofBroadcast = sql`j.type = 'sync_express' AND j.client_id = ${expressBroadcasts.clientId}
  AND j.payload ->> 'broadcastId' = ${expressBroadcasts.id}`;
const hasJob = (condition: SQL) => sql`EXISTS (SELECT 1 FROM ${jobs} j WHERE ${ofBroadcast} AND ${condition})`;
const lastJobFailed = sql`coalesce((SELECT j.status FROM ${jobs} j WHERE ${ofBroadcast}
  ORDER BY j.created_at DESC, j.id DESC LIMIT 1) = 'failed', false)`;

/**
 * Une diffusion liée à l'écran est-elle encore « vivante » ? Chaque cas
 * bloquant se débloque : tout seul (le worker passe) ou par « Arrêter » /
 * « Réessayer l'arrêt » sur la page du client.
 *   - une de ses tâches est en attente ou en cours ;
 *   - en attente ou en cours, même fin passée (le worker va la retirer).
 *     Exception : sa fin est passée et le retrait a échoué définitivement. Plus
 *     aucun bouton ni aucune tâche ne s'en occupe, bloquer serait définitif, et
 *     Xibo ne l'affiche plus (fin passée) ;
 *   - annulée (ou finie) avec un événement encore enregistré dans Xibo ;
 *   - en échec, ou annulée dont la dernière tâche a échoué, tant que le retrait
 *     après échec du worker n'est pas passé (`scheduleExpressCleanups`) ;
 *   - annulée, retrait après échec échoué lui aussi, sur PLUSIEURS écrans : la
 *     préparation / libération de l'écran ne supprime pas un événement partagé
 *     avec d'autres écrans (`planEvents`, prepare-screen.ts). « Réessayer
 *     l'arrêt » reste proposé. Sur un seul écran, elle supprime tout événement
 *     resté sur son groupe : pas de blocage.
 */
export async function hasLiveExpress(tx: Executor, screenId: string): Promise<boolean> {
  const noCleanupYet = sql`NOT ${hasJob(sql`j.payload ->> ${EXPRESS_AFTER_FAILURE_KEY} = 'true'`)}`;
  const severalScreens = sql`(SELECT count(*) FROM ${expressBroadcastScreens} l WHERE l.broadcast_id = ${expressBroadcasts.id}) > 1`;
  const [row] = await tx
    .select({ id: expressBroadcasts.id })
    .from(expressBroadcastScreens)
    .innerJoin(expressBroadcasts, eq(expressBroadcasts.id, expressBroadcastScreens.broadcastId))
    .where(
      and(
        eq(expressBroadcastScreens.screenId, screenId),
        sql`(
          ${hasJob(sql`j.status IN ('pending', 'running', 'waiting')`)}
          OR ${expressBroadcasts.status} = 'pending'
          OR (${expressBroadcasts.status} = 'active'
            AND NOT ${hasJob(sql`j.status = 'failed' AND j.created_at >= ${expressBroadcasts.endsAt}`)})
          OR (${expressBroadcasts.status} NOT IN ('pending', 'active') AND ${expressBroadcasts.xiboEventId} IS NOT NULL)
          OR (${expressBroadcasts.status} = 'failed' AND ${noCleanupYet})
          OR (${expressBroadcasts.status} = 'cancelled' AND ${lastJobFailed} AND (${noCleanupYet} OR ${severalScreens}))
        )`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * L'écran quitte `clientId` : ses liens vers les diffusions (finies, voir
 * `hasLiveExpress`) de CE client sont supprimés, sinon l'ancien client verrait
 * dans son historique le nom d'un écran devenu celui d'un autre. Les autres
 * écrans de ces diffusions gardent leur lien. Diffusion dont le dernier retrait
 * a échoué : un nouvel essai est demandé, daté juste avant la tâche de l'écran
 * (créée ensuite dans la même transaction) pour passer avant elle. Renvoie le
 * nombre de liens supprimés.
 */
export async function removeFinishedExpressLinks(tx: Executor, screenId: string, clientId: string): Promise<number> {
  const ofClient = tx
    .select({ id: expressBroadcasts.id })
    .from(expressBroadcasts)
    .where(eq(expressBroadcasts.clientId, clientId));
  const removed = await tx
    .delete(expressBroadcastScreens)
    .where(and(eq(expressBroadcastScreens.screenId, screenId), inArray(expressBroadcastScreens.broadcastId, ofClient)))
    .returning({ broadcastId: expressBroadcastScreens.broadcastId });
  if (removed.length === 0) return 0;
  const toRetry = await tx
    .select({ id: expressBroadcasts.id })
    .from(expressBroadcasts)
    .where(
      and(
        inArray(
          expressBroadcasts.id,
          removed.map((r) => r.broadcastId),
        ),
        lastJobFailed,
      ),
    );
  if (toRetry.length > 0) {
    await tx
      .insert(jobs)
      .values(
        toRetry.map((b) => ({
          type: "sync_express" as const,
          clientId,
          createdByRole: "system" as const,
          payload: { broadcastId: b.id, [EXPRESS_SYNC_REQUESTS_KEY]: 0, [EXPRESS_AFTER_FAILURE_KEY]: true },
          createdAt: sql`now() - interval '1 millisecond'`,
        })),
      )
      .onConflictDoNothing();
  }
  return removed.length;
}
