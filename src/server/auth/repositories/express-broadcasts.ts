import "server-only";
import { translate, type MessageRef } from "@/i18n";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, not, sql, type SQL } from "drizzle-orm";
import type { Database } from "@/server/db";
import { expressBroadcastScreens, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  allowedFields,
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  assertIdentifier,
  isIdentifier,
  isRestricted,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
  type Scope,
  type WithOptionalClient,
} from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import {
  EXPRESS_AFTER_FAILURE_KEY,
  EXPRESS_AUTO_RETRY_KEY,
  EXPRESS_EVENT_MAYBE_KEY,
  EXPRESS_REPLACED_BY_KEY,
  EXPRESS_SYNC_REQUESTS_KEY,
  replacedByWith,
  wakeExpressJobsWaitingFor,
  waitingForReplacement,
} from "../express-job-keys";
import { insertJob, type Job } from "./jobs";
import { assertMediaOwnedBy, assertScreensOwnedBy } from "./ownership";
import { isScreenPrepared, preparedAmong } from "./publications";
import { screenScopeCondition } from "./screen-scope";
import {
  assertBroadcastEditable,
  broadcastAccess,
  broadcastVisibleCondition,
  keepOwnScreens,
  lockScreensInScope,
  lockScreensOwnedBy,
  ownScreenIds,
  screenNotFound,
  showsReleasedScreens,
  type SharedAccess,
} from "./shared-scope";

export type ExpressBroadcast = typeof expressBroadcasts.$inferSelect;
type ExpressInsert = typeof expressBroadcasts.$inferInsert;
export type ExpressBroadcastCreate = WithOptionalClient<
  Omit<ExpressInsert, "id" | "createdAt" | "updatedAt" | "mediaId">
> & {
  /** Toujours un média à la création (il ne devient vide qu'à sa suppression, T112). */
  mediaId: string;
  screenIds: string[];
};
export type ExpressBroadcastUpdate = Partial<
  Pick<ExpressInsert, "startsAt" | "endsAt" | "status" | "xiboEventId">
>;

async function findVisibleBroadcast(
  tx: Executor,
  ctx: AccessContext,
  id: string,
): Promise<ExpressBroadcast> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "diffusion express");
  const [row] = await tx
    .select()
    .from(expressBroadcasts)
    .where(broadcastVisible(tx, scope, id));
  if (!row) throw new NotFoundError("diffusion express");
  return row;
}

/**
 * Condition « diffusion `id` du périmètre » : du client et, pour un compte
 * gérant (T15c2), qui vise au moins un écran de ses restaurants.
 */
function broadcastVisible(tx: Executor, scope: Scope, id: string) {
  return and(
    eq(expressBroadcasts.id, id),
    scopeCondition(scope, expressBroadcasts.clientId),
    broadcastVisibleCondition(tx, scope),
  );
}

const broadcastInScope = (tx: Executor, ctx: AccessContext, id: string) => broadcastVisible(tx, resolveScope(ctx), id);

const isValidDate = (d: unknown): d is Date => d instanceof Date && !Number.isNaN(d.getTime());


/** Message des écritures brutes refusées (T10b1). */
export const EXPRESS_RAW_WRITE_DENIED =
  "Une diffusion express se lance et s'annule depuis la page « Diffusion express ».";

/**
 * Écritures brutes (`create` / `update` / `delete`) : équipe Tevee hors espace client
 * seulement (réparations manuelles). Un commerçant ou un admin « dans
 * l'espace » passe par `createWithSyncJob` / `requestCancel`, qui créent la
 * tâche Xibo dans la même transaction (jamais une ligne sans tâche).
 */
function assertRawWriteAllowed(ctx: AccessContext): void {
  const scope = resolveScope(ctx);
  if (ctx.role !== "admin" || scope.kind !== "all") {
    throw new AccessDeniedError(EXPRESS_RAW_WRITE_DENIED);
  }
}

export { EXPRESS_AFTER_FAILURE_KEY, EXPRESS_SYNC_REQUESTS_KEY };
/** Suppression refusée tant que la diffusion peut encore s'afficher (sans jargon). */
export const EXPRESS_DELETE_SCHEDULED =
  "Cette diffusion est peut-être encore affichée sur vos écrans\u00a0: arrêtez-la d'abord.";
export const EXPRESS_ALREADY_OVER = translate("fr", "expressError.alreadyOver");
/** Raison d'annulation : remplacée sur tous ses écrans par une diffusion plus récente (T10b1b). */
export const EXPRESS_CANCEL_REPLACED = "replaced" as const;

/**
 * Saisie refusée sur un champ précis (le service en fait une erreur de
 * formulaire). Message par code (T16b3) : `message` = français, `messageRef`
 * = code traduit dans la langue de la personne.
 */
export class ExpressFieldError extends ValidationError {
  override name = "ExpressFieldError";
  constructor(
    readonly field: "mediaId" | "screenIds" | "endsAt",
    message: string | MessageRef,
  ) {
    super(message);
  }
}

/** Plusieurs diffusions lancées ensemble, chacune avec sa fin (T10b2b, « Jusqu'à la fermeture »). */
export interface ExpressBroadcastGroupsStart {
  mediaId: string;
  startsAt: Date;
  groups: readonly { screenIds: readonly string[]; endsAt: Date }[];
  /** Admin global seulement : client des diffusions. */
  clientId?: string;
}

export interface ExpressBroadcastStart {
  mediaId: string;
  screenIds: readonly string[];
  startsAt: Date;
  endsAt: Date;
  /** Admin global seulement : client de la diffusion. */
  clientId?: string;
}

const ACTIVE_JOB = ["pending", "running", "waiting"] as const;

/**
 * Tâche `sync_express` active de la diffusion, du client de la diffusion
 * seulement (une tâche d'un autre client n'est jamais réutilisée).
 */
export async function findActiveExpressJob(
  tx: Executor,
  broadcast: Pick<ExpressBroadcast, "id" | "clientId">,
): Promise<Job | undefined> {
  const [row] = await tx
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.type, "sync_express"),
        eq(jobs.clientId, broadcast.clientId),
        inArray(jobs.status, [...ACTIVE_JOB]),
        sql`${jobs.payload} ->> 'broadcastId' = ${broadcast.id}`,
      ),
    )
    .limit(1);
  return row;
}

