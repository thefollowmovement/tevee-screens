import "server-only";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import { expressBroadcastScreens, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  allowedFields,
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  assertIdentifier,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
  type WithOptionalClient,
} from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { insertJob, type Job } from "./jobs";
import { assertMediaOwnedBy, assertScreensOwnedBy } from "./ownership";
import { isScreenPrepared, SCREEN_NOT_READY } from "./publications";

export type ExpressBroadcast = typeof expressBroadcasts.$inferSelect;
type ExpressInsert = typeof expressBroadcasts.$inferInsert;
export type ExpressBroadcastCreate = WithOptionalClient<
  Omit<ExpressInsert, "id" | "createdAt" | "updatedAt">
> & {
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
    .where(and(eq(expressBroadcasts.id, id), scopeCondition(scope, expressBroadcasts.clientId)));
  if (!row) throw new NotFoundError("diffusion express");
  return row;
}

const broadcastInScope = (ctx: AccessContext, id: string) =>
  and(eq(expressBroadcasts.id, id), scopeCondition(resolveScope(ctx), expressBroadcasts.clientId));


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

/** Compteur de demandes de la tâche `sync_express` (même principe que les campagnes, T09b). */
export const EXPRESS_SYNC_REQUESTS_KEY = "syncRequests";
/** Marqueur du payload : tâche de retrait créée par le worker après l'échec d'une diffusion (une seule fois). */
export const EXPRESS_AFTER_FAILURE_KEY = "afterFailure";
/** Suppression refusée tant que la diffusion peut encore s'afficher (sans jargon). */
export const EXPRESS_DELETE_SCHEDULED =
  "Cette diffusion est peut-être encore affichée sur vos écrans : arrêtez-la d'abord.";
export const EXPRESS_ALREADY_OVER = "Cette diffusion est déjà terminée.";

/** Saisie refusée sur un champ précis (le service en fait une erreur de formulaire). */
export class ExpressFieldError extends ValidationError {
  override name = "ExpressFieldError";
  constructor(
    readonly field: "mediaId" | "screenIds" | "endsAt",
    message: string,
  ) {
    super(message);
  }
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
 */
async function requestExpressSync(
  tx: Executor,
  ctx: AccessContext,
  broadcast: ExpressBroadcast,
  screenIds: readonly string[],
): Promise<Job> {
  const active = await findActiveExpressJob(tx, broadcast);
  if (active) {
    const counter = sql`(${jobs.payload} -> ${EXPRESS_SYNC_REQUESTS_KEY}::text)`;
    const [marked] = await tx
      .update(jobs)
      .set({
        payload: sql`${jobs.payload} || jsonb_build_object(${EXPRESS_SYNC_REQUESTS_KEY}::text, (CASE WHEN jsonb_typeof(${counter}) = 'number' THEN (${counter})::text::numeric ELSE 0 END) + 1)`,
      })
      .where(and(eq(jobs.id, active.id), inArray(jobs.status, [...ACTIVE_JOB])))
      .returning();
    if (marked) return marked;
  }
  return insertJob(tx, ctx, {
    type: "sync_express",
    clientId: broadcast.clientId,
    payload: { broadcastId: broadcast.id, screenIds: [...screenIds], [EXPRESS_SYNC_REQUESTS_KEY]: 0 },
  });
}

async function lockBroadcast(tx: Executor, ctx: AccessContext, id: string): Promise<ExpressBroadcast> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "diffusion express");
  const [row] = await tx
    .select()
    .from(expressBroadcasts)
    .where(and(eq(expressBroadcasts.id, id), scopeCondition(scope, expressBroadcasts.clientId)))
    .for("update");
  if (!row) throw new NotFoundError("diffusion express");
  return row;
}

async function screenIdsOf(tx: Executor, id: string): Promise<string[]> {
  const rows = await tx
    .select({ screenId: expressBroadcastScreens.screenId })
    .from(expressBroadcastScreens)
    .where(eq(expressBroadcastScreens.broadcastId, id));
  return rows.map((r) => r.screenId);
}

/**
 * Vrai si `requestCancel` accepterait l'annulation à `now` : diffusion en
 * attente ou en cours dont la fin n'est pas passée, ou déjà annulée mais
 * encore enregistrée dans Xibo (nouvel essai du retrait). Partagé avec la
 * lecture de la page (bouton « Arrêter »).
 */
