import "server-only";
import { and, asc, desc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { translateAdmin } from "@/i18n/admin";
import type { Database } from "@/server/db";
import {
  clients,
  jobs,
  restaurants,
  screenItems,
  screens,
} from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertNoForbiddenCharacters,
  allowedFields,
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  requireGlobalAdmin,
  assertIdentifier,
  resolveScope,
  type AccessContext,
  type Executor,
} from "../context";
import { hasForbiddenCharacters } from "@/server/text";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { JOB_REPLACED_BY_ASSIGNMENT } from "../job-replaced";
import { checkCampaignLinks, removeCampaignLinks, ScreenInCampaignsError } from "./campaign-release";
import { hasLiveExpress, removeFinishedExpressLinks } from "./express-release";
import { insertJob, type Job } from "./jobs";
import { resolveScreenRestaurant } from "./restaurants";
import { jobTouchesScreen, requestScreenDeletionInTx, type ScreenDeletionRequest } from "./screen-deletion";
import { screenScopeCondition } from "./screen-scope";

export type Screen = typeof screens.$inferSelect;
type ScreenInsert = typeof screens.$inferInsert;
export type ScreenCreate = Omit<ScreenInsert, "id" | "createdAt" | "updatedAt">;
export type ScreenUpdate = Partial<Omit<ScreenCreate, "clientId">>;

const XIBO_AND_STATE_FIELDS = [
  "xiboDisplayId",
  "xiboDisplayGroupId",
  "xiboPlaylistId",
  "xiboLayoutId",
  "xiboCampaignId",
  "xiboFolderId",
  "online",
  "mediaStatus",
  "lastSeenAt",
  "lastScreenshotAt",
  "lastScreenshotPath",
  "xiboMissingReads",
  "xiboMissingCountedAt",
  "xiboMissingAt",
] as const;

/**
 * Le chemin de la dernière capture est écrit par le worker uniquement (accès
 * système). Via la garde, même l'équipe Tevee ne peut que le remettre à zéro
 * (`null`, ex. à la réattribution d'un écran) : sinon on pourrait faire lire ou
 * supprimer un fichier quelconque.
 */
function assertScreenshotPathReset(input: { lastScreenshotPath?: string | null }): void {
  if (input.lastScreenshotPath !== undefined && input.lastScreenshotPath !== null) {
    throw new AccessDeniedError("Le chemin de la capture est écrit par le serveur uniquement.");
  }
}

/** Écran visible dans le périmètre du contexte, sinon NotFoundError. */
export async function findVisibleScreen(
  tx: Executor,
  ctx: AccessContext,
  id: string,
): Promise<Screen> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "écran");
  const [row] = await tx
    .select()
    .from(screens)
    .where(and(eq(screens.id, id), screenScopeCondition(scope)));
  if (!row) throw new NotFoundError("écran");
  return row;
}

/** Même chose, ligne verrouillée jusqu'à la fin de la transaction (`SELECT … FOR UPDATE`). */
export async function lockVisibleScreen(tx: Executor, ctx: AccessContext, id: string): Promise<Screen> {
  const scope = resolveScope(ctx);
  const [row] = await tx
    .select()
    .from(screens)
    .where(and(eq(screens.id, id), screenScopeCondition(scope)))
    .for("update");
  if (!row) throw new NotFoundError("écran");
  return row;
}

/** Longueur maximale du nom affiché d'un écran. */
export const SCREEN_NAME_MAX_LENGTH = 100;

function cleanScreenName(name: string): string {
  const cleaned = typeof name === "string" ? name.trim() : "";
  if (cleaned === "" || cleaned.length > SCREEN_NAME_MAX_LENGTH) {
    throw new ValidationError({ key: "admin.error.screenNameLength", params: { max: SCREEN_NAME_MAX_LENGTH } });
  }
  if (hasForbiddenCharacters(cleaned)) throw new ValidationError({ key: "admin.error.screenNameInvalid" });
  return cleaned;
}

/**
 * Nom neutre d'un écran libéré (le nom donné par l'ancien client ne reste pas).
 * Toujours enregistré en français ; traduit à l'affichage pour l'équipe Tevee
 * (`adminScreenName`, T16c1).
 */