/**
 * Demande une synchronisation dans la transaction en cours : la tâche active
 * voit son compteur incrémenté (elle recommencera avec l'état le plus récent),
 * sinon une nouvelle tâche est créée. `screenIds` dans le payload : la
 * réattribution d'un écran voit la tâche (screens.assignWithXiboJob).
 * T89 : pour une diffusion « en échec » (arrêt d'un client désactivé), la tâche
 * est un retrait après échec (`afterFailure`) : le commerçant garde le message
 * du lancement. La tâche du lancement elle-même, si elle est encore active,
 * n'est pas marquée.
 * T92 : tâche active créée par le worker au même instant (après la lecture,
 * avant la création : l'index unique refuse la nôtre) → c'est elle qui est
 * relue et reçoit la demande ; la transaction de l'appelant n'échoue pas.
 * T133 : une tâche qui attend la diffusion qui la remplace est réveillée par
 * toute demande (`run_after` effacé). `replacement` : `{ by }` = reprise
 * d'écrans par la diffusion `by` (ajoutée à `replacedBy`) ; `"stop"` = arrêt
 * demandé par quelqu'un (plus d'attente : `replacedBy` retiré).
 */
export async function requestExpressSync(
  tx: Executor,
  ctx: AccessContext,
  broadcast: ExpressBroadcast,
  screenIds: readonly string[],
  /** T32 : marqueur de suivi de la désactivation d'un client (`clientState`, `clientStateAt`). */
  extra: Record<string, string> = {},
  replacement?: ExpressReplacementRequest,
): Promise<Job> {
  const failed = broadcast.status === "failed";
  const by = typeof replacement === "object" ? replacement.by : undefined;
  const input = {
    type: "sync_express" as const,
    clientId: broadcast.clientId,
    payload: {
      broadcastId: broadcast.id,
      screenIds: [...screenIds],
      [EXPRESS_SYNC_REQUESTS_KEY]: 0,
      ...(failed ? { [EXPRESS_AFTER_FAILURE_KEY]: true } : {}),
      ...(by !== undefined ? { [EXPRESS_REPLACED_BY_KEY]: [by] } : {}),
      ...extra,
    },
  };
  // Une tâche du worker apparue entre la lecture et la création est relue au tour suivant.
  for (let round = 0; round < 2; round++) {
    const marked = await markActiveExpressJob(tx, broadcast, failed, extra, replacement);
    if (marked) return marked;
    const created = await insertJob(tx, ctx, input, { skipIfTaken: true });
    if (created) return created;
  }
  // Jamais vu : comme avant T92, l'index unique fait échouer la transaction.
  return (await markActiveExpressJob(tx, broadcast, failed, extra, replacement)) ?? insertJob(tx, ctx, input);
}

/** T133 : reprise d'écrans par une diffusion plus récente, ou arrêt demandé (voir `requestExpressSync`). */
export type ExpressReplacementRequest = { by: string } | "stop";

/**
 * T133 : `replacedBy` du payload après la demande (ajout, retrait, ou
 * inchangé). Ajout : expression commune `replacedByWith` (T135).
 */
function replacedByAfter(payload: SQL, replacement: ExpressReplacementRequest | undefined): SQL {
  if (replacement === undefined) return payload;
  if (replacement === "stop") return sql`(${payload}) - ${EXPRESS_REPLACED_BY_KEY}::text`;
  return sql`(${payload}) || ${replacedByWith(replacement.by)}`;
}

/** Incrémente la demande de la tâche active de la diffusion, si elle existe (voir `requestExpressSync`). */
async function markActiveExpressJob(
  tx: Executor,
  broadcast: ExpressBroadcast,
  failed: boolean,
  extra: Record<string, string>,
  replacement?: ExpressReplacementRequest,
): Promise<Job | undefined> {
  const active = await findActiveExpressJob(tx, broadcast);
  if (!active) return undefined;
  const counter = sql`(${jobs.payload} -> ${EXPRESS_SYNC_REQUESTS_KEY}::text)`;
  // Demandée par quelqu'un pendant un nouvel essai automatique (T53) : elle
  // redevient une demande normale. Son échec ouvre une alerte, sa réussite
  // ferme celles de la diffusion, et elle a droit aux essais habituels si elle
  // n'a pas commencé. Un simple retrait après échec garde son marqueur, et
  // l'essai automatique d'une diffusion « en échec » en redevient un (T89).
  const isAutoRetry = sql`${jobs.payload} ->> ${EXPRESS_AUTO_RETRY_KEY}::text = 'true'`;
  const withoutRetry = failed
    ? sql`${jobs.payload} - ${EXPRESS_AUTO_RETRY_KEY}::text`
    : sql`${jobs.payload} - ${EXPRESS_AUTO_RETRY_KEY}::text - ${EXPRESS_AFTER_FAILURE_KEY}::text`;
  const [marked] = await tx
    .update(jobs)
    .set({
      attempts: sql`(CASE WHEN ${isAutoRetry} AND ${jobs.status} = 'pending' THEN 0 ELSE ${jobs.attempts} END)`,
      payload: replacedByAfter(
        sql`(CASE WHEN ${isAutoRetry} THEN ${withoutRetry} ELSE ${jobs.payload} END) || jsonb_build_object(${EXPRESS_SYNC_REQUESTS_KEY}::text, (CASE WHEN jsonb_typeof(${counter}) = 'number' THEN (${counter})::text::numeric ELSE 0 END) + 1) || ${JSON.stringify(extra)}::jsonb`,
        replacement,
      ),
      // T133 : tâche qui attend la diffusion qui la remplace : la demande est vue tout de suite.
      runAfter: sql`(CASE WHEN ${waitingForReplacement} THEN NULL ELSE ${jobs.runAfter} END)`,
    })
    .where(and(eq(jobs.id, active.id), inArray(jobs.status, [...ACTIVE_JOB])))
    .returning();
  return marked;
}

async function lockBroadcast(tx: Executor, ctx: AccessContext, id: string): Promise<ExpressBroadcast> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "diffusion express");
  const [row] = await tx
    .select()
    .from(expressBroadcasts)
    .where(broadcastVisible(tx, scope, id))
    .for("update");
  if (!row) throw new NotFoundError("diffusion express");
  return row;
}

/**
 * Diffusion en cours qu'une nouvelle diffusion sur `screenIds` remplacerait
 * (T10b1b, « on diffuse la plus récente ») : `screenIds` = écrans repris,
 * `remainingScreenIds` = écrans qui lui resteraient.
 */
