// Aide des tests du worker (T136) : la campagne est-elle arrivée à l'écran ?
//
// RÉSERVÉ AUX TESTS. À appeler après avoir lancé les tâches (`runAll()`).
// Avant T136, `arret-incomplet.t88.qa` lisait directement le passage de la
// campagne : quand la tâche avait échoué (Xibo simulé lent, machine chargée),
// le test tombait plus loin sur un `undefined` incompréhensible. Ici, l'échec
// dit l'état de la tâche de campagne (statut, essais, erreur).
// T185 : même chose pour la diffusion express (`expressEventId`).
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import { campaigns, campaignXiboEvents, expressBroadcasts, jobs } from "@/server/db/schema";

/**
 * Numéro Xibo du passage de la campagne `campaignId`. Échoue avec un message
 * clair si la campagne n'existe pas, si la dernière tâche `sync_campaign` de la
 * campagne n'a pas réussi, ou si aucun passage n'est enregistré. À appeler juste
 * après la création de la campagne et `runAll()` : seule compte la tâche la plus
 * récente de la campagne (départagée par `id` si deux tâches ont le même
 * `createdAt`), et seulement parmi les tâches du client de la campagne (T185 :
 * une tâche d'un autre client qui porterait le même `campaignId` est ignorée).
 */
export async function campaignEventId(db: Database, campaignId: string): Promise<number> {
  const [campaign] = await db.select({ clientId: campaigns.clientId }).from(campaigns).where(eq(campaigns.id, campaignId));
  if (!campaign) throw new Error(`Campagne ${campaignId} introuvable : aucune ligne dans la table campaigns`);
  const [job] = await db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.type, "sync_campaign"),
        eq(jobs.clientId, campaign.clientId),
        sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`,
      ),
    )
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  // Plusieurs passages (campagne sur plusieurs écrans) : le plus ancien d'abord
  // (`createdAt` croissant), départagé par `id` croissant ; toujours le même.
  const [event] = await db
    .select()
    .from(campaignXiboEvents)
    .where(eq(campaignXiboEvents.campaignId, campaignId))
    .orderBy(asc(campaignXiboEvents.createdAt), asc(campaignXiboEvents.id))
    .limit(1);
  if (job?.status === "succeeded" && event) return event.xiboEventId;
  const state = job
    ? `dernière tâche sync_campaign au statut « ${job.status} » après ${job.attempts} essai(s), erreur : ${job.error ?? "aucune"}`
    : "aucune tâche sync_campaign";
  throw new Error(
    `Campagne ${campaignId} pas à l'écran après les tâches (${event ? "passage enregistré" : "aucun passage enregistré"}) : ${state}`,
  );
}

/**
 * Numéro Xibo du passage de la diffusion express `broadcastId` (T185). Échoue
 * avec un message clair si la diffusion n'existe pas ou n'a pas de passage :
 * statut, nombre d'essais et erreur de la dernière tâche `sync_express` de
 * cette diffusion et de son client (triée par `createdAt` puis `id`), au lieu
 * d'un `undefined`. Contrairement à `campaignEventId`, le passage est rendu dès
 * qu'il existe, quel que soit l'état de la tâche (asymétrie voulue).
 */
export async function expressEventId(db: Database, broadcastId: string): Promise<number> {
  const [row] = await db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcastId));
  if (!row) throw new Error(`Diffusion express ${broadcastId} introuvable : aucune ligne dans la table express_broadcasts`);
  if (row.xiboEventId !== null) return row.xiboEventId;
  const [job] = await db
    .select()
    .from(jobs)
    .where(
      and(eq(jobs.type, "sync_express"), eq(jobs.clientId, row.clientId), sql`${jobs.payload} ->> 'broadcastId' = ${broadcastId}`),
    )
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  const state = job
    ? `dernière tâche sync_express au statut « ${job.status} » après ${job.attempts} essai(s), erreur : ${job.error ?? "aucune"}`
    : "aucune tâche sync_express";
  throw new Error(`Diffusion express ${broadcastId} sans passage après les tâches (diffusion « ${row.status} ») : ${state}`);
}
