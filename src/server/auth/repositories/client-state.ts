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
//     (comme « Arrêter ») ; elle ne revient jamais ;
//   - T89 : chaque diffusion « en échec » au lancement dont le retrait n'a pas
//     réussi et dont la fin n'est pas passée (Xibo a pu créer son passage sans
//     que la réponse arrive) → `sync_express` marqué « après échec » : elle est
//     retirée et reste « en échec », avec le message du lancement.
// Les tâches portent un marqueur de suivi (`clientState`, `clientStateAt`) :
// la fiche du client chez l'équipe Tevee montre leur avancement groupé.
// T33 : « Relancer l'arrêt » (client désactivé, arrêt incomplet) redemande les
// mêmes tâches de retrait sans changer l'état du client.
// Une tâche déjà en file au moment du changement n'a pas besoin d'être
// annulée : le worker relit l'état du client au début de chaque tâche, et une
// tâche active réutilisée (campagne, express) voit son compteur incrémenté,
// donc recommence avec l'état le plus récent.
import "server-only";
import { and, desc, eq, exists, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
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
import { hasActiveExpressJob, lastExpressJobFailed } from "../express-job-keys";
import { requestCampaignSync, type Campaign } from "./campaigns";
import type { Client } from "./clients";
import { requestExpressSync, screenIdsOf, type ExpressBroadcast } from "./express-broadcasts";
import { JOB_REPLACED_BY_ASSIGNMENT } from "../job-replaced";
import { SUSPEND_STEP_KEY } from "../suspend-step";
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
  const at = followingStateDate(now, await lastClientStateAt(tx, clientId));
  const counts = await requestClientStateJobs(tx, ctx, clientId, active, at, targets);
  return { client: client!, changed: true, ...counts };
}

/** Les deux clés de suivi, lues en texte dans le payload (null : tâche sans suivi). */
const stateAtKey = sql<string>`(${jobs.payload} ->> ${CLIENT_STATE_AT_KEY}::text)`;
const stateMarkerKey = sql<string>`(${jobs.payload} ->> ${CLIENT_STATE_KEY}::text)`;
const hasClientState = (clientId: string) =>
  and(eq(jobs.clientId, clientId), isNotNull(stateAtKey), inArray(stateMarkerKey, ["inactive", "active"]));

/** Date du dernier suivi du client, lue sous le verrou de sa ligne (null : aucun). */
async function lastClientStateAt(tx: Executor, clientId: string): Promise<string | null> {
  const [row] = await tx.select({ at: stateAtKey }).from(jobs).where(hasClientState(clientId)).orderBy(desc(stateAtKey)).limit(1);
  return row?.at ?? null;
}

/**
 * Date d'un nouveau suivi : `now`, mais toujours après le précédent (1 ms au
 * moins). C'est elle, et non l'heure de création des tâches, qui dit quel suivi
 * est le dernier. T77a : sans cela, une désactivation et une réactivation qui se
 * croisent (`now` lu avant d'attendre le verrou), ou une horloge reculée, font
 * passer le changement précédent pour le dernier : ni suivi ni relance.
 */
function followingStateDate(now: Date, last: string | null): Date {
  const previous = last === null ? Number.NaN : Date.parse(last);
  return new Date(Number.isFinite(previous) ? Math.max(now.getTime(), previous + 1) : now.getTime());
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
 * T88 : la DERNIÈRE tâche `sync_campaign` de la campagne n'a pas réussi (en
 * échec, à faire ou en cours). Faux sans aucune tâche. T89 : les tâches du
 * client sont lues une seule fois pour toutes ses campagnes (la sous-requête ne
 * dépend pas de la campagne). À utiliser avec un filtre sur ce même client.
 */