export interface ExpressReplacement {
  broadcastId: string;
  /** Vide si le média a été supprimé (T112 ; ne devrait pas arriver pour une diffusion à l'antenne). */
  mediaId: string | null;
  endsAt: Date;
  screenIds: string[];
  remainingScreenIds: string[];
  /**
   * Compte gérant (T15c2, `replacementsFor`) : écrans qui resteraient à la
   * diffusion dans d'autres restaurants (comptés, jamais nommés ;
   * `remainingScreenIds` ne garde alors que ses écrans). Absent sinon.
   */
  remainingElsewhere?: number;
}

/**
 * Diffusions du client `clientId` encore à l'antenne à `now` (en attente ou en
 * cours, fin pas passée) qui visent encore un des écrans demandés. Seuls les
 * diffusions ET les écrans du client comptent : une diffusion d'un autre
 * client n'est jamais renvoyée, même pour un identifiant d'écran partagé ou
 * forgé. `lock` : verrouille les diffusions trouvées (création).
 */
async function findReplacements(
  tx: Executor,
  clientId: string,
  screenIds: readonly string[],
  now: Date,
  lock: boolean,
): Promise<ExpressReplacement[]> {
  if (screenIds.length === 0) return [];
  const live = and(
    eq(expressBroadcasts.clientId, clientId),
    inArray(expressBroadcasts.status, ["pending", "active"]),
    sql`${expressBroadcasts.endsAt} > ${now.toISOString()}::timestamptz`,
  );
  const hitQuery = tx
    .select({ id: expressBroadcasts.id })
    .from(expressBroadcasts)
    .where(
      and(
        live,
        sql`EXISTS (SELECT 1 FROM ${expressBroadcastScreens} l JOIN ${screens} s ON s.id = l.screen_id
          WHERE l.broadcast_id = ${expressBroadcasts.id} AND l.released_at IS NULL
            AND s.client_id = ${clientId} AND l.screen_id IN (${sql.join(
              screenIds.map((id) => sql`${id}`),
              sql`, `,
            )}))`,
      ),
    )
    .orderBy(asc(expressBroadcasts.id));
  const hits = lock ? await hitQuery.for("update") : await hitQuery;
  if (hits.length === 0) return [];
  const rows = await tx
    .select({
      broadcastId: expressBroadcasts.id,
      mediaId: expressBroadcasts.mediaId,
      endsAt: expressBroadcasts.endsAt,
      startsAt: expressBroadcasts.startsAt,
      screenId: expressBroadcastScreens.screenId,
      ownScreen: sql<boolean>`${screens.clientId} IS NOT DISTINCT FROM ${clientId}`,
    })
    .from(expressBroadcastScreens)
    .innerJoin(expressBroadcasts, eq(expressBroadcasts.id, expressBroadcastScreens.broadcastId))
    .innerJoin(screens, eq(screens.id, expressBroadcastScreens.screenId))
    .where(
      and(
        inArray(
          expressBroadcastScreens.broadcastId,
          hits.map((h) => h.id),
        ),
        isNull(expressBroadcastScreens.releasedAt),
        live,
      ),
    )
    .orderBy(desc(expressBroadcasts.startsAt), asc(expressBroadcasts.id));
  const requested = new Set(screenIds);
  const result = new Map<string, ExpressReplacement>();
  for (const r of rows) {
    // T150 : un lien vers l'écran d'un autre client (qui ne devrait pas
    // exister) est ignoré : ni repris, ni compté parmi les écrans restants.
    if (!r.ownScreen) continue;
    let entry = result.get(r.broadcastId);
    if (!entry) {
      entry = { broadcastId: r.broadcastId, mediaId: r.mediaId, endsAt: r.endsAt, screenIds: [], remainingScreenIds: [] };
      result.set(r.broadcastId, entry);
    }
    (requested.has(r.screenId) ? entry.screenIds : entry.remainingScreenIds).push(r.screenId);
  }
  return [...result.values()].filter((r) => r.screenIds.length > 0);
}

/**
 * La nouvelle diffusion `replacedBy` reprend ses écrans aux diffusions en
 * cours du même client (dans la transaction de création) : liens marqués
 * « repris » ; une diffusion qui n'a plus aucun écran passe « annulée »
 * (raison « remplacée ») ; chacune reçoit sa tâche `sync_express` (mise à jour
 * ou retrait de son événement Xibo). Renvoie les diffusions touchées.
 */
async function replaceOnScreens(
  tx: Executor,
  ctx: AccessContext,
  clientId: string,
  replacedBy: string,
  screenIds: readonly string[],
  now: Date,
): Promise<ExpressReplacement[]> {
  const replacements = (await findReplacements(tx, clientId, screenIds, now, true)).filter(
    (r) => r.broadcastId !== replacedBy,
  );
  for (const r of replacements) {
    await tx
      .update(expressBroadcastScreens)
      .set({ releasedAt: now })
      .where(
        and(
          eq(expressBroadcastScreens.broadcastId, r.broadcastId),
          inArray(expressBroadcastScreens.screenId, r.screenIds),
          isNull(expressBroadcastScreens.releasedAt),
        ),
      );
    const fully = r.remainingScreenIds.length === 0;
    const whereOld = and(eq(expressBroadcasts.id, r.broadcastId), eq(expressBroadcasts.clientId, clientId));
    const [old] = fully
      ? await tx
          .update(expressBroadcasts)
          .set({ status: "cancelled", cancelReason: EXPRESS_CANCEL_REPLACED })
          .where(whereOld)
          .returning()
      : await tx.select().from(expressBroadcasts).where(whereOld);
    await writeAudit(tx, ctx, {
      action: "express.replace",
      targetType: "express_broadcast",
      targetId: r.broadcastId,
      clientId,
      details: { replacedBy, screenIds: r.screenIds, fullyReplaced: fully },
    });
    // Tous les écrans (gardés et repris) : la réattribution d'un écran voit la tâche.
    // T133 : la tâche de l'ancienne attend que la nouvelle soit à l'antenne avant de la retirer de ces écrans.
    await requestExpressSync(tx, ctx, old!, [...r.remainingScreenIds, ...r.screenIds], {}, { by: replacedBy });
    // T133 : une diffusion plus ancienne qui attendait celle-ci attend aussi la nouvelle (`replacedBy`)
    // et revérifie tout de suite (sans attendre la tâche de celle-ci). T135 : aussi une tâche « à faire » ou
    // « en attente » pour un autre motif (reprise toute récente), qui la voit à son prochain passage ; jamais
    // une tâche en cours.
    await wakeExpressJobsWaitingFor(tx, clientId, r.broadcastId, replacedBy);
  }
  return replacements;
}

