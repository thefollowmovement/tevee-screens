import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { expressBroadcastScreens, expressBroadcasts } from "@/server/db/schema";
import type { Executor } from "../context";
import { expressNotRemoved } from "../express-job-keys";

// T53 : un écran qui quitte son client, et ses diffusions express (tous les
// liens comptent, même « repris » par une diffusion plus récente).
// À appeler sous le verrou de la ligne de l'écran : un lancement verrouille
// aussi ses écrans, donc aucune diffusion ne peut viser l'écran entre le
// contrôle et le changement de client. Les diffusions ne sont PAS verrouillées
// (l'arrêt verrouille la diffusion puis les écrans : ordre inverse, risque
// d'interblocage) ; c'est sans danger, une diffusion finie ne redevient jamais
// vivante (« Réessayer l'arrêt » ne fait que la retirer).

/**
 * Une diffusion liée à l'écran est-elle encore « vivante », ou pas encore
 * retirée de Xibo pour de bon ? Une seule règle : son dernier retrait doit
 * avoir RÉUSSI. Bloque donc une diffusion
 *   - en attente ou en cours (même fin passée : le worker va la retirer) ;
 *   - avec une tâche active, ou un événement encore enregistré ;
 *   - dont la dernière tâche a échoué ;
 *   - dont le passage a peut-être été créé sans confirmation (T72), sans
 *     tâche réussie depuis.
 * T161 : c'est exactement `expressNotRemoved` (même règle que la suppression
 * d'un média, T112), réutilisée telle quelle. Le dernier cas n'ajoute rien en
 * pratique : il implique déjà une dernière tâche active ou en échec.
 * Jamais de blocage définitif : un retrait échoué est refait tout seul par le
 * worker (`scheduleExpressRetries`, src/worker/jobs/express.ts), y compris pour
 * un client désactivé. Diffusion finie sans événement ni tâche (très
 * ancienne) : ne bloque pas.
 */
export async function hasLiveExpress(tx: Executor, screenId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: expressBroadcasts.id })
    .from(expressBroadcastScreens)
    .innerJoin(expressBroadcasts, eq(expressBroadcasts.id, expressBroadcastScreens.broadcastId))
    .where(
      and(eq(expressBroadcastScreens.screenId, screenId), expressNotRemoved),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * L'écran quitte `clientId` : ses liens vers les diffusions (finies, voir
 * `hasLiveExpress`) de CE client sont supprimés, sinon l'ancien client verrait
 * dans son historique le nom d'un écran devenu celui d'un autre. Les autres
 * écrans de ces diffusions gardent leur lien. Renvoie le nombre de liens
 * supprimés.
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
  return removed.length;
}
