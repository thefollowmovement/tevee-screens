import "server-only";
// T108b : demande de suppression d'un écran sans client (équipe Tevee, admin
// global seulement). Tous les contrôles sont faits sous le verrou de la ligne
// de l'écran (`SELECT … FOR UPDATE`) : une attribution concurrente attend la
// fin de la transaction, puis voit la marque « suppression en cours »
// (`deleting_at`) et est refusée (`assignInTx`).
//
// La suppression elle-même est une tâche `delete_screen` (worker,
// src/worker/jobs/delete-screen.ts) : objets Xibo dédiés à l'écran supprimés
// (jamais l'appareil), puis la ligne. Rien n'est supprimé ici.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { expressBroadcastScreens, jobs, screens } from "@/server/db/schema";
import { writeAudit } from "../audit";
import { assertIdentifier, requireGlobalAdmin, resolveScope, type AccessContext, type Executor } from "../context";
import { NotFoundError, ValidationError } from "../errors";
import { checkCampaignLinks, removeCampaignLinks, ScreenInCampaignsError } from "./campaign-release";
import { insertJob, type Job } from "./jobs";
import { screenScopeCondition } from "./screen-scope";

type Screen = typeof screens.$inferSelect;

const ACTIVE = ["pending", "running", "waiting"] as const;

/** Toute tâche qui vise cet écran, quel que soit son type (même règle que l'attribution, T06a). */
export function jobTouchesScreen(screenId: string) {
  return sql`(${jobs.payload} ->> 'screenId' = ${screenId} OR (jsonb_typeof(${jobs.payload} -> 'screenIds') = 'array' AND ${jobs.payload} -> 'screenIds' @> ${JSON.stringify([screenId])}::jsonb))`;
}

export interface ScreenDeletionRequest {
  screen: Screen;
  job: Job;
  /** Vrai : une suppression était déjà en cours (double clic), aucune nouvelle tâche. */
  alreadyRequested: boolean;
}

/**
 * Demande la suppression de l'écran `id`. Refusée (message clair, FR + EN) si
 * l'écran a un client, s'il reste un lien vers une diffusion express ou vers
 * une campagne encore enregistrée sur son groupe (T150 : un lien sans effet
 * est retiré), ou si une autre tâche sur l'écran n'est pas terminée. Une
 * suppression déjà en cours est renvoyée telle quelle ; une suppression en
 * échec est relancée (nouvelle tâche). Ligne d'audit `screen.delete_requested`.
 */
export async function requestScreenDeletionInTx(tx: Executor, ctx: AccessContext, id: string): Promise<ScreenDeletionRequest> {
  requireGlobalAdmin(ctx);
  assertIdentifier(id, "écran");
  const [screen] = await tx
    .select()
    .from(screens)
    .where(and(eq(screens.id, id), screenScopeCondition(resolveScope(ctx))))
    .for("update");
  if (!screen) throw new NotFoundError("écran");
  if (screen.clientId !== null) throw new ValidationError({ key: "admin.error.screenDeleteAssigned" });

  const active = await tx
    .select()
    .from(jobs)
    .where(and(jobTouchesScreen(id), inArray(jobs.status, [...ACTIVE])))
    .orderBy(desc(jobs.createdAt), desc(jobs.id));
  const deletion = active.find((j) => j.type === "delete_screen");
  if (screen.deletingAt !== null && deletion) return { screen, job: deletion, alreadyRequested: true };
  if (active.length > 0) throw new ValidationError({ key: "admin.error.screenDeleteJob" });

  // T150 : l'écran n'a pas de client, tout lien vers une campagne est donc
  // celui d'un autre client, laissé par erreur. Sans passage enregistré sur
  // le groupe de l'écran, il est sans effet : retiré (compté au journal) ;
  // sinon, refus qui nomme ces campagnes et leur client (T197), rien n'est modifié.
  // `blocking` est toujours vide ici : une campagne a toujours un client
  // (`campaigns.client_id` non nul), jamais celui d'un écran qui n'en a pas.
  const campaignLinks = await checkCampaignLinks(tx, screen, new Date());
  if (campaignLinks.foreign.length > 0) throw new ScreenInCampaignsError([], campaignLinks.foreign, false);
  const [expressLink] = await tx
    .select({ id: expressBroadcastScreens.broadcastId })
    .from(expressBroadcastScreens)
    .where(eq(expressBroadcastScreens.screenId, id))
    .limit(1);
  if (expressLink) throw new ValidationError({ key: "admin.error.screenDeleteExpress" });
  const removedForeignCampaigns = await removeCampaignLinks(tx, id, campaignLinks.foreignRemovable);

  const [marked] = await tx
    .update(screens)
    .set({ deletingAt: screen.deletingAt ?? new Date() })
    .where(eq(screens.id, id))
    .returning();
  const job = await insertJob(tx, ctx, {
    type: "delete_screen",
    clientId: null,
    payload: { screenId: id },
  });
  await writeAudit(tx, ctx, {
    action: "screen.delete_requested",
    targetType: "screen",
    targetId: id,
    clientId: null,
    details: {
      name: screen.name,
      xiboDisplayId: screen.xiboDisplayId,
      ...(removedForeignCampaigns > 0 ? { removedForeignCampaigns } : {}),
    },
  });
  return { screen: marked ?? screen, job, alreadyRequested: false };
}