export function unassignedScreenName(xiboDisplayId: number): string {
  return translateAdmin("fr", "admin.unassignedScreenName", { id: xiboDisplayId });
}

/** Résultat d'une attribution (ou libération) accompagnée de sa tâche Xibo. */
export interface ScreenAssignment {
  screen: Screen;
  /** L'écran avant l'attribution (ex. pour supprimer l'ancienne capture du disque). */
  previous: Screen;
  /** Tâche « prepare_screen » créée : préparation (client) ou nettoyage (écran libéré) dans Xibo. */
  job: Job;
  /**
   * Vrai quand la même demande venait d'être faite (double clic, formulaire
   * envoyé deux fois) : rien n'a été modifié et `job` est la tâche déjà créée.
   */
  alreadyRequested?: boolean;
}

/**
 * Ce que l'admin voyait quand il a envoyé le formulaire : client actuel de
 * l'écran et dernière tâche « prepare_screen » de l'écran (null : aucune).
 * Vérifié sous verrou : si l'écran a changé entre-temps, la demande n'est pas
 * appliquée (sauf si c'est exactement la même demande, encore active : elle
 * est renvoyée telle quelle, sans nouvelle tâche).
 */
export interface AssignmentExpectation {
  clientId: string | null;
  latestJobId: string | null;
}

/** Message quand l'écran a changé depuis l'affichage du formulaire. */
export const SCREEN_CHANGED_MEANWHILE = translateAdmin("fr", "admin.error.screenChanged");

