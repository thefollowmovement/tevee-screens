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
// T33 : « Relancer l'arrêt » (client désactivé, arrêt incomplet) redemande les
// mêmes tâches de retrait sans changer l'état du client.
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
import { requestCampaignSync, type Campaign } from "./campaigns";
import type { Client } from "./clients";
import { requestExpressSync, screenIdsOf, type ExpressBroadcast } from "./express-broadcasts";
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

  const targets = await clientStateTargets(tx, clientId, active, now);
  const counts = await requestClientStateJobs(tx, ctx, clientId, active, now, targets);
  return { client: client!, changed: true, ...counts };
}

export interface ClientStateJobCounts {
  screens: number;
  campaigns: number;
  express: number;
}

/** Ce qu'un changement d'état du client doit couper (ou remettre) : SES écrans, campagnes et diffusions express. */
interface ClientStateTargets {
  screenIds: string[];
  campaigns: Campaign[];
  broadcasts: ExpressBroadcast[];
}

/**
 * Liste, sans rien écrire, ce que la désactivation (`active` faux) ou la
 * réactivation (`active` vrai) du client doit toucher. Appelée sous le verrou
 * de la ligne du client ; les diffusions express sont verrouillées à leur tour.
 * `now` : heure métier (campagne terminée, express encore à l'antenne).
 */
async function clientStateTargets(
  tx: Executor,
  clientId: string,
  active: boolean,
  now: Date,
): Promise<ClientStateTargets> {
  // Écrans du client : retrait (ou retour) de la liste habituelle.
  const own = await tx
    .select({ id: screens.id })
    .from(screens)
    .where(eq(screens.clientId, clientId))
    .orderBy(screens.id);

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
  const campaignTargets = candidates.filter(
    (campaign) => !active || campaignState(campaign, "active", now).kind !== "ended",
  );

  // Diffusions express (désactivation seulement) : en cours ou à venir → arrêtées ;
  // déjà arrêtées mais encore enregistrées dans Xibo → nouveau retrait.
  let broadcasts: ExpressBroadcast[] = [];
  if (!active) {
    const live = and(
      inArray(expressBroadcasts.status, ["pending", "active"]),
      sql`${expressBroadcasts.endsAt} > ${now.toISOString()}::timestamptz`,
    );
    broadcasts = await tx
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
  }

  return { screenIds: own.map((s) => s.id), campaigns: campaignTargets, broadcasts };
}

/**
 * Demande les tâches qui coupent (`active` faux) ou remettent (`active` vrai)
 * ce qui passe sur les écrans du client (`targets`, lus par
 * `clientStateTargets` dans la même transaction). Appelée sous le verrou de la
 * ligne du client, dans la transaction de l'appelant (changement d'état, T32,
 * ou « Relancer l'arrêt », T33). `at` : date du marqueur de suivi.
 */
async function requestClientStateJobs(
  tx: Executor,
  ctx: AccessContext,
  clientId: string,
  active: boolean,
  at: Date,
  targets: ClientStateTargets,
): Promise<ClientStateJobCounts> {
  const marker = { [CLIENT_STATE_KEY]: active ? "active" : "inactive", [CLIENT_STATE_AT_KEY]: at.toISOString() };

  for (const screenId of targets.screenIds) {
    await insertJob(tx, ctx, { type: "prepare_screen", clientId, payload: { screenId, ...marker } });
  }
  for (const campaign of targets.campaigns) {
    await requestCampaignSync(tx, ctx, campaign, marker);
  }
  for (const b of targets.broadcasts) {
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
  }

  return { screens: targets.screenIds.length, campaigns: targets.campaigns.length, express: targets.broadcasts.length };
}

/** Tâche « Remplacée par une nouvelle attribution de l'écran » : l'écran n'est plus concerné (compte comme terminée). */
const REPLACED_BY_ASSIGNMENT = "Remplacée par une nouvelle attribution de l'écran.";

/**
 * Une tâche en échec ne compte plus comme « en échec » (mais comme terminée)
 * quand son écran n'est plus concerné :
 *   - « Remplacée par une nouvelle attribution de l'écran » (annulée avant de
 *     commencer) ;
 *   - T33 : `prepare_screen` d'un écran qui n'appartient PLUS au client
 *     (libéré ou attribué à un autre client : son nettoyage dans Xibo a été
 *     fait à ce moment-là, et la relance ne le toucherait plus).
 * Un écran ENCORE au client garde sa tâche en échec : jamais « Tout est
 * arrêté » alors qu'un de ses écrans peut encore diffuser.
 */
function noLongerConcerned(
  j: Pick<Job, "type" | "status" | "error" | "payload">,
  ownedScreenIds: ReadonlySet<string>,
): boolean {
  if (j.status !== "failed") return false;
  if (j.error === REPLACED_BY_ASSIGNMENT) return true;
  const screenId = j.payload.screenId;
  return j.type === "prepare_screen" && typeof screenId === "string" && !ownedScreenIds.has(screenId);
}