export function isExpressCancellable(
  b: Pick<ExpressBroadcast, "status" | "endsAt" | "xiboEventId">,
  now: Date,
): boolean {
  const retry = b.status === "cancelled" && b.xiboEventId !== null;
  const live = (b.status === "pending" || b.status === "active") && b.endsAt.getTime() > now.getTime();
  return live || retry;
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
  if (!isExpressCancellable(existing, now)) {
    throw new ValidationError(EXPRESS_ALREADY_OVER);
  }
  const broadcast = firstOrNotFound(
    await tx
      .update(expressBroadcasts)
      .set({ status: "cancelled" })
      .where(broadcastInScope(ctx, id))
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
  return { broadcast, job: await requestExpressSync(tx, ctx, broadcast, await screenIdsOf(tx, id)) };
}

/**
 * Diffusions express. Le statut suit ce que Xibo a réellement fait : il est
 * écrit par le worker ou l'équipe Tevee. Un client (ou un admin dans son
 * espace) crée une diffusion par `createWithSyncJob` et l'annule par
 * `requestCancel` ; `create` / `update` / `delete` bruts sont réservés à l'admin global.
 */
export function expressBroadcastsRepository(db: Database) {
  return {
    async list(ctx: AccessContext): Promise<ExpressBroadcast[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(expressBroadcasts)
        .where(scopeCondition(scope, expressBroadcasts.clientId))
        .orderBy(desc(expressBroadcasts.startsAt));
    },

    get(ctx: AccessContext, id: string): Promise<ExpressBroadcast> {
      return findVisibleBroadcast(db, ctx, id);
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

    async listScreens(ctx: AccessContext, id: string): Promise<string[]> {
      await findVisibleBroadcast(db, ctx, id);
      const rows = await db
        .select({ screenId: expressBroadcastScreens.screenId })
        .from(expressBroadcastScreens)
        .where(eq(expressBroadcastScreens.broadcastId, id));
      return rows.map((r) => r.screenId);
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
          await tx.update(expressBroadcasts).set(patch).where(broadcastInScope(ctx, id)).returning(),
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
      const scope = resolveScope(ctx);
      const clientId = ownerForCreate(scope, input.clientId, { nullable: false })!;
      if (input.screenIds.length === 0) throw new ExpressFieldError("screenIds", "Choisissez au moins un écran.");
      return db.transaction(async (tx) => {
        await assertMediaOwnedBy(tx, ctx, clientId, [input.mediaId]);
        await assertScreensOwnedBy(tx, ctx, clientId, input.screenIds);
        const [m] = await tx.select().from(media).where(eq(media.id, input.mediaId));
        if (m!.xiboMediaId === null) {
          throw new ExpressFieldError(
            "mediaId",
            `« ${m!.name} » n'est pas encore prêt (envoi en cours ou en échec) : attendez la fin de l'envoi ou choisissez un autre visuel.`,
          );
        }
        const screenRows = await tx.select().from(screens).where(inArray(screens.id, [...input.screenIds]));
        for (const row of screenRows) {
          if (!(await isScreenPrepared(tx, row))) {
            throw new ExpressFieldError("screenIds", `« ${row.name} » : ${SCREEN_NOT_READY}`);
          }
        }
        const [row] = await tx
          .insert(expressBroadcasts)
          .values({ clientId, mediaId: input.mediaId, startsAt: input.startsAt, endsAt: input.endsAt, status: "pending" })
          .returning();
        const broadcast = row!;
        await tx
          .insert(expressBroadcastScreens)
          .values(input.screenIds.map((screenId) => ({ broadcastId: broadcast.id, screenId })));
        await writeAudit(tx, ctx, {
          action: "express.create",
          targetType: "express_broadcast",
          targetId: broadcast.id,
          clientId,
          details: {
            mediaId: input.mediaId,
            screenIds: [...input.screenIds],
            startsAt: broadcast.startsAt,
            endsAt: broadcast.endsAt,
          },
        });
        return { broadcast, job: await requestExpressSync(tx, ctx, broadcast, input.screenIds) };
      });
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
      const result = new Map<string, ExpressLatestJob>();
      if (ids.length === 0) return result;
      for (const id of ids) assertIdentifier(id, "diffusion express");
      const rows = await db
        .select({
          broadcastId: expressBroadcasts.id,
          status: jobs.status,
          error: jobs.error,
          afterFailure: sql<boolean>`coalesce(${jobs.payload} ->> ${EXPRESS_AFTER_FAILURE_KEY}::text = 'true', false)`,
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
            scopeCondition(scope, expressBroadcasts.clientId),
          ),
        )
        .orderBy(desc(jobs.createdAt), desc(jobs.id));
      // Lignes de la plus récente à la plus ancienne.
      const seenRequest = new Set<string>();
      const seenFailure = new Set<string>();
      for (const r of rows) {
        let entry = result.get(r.broadcastId);
        if (!entry) {
          entry = { status: r.status, error: r.error, requestStatus: null, failureError: null };
          result.set(r.broadcastId, entry);
        }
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
    },

    /** Écrans de plusieurs diffusions du périmètre (une seule requête). */
    async screensByBroadcast(ctx: AccessContext, ids: readonly string[]): Promise<Map<string, string[]>> {
      const scope = resolveScope(ctx);
      const result = new Map<string, string[]>();
      if (ids.length === 0) return result;
      for (const id of ids) assertIdentifier(id, "diffusion express");
      const rows = await db
        .select({ broadcastId: expressBroadcastScreens.broadcastId, screenId: expressBroadcastScreens.screenId })
        .from(expressBroadcastScreens)
        .innerJoin(expressBroadcasts, eq(expressBroadcasts.id, expressBroadcastScreens.broadcastId))
        .where(and(inArray(expressBroadcastScreens.broadcastId, [...ids]), scopeCondition(scope, expressBroadcasts.clientId)));
      for (const r of rows) result.set(r.broadcastId, [...(result.get(r.broadcastId) ?? []), r.screenId]);
      return result;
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
          await tx.delete(expressBroadcasts).where(broadcastInScope(ctx, id)).returning(),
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