/** Dernière tâche « prepare_screen » de l'écran (sous le verrou de la ligne de l'écran). */
async function latestPrepareJob(tx: Executor, screenId: string): Promise<Job | undefined> {
  const [row] = await tx
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "prepare_screen"), sql`${jobs.payload} ->> 'screenId' = ${screenId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  return row;
}

/** Change le restaurant d'un écran (même client), journal d'audit compris. */
async function moveToRestaurantInTx(
  tx: Executor,
  ctx: AccessContext,
  existing: Screen,
  restaurantId: string,
): Promise<Screen> {
  if (existing.restaurantId === restaurantId) return existing;
  const row = firstOrNotFound(
    await tx.update(screens).set({ restaurantId }).where(eq(screens.id, existing.id)).returning(),
    "écran",
  );
  const names = await tx
    .select({ id: restaurants.id, name: restaurants.name })
    .from(restaurants)
    .where(and(eq(restaurants.clientId, existing.clientId!), inArray(restaurants.id, [restaurantId, existing.restaurantId ?? restaurantId])));
  const nameOf = (rid: string | null) => names.find((n) => n.id === rid)?.name ?? null;
  await writeAudit(tx, ctx, {
    action: "screen.restaurant",
    targetType: "screen",
    targetId: existing.id,
    clientId: existing.clientId,
    details: { name: existing.name, from: nameOf(existing.restaurantId), to: nameOf(restaurantId) },
  });
  return row;
}

/**
 * Cœur de l'attribution, dans une transaction en cours. La ligne de l'écran
 * est verrouillée : deux attributions simultanées du même écran passent l'une
 * après l'autre. Utilisé par `assignWithXiboJob` et, dans les tests seulement,
 * par `src/test-utils/screens-assign.ts` (attribution sans tâche Xibo, T06f).
 * Restaurant : `restaurantId` s'il est donné (il doit être à `clientId`), sinon
 * le restaurant actuel si l'écran est déjà à ce client, sinon le seul
 * restaurant du client (plusieurs : « Choisissez un restaurant. »). Libérer
 * l'écran vide son restaurant. Changement de client : refusé si l'écran est
 * dans une campagne encore utile (`checkCampaignLinks`, T108a) ou dans une
 * diffusion express encore vivante ; les liens des campagnes terminées et des
 * diffusions finies sont supprimés (T53, T108a).
 */
export async function assignInTx(
  tx: Executor,
  ctx: AccessContext,
  id: string,
  clientId: string | null,
  restaurantId?: string,
): Promise<{ screen: Screen; previous: Screen }> {
  requireGlobalAdmin(ctx);
  const existing = await lockVisibleScreen(tx, ctx, id);
  // T108b : écran en cours de suppression (marque posée sous ce même verrou) : plus d'attribution.
  if (existing.deletingAt !== null) throw new ValidationError({ key: "admin.error.screenBeingDeleted" });
  const targetRestaurant =
    clientId === null ? null : await resolveScreenRestaurant(tx, clientId, restaurantId, existing);
  if (existing.clientId === clientId) {
    if (targetRestaurant === null || targetRestaurant === existing.restaurantId) {
      return { screen: existing, previous: existing };
    }
    return { screen: await moveToRestaurantInTx(tx, ctx, existing, targetRestaurant), previous: existing };
  }

  // T108a : seules les campagnes non terminées (ou en suppression avec un passage encore enregistré ici) bloquent.
  const campaignLinks = await checkCampaignLinks(tx, existing, new Date());
  // T197 : campagnes d'un autre client encore enregistrées sur le groupe de l'écran : nommées aussi, avec leur client.
  if (campaignLinks.foreign.length > 0 || campaignLinks.blocking.length > 0) {
    throw new ScreenInCampaignsError(campaignLinks.blocking, campaignLinks.foreign, existing.clientId !== null);
  }
  // T53 : une diffusion express ne bloque que tant qu'elle est « vivante ».
  if (await hasLiveExpress(tx, id)) throw new ValidationError({ key: "admin.error.screenInExpress" });
  const removedCampaigns = await removeCampaignLinks(tx, id, campaignLinks.removable);
  // T150 : liens posés par erreur vers des campagnes d'un autre client (sans effet dans Xibo) : retirés, comptés au journal.
  const removedForeignCampaigns = await removeCampaignLinks(tx, id, campaignLinks.foreignRemovable);
  const foreignDetails = removedForeignCampaigns > 0 ? { removedForeignCampaigns } : {};
  const removedBroadcasts = existing.clientId ? await removeFinishedExpressLinks(tx, id, existing.clientId) : 0;

  const removed = await tx
    .delete(screenItems)
    .where(eq(screenItems.screenId, id))
    .returning({ id: screenItems.id });
  const row = firstOrNotFound(
    // Rien de l'ancien client n'est « publié » pour le nouveau : instantané remis à zéro.
    await tx
      .update(screens)
      .set({ clientId, restaurantId: targetRestaurant, publishedItems: null, publishedAt: null, publishedByUserId: null })
      .where(eq(screens.id, id))
      .returning(),
    "écran",
  );
  if (existing.clientId) {
    await writeAudit(tx, ctx, {
      action: "screen.unassign",
      targetType: "screen",
      targetId: id,
      clientId: existing.clientId,
      details: {
        name: existing.name,
        removedItems: removed.length,
        ...(removedCampaigns > 0 ? { removedCampaigns } : {}),
        ...foreignDetails,
        ...(removedBroadcasts > 0 ? { removedBroadcasts } : {}),
      },
    });
  }
  if (clientId) {
    await writeAudit(tx, ctx, {
      action: "screen.assign",
      targetType: "screen",
      targetId: id,
      clientId,
      // Écran sans client avant : les liens retirés sont comptés ici (aucune ligne « retiré »).
      details: { name: row.name, restaurantId: targetRestaurant, ...(existing.clientId ? {} : foreignDetails) },
    });
  }
  return { screen: row, previous: existing };
}

export function screensRepository(db: Database) {
  return {
    /**
     * Écrans du périmètre. Les écrans non attribués ne sont visibles que de
     * l'admin global (`unassignedOnly` pour ne lister qu'eux).
     */
    async list(ctx: AccessContext, options: { unassignedOnly?: boolean } = {}): Promise<Screen[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(screens)
        .where(
          and(
            screenScopeCondition(scope),
            options.unassignedOnly ? isNull(screens.clientId) : undefined,
          ),
        )
        .orderBy(asc(screens.name), asc(screens.id));
    },

    get(ctx: AccessContext, id: string): Promise<Screen> {
      return findVisibleScreen(db, ctx, id);
    },

    /** Équipe Tevee : enregistre un écran (attribué ou non) détecté dans Xibo. */
    async create(ctx: AccessContext, input: ScreenCreate): Promise<Screen> {
      const scope = requireAdmin(ctx);
      assertOnlyFields(input, ["clientId", "name", ...XIBO_AND_STATE_FIELDS]);
      assertScreenshotPathReset(input);
      const clientId = ownerForCreate(scope, input.clientId, { nullable: true });
      return db.transaction(async (tx) => {
        // Écran créé directement chez un client : son seul restaurant ; plusieurs →
        // « Choisissez un restaurant. » (plutôt que l'erreur brute de la base).
        const restaurantId =
          clientId === null
            ? null
            : await resolveScreenRestaurant(tx, clientId, undefined, { clientId: null, restaurantId: null });
        const [row] = await tx.insert(screens).values({ ...input, clientId, restaurantId }).returning();
        await writeAudit(tx, ctx, {
          action: "screen.create",
          targetType: "screen",
          targetId: row!.id,
          clientId,
          details: { name: row!.name, xiboDisplayId: row!.xiboDisplayId },
        });
        return row!;
      });
    },

    /** Le client peut renommer ; identifiants Xibo et état : équipe Tevee seulement. */
    async update(ctx: AccessContext, id: string, patch: ScreenUpdate): Promise<Screen> {
      return db.transaction(async (tx) => {
        const existing = await findVisibleScreen(tx, ctx, id);
        assertOnlyFields(patch, allowedFields(ctx, ["name"], XIBO_AND_STATE_FIELDS));
        assertScreenshotPathReset(patch);
        // Nom avec un caractère interdit (caractère nul…) : refus propre, pas une erreur de la base (T14t).
        assertNoForbiddenCharacters(patch, { name: "admin.error.screenNameInvalid" });
        const row = firstOrNotFound(
          await tx
            .update(screens)
            .set(patch)
            .where(and(eq(screens.id, id), screenScopeCondition(resolveScope(ctx))))
            .returning(),
          "écran",
        );
        await writeAudit(tx, ctx, {
          action: "screen.update",
          targetType: "screen",
          targetId: id,
          clientId: existing.clientId,
          details: { ...patch },
        });
        return row;
      });
    },

    /**
     * Attribue l'écran à un client (ou le libère avec `null`) ET crée, dans la
     * même transaction, la tâche « prepare_screen » qui le prépare (ou le
     * nettoie) dans Xibo. Admin global seulement. Pour qu'aucune donnée de
     * l'ancien client ne reste liée à l'écran : refusé si l'écran est encore
     * dans une campagne de son client actuel, ou dans une diffusion express pas
     * encore finie et retirée (`hasLiveExpress`, T53) ; sinon, la liste de ce
     * qui passe sur l'écran et ses liens vers les diffusions express finies
     * sont supprimés dans la même transaction. Le journal reçoit une ligne par
     * client concerné, sans révéler l'autre.
     *
     * C'est la SEULE attribution exposée par la garde : l'attribution sans
     * tâche Xibo n'existe que dans `src/test-utils/screens-assign.ts` (tests).
     * - Ligne de l'écran verrouillée (`SELECT … FOR UPDATE`).
     * - Changement vers un client : `name` obligatoire (le nom de l'ancien
     *   client ne doit pas rester) ; libération : nom neutre « Écran non
     *   attribué n° <displayId> ». Dans les deux cas, dernière capture remise
     *   à zéro (elle montre le contenu de l'ancien client).
     * - Même client : seul le nom change (s'il est donné) ; une nouvelle tâche
     *   est créée (relancer une préparation en échec, sans risque : elle est
     *   idempotente).
     * - Règle commune aux tâches qui touchent l'écran (`payload.screenId = id`
     *   ou `payload.screenIds` contient id, quel que soit leur type) : si l'une
     *   est en cours d'exécution, l'attribution est refusée ; celles pas encore
     *   commencées sont annulées, SAUF `sync_campaign` / `sync_express`
     *   (décision « 2026-12-08 — T33c ») : elles visent aussi les autres écrans
     *   du client et le worker relit les écrans en base au départ, elles
     *   restent donc en attente. Pour `sync_campaign`, l'exception est de
     *   cohérence : son payload ne porte pas d'écrans, le filtre ne la
     *   toucherait de toute façon pas. T08 à T10 : mettre l'écran visé dans
     *   `payload.screenId` ou `payload.screenIds`, sinon cette règle ne
     *   s'applique pas à vos tâches.
     */
    async assignWithXiboJob(
      ctx: AccessContext,
      id: string,
      clientId: string | null,
      options: { name?: string; expected?: AssignmentExpectation; restaurantId?: string } = {},
    ): Promise<ScreenAssignment> {
      requireGlobalAdmin(ctx);
      const name = options.name === undefined ? undefined : cleanScreenName(options.name);
      assertIdentifier(id, "écran");
      if (clientId !== null) assertIdentifier(clientId, "client");
      if (options.restaurantId !== undefined) assertIdentifier(options.restaurantId, "restaurant");
      return db.transaction(async (tx) => {
        const current = await lockVisibleScreen(tx, ctx, id);
        if (options.expected) {
          // Formulaire de l'interface admin : l'écran doit être tel que l'admin
          // l'a vu. Un double clic (même demande, déjà enregistrée et encore
          // active) renvoie la tâche existante sans en créer une autre.
          const latest = await latestPrepareJob(tx, id);
          const unchanged =
            current.clientId === options.expected.clientId && (latest?.id ?? null) === options.expected.latestJobId;
          if (!unchanged) {
            const sameRequest =
              latest !== undefined &&
              current.clientId === clientId &&
              latest.clientId === clientId &&
              latest.createdByRole === "admin" &&
              ["pending", "running", "waiting"].includes(latest.status) &&
              (name === undefined || name === current.name) &&
              (options.restaurantId === undefined || options.restaurantId === current.restaurantId);
            if (sameRequest) return { screen: current, previous: current, job: latest, alreadyRequested: true };
            throw new ValidationError({ key: "admin.error.screenChanged" });
          }
        }
        if (clientId !== null && current.clientId !== clientId && name === undefined) {
          throw new ValidationError({ key: "admin.error.screenNameRequired" });
        }
        if (clientId !== null) {
          const [client] = await tx
            .select({ active: clients.active })
            .from(clients)
            .where(eq(clients.id, clientId))
            .for("share");
          if (!client) throw new NotFoundError("client");
          if (!client.active) {
            throw new ValidationError({ key: "admin.error.clientInactiveScreen" });
          }
        }
        // Toute tâche qui touche cet écran, quel que soit son type (règle T06a).
        const touchesScreen = jobTouchesScreen(id);
        // Tâches qui ne sont pas en cours d'exécution (« à faire » ou « en attente »,
        // donc aussi une publication déjà envoyée qui attend l'écran, T50, ou une
        // vidéo en préparation qui attend son tour, T54) : annulées (remplacées par
        // la nouvelle attribution).
        // T33c : sauf les synchronisations de campagne / diffusion express. Elles
        // visent aussi les AUTRES écrans du client (les marquer « remplacées »
        // les ferait compter comme faites alors que rien n'a été synchronisé) ;
        // un écran qu'une campagne retient encore (règle T108a : une campagne
        // non terminée qui n'est pas en suppression, ou une campagne en
        // suppression tant qu'un de ses passages est enregistré sur le groupe
        // d'écrans de cet écran, sur n'importe quel groupe s'il n'en a pas), ou
        // qui est dans une diffusion express qui a une tâche active, ne change
        // jamais de client (`assignInTx` ci-dessous, T53), et pour le même client le
        // worker relit les écrans en base au début de la tâche.
        await tx
          .update(jobs)
          .set({
            status: "failed",
            error: JOB_REPLACED_BY_ASSIGNMENT,
            finishedAt: new Date(),
            runAfter: null,
          })
          .where(
            and(
              touchesScreen,
              inArray(jobs.status, ["pending", "waiting"]),
              notInArray(jobs.type, ["sync_campaign", "sync_express"]),
            ),
          );
        const [running] = await tx
          .select({ id: jobs.id })
          .from(jobs)
          .where(and(touchesScreen, eq(jobs.status, "running")))
          .limit(1);
        if (running) {
          throw new ValidationError({ key: "admin.error.screenJobRunning" });
        }

        const assigned = await assignInTx(tx, ctx, id, clientId, options.restaurantId);
        const { previous } = assigned;
        const clientChanged = previous.clientId !== clientId;
        const patch: Partial<ScreenInsert> = {};
        if (name !== undefined && name !== previous.name) patch.name = name;
        if (clientChanged && clientId === null) patch.name = unassignedScreenName(previous.xiboDisplayId);
        if (clientChanged) {
          patch.lastScreenshotAt = null;
          patch.lastScreenshotPath = null;
        }
        let screen = assigned.screen;
        if (Object.keys(patch).length > 0) {
          screen = firstOrNotFound(
            await tx.update(screens).set(patch).where(eq(screens.id, id)).returning(),
            "écran",
          );
          if (patch.name !== undefined) {
            await writeAudit(tx, ctx, {
              action: "screen.update",
              targetType: "screen",
              targetId: id,
              clientId,
              details: { name: patch.name },
            });
          }
        }
        const job = await insertJob(tx, ctx, {
          type: "prepare_screen",
          clientId,
          payload: { screenId: id },
        });
        return { screen, previous, job };
      });
    },

    /**
     * Équipe Tevee hors de l'espace d'un client : range un écran déjà attribué
     * dans un autre restaurant du MÊME client. Rien ne change dans Xibo (le
     * restaurant n'existe que chez nous) : ni nouvelle préparation, ni tâche.
     * Restaurant d'un autre client : « introuvable ».
     */
    async moveToRestaurant(ctx: AccessContext, id: string, restaurantId: string): Promise<Screen> {
      requireGlobalAdmin(ctx);
      assertIdentifier(id, "écran");
      assertIdentifier(restaurantId, "restaurant");
      return db.transaction(async (tx) => {
        const existing = await lockVisibleScreen(tx, ctx, id);
        if (existing.clientId === null) {
          throw new ValidationError({ key: "admin.error.screenNotAssigned" });
        }
        const target = await resolveScreenRestaurant(tx, existing.clientId, restaurantId, existing);
        return moveToRestaurantInTx(tx, ctx, existing, target);
      });
    },

    /**
     * T108b : demande la suppression d'un écran sans client (admin global
     * seulement) et crée la tâche `delete_screen` qui supprime ses objets Xibo
     * dédiés puis la ligne. Contrôles et marque « suppression en cours » sous
     * le verrou de la ligne (`requestScreenDeletionInTx`).
     */
    async requestDeletion(ctx: AccessContext, id: string): Promise<ScreenDeletionRequest> {
      requireGlobalAdmin(ctx);
      return db.transaction((tx) => requestScreenDeletionInTx(tx, ctx, id));
    },

    /**
     * Équipe Tevee. Refusé tant que des objets Xibo dédiés à l'écran (display
     * group, playlist, layout, campagne Xibo) sont enregistrés : il faut
     * d'abord les supprimer dans Xibo, sinon on perdrait leur trace.
     */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisibleScreen(tx, ctx, id);
        const scope = requireAdmin(ctx);
        if (
          existing.xiboDisplayGroupId !== null ||
          existing.xiboPlaylistId !== null ||
          existing.xiboLayoutId !== null ||
          existing.xiboCampaignId !== null
        ) {
          throw new ValidationError(
            "Cet écran est encore préparé dans Xibo\u00a0: supprimez d'abord ses éléments dans Xibo.",
          );
        }
        firstOrNotFound(
          await tx
            .delete(screens)
            .where(and(eq(screens.id, id), screenScopeCondition(scope)))
            .returning(),
          "écran",
        );
        await writeAudit(tx, ctx, {
          action: "screen.delete",
          targetType: "screen",
          targetId: id,
          clientId: existing.clientId,
          details: { name: existing.name, xiboDisplayId: existing.xiboDisplayId },
        });
      });
    },
  };
}