/** Écrans de la diffusion, seulement ceux de son client (T150 : jamais l'écran d'un autre client dans une tâche). */
export async function screenIdsOf(tx: Executor, id: string): Promise<string[]> {
  const rows = await tx
    .select({ screenId: expressBroadcastScreens.screenId })
    .from(expressBroadcastScreens)
    .innerJoin(expressBroadcasts, eq(expressBroadcasts.id, expressBroadcastScreens.broadcastId))
    .innerJoin(screens, and(eq(screens.id, expressBroadcastScreens.screenId), eq(screens.clientId, expressBroadcasts.clientId)))
    .where(eq(expressBroadcastScreens.broadcastId, id));
  return rows.map((r) => r.screenId);
}

/**
 * Vrai si `requestCancel` accepterait l'annulation à `now` : diffusion en
 * attente ou en cours dont la fin n'est pas passée, ou déjà annulée mais
 * encore enregistrée dans Xibo, ou annulée dont la dernière tâche
 * `sync_express` (`lastJobStatus`) a échoué (T10b2a : arrêtée pendant le
 * lancement, numéro d'événement inconnu — la réponse de création a pu se
 * perdre, un événement peut donc exister) → nouvel essai du retrait. Tant que
 * ce nouvel essai tourne, une nouvelle demande est refusée (une seule tâche). Partagé
 * avec la lecture de la page (bouton « Arrêter » / « Réessayer l'arrêt »).
 */
export function isExpressCancellable(
  b: Pick<ExpressBroadcast, "status" | "endsAt" | "xiboEventId">,
  now: Date,
  lastJobStatus?: string | null,
): boolean {
  const retry = b.status === "cancelled" && (b.xiboEventId !== null || lastJobStatus === "failed");
  const live = (b.status === "pending" || b.status === "active") && b.endsAt.getTime() > now.getTime();
  return live || retry;
}

/**
 * Statut de la tâche `sync_express` la plus récente de la diffusion (retrait
 * après échec compris), tâches du client de la diffusion seulement.
 */
async function latestExpressJobStatus(
  tx: Executor,
  broadcast: Pick<ExpressBroadcast, "id" | "clientId">,
): Promise<Job["status"] | null> {
  const [row] = await tx
    .select({ status: jobs.status })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, "sync_express"),
        eq(jobs.clientId, broadcast.clientId),
        sql`${jobs.payload} ->> 'broadcastId' = ${broadcast.id}`,
      ),
    )
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  return row?.status ?? null;
}

/** Tâches `sync_express` d'une diffusion utiles à la page. */
export interface ExpressLatestJob {
  /** Statut et erreur de la tâche la plus récente (retrait après échec compris). */
  status: Job["status"];
  error: string | null;
  /**
   * Statut de la dernière tâche demandée par le commerçant, l'équipe ou la fin
   * naturelle, c'est-à-dire hors retrait après échec (`afterFailure`) ;
   * `null` s'il n'y en a pas.
   */
  requestStatus: Job["status"] | null;
  /**
   * Erreur de la dernière tâche en échec hors retrait après échec : c'est
   * elle qui explique « N'a pas pu être lancée » (un retrait après échec
   * réussi ne l'efface pas). `null` s'il n'y en a pas.
   */
  failureError: string | null;
  /** Présent (T72) : passage peut-être créé sans confirmation, et aucune tâche réussie depuis. */
  eventMaybe?: true;
}

/**
 * Dernière tâche `sync_express` des diffusions `ids` que `allowed` laisse voir
 * (tâches du client de la diffusion seulement).
 */
async function latestJobs(db: Database, ids: readonly string[], allowed: SQL | undefined): Promise<Map<string, ExpressLatestJob>> {
  const result = new Map<string, ExpressLatestJob>();
  if (ids.length === 0) return result;
  for (const id of ids) assertIdentifier(id, "diffusion express");
  const rows = await db
    .select({
      broadcastId: expressBroadcasts.id,
      status: jobs.status,
      error: jobs.error,
      afterFailure: sql<boolean>`coalesce(${jobs.payload} ->> ${EXPRESS_AFTER_FAILURE_KEY}::text = 'true', false)`,
      eventMaybe: sql<boolean>`coalesce(${jobs.payload} ->> ${EXPRESS_EVENT_MAYBE_KEY}::text = 'true', false)`,
    })
    .from(jobs)
    .innerJoin(
      expressBroadcasts,
      and(
        sql`${jobs.payload} ->> 'broadcastId' = ${expressBroadcasts.id}`,
        eq(jobs.clientId, expressBroadcasts.clientId),
      ),
    )
    .where(
      and(
        eq(jobs.type, "sync_express"),
        inArray(expressBroadcasts.id, [...ids]),
        allowed,
      ),
    )
    .orderBy(desc(jobs.createdAt), desc(jobs.id));
  // Lignes de la plus récente à la plus ancienne.
  const seenRequest = new Set<string>();
  const seenFailure = new Set<string>();
  const seenSuccess = new Set<string>();
  for (const r of rows) {
    let entry = result.get(r.broadcastId);
    if (!entry) {
      entry = { status: r.status, error: r.error, requestStatus: null, failureError: null };
      result.set(r.broadcastId, entry);
    }
    if (r.status === "succeeded") seenSuccess.add(r.broadcastId);
    if (r.eventMaybe && !seenSuccess.has(r.broadcastId)) entry.eventMaybe = true;
    if (r.afterFailure) continue;
    if (!seenRequest.has(r.broadcastId)) {
      seenRequest.add(r.broadcastId);
      entry.requestStatus = r.status;
    }
    if (r.status === "failed" && !seenFailure.has(r.broadcastId)) {
      seenFailure.add(r.broadcastId);
      entry.failureError = r.error;
    }
  }
  return result;
}

/**
 * Diffusion à son heure qui ne vise plus aucun écran d'un gérant, vue
 * seulement depuis SES écrans qu'elle visait (T77b, `takenBackNow`).
 */