/**
 * Compte les tâches d'un changement d'état : terminées, en échec, encore en
 * cours. `ownedScreenIds` : écrans appartenant AUJOURD'HUI au client (voir
 * `noLongerConcerned`).
 */
export function summarizeClientStateJobs(
  jobs: readonly Pick<Job, "type" | "status" | "error" | "payload">[],
  ownedScreenIds: readonly string[],
) {
  const owned = new Set(ownedScreenIds);
  let done = 0;
  let failed = 0;
  for (const j of jobs) {
    if (j.status === "succeeded" || noLongerConcerned(j, owned)) done++;
    else if (j.status === "failed") failed++;
  }
  return { total: jobs.length, done, failed, running: jobs.length - done - failed };
}

/**
 * Résultat de « Relancer l'arrêt » (T33) : `requested` (tâches demandées),
 * ou refus sans rien demander — `clientActive` (réactivé entre-temps),
 * `running` (arrêt déjà en cours, par exemple double clic), `notNeeded`
 * (arrêt complet, ou aucun arrêt suivi), `nothingLeft` (des tâches sont en
 * échec, mais le client n'a plus aucun écran, campagne ni diffusion express à
 * arrêter : relancer ne demanderait aucune tâche).
 */
export type ClientStopRetry =
  | ({ status: "requested" } & ClientStateJobCounts)
  | { status: "clientActive" | "running" | "notNeeded" | "nothingLeft" };

/**
 * T33 : « Relancer l'arrêt » d'un client désactivé dont l'arrêt est incomplet
 * (au moins une tâche d'arrêt en échec, aucune encore en cours). Redemande les
 * MÊMES tâches de retrait que la désactivation, pour ce client seulement, sans
 * changer son état. Admin global seulement. Sous le verrou de la ligne du
 * client : une réactivation ou un second clic attend la fin de cette
 * transaction, puis voit le nouvel état (client actif, ou arrêt en cours) et
 * ne demande rien.
 *
 * Le marqueur `clientStateAt` est RENOUVELÉ (au moins 1 ms après celui du
 * dernier suivi) : le suivi groupé de la fiche repart sur les nouvelles tâches
 * (« Arrêt en cours », puis « Tout est arrêté ») au lieu de garder les
 * anciennes tâches en échec. Une tâche active réutilisée (campagne, express)
 * reçoit le nouveau marqueur et voit son compteur incrémenté, comme en T32.
 */
export async function retryClientStopWithJobs(
  tx: Executor,
  ctx: AccessContext,
  clientId: string,
  now: Date,
): Promise<ClientStopRetry> {
  requireGlobalAdmin(ctx);
  assertIdentifier(clientId, "client");
  const [existing] = await tx.select().from(clients).where(eq(clients.id, clientId)).for("update");
  if (!existing) throw new NotFoundError("client");
  if (existing.active) return { status: "clientActive" };
  const latest = await latestClientStateJobs(tx, ctx, clientId);
  if (!latest || latest.marker !== "inactive" || latest.jobs.length === 0) return { status: "notNeeded" };
  const summary = summarizeClientStateJobs(latest.jobs, latest.ownedScreenIds);
  if (summary.running > 0) return { status: "running" };
  if (summary.failed === 0) return { status: "notNeeded" };

  // Rien à redemander : aucune écriture (ni nouveau suivi, ni audit).
  const targets = await clientStateTargets(tx, clientId, false, now);
  if (targets.screenIds.length + targets.campaigns.length + targets.broadcasts.length === 0) {
    return { status: "nothingLeft" };
  }

  const previous = Date.parse(latest.at);
  const at = new Date(Number.isFinite(previous) ? Math.max(now.getTime(), previous + 1) : now.getTime());
  const counts = await requestClientStateJobs(tx, ctx, clientId, false, at, targets);
  await writeAudit(tx, ctx, {
    action: "client.stop_retry",
    targetType: "client",
    targetId: clientId,
    clientId,
    details: { failed: summary.failed, total: summary.total, ...counts },
  });
  return { status: "requested", ...counts };
}

/**
 * Tâches demandées par le DERNIER changement d'état du client (null si
 * aucun), avec les écrans qui appartiennent AUJOURD'HUI au client (pour
 * `summarizeClientStateJobs`).
 */
export async function latestClientStateJobs(
  tx: Executor,
  ctx: AccessContext,
  clientId: string,
): Promise<{ marker: ClientStateMarker; at: string; jobs: Job[]; ownedScreenIds: string[] } | null> {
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
  const owned = await tx.select({ id: screens.id }).from(screens).where(eq(screens.clientId, clientId));
  return {
    marker: latest.marker as ClientStateMarker,
    at: latest.at,
    jobs: rows,
    ownedScreenIds: owned.map((s) => s.id),
  };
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
