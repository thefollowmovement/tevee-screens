// Aide des tests du worker (T136) : la campagne est-elle arrivée à l'écran ?
//
// RÉSERVÉ AUX TESTS. À appeler après avoir lancé les tâches (`runAll()`).
// Avant T136, `arret-incomplet.t88.qa` lisait directement le passage de la
// campagne : quand la tâche avait échoué (Xibo simulé lent, machine chargée),
// le test tombait plus loin sur un `undefined` incompréhensible. Ici, l'échec
// dit l'état de la tâche de campagne (statut, essais, erreur).
import { and, desc, eq, sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import { campaignXiboEvents, jobs } from "@/server/db/schema";

/**
 * Numéro Xibo du passage de la campagne `campaignId`. Échoue avec un message
 * clair si la dernière tâche `sync_campaign` de la campagne n'a pas réussi, ou
 * si aucun passage n'est enregistré. À appeler juste après la création de la
 * campagne et `runAll()` : seule compte la tâche la plus récente de la campagne
 * (départagée par `id` si deux tâches ont le même `createdAt`).
 */
export async function campaignEventId(db: Database, campaignId: string): Promise<number> {
  const [job] = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  const [event] = await db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
  if (job?.status === "succeeded" && event) return event.xiboEventId;
  const state = job
    ? `dernière tâche sync_campaign au statut « ${job.status} » après ${job.attempts} essai(s), erreur : ${job.error ?? "aucune"}`
    : "aucune tâche sync_campaign";
  throw new Error(
    `Campagne ${campaignId} pas à l'écran après les tâches (${event ? "passage enregistré" : "aucun passage enregistré"}) : ${state}`,
  );
}