export interface TakenBackExpress extends Pick<ExpressBroadcast, "id" | "status" | "mediaId" | "xiboEventId"> {
  /** Écrans du gérant, jamais ceux d'un autre restaurant. */
  screenIds: string[];
  job: Pick<ExpressLatestJob, "status" | "eventMaybe"> | undefined;
}

/**
 * Annulation dans la transaction en cours : seulement une diffusion en attente
 * ou en cours (ou déjà annulée mais encore dans Xibo : nouvel essai du
 * retrait). Fin déjà passée (`ends_at <= now`) : refusée comme « déjà
 * terminée », le cycle du worker la retire. Statut « annulée » tout de suite (c'est la demande du commerçant),
 * la tâche retire ensuite l'événement de Xibo et efface `xibo_event_id`.
 */
async function cancelInTx(
  tx: Executor,
  ctx: AccessContext,
  id: string,
  now: Date,
): Promise<{ broadcast: ExpressBroadcast; job: Job }> {
  const existing = await lockBroadcast(tx, ctx, id);
  // Gérant (T15c2) : seulement une diffusion entièrement dans ses restaurants (contrôle sous verrou).
  await assertBroadcastEditable(tx, resolveScope(ctx), existing.id);
  const lastJobStatus =
    existing.status === "cancelled" && existing.xiboEventId === null
      ? await latestExpressJobStatus(tx, existing)
      : null;
  if (!isExpressCancellable(existing, now, lastJobStatus)) {
    throw new ValidationError({ key: "expressError.alreadyOver" });
  }
  const broadcast = firstOrNotFound(
    await tx
      .update(expressBroadcasts)
      .set({ status: "cancelled" })
      .where(broadcastInScope(tx, ctx, id))
      .returning(),
    "diffusion express",
  );
  await writeAudit(tx, ctx, {
    action: "express.cancel",
    targetType: "express_broadcast",
    targetId: id,
    clientId: existing.clientId,
    details: { previousStatus: existing.status },
  });
  // T133 : arrêt demandé : retirée tout de suite, sans attendre une diffusion qui la remplace ;
  // une diffusion plus ancienne qui attendait celle-ci revérifie tout de suite.
  await wakeExpressJobsWaitingFor(tx, existing.clientId, id);
  return { broadcast, job: await requestExpressSync(tx, ctx, broadcast, await screenIdsOf(tx, id), {}, "stop") };
}

/**
 * Crée une diffusion « en attente » par groupe d'écrans (chacun sa fin), avec
 * ses écrans et la tâche `sync_express` qui la lance dans Xibo, toutes dans une
 * seule transaction. Média et écrans du client (sinon « introuvable »), média
 * déjà envoyé à Xibo et pas en suppression, écrans préparés.
 */
async function createGroups(
  db: Database,
  ctx: AccessContext,
  input: ExpressBroadcastGroupsStart,
): Promise<{ broadcast: ExpressBroadcast; job: Job }[]> {
  const scope = resolveScope(ctx);
  const clientId = ownerForCreate(scope, input.clientId, { nullable: false })!;
  const allScreenIds = input.groups.flatMap((g) => [...g.screenIds]);
  if (input.groups.length === 0 || input.groups.some((g) => g.screenIds.length === 0)) {
    throw new ExpressFieldError("screenIds", { key: "expressForm.screensMissing" });
  }
  if (new Set(allScreenIds).size !== allScreenIds.length) {
    throw new ValidationError({ key: "expressError.invalidSelection" });
  }
  return db.transaction(async (tx) => {
    await assertMediaOwnedBy(tx, ctx, clientId, [input.mediaId]);
    await assertScreensOwnedBy(tx, ctx, clientId, allScreenIds);
    const [m] = await tx.select().from(media).where(eq(media.id, input.mediaId));
    if (m!.xiboMediaId === null) {
      throw new ExpressFieldError("mediaId", { key: "expressError.mediaNotReady", params: { name: m!.name } });
    }
    // Verrou des écrans (ordre fixe, tous les groupes d'un coup) : deux
    // lancements simultanés sur un même écran passent l'un après l'autre, le
    // second remplace le premier.
    const screenRows = await tx
      .select()
      .from(screens)
      .where(inArray(screens.id, allScreenIds))
      .orderBy(asc(screens.id))
      .for("update");
    // Gérant (T15c2) : écrans relus sous verrou (un écran déplacé entre-temps est « introuvable »).
    await lockScreensInScope(tx, scope, allScreenIds, screenNotFound);
    for (const row of screenRows) {
      // Écran retiré ou donné à un autre client pendant l'attente du verrou
      // (T53) : « introuvable », sans citer son nouveau nom.
      if (row.clientId !== clientId) throw screenNotFound();
      if (!(await isScreenPrepared(tx, row))) {
        throw new ExpressFieldError("screenIds", { key: "expressError.screenNotReady", params: { name: row.name } });
      }
    }
    const created: { broadcast: ExpressBroadcast; job: Job }[] = [];
    for (const group of input.groups) {
      const [row] = await tx
        .insert(expressBroadcasts)
        .values({ clientId, mediaId: input.mediaId, startsAt: input.startsAt, endsAt: group.endsAt, status: "pending" })
        .returning();
      const broadcast = row!;
      await tx
        .insert(expressBroadcastScreens)
        .values(group.screenIds.map((screenId) => ({ broadcastId: broadcast.id, screenId })));
      await writeAudit(tx, ctx, {
        action: "express.create",
        targetType: "express_broadcast",
        targetId: broadcast.id,
        clientId,
        details: {
          mediaId: input.mediaId,
          screenIds: [...group.screenIds],
          startsAt: broadcast.startsAt,
          endsAt: broadcast.endsAt,
        },
      });
      // « On diffuse la plus récente » (T10b1b) : les diffusions en cours du
      // client sur ces écrans les perdent, dans la même transaction.
      await replaceOnScreens(tx, ctx, clientId, broadcast.id, group.screenIds, input.startsAt);
      created.push({ broadcast, job: await requestExpressSync(tx, ctx, broadcast, group.screenIds) });
    }
    return created;
  });
}

/**
 * Diffusions express. Le statut suit ce que Xibo a réellement fait : il est
 * écrit par le worker ou l'équipe Tevee. Un client (ou un admin dans son
 * espace) crée une diffusion par `createWithSyncJob` et l'annule par
 * `requestCancel` ; `create` / `update` / `delete` bruts sont réservés à l'admin global.
 * Compte gérant (T15c2) : voit les diffusions qui visent au moins un écran de
 * ses restaurants (seulement ces écrans ; les autres comptés par
 * `accessInfo`), lance seulement sur ses écrans, n'arrête que celles
 * entièrement dans ses restaurants (`EXPRESS_SHARED_DENIED` sinon).
 */