const lastCampaignJobNotDone = (clientId: string) => sql`${campaigns.id} IN (
  SELECT last.campaign_id FROM (
    SELECT DISTINCT ON (j.payload ->> 'campaignId') j.payload ->> 'campaignId' AS campaign_id, j.status
    FROM ${jobs} j
    WHERE j.type = 'sync_campaign' AND j.client_id = ${clientId}
    ORDER BY j.payload ->> 'campaignId', j.created_at DESC, j.id DESC) last
  WHERE last.status <> 'succeeded')`;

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
  // T88 : à la désactivation, aussi celles dont la suppression n'est pas finie,
  // et celles dont la dernière tâche n'a pas réussi (un passage pas enregistré
  // a pu rester) : les oublier ferait dire « Tout est arrêté » à tort.
  const candidates = await tx
    .select()
    .from(campaigns)
    .where(
      active
        ? and(eq(campaigns.clientId, clientId), isNull(campaigns.deletingAt), eq(campaigns.status, "active"))
        : and(
            eq(campaigns.clientId, clientId),
            or(
              eq(campaigns.status, "active"),
              exists(
                tx
                  .select({ one: sql`1` })
                  .from(campaignXiboEvents)
                  .where(eq(campaignXiboEvents.campaignId, campaigns.id)),
              ),
              lastCampaignJobNotDone(clientId),
            ),
          ),
    )
    .orderBy(campaigns.id);
  const campaignTargets = candidates.filter(
    (campaign) => !active || campaignState(campaign, "active", now).kind !== "ended",
  );

  // Diffusions express (désactivation seulement) : en cours ou à venir → arrêtées ;
  // déjà arrêtées mais encore enregistrées dans Xibo, ou dont le dernier
  // retrait n'a pas réussi (T88) → nouveau retrait. T89 : même règle pour une
  // diffusion « en échec » (son passage a pu être créé), sauf si sa fin est
  // passée : Xibo ne l'affiche plus, et le worker finit de la retirer seul
  // (`scheduleExpressCleanups`).
  let broadcasts: ExpressBroadcast[] = [];
  if (!active) {
    const notOver = sql`${expressBroadcasts.endsAt} > ${now.toISOString()}::timestamptz`;
    broadcasts = await tx
      .select()
      .from(expressBroadcasts)
      .where(
        and(
          eq(expressBroadcasts.clientId, clientId),
          or(
            and(inArray(expressBroadcasts.status, ["pending", "active"]), notOver),
            and(
              or(eq(expressBroadcasts.status, "cancelled"), and(eq(expressBroadcasts.status, "failed"), notOver)),
              or(isNotNull(expressBroadcasts.xiboEventId), lastExpressJobFailed, hasActiveExpressJob),
            ),
          ),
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

/**
 * Nettoyage dans Xibo d'un écran qui n'est plus au client, après une tâche
 * `prepare_screen` ratée (ou remplacée) du suivi : d'après les `prepare_screen`
 * PLUS RÉCENTES sur cet écran (libération, ou préparation pour un autre
 * client), quel que soit leur client.
 *   - `done` : au moins une a réussi (la liste du client a été retirée) ;
 *   - `running` : aucune réussie, au moins une en attente ou en cours ;
 *   - `failed` : toutes en échec (rien n'a nettoyé l'écran).
 */
export type ScreenCleanup = "done" | "running" | "failed";

/**
 * Une tâche du suivi est-elle terminée, en échec ou en cours ?
 *   - réussie → terminée ;
 *   - pas encore finie → en cours ;
 *   - T33 : `prepare_screen` en échec (ou remplacée) d'un écran qui
 *     n'appartient PLUS au client (libéré ou attribué à un autre client) :
 *     l'état du nettoyage de cet écran (`cleanup`) ; jamais « terminée » tant
 *     que la libération / la préparation suivante n'a pas réussi. Écran absent
 *     de `cleanup` (aucune `prepare_screen` plus récente connue, voir
 *     `cleanupOfScreensElsewhere`) → terminée, comme au tour 2 ;
 *   - « Remplacée par une nouvelle attribution de l'écran » (autre tâche,
 *     annulée avant de commencer) → terminée ;
 *   - autre échec → en échec. Un écran ENCORE au client garde sa tâche en
 *     échec : jamais « Tout est arrêté » alors qu'un de ses écrans peut encore
 *     diffuser.
 */
function jobOutcome(
  j: Pick<Job, "type" | "status" | "error" | "payload">,
  ownedScreenIds: ReadonlySet<string>,
  cleanup: ReadonlyMap<string, ScreenCleanup>,
): { outcome: ScreenCleanup; elsewhere: boolean } {
  if (j.status === "succeeded") return { outcome: "done", elsewhere: false };
  if (j.status !== "failed") return { outcome: "running", elsewhere: false };
  const screenId = j.payload.screenId;
  if (j.type === "prepare_screen" && typeof screenId === "string" && !ownedScreenIds.has(screenId)) {
    return { outcome: cleanup.get(screenId) ?? "done", elsewhere: true };
  }
  if (j.error === JOB_REPLACED_BY_ASSIGNMENT) return { outcome: "done", elsewhere: false };
  return { outcome: "failed", elsewhere: false };
}

/**
 * Compte les tâches d'un changement d'état : terminées, en échec, encore en
 * cours. `ownedScreenIds` : écrans appartenant AUJOURD'HUI au client ;
 * `cleanup` : nettoyage des écrans qui ne sont plus au client (voir
 * `jobOutcome` ; obligatoire, T33b : l'oublier ferait compter un écran parti
 * non nettoyé comme arrêté). `elsewhere` : parmi les échecs, ceux d'un écran
 * qui n'est plus au client — la relance ne peut plus rien pour lui, il faut
 * utiliser « Réessayer » sur la page de l'écran (`screensToCleanUp`).
 */
export function tallyClientStateJobs(
  jobs: readonly Pick<Job, "type" | "status" | "error" | "payload">[],
  ownedScreenIds: readonly string[],
  cleanup: ReadonlyMap<string, ScreenCleanup>,
) {
  const owned = new Set(ownedScreenIds);
  let done = 0;
  let failed = 0;
  let elsewhere = 0;
  for (const j of jobs) {
    const r = jobOutcome(j, owned, cleanup);
    if (r.outcome === "done") done++;
    else if (r.outcome === "failed") {
      failed++;
      if (r.elsewhere) elsewhere++;
    }
  }
  return { total: jobs.length, done, failed, running: jobs.length - done - failed, elsewhere };
}

/** Comme `tallyClientStateJobs`, sans le détail `elsewhere` : terminées, en échec, en cours. */
export function summarizeClientStateJobs(
  jobs: readonly Pick<Job, "type" | "status" | "error" | "payload">[],
  ownedScreenIds: readonly string[],
  cleanup: ReadonlyMap<string, ScreenCleanup>,
) {
  const { total, done, failed, running } = tallyClientStateJobs(jobs, ownedScreenIds, cleanup);
  return { total, done, failed, running };
}

/**
 * T33b : les écrans comptés dans `elsewhere` par `tallyClientStateJobs`
 * (échec du suivi sur un écran qui n'est plus au client, pas nettoyé dans
 * Xibo), sans doublon, dans l'ordre des tâches. Pour le lien vers la page de
 * l'écran sur la fiche du client (équipe Tevee seulement).
 */
export function screensToCleanUp(
  jobs: readonly Pick<Job, "type" | "status" | "error" | "payload">[],
  ownedScreenIds: readonly string[],
  cleanup: ReadonlyMap<string, ScreenCleanup>,
): string[] {
  const owned = new Set(ownedScreenIds);
  const ids: string[] = [];
  for (const j of jobs) {
    const r = jobOutcome(j, owned, cleanup);
    const screenId = j.payload.screenId;
    if (r.outcome === "failed" && r.elsewhere && typeof screenId === "string" && !ids.includes(screenId)) {
      ids.push(screenId);
    }
  }
  return ids;
}

/**
 * Résultat de « Relancer l'arrêt » (T33) : `requested` (tâches demandées),
 * ou refus sans rien demander — `clientActive` (réactivé entre-temps),
 * `running` (arrêt déjà en cours, par exemple double clic), `notNeeded`
 * (arrêt complet, ou aucun arrêt suivi), `nothingLeft` (des tâches sont en
 * échec, mais le client n'a plus aucun écran, campagne ni diffusion express à
 * arrêter : relancer ne demanderait aucune tâche), `screenElsewhere` (T33,
 * tour 3 : un écran qui n'est plus au client n'a pas été nettoyé dans Xibo ;
 * la relance ne peut rien pour lui et, en repartant sur un nouveau suivi sans
 * lui, finirait par afficher « Tout est arrêté » alors que sa liste y passe
 * encore : il faut d'abord refaire sa libération ou sa préparation depuis la
 * page de l'écran).
 */
export type ClientStopRetry =
  | ({ status: "requested" } & ClientStateJobCounts)
  | { status: "clientActive" | "running" | "notNeeded" | "nothingLeft" | "screenElsewhere" };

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
  const summary = tallyClientStateJobs(latest.jobs, latest.ownedScreenIds, latest.screenCleanup);
  if (summary.running > 0) return { status: "running" };
  if (summary.failed === 0) return { status: "notNeeded" };
  if (summary.elsewhere > 0) return { status: "screenElsewhere" };

  // Rien à redemander : aucune écriture (ni nouveau suivi, ni audit).
  const targets = await clientStateTargets(tx, clientId, false, now);
  if (targets.screenIds.length + targets.campaigns.length + targets.broadcasts.length === 0) {
    return { status: "nothingLeft" };
  }

  const at = followingStateDate(now, await lastClientStateAt(tx, clientId));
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
 * aucun), avec les écrans qui appartiennent AUJOURD'HUI au client et le
 * nettoyage des écrans qui ne sont plus à lui (pour `tallyClientStateJobs`).
 * Dernier changement = désactivation : s'y ajoutent les écrans quittés par le
 * client et pas encore nettoyés depuis (`carriedOverScreenJobs`, T33c / T33d) ;
 * une tâche en échec compte comme réussie si un essai plus récent a retiré son
 * objet de Xibo (`withLaterRemovals`, T58a).
 *
 * T33e : client désactivé dont la désactivation n'a demandé AUCUNE tâche (plus
 * d'écran, de campagne ni de diffusion express) — aucun suivi, ou dernier
 * suivi = une réactivation plus ancienne : le suivi est fait des seuls écrans
 * quittés et pas encore nettoyés (`at` null : pas de tâche de suivi). Aucun
 * écran de ce genre → comme avant (null, ou l'ancien suivi, que la fiche
 * n'affiche pas et que la relance refuse).
 */
export async function latestClientStateJobs(
  tx: Executor,
  ctx: AccessContext,
  clientId: string,
): Promise<{
  marker: ClientStateMarker;
  /** Date du marqueur de suivi ; null (T33e) : écrans quittés seulement, sans tâche de suivi. */
  at: string | null;
  jobs: Job[];
  ownedScreenIds: string[];
  screenCleanup: Map<string, ScreenCleanup>;
} | null> {
  requireGlobalAdmin(ctx);
  assertIdentifier(clientId, "client");
  // Dernier changement : date la plus récente, puis tâche créée la plus récemment.
  const [latest] = await tx
    .select({ at: stateAtKey, marker: stateMarkerKey })
    .from(jobs)
    .where(hasClientState(clientId))
    .orderBy(desc(stateAtKey), desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  const owned = await tx.select({ id: screens.id }).from(screens).where(eq(screens.clientId, clientId));
  const ownedScreenIds = owned.map((s) => s.id);
  const ownedSet = new Set(ownedScreenIds);

  if (!latest || latest.marker !== "inactive") {
    // T33e : client désactivé sans tâche de suivi pour cette désactivation.
    const [client] = await tx.select({ active: clients.active }).from(clients).where(eq(clients.id, clientId));
    const { carried } =
      client && !client.active
        ? await carriedOverScreenJobs(tx, clientId, [], ownedSet)
        : { carried: [] as Job[] };
    if (carried.length > 0) {
      return {
        marker: "inactive",
        at: null,
        jobs: carried,
        ownedScreenIds,
        screenCleanup: await cleanupOfScreensElsewhere(tx, carried, ownedSet),
      };
    }
    if (!latest) return null;
  }

  const rows = await tx
    .select()
    .from(jobs)
    .where(and(eq(jobs.clientId, clientId), eq(stateAtKey, latest.at), eq(stateMarkerKey, latest.marker)))
    .orderBy(jobs.createdAt, jobs.id);
  const { carried, superseded, lastReal } =
    latest.marker === "inactive"
      ? await carriedOverScreenJobs(tx, clientId, rows, ownedSet)
      : { carried: [] as Job[], superseded: new Set<string>(), lastReal: new Map<string, Job>() };
  // T33e (tour 2) : tâches du suivi sur un écran quitté dont l'historique est
  // plus récent que ce suivi (écran rendu au client puis reparti) : c'est cet
  // historique qui compte (`carried`), pas l'ancienne tâche.
  // T79a : arrêt « sauté » d'un écran quitté → issue du nettoyage de l'écran (`withSkippedStops`).
  const tracked = (
    latest.marker === "inactive" ? withSkippedStops(rows, lastReal, ownedSet) : rows
  ).filter((j) => typeof j.payload.screenId !== "string" || !superseded.has(j.payload.screenId));
  const all = [
    ...carried,
    ...(latest.marker === "inactive" ? await withLaterRemovals(tx, clientId, tracked) : tracked),
  ];
  return {
    marker: latest.marker as ClientStateMarker,
    at: latest.at,
    jobs: all,
    ownedScreenIds,
    screenCleanup: await cleanupOfScreensElsewhere(tx, all, ownedSet),
  };
}

/** Types de tâche regardés par `withLaterRemovals` (T126, T176). */
type RemovalType = "sync_campaign" | "sync_express";

/** T176 : ce que `withLaterRemovals` lit pour un type de tâche. */
interface RemovalKind {
  /** Clé de l'objet dans le payload de la tâche. */
  readonly key: "campaignId" | "broadcastId";
  /** Même clé en base, écrite telle quelle (`payload ->> '…'`) pour que l'index serve. */
  readonly objectKey: SQL<string>;
  /** Parmi `ids` (jamais vide), objets de ce client encore enregistrés dans Xibo. */
  readonly stillInXibo: (tx: Executor, clientId: string, ids: string[]) => Promise<{ id: string }[]>;
}

const REMOVAL_KINDS: Readonly<Record<RemovalType, RemovalKind>> = {
  // Campagne : des passages encore enregistrés.
  sync_campaign: {
    key: "campaignId",
    objectKey: sql<string>`${jobs.payload} ->> 'campaignId'`,
    stillInXibo: (tx, clientId, ids) =>
      tx
        .selectDistinct({ id: campaigns.id })
        .from(campaigns)
        .innerJoin(campaignXiboEvents, eq(campaignXiboEvents.campaignId, campaigns.id))
        .where(and(eq(campaigns.clientId, clientId), inArray(campaigns.id, ids))),
  },
  // Diffusion express : en cours ou à venir chez nous, ou un événement encore enregistré.
  sync_express: {
    key: "broadcastId",
    objectKey: sql<string>`${jobs.payload} ->> 'broadcastId'`,
    stillInXibo: (tx, clientId, ids) =>
      tx
        .select({ id: expressBroadcasts.id })
        .from(expressBroadcasts)
        .where(
          and(
            eq(expressBroadcasts.clientId, clientId),
            inArray(expressBroadcasts.id, ids),
            or(inArray(expressBroadcasts.status, ["pending", "active"]), isNotNull(expressBroadcasts.xiboEventId)),
          ),
        ),
  },
};

/**
 * T58a : arrêt suivi (client désactivé), tâches de campagne ou de diffusion
 * express en échec dont l'objet a été retiré de Xibo DEPUIS, hors du suivi :
 * essai automatique d'une diffusion (T53), campagne supprimée ou modifiée par
 * l'équipe Tevee. Elles sont rendues « réussies » pour le décompte.
 *
 * Deux preuves exigées :
 *   - la DERNIÈRE tâche de ce client sur le même objet en est une autre, et
 *     elle a réussi ;
 *   - rien n'est encore enregistré dans Xibo pour cet objet (événement de la
 *     diffusion, passages de la campagne).
 * Sinon la tâche reste en échec, y compris pendant un nouvel essai.
 *
 * Le type compte (T126) : seules les tâches `sync_campaign` d'une campagne et
 * `sync_express` d'une diffusion sont regardées, chacune avec son propre
 * « encore dans Xibo » (`REMOVAL_KINDS`, lue par `j.type`, T176). Toute autre
 * tâche est rendue telle quelle.
 *
 * Les écrans ont leur propre règle : ceux du client n'ont que « Relancer
 * l'arrêt » (un nouveau suivi), ceux qui sont partis
 * `cleanupOfScreensElsewhere`.
 */
async function withLaterRemovals(tx: Executor, clientId: string, rows: readonly Job[]): Promise<Job[]> {
  const idsOf = (type: RemovalType) => {
    const { key } = REMOVAL_KINDS[type];
    return [
      ...new Set(
        rows.flatMap((j) => {
          const id = j.payload[key];
          return j.status === "failed" && j.type === type && typeof id === "string" ? [id] : [];
        }),
      ),
    ];
  };
  const ids: Readonly<Record<RemovalType, string[]>> = {
    sync_campaign: idsOf("sync_campaign"),
    sync_express: idsOf("sync_express"),
  };
  if (ids.sync_campaign.length + ids.sync_express.length === 0) return [...rows];
  // T126 : une lecture par type, chacune seulement s'il y a des objets de ce
  // genre en échec, pour que la base passe par un index au lieu de relire
  // toutes les tâches du client : diffusions par `jobs_client_broadcast_type_idx`
  // (T56, même expression `payload ->> 'broadcastId'`), campagnes par un index
  // (en pratique `jobs_type_client_idx`). Le test de plan
  // (`client-state.t126.test.ts`) exige l'index T56 pour les diffusions ;
  // pour les campagnes, il vérifie seulement qu'aucune lecture complète de la
  // table `jobs` (`Seq Scan`) n'apparaît, sans nommer l'index.
  // Dernière tâche de chaque objet : `createdAt` puis `id` décroissants.
  const lastOf = async (type: RemovalType) => {
    if (ids[type].length === 0) return new Map<string, { id: string; status: Job["status"] }>();
    const { objectKey } = REMOVAL_KINDS[type];
    const last = await tx
      .selectDistinctOn([objectKey], { id: jobs.id, status: jobs.status, objectId: objectKey })
      .from(jobs)
      .where(and(eq(jobs.clientId, clientId), inArray(objectKey, ids[type]), eq(jobs.type, type)))
      .orderBy(objectKey, desc(jobs.createdAt), desc(jobs.id));
    return new Map(last.map((l) => [l.objectId, { id: l.id, status: l.status }]));
  };
  const inXibo = async (type: RemovalType) =>
    new Set(ids[type].length === 0 ? [] : (await REMOVAL_KINDS[type].stillInXibo(tx, clientId, ids[type])).map((r) => r.id));
  // Ordre des lectures inchangé depuis T126 : dernières tâches (campagnes, puis
  // diffusions), puis « encore dans Xibo » (diffusions, puis campagnes).
  const lastCampaignJob = await lastOf("sync_campaign");
  const lastBroadcastJob = await lastOf("sync_express");
  const broadcastsInXibo = await inXibo("sync_express");
  const campaignsInXibo = await inXibo("sync_campaign");
  const read = new Map<Job["type"], { key: RemovalKind["key"]; lastOf: typeof lastCampaignJob; inXibo: Set<string> }>([
    ["sync_campaign", { key: REMOVAL_KINDS.sync_campaign.key, lastOf: lastCampaignJob, inXibo: campaignsInXibo }],
    ["sync_express", { key: REMOVAL_KINDS.sync_express.key, lastOf: lastBroadcastJob, inXibo: broadcastsInXibo }],
  ]);
  return rows.map((j): Job => {
    if (j.status !== "failed") return j;
    const kind = read.get(j.type);
    const id = kind ? j.payload[kind.key] : undefined;
    if (!kind || typeof id !== "string") return j;
    const latest = kind.lastOf.get(id);
    const removed = latest !== undefined && latest.id !== j.id && latest.status === "succeeded" && !kind.inXibo.has(id);
    return removed ? { ...j, status: "succeeded" } : j;
  });
}

/**
 * Arrêt suivi (client désactivé) : écrans QUITTÉS par le client (libérés ou
 * attribués à un autre client), absents du dernier suivi, dont le nettoyage
 * depuis le départ (libération, ou préparation pour le nouveau client) n'a
 * pas encore réussi. Sans eux, la fiche dirait « Tout est arrêté » alors que
 * la liste du client passe encore sur un de ces écrans.
 *
 * T33c reprenait seulement la dernière tâche de SUIVI de ce client sur
 * l'écran, si elle était en échec. T33d : on part de la DERNIÈRE tâche
 * `prepare_screen` de ce client sur l'écran, quelle qu'elle soit (préparation
 * d'attribution, remise en route, arrêt), sans compter celles « remplacées
 * par une nouvelle attribution » (jamais exécutées) :
 *   - arrêt RÉUSSI (étape `SUSPEND_STEP_KEY`) → rien n'est repris : la liste
 *     du client a été retirée de l'écran avant son départ, et rien de ce
 *     client ne l'y a remise depuis (sinon ce serait sa dernière tâche) ;
 *   - sinon (préparation ou remise en route, réussie ou non ; arrêt raté) → la
 *     liste du client a pu rester : l'écran est repris si les `prepare_screen`
 *     créées APRÈS cette tâche (celles du départ et ses « Réessayer », quel que
 *     soit leur client) n'ont pas réussi — en échec ou encore en cours. Une
 *     libération ratée puis réussie compte donc comme nettoyée, même longtemps
 *     après.
 * Bornes : seulement les écrans encore dans notre base (un écran n'est
 * supprimé qu'une fois ses éléments Xibo retirés) et qui ne sont pas au
 * client aujourd'hui ; aucune tâche après la dernière de ce client (écran
 * changé hors des chemins habituels) → nettoyé, comme `jobOutcome`.
 *
 * La tâche reprise est celle de CE client (`clientId`) et elle est rendue
 * « en échec » pour le décompte : son issue réelle vient du nettoyage de
 * l'écran (`cleanupOfScreensElsewhere`, `jobOutcome`), jamais de son statut.
 * Une seule ligne par écran est lue (`DISTINCT ON`), quel que soit
 * l'historique.
 *
 * T33e (tour 2) : un écran présent dans le suivi n'est écarté que si ce suivi
 * est bien la fin de son histoire avec ce client. Si la dernière tâche de ce
 * client sur l'écran est créée APRÈS les tâches du suivi sur cet écran (écran
 * libéré, réactivation sans tâche — invisible pour le marqueur —, écran rendu
 * au client et préparé, puis reparti), l'écran est `superseded` : l'appelant
 * oublie les tâches du suivi sur cet écran et l'écran est traité comme
 * n'importe quel écran quitté (repris s'il n'est pas nettoyé). Comparaison à
 * la milliseconde : une égalité garde l'ancien comportement (écran écarté).
 * Une tâche du suivi « remplacée » (plus récente que la dernière tâche non
 * remplacée) garde aussi l'ancien comportement.
 */
async function carriedOverScreenJobs(
  tx: Executor,
  clientId: string,
  rows: readonly Job[],
  owned: ReadonlySet<string>,
): Promise<{ carried: Job[]; superseded: Set<string>; lastReal: Map<string, Job> }> {
  // Date de la tâche du suivi la plus récente, par écran.
  const inLatest = new Map<string, number>();
  for (const j of rows) {
    const id = j.payload.screenId;
    if (typeof id === "string") inLatest.set(id, Math.max(inLatest.get(id) ?? 0, j.createdAt.getTime()));
  }
  const screenIdKey = sql<string>`(${jobs.payload} ->> 'screenId')`;
  const lastPerScreen = await tx
    .selectDistinctOn([screenIdKey])
    .from(jobs)
    .where(
      and(
        eq(jobs.clientId, clientId),
        eq(jobs.type, "prepare_screen"),
        or(isNull(jobs.error), ne(jobs.error, JOB_REPLACED_BY_ASSIGNMENT)),
        // T79a : un arrêt « sauté » n'a rien fait sur l'écran : la tâche d'avant compte.
        notSkippedStop,
        // Écran encore dans notre base, qui n'est plus à ce client.
        exists(
          tx
            .select({ one: sql`1` })
            .from(screens)
            .where(and(eq(screens.id, screenIdKey), sql`${screens.clientId} IS DISTINCT FROM ${clientId}`)),
        ),
      ),
    )
    .orderBy(screenIdKey, desc(jobs.createdAt), desc(jobs.id));
  const superseded = new Set<string>();
  const lastReal = new Map(lastPerScreen.map((j) => [j.payload.screenId as string, j]));
  const candidates = lastPerScreen
    .filter((j) => {
      const screenId = j.payload.screenId;
      if (typeof screenId !== "string" || owned.has(screenId)) return false;
      const tracked = inLatest.get(screenId);
      if (tracked !== undefined) {
        if (j.createdAt.getTime() <= tracked) return false;
        superseded.add(screenId);
      }
      return !stoppedScreen(j);
    })
    // Rendue « en échec » : son issue vient du nettoyage de l'écran (voir plus haut).
    .map((j): Job => ({ ...j, status: "failed" }));
  if (candidates.length === 0) return { carried: [], superseded, lastReal };
  // Seulement les écrans dont le nettoyage n'a pas réussi depuis (absents de
  // `cleanup` = aucune tâche plus récente connue → nettoyés, voir `jobOutcome`).
  const cleanup = await cleanupOfScreensElsewhere(tx, candidates, owned);
  const carried = candidates
    .filter((j) => {
      const state = cleanup.get(j.payload.screenId as string);
      return state === "failed" || state === "running";
    })
    .sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
  return { carried, superseded, lastReal };
}

/**
 * T33d : tâche `prepare_screen` réussie qui a fait un ARRÊT (étape
 * `SUSPEND_STEP_KEY`, écrite par le worker dès son premier passage, même
 * quand la tâche n'a pas de marqueur de suivi) : la liste du client n'était
 * plus programmée sur l'écran quand elle s'est terminée.
 * T33e : seulement si l'étape a été FAITE (`succeeded`). Sautée (« écran
 * plus à ce client », ou écran pas préparé), elle n'a rien retiré de l'écran.
 */
function stoppedScreen(j: Pick<Job, "status" | "steps">): boolean {
  return j.status === "succeeded" && j.steps.some((s) => s.key === SUSPEND_STEP_KEY && s.status === "succeeded");
}

/**
 * T79a : tâche réussie dont l'arrêt a été SAUTÉ (étape `SUSPEND_STEP_KEY` pas
 * faite : écran plus à ce client quand elle a tourné, ou pas préparé). Elle
 * n'a rien changé sur l'écran.
 */
function skippedStop(j: Pick<Job, "status" | "steps">): boolean {
  return j.status === "succeeded" && j.steps.some((s) => s.key === SUSPEND_STEP_KEY) && !stoppedScreen(j);
}

/** Même règle que `skippedStop`, en SQL : vrai pour toute tâche qui n'est pas un arrêt sauté. */
const notSkippedStop = sql`NOT (${jobs.status} = 'succeeded'
  AND jsonb_typeof(${jobs.steps}) = 'array'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(${jobs.steps}) s WHERE s ->> 'key' = ${SUSPEND_STEP_KEY})
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${jobs.steps}) s WHERE s ->> 'key' = ${SUSPEND_STEP_KEY} AND s ->> 'status' = 'succeeded'))`;

/**
 * T79a : écran libéré (ou attribué ailleurs) dans l'instant même où le client
 * est désactivé. La désactivation a lu l'écran encore à lui : sa tâche d'arrêt
 * tourne ensuite, voit l'écran parti et réussit sans rien retirer (arrêt
 * « sauté »). Si la libération échoue, la liste du client reste sur l'écran :
 * la fiche ne doit pas dire « Tout est arrêté ». Une telle tâche, sur un écran
 * qui n'est plus au client, est remplacée pour le décompte par la dernière
 * vraie tâche `prepare_screen` de ce client sur l'écran (`lastReal`, celle qui
 * a pu y laisser sa liste), rendue « en échec » : son issue vient alors du
 * nettoyage de l'écran depuis (`cleanupOfScreensElsewhere`, `jobOutcome`),
 * quel que soit l'ordre de création de la libération et de l'arrêt. Aucune
 * vraie tâche avant, ou dernier arrêt réussi : la tâche reste réussie.
 */
function withSkippedStops(rows: readonly Job[], lastReal: ReadonlyMap<string, Job>, owned: ReadonlySet<string>): Job[] {
  return rows.map((j): Job => {
    const screenId = j.payload.screenId;
    if (j.type !== "prepare_screen" || typeof screenId !== "string" || owned.has(screenId) || !skippedStop(j)) return j;
    const real = lastReal.get(screenId);
    return real && real.createdAt.getTime() <= j.createdAt.getTime() && !stoppedScreen(real) ? { ...real, status: "failed" } : j;
  });
}

/**
 * T33 (tour 3) : pour chaque écran qui n'est plus au client et dont la tâche
 * `prepare_screen` du suivi est en échec (ou remplacée) — ou, T33d, dont la
 * dernière tâche de ce client est reprise par `carriedOverScreenJobs` —, état
 * de son nettoyage dans Xibo d'après les `prepare_screen` créées APRÈS elle sur cet
 * écran (libération : tâche sans client ; préparation pour un autre client).
 * Ces tâches peuvent appartenir à un autre client : seuls leur état, leur
 * erreur, leur client et un indicateur (tâche de suivi ?) sont lus — le
 * client et l'indicateur pour repérer un retour de l'écran chez CE client
 * (T33c, `backOnScreen`) — puis réduits à un état par écran (voir
 * `ScreenCleanup`) ; rien d'autre n'en sort, et rien n'est écrit. Aucune
 * tâche plus récente (écran supprimé de notre base, ce qui n'est permis
 * qu'une fois ses éléments Xibo retirés ; ou écran changé hors des chemins
 * habituels — une libération ou une attribution crée toujours sa
 * `prepare_screen` dans la même transaction) :
 * absent du résultat, compte comme nettoyé (voir `jobOutcome`).
 */
async function cleanupOfScreensElsewhere(
  tx: Executor,
  rows: readonly Job[],
  owned: ReadonlySet<string>,
): Promise<Map<string, ScreenCleanup>> {
  // Tâches du suivi en échec sur un écran qui n'est plus au client.
  const sources = rows.filter(
    (j) =>
      j.type === "prepare_screen" &&
      j.status === "failed" &&
      typeof j.payload.screenId === "string" &&
      !owned.has(j.payload.screenId),
  );
  const cleanup = new Map<string, ScreenCleanup>();
  if (sources.length === 0) return cleanup;
  const ids = [...new Set(sources.map((j) => j.payload.screenId as string))];
  const screenIdKey = sql<string>`(${jobs.payload} ->> 'screenId')`;
  // T33b : « plus récente » se compare EN BASE (à la microseconde), pas en
  // JavaScript (à la milliseconde) : une libération créée dans la même
  // milliseconde que la tâche du suivi, mais après elle, compte bien.
  // Référence : la tâche du suivi la plus récente sur le même écran.
  const source = alias(jobs, "cleanup_source");
  const since = tx
    .select({ at: sql`max(${source.createdAt})` })
    .from(source)
    .where(
      and(
        inArray(
          source.id,
          sources.map((j) => j.id),
        ),
        eq(sql`(${source.payload} ->> 'screenId')`, screenIdKey),
      ),
    );
  const later = await tx
    .select({
      screenId: screenIdKey,
      clientId: jobs.clientId,
      tracked: sql<boolean>`((${jobs.payload} ->> ${CLIENT_STATE_AT_KEY}::text) IS NOT NULL)`,
      status: jobs.status,
      error: jobs.error,
    })
    .from(jobs)
    // T79a : un arrêt « sauté » (de n'importe quel client) n'a ni nettoyé ni remis de liste : ignoré.
    .where(and(eq(jobs.type, "prepare_screen"), inArray(screenIdKey, ids), sql`${jobs.createdAt} > (${since})`, notSkippedStop))
    // Ordre de création en base (à la microseconde) : le DERNIER retour compte.
    .orderBy(jobs.createdAt, jobs.id);
  for (const id of ids) {
    const clientId = sources.find((j) => j.payload.screenId === id)!.clientId;
    let after = later.filter((j) => j.screenId === id && j.error !== JOB_REPLACED_BY_ASSIGNMENT);
    // T33c : écran rendu depuis à CE client (préparation qui a remis sa
    // liste) : seul le nettoyage APRÈS ce retour compte. Sinon la préparation
    // réussie pour lui passerait pour un nettoyage réussi.
    const back = after.findLastIndex((j) => backOnScreen(j, clientId));
    if (back >= 0) after = after.slice(back + 1);
    if (after.length === 0) continue;
    cleanup.set(
      id,
      after.some((j) => j.status === "succeeded")
        ? "done"
        : after.some((j) => j.status !== "failed")
          ? "running"
          : "failed",
    );
  }
  return cleanup;
}

/**
 * T33c : tâche `prepare_screen` d'attribution (pas de suivi : sans
 * `CLIENT_STATE_AT_KEY`) pour `clientId` lui-même, terminée, créée après la
 * tâche du suivi. Une attribution à un client désactivé est refusée, et une
 * désactivation crée une tâche de suivi plus récente sur les écrans du
 * client : elle a donc tourné en préparation et a pu, réussie ou non,
 * remettre la liste du client sur l'écran ; le nettoyage d'avant ne compte
 * plus. Une tâche de suivi du même client (« Relancer
 * l'arrêt » quand l'écran était encore à lui) n'est pas un retour.
 */
function backOnScreen(
  j: { clientId: string | null; tracked: boolean; status: Job["status"] },
  clientId: string | null,
): boolean {
  return (
    clientId !== null &&
    j.clientId === clientId &&
    (j.status === "succeeded" || j.status === "failed") &&
    !j.tracked
  );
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
