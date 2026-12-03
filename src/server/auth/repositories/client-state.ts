// T32 : désactiver un client coupe TOUT sur ses écrans (décision de Mehdi du
// 2026-12-03) ; le réactiver remet sa liste habituelle et ses campagnes.
//
// Pas de nouveau type de tâche (il faudrait une migration de la contrainte
// `jobs_type_check`) : dans la MÊME transaction que le changement d'état, la
// tâche habituelle de chaque objet est demandée, comme le ferait une action
// du commerçant :
//   - chaque écran du client → `prepare_screen` (le worker, voyant le client
//     désactivé, retire seulement l'événement « toujours » ; réactivé, il
//     refait la préparation, qui le recrée, puis collectNow) ;
//   - chaque campagne → `sync_campaign` (comme une pause : passages retirés ;
//     à la réactivation, comme une reprise) ;
//   - chaque diffusion express en cours ou à venir → « arrêtée » + `sync_express`
//     (comme « Arrêter ») ; elle ne revient jamais.
// Les tâches portent un marqueur de suivi (`clientState`, `clientStateAt`) :
// la fiche du client chez l'équipe Tevee montre leur avancement groupé.
// Une tâche déjà en file au moment du changement n'a pas besoin d'être
// annulée : le worker relit l'état du client au début de chaque tâche, et une
// tâche active réutilisée (campagne, express) voit son compteur incrémenté,
// donc recommence avec l'état le plus récent.
import "server-only";
import { and, desc, eq, exists, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { campaignState } from "@/server/campaigns/occurrences";
import {
  campaignXiboEvents,
  campaigns,
  clients,
  expressBroadcasts,
  jobs,
  screens,
} from "@/server/db/schema";
import { writeAudit } from "../audit";
import { assertIdentifier, requireGlobalAdmin, type AccessContext, type Executor } from "../context";
import { NotFoundError } from "../errors";
import { requestCampaignSync } from "./campaigns";
import type { Client } from "./clients";
import { requestExpressSync, screenIdsOf } from "./express-broadcasts";
import { insertJob, type Job } from "./jobs";

/** Marqueur de suivi dans le payload des tâches demandées par un changement d'état du client. */
export const CLIENT_STATE_KEY = "clientState";
/** Date (ISO) du changement d'état : regroupe les tâches d'une même désactivation / réactivation. */
export const CLIENT_STATE_AT_KEY = "clientStateAt";
export type ClientStateMarker = "inactive" | "active";

/** Raison écrite au journal d'audit d'une diffusion express arrêtée par la désactivation. */
export const EXPRESS_CANCEL_CLIENT_INACTIVE = "client_inactive";

export interface ClientStateChange {
  client: Client;
  /** Faux si le client était déjà dans cet état (rien n'est demandé). */
  changed: boolean;
  screens: number;
  campaigns: number;
  express: number;
}

/**
 * Change l'état du client et demande, dans la même transaction, les tâches
 * qui coupent (ou remettent) ce qui passe sur ses écrans. Admin global
 * seulement. Seuls les écrans, campagnes et diffusions DE CE CLIENT (lus sous
 * verrou de la ligne du client) sont concernés : jamais ceux d'un autre.
 */
export async function setClientActiveWithJobs(
  tx: Executor,
  ctx: AccessContext,
  clientId: string,
  active: boolean,
  now: Date,
): Promise<ClientStateChange> {
  requireGlobalAdmin(ctx);
  assertIdentifier(clientId, "client");
  const [existing] = await tx.select().from(clients).where(eq(clients.id, clientId)).for("update");
  if (!existing) throw new NotFoundError("client");
  const [client] = await tx.update(clients).set({ active }).where(eq(clients.id, clientId)).returning();
  await writeAudit(tx, ctx, {
    action: "client.update",
    targetType: "client",
    targetId: clientId,
    clientId,
    details: { active },
  });
  if (existing.active === active) return { client: client!, changed: false, screens: 0, campaigns: 0, express: 0 };

  const marker = { [CLIENT_STATE_KEY]: active ? "active" : "inactive", [CLIENT_STATE_AT_KEY]: now.toISOString() };

  // Écrans du client : retrait (ou retour) de la liste habituelle.
  const own = await tx
    .select({ id: screens.id })
    .from(screens)
    .where(eq(screens.clientId, clientId))
    .orderBy(screens.id);
  for (const s of own) {
    await insertJob(tx, ctx, { type: "prepare_screen", clientId, payload: { screenId: s.id, ...marker } });
  }

  // Campagnes : désactivation → toutes celles qui peuvent avoir des passages
  // dans Xibo (actives, ou avec un passage enregistré) ; réactivation → les
  // actives non terminées (celles en pause restent en pause).
  const notDeleting = and(eq(campaigns.clientId, clientId), isNull(campaigns.deletingAt));
  const candidates = await tx
    .select()
    .from(campaigns)
    .where(
      active
        ? and(notDeleting, eq(campaigns.status, "active"))
        : and(
            notDeleting,
            or(
              eq(campaigns.status, "active"),
              exists(
                tx
                  .select({ one: sql`1` })
                  .from(campaignXiboEvents)
                  .where(eq(campaignXiboEvents.campaignId, campaigns.id)),
              ),
            ),
          ),
    )
    .orderBy(campaigns.id);
  let campaignCount = 0;
  for (const campaign of candidates) {
    if (active && campaignState(campaign, "active", now).kind === "ended") continue;
    await requestCampaignSync(tx, ctx, campaign, marker);
    campaignCount++;
  }

  // Diffusions express (désactivation seulement) : en cours ou à venir → arrêtées ;
  // déjà arrêtées mais encore enregistrées dans Xibo → nouveau retrait.
  let expressCount = 0;
  if (!active) {
    const live = and(
      inArray(expressBroadcasts.status, ["pending", "active"]),
      sql`${expressBroadcasts.endsAt} > ${now.toISOString()}::timestamptz`,
    );
    const broadcasts = await tx
      .select()
      .from(expressBroadcasts)
      .where(
        and(
          eq(expressBroadcasts.clientId, clientId),
          or(live, and(eq(expressBroadcasts.status, "cancelled"), isNotNull(expressBroadcasts.xiboEventId))),
        ),
      )
      .orderBy(expressBroadcasts.id)
      .for("update");
    for (const b of broadcasts) {
      let broadcast = b;
      if (b.status === "pending" || b.status === "active") {
        [broadcast] = await tx
          .update(expressBroadcasts)
          .set({ status: "cancelled" })
          .where(and(eq(expressBroadcasts.id, b.id), eq(expressBroadcasts.clientId, clientId)))
          .returning();
        await writeAudit(tx, ctx, {
          action: "express.cancel",
          targetType: "express_broadcast",
          targetId: b.id,
          clientId,
          details: { previousStatus: b.status, reason: EXPRESS_CANCEL_CLIENT_INACTIVE },
        });
      }
      await requestExpressSync(tx, ctx, broadcast!, await screenIdsOf(tx, b.id), marker);
      expressCount++;
    }
  }

  return { client: client!, changed: true, screens: own.length, campaigns: campaignCount, express: expressCount };
}

/** Tâches demandées par le DERNIER changement d'état du client (vide si aucun). */
export async function latestClientStateJobs(
  tx: Executor,
  ctx: AccessContext,
  clientId: string,
): Promise<{ marker: ClientStateMarker; at: string; jobs: Job[] } | null> {
  requireGlobalAdmin(ctx);
  assertIdentifier(clientId, "client");
  const atKey = sql<string>`(${jobs.payload} ->> ${CLIENT_STATE_AT_KEY}::text)`;
  const markerKey = sql<string>`(${jobs.payload} ->> ${CLIENT_STATE_KEY}::text)`;
  // Dernier changement : date la plus récente, puis tâche créée la plus récemment.
  const [latest] = await tx
    .select({ at: atKey, marker: markerKey })
    .from(jobs)
    .where(and(eq(jobs.clientId, clientId), isNotNull(atKey), inArray(markerKey, ["inactive", "active"])))
    .orderBy(desc(atKey), desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  if (!latest) return null;
  const rows = await tx
    .select()
    .from(jobs)
    .where(and(eq(jobs.clientId, clientId), eq(atKey, latest.at), eq(markerKey, latest.marker)))
    .orderBy(jobs.createdAt, jobs.id);
  return { marker: latest.marker as ClientStateMarker, at: latest.at, jobs: rows };
}

/**
 * Campagnes « suspendues (client désactivé) » : actives (choix du commerçant
 * gardé), pas en suppression, pas terminées. Elles reviendront à la réactivation.
 */
export async function suspendedCampaignCount(
  tx: Executor,
  ctx: AccessContext,
  clientId: string,
  now: Date,
): Promise<number> {
  requireGlobalAdmin(ctx);
  assertIdentifier(clientId, "client");
  const rows = await tx
    .select()
    .from(campaigns)
    .where(and(eq(campaigns.clientId, clientId), isNull(campaigns.deletingAt), eq(campaigns.status, "active")));
  return rows.filter((c) => campaignState(c, "active", now).kind !== "ended").length;
}