export function expressBroadcastsRepository(db: Database) {
  return {
    async list(ctx: AccessContext): Promise<ExpressBroadcast[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(expressBroadcasts)
        .where(and(scopeCondition(scope, expressBroadcasts.clientId), broadcastVisibleCondition(db, scope)))
        .orderBy(desc(expressBroadcasts.startsAt), asc(expressBroadcasts.id));
    },

    /**
     * Comme `list` (même périmètre, mêmes droits, même ordre), mais seulement
     * les diffusions qui chevauchent `[from, to[` : `ends_at > from` et
     * `starts_at < to` (T122, planning et « Mes écrans » : l'historique
     * ancien n'est plus lu). Date invalide → `ValidationError`, rien n'est lu.
     * Fenêtre vide ou à l'envers (`from >= to`) : liste vide, sans erreur et
     * sans lire la base (T171 ; sans ce retour, une diffusion qui couvre les
     * deux dates passerait les deux conditions).
     */
    async listOverlapping(ctx: AccessContext, from: Date, to: Date): Promise<ExpressBroadcast[]> {
      const scope = resolveScope(ctx);
      if (!isValidDate(from) || !isValidDate(to)) throw new ValidationError("Période invalide.");
      if (from.getTime() >= to.getTime()) return [];
      return db
        .select()
        .from(expressBroadcasts)
        .where(
          and(
            scopeCondition(scope, expressBroadcasts.clientId),
            broadcastVisibleCondition(db, scope),
            gt(expressBroadcasts.endsAt, from),
            lt(expressBroadcasts.startsAt, to),
          ),
        )
        .orderBy(desc(expressBroadcasts.startsAt), asc(expressBroadcasts.id));
    },

    get(ctx: AccessContext, id: string): Promise<ExpressBroadcast> {
      return findVisibleBroadcast(db, ctx, id);
    },

    /**
     * Pour chaque diffusion visible parmi `ids` : arrêtable par ce compte
     * (gérant : tous ses écrans dans ses restaurants) et nombre d'écrans
     * d'autres restaurants. Identifiants invisibles ignorés ; toujours
     * modifiable, 0 écran d'ailleurs, pour un compte non limité.
     */
    async accessInfo(ctx: AccessContext, ids: readonly string[]): Promise<Map<string, SharedAccess>> {
      const scope = resolveScope(ctx);
      if (ids.length === 0) return new Map();
      for (const id of ids) assertIdentifier(id, "diffusion express");
      const visible = await db
        .select({ id: expressBroadcasts.id })
        .from(expressBroadcasts)
        .where(
          and(
            inArray(expressBroadcasts.id, [...new Set(ids)]),
            scopeCondition(scope, expressBroadcasts.clientId),
            broadcastVisibleCondition(db, scope),
          ),
        );
      return broadcastAccess(
        db,
        scope,
        visible.map((r) => r.id),
      );
    },

    /**
     * Écriture brute (admin global seulement, sans tâche Xibo). Le média et les
     * écrans doivent appartenir au client de la diffusion.
     */
    async create(ctx: AccessContext, input: ExpressBroadcastCreate): Promise<ExpressBroadcast> {
      assertRawWriteAllowed(ctx);
      const scope = resolveScope(ctx);
      assertOnlyFields(
        input,
        allowedFields(
          ctx,
          ["clientId", "mediaId", "startsAt", "endsAt", "status", "screenIds"],
          ["xiboEventId"],
        ),
      );
      const clientId = ownerForCreate(scope, input.clientId, { nullable: false })!;
      const { screenIds, ...values } = input;
      return db.transaction(async (tx) => {
        await assertMediaOwnedBy(tx, ctx, clientId, [values.mediaId]);
        await assertScreensOwnedBy(tx, ctx, clientId, screenIds);
        // T150 : client des écrans relu sous verrou (un écran retiré au même moment est « introuvable »).
        await lockScreensOwnedBy(tx, scope, clientId, screenIds, screenNotFound);
        const [row] = await tx
          .insert(expressBroadcasts)
          .values({
            ...values,
            clientId,
            status: values.status,
          })
          .returning();
        if (screenIds.length > 0) {
          await tx
            .insert(expressBroadcastScreens)
            .values(screenIds.map((screenId) => ({ broadcastId: row!.id, screenId })));
        }
        await writeAudit(tx, ctx, {
          action: "express.create",
          targetType: "express_broadcast",
          targetId: row!.id,
          clientId,
          details: { mediaId: values.mediaId, screenIds, startsAt: row!.startsAt, endsAt: row!.endsAt },
        });
        return row!;
      });
    },

    /**
     * Écrans visés par la diffusion. Un écran repris par une diffusion plus
     * récente (T10b1b) n'est renvoyé qu'avec `includeReleased` (le worker
     * prévient aussi ces écrans quand il modifie ou retire l'événement).
     */
    async listScreens(ctx: AccessContext, id: string, options: { includeReleased?: boolean } = {}): Promise<string[]> {
      const broadcast = await findVisibleBroadcast(db, ctx, id);
      const scope = resolveScope(ctx);
      const rows = await db
        .select({ screenId: expressBroadcastScreens.screenId })
        .from(expressBroadcastScreens)
        .where(
          and(
            eq(expressBroadcastScreens.broadcastId, id),
            options.includeReleased ? undefined : isNull(expressBroadcastScreens.releasedAt),
          ),
        );
      // Seulement les écrans du client de la diffusion (T150, tous les comptes,
      // worker compris) ; gérant : seulement ses écrans.
      return keepOwnScreens(
        db,
        scope,
        broadcast.clientId,
        rows.map((r) => r.screenId),
      );
    },

    /**
     * Lecture seule (T10b2, « Remplacera la diffusion en cours sur : … ») :
     * diffusions en cours du client qu'une nouvelle diffusion sur `screenIds`
     * lancée à `now` remplacerait, et sur quels écrans. Seulement les
     * diffusions et les écrans du client (admin global : `clientId` obligatoire).
     */
    async replacementsFor(
      ctx: AccessContext,
      screenIds: readonly string[],
      now: Date,
      clientId?: string,
    ): Promise<ExpressReplacement[]> {
      const scope = resolveScope(ctx);
      const owner = ownerForCreate(scope, clientId, { nullable: false })!;
      if (!Array.isArray(screenIds)) throw new ValidationError({ key: "expressError.invalidSelection" });
      // Identifiant d'écran mal formé : « introuvable » (convention de la garde), avec un code traduit (T16c2).
      for (const id of screenIds) if (!isIdentifier(id)) throw new NotFoundError("écran", { key: "error.screenNotFound" });
      if (!isRestricted(scope)) return findReplacements(db, owner, [...new Set(screenIds)], now, false);
      // Gérant (T15c2) : seulement ses écrans demandés ; les écrans qui resteraient
      // ailleurs sont comptés, jamais renvoyés.
      const requested = await keepOwnScreens(db, scope, owner, [...new Set(screenIds)]);
      const found = await findReplacements(db, owner, requested, now, false);
      const own = new Set(await keepOwnScreens(db, scope, owner, found.flatMap((r) => r.remainingScreenIds)));
      return found.map((r) => {
        const remaining = r.remainingScreenIds.filter((id) => own.has(id));
        return { ...r, remainingScreenIds: remaining, remainingElsewhere: r.remainingScreenIds.length - remaining.length };
      });
    },

    async update(
      ctx: AccessContext,
      id: string,
      patch: ExpressBroadcastUpdate,
    ): Promise<ExpressBroadcast> {
      assertRawWriteAllowed(ctx);
      return db.transaction(async (tx) => {
        const existing = await findVisibleBroadcast(tx, ctx, id);
        assertOnlyFields(patch, allowedFields(ctx, ["startsAt", "endsAt", "status"], ["xiboEventId"]));
        const row = firstOrNotFound(
          await tx.update(expressBroadcasts).set(patch).where(broadcastInScope(tx, ctx, id)).returning(),
          "diffusion express",
        );
        await writeAudit(tx, ctx, {
          action: "express.update",
          targetType: "express_broadcast",
          targetId: id,
          clientId: existing.clientId,
          details: { ...patch },
        });
        return row;
      });
    },

    // ── Service des diffusions express (T10a) : chaque action crée sa tâche dans la même transaction ──

    /**
     * Crée une diffusion « en attente » avec ses écrans et la tâche
     * `sync_express` qui la lance dans Xibo. Média et écrans du client de la
     * diffusion (sinon « introuvable »), média déjà envoyé à Xibo et pas en
     * suppression, écrans préparés.
     */
    async createWithSyncJob(
      ctx: AccessContext,
      input: ExpressBroadcastStart,
    ): Promise<{ broadcast: ExpressBroadcast; job: Job }> {
      const [created] = await createGroups(db, ctx, {
        mediaId: input.mediaId,
        startsAt: input.startsAt,
        clientId: input.clientId,
        groups: [{ screenIds: input.screenIds, endsAt: input.endsAt }],
      });
      return created!;
    },

    /**
     * « Jusqu'à la fermeture » (T10b2b) : une diffusion par heure de fin, toutes
     * dans UNE transaction (tout ou rien), avec les mêmes contrôles et la même
     * règle « la plus récente remplace » que `createWithSyncJob`. Un écran ne
     * peut figurer que dans un seul groupe.
     */
    createGroupsWithSyncJob(
      ctx: AccessContext,
      input: ExpressBroadcastGroupsStart,
    ): Promise<{ broadcast: ExpressBroadcast; job: Job }[]> {
      return createGroups(db, ctx, input);
    },

    /** Annule (en attente ou en cours, fin pas passée) et lance la tâche de retrait ; sinon « déjà terminée ». */
    requestCancel(
      ctx: AccessContext,
      id: string,
      now: Date = new Date(),
    ): Promise<{ broadcast: ExpressBroadcast; job: Job }> {
      return db.transaction((tx) => cancelInTx(tx, ctx, id, now));
    },

    /**
     * Dernière tâche `sync_express` de chaque diffusion du périmètre. Seules
     * les tâches du client de la diffusion comptent (une tâche d'un autre
     * client qui viserait le même identifiant est ignorée).
     */
    async latestSyncJobs(ctx: AccessContext, ids: readonly string[]): Promise<Map<string, ExpressLatestJob>> {
      const scope = resolveScope(ctx);
      return latestJobs(db, ids, and(scopeCondition(scope, expressBroadcasts.clientId), broadcastVisibleCondition(db, scope)));
    },

    /**
     * Lecture seule pour la page (T10b2a) : identifiants des écrans du
     * périmètre qu'une diffusion express accepterait aujourd'hui (même règle
     * que `createWithSyncJob` : écran attribué, préparé par une tâche réussie
     * de son client). Jamais un écran d'un autre client.
     */
    async preparedScreenIds(ctx: AccessContext): Promise<Set<string>> {
      const scope = resolveScope(ctx);
      return preparedAmong(db, await db.select().from(screens).where(screenScopeCondition(scope)));
    },

    /**
     * Écrans de plusieurs diffusions du périmètre (une seule requête) : ceux
     * qu'elle vise encore ; les écrans repris par une diffusion plus récente
     * n'y sont plus, sauf pour une diffusion remplacée partout (elle garde la
     * liste des écrans où elle passait). Diffusion finie dont les écrans ont
     * quitté le client depuis (T53) : absente du résultat.
     */
    async screensByBroadcast(ctx: AccessContext, ids: readonly string[]): Promise<Map<string, string[]>> {
      const scope = resolveScope(ctx);
      const result = new Map<string, string[]>();
      if (ids.length === 0) return result;
      for (const id of ids) assertIdentifier(id, "diffusion express");
      const rows = await db
        .select({
          broadcastId: expressBroadcastScreens.broadcastId,
          screenId: expressBroadcastScreens.screenId,
          released: sql<boolean>`${expressBroadcastScreens.releasedAt} IS NOT NULL`,
          // Même règle que la visibilité d'un gérant (`displayedLink`).
          showsReleased: showsReleasedScreens(expressBroadcasts),
          // T150 : écran du client de la diffusion (sinon lien posé par erreur, jamais rendu).
          ofClient: sql<boolean>`${screens.clientId} IS NOT DISTINCT FROM ${expressBroadcasts.clientId}`,
        })
        .from(expressBroadcastScreens)
        .innerJoin(expressBroadcasts, eq(expressBroadcasts.id, expressBroadcastScreens.broadcastId))
        .innerJoin(screens, eq(screens.id, expressBroadcastScreens.screenId))
        .where(
          and(
            inArray(expressBroadcastScreens.broadcastId, [...ids]),
            scopeCondition(scope, expressBroadcasts.clientId),
            broadcastVisibleCondition(db, scope),
          ),
        );
      const kept = new Map<string, string[]>();
      for (const r of rows) {
        // T150 : jamais l'écran d'un autre client (tous les comptes), ni rendu ni compté comme « encore visé ».
        if (!r.ofClient) continue;
        if (r.released && !r.showsReleased) continue;
        result.set(r.broadcastId, [...(result.get(r.broadcastId) ?? []), r.screenId]);
        if (!r.released) kept.set(r.broadcastId, [...(kept.get(r.broadcastId) ?? []), r.screenId]);
      }
      for (const [id, list] of kept) result.set(id, list);
      if (isRestricted(scope)) {
        // Gérant : seulement ses écrans (les autres : `accessInfo`).
        const own = new Set(await keepOwnScreens(db, scope, scope.clientId, rows.map((r) => r.screenId)));
        for (const [id, list] of result) result.set(id, list.filter((screenId) => own.has(screenId)));
      }
      return result;
    },

    /**
     * Planning (T11a) : écrans de plusieurs diffusions du périmètre, chacun
     * avec l'heure où une diffusion plus récente l'a repris (`releasedAt`,
     * null = encore visé). Diffusions invisibles ignorées. Gérant : seulement
     * ses écrans (les autres sont comptés par `accessInfo`).
     */
    async screenPeriods(
      ctx: AccessContext,
      ids: readonly string[],
    ): Promise<Map<string, { screenId: string; releasedAt: Date | null }[]>> {
      const scope = resolveScope(ctx);
      const result = new Map<string, { screenId: string; releasedAt: Date | null }[]>();
      if (ids.length === 0) return result;
      for (const id of ids) assertIdentifier(id, "diffusion express");
      const rows = await db
        .select({
          broadcastId: expressBroadcastScreens.broadcastId,
          screenId: expressBroadcastScreens.screenId,
          releasedAt: expressBroadcastScreens.releasedAt,
        })
        .from(expressBroadcastScreens)
        .innerJoin(expressBroadcasts, eq(expressBroadcasts.id, expressBroadcastScreens.broadcastId))
        // T150 : seulement les écrans du client de la diffusion (et du périmètre : gérant, ses écrans).
        .innerJoin(screens, and(eq(screens.id, expressBroadcastScreens.screenId), eq(screens.clientId, expressBroadcasts.clientId)))
        .where(
          and(
            inArray(expressBroadcastScreens.broadcastId, [...new Set(ids)]),
            scopeCondition(scope, expressBroadcasts.clientId),
            broadcastVisibleCondition(db, scope),
            screenScopeCondition(scope),
          ),
        )
        .orderBy(asc(expressBroadcastScreens.broadcastId), asc(expressBroadcastScreens.screenId));
      for (const r of rows) {
        result.set(r.broadcastId, [...(result.get(r.broadcastId) ?? []), { screenId: r.screenId, releasedAt: r.releasedAt }]);
      }
      return result;
    },

    /**
     * Carte d'un écran chez un gérant (T77b) : diffusions de son client, à leur
     * heure à `now`, reprises sur un de ses écrans et qui n'en visent plus aucun.
     * Elles lui restent invisibles partout ailleurs (liste, planning, arrêt),
     * mais leur passage est peut-être encore sur son écran tant que le retrait
     * n'a pas abouti. Seulement ses écrans ; rien sur les autres, même leur
     * nombre. Vide, sans requête, pour un compte non limité : il les voit déjà.
     */
    async takenBackNow(ctx: AccessContext, now: Date): Promise<TakenBackExpress[]> {
      const scope = resolveScope(ctx);
      const visible = broadcastVisibleCondition(db, scope);
      if (visible === undefined) return [];
      const allowed = and(scopeCondition(scope, expressBroadcasts.clientId), not(visible));
      const rows = await db
        .select({
          id: expressBroadcasts.id,
          status: expressBroadcasts.status,
          mediaId: expressBroadcasts.mediaId,
          xiboEventId: expressBroadcasts.xiboEventId,
          screenId: expressBroadcastScreens.screenId,
        })
        .from(expressBroadcastScreens)
        .innerJoin(expressBroadcasts, eq(expressBroadcasts.id, expressBroadcastScreens.broadcastId))
        .where(
          and(
            allowed,
            isNotNull(expressBroadcastScreens.releasedAt),
            inArray(expressBroadcastScreens.screenId, ownScreenIds(db, scope)),
            lte(expressBroadcasts.startsAt, now),
            gt(expressBroadcasts.endsAt, now),
          ),
        )
        .orderBy(asc(expressBroadcasts.startsAt), asc(expressBroadcasts.id), asc(expressBroadcastScreens.screenId));
      const found = new Map<string, TakenBackExpress>();
      for (const { screenId, ...b } of rows) {
        const entry = found.get(b.id) ?? { ...b, screenIds: [], job: undefined };
        entry.screenIds.push(screenId);
        found.set(b.id, entry);
      }
      const last = await latestJobs(db, [...found.keys()], allowed);
      for (const [id, { status, eventMaybe }] of last) found.get(id)!.job = { status, ...(eventMaybe && { eventMaybe }) };
      return [...found.values()];
    },

    /**
     * Suppression brute (admin global seulement, T10b1 : un commerçant ou un
     * admin dans l'espace ne supprime jamais une diffusion, il l'arrête).
     * Refusée tant qu'un événement Xibo est enregistré : il faut d'abord le
     * retirer. La diffusion d'un autre client reste « introuvable » (pas
     * « interdite ») : la visibilité est vérifiée avant le rôle.
     */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisibleBroadcast(tx, ctx, id);
        assertRawWriteAllowed(ctx);
        if (existing.xiboEventId !== null) {
          throw new ValidationError(EXPRESS_DELETE_SCHEDULED);
        }
        firstOrNotFound(
          await tx.delete(expressBroadcasts).where(broadcastInScope(tx, ctx, id)).returning(),
          "diffusion express",
        );
        await writeAudit(tx, ctx, {
          action: "express.delete",
          targetType: "express_broadcast",
          targetId: id,
          clientId: existing.clientId,
        });
      });
    },
  };
}
