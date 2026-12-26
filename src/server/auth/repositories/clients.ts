import "server-only";
import { and, asc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { clients } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertNoForbiddenCharacters,
  assertOnlyFields,
  firstOrNotFound,
  requireAdmin,
  requireGlobalAdmin,
  assertIdentifier,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { hasForbiddenCharacters, truncateGraphemes } from "@/server/text";
import { NotFoundError } from "../errors";
import {
  latestClientStateJobs,
  retryClientStopWithJobs,
  setClientActiveWithJobs,
  suspendedCampaignCount,
  type ClientStateChange,
  type ClientStopRetry,
} from "./client-state";
import { insertRestaurant, RESTAURANT_NAME_MAX_LENGTH } from "./restaurants";

export type Client = typeof clients.$inferSelect;
export interface ClientCreate {
  name: string;
  city?: string | null;
  active?: boolean;
}
export type ClientUpdate = Partial<ClientCreate>;

const CLIENT_FIELDS = ["name", "city", "active"] as const;
/**
 * Champs modifiables par `update` (T32) : PAS `active`. Désactiver ou
 * réactiver un client passe toujours par `setActive`, qui demande dans la même
 * transaction les tâches qui coupent (ou remettent) ce qui passe sur ses écrans.
 */
const CLIENT_UPDATE_FIELDS = ["name", "city"] as const;
/** Textes saisis d'un client → message si un caractère interdit s'y trouve (T14t). */
const CLIENT_TEXT_ERRORS = { name: "admin.error.clientNameInvalid", city: "admin.error.cityInvalid" } as const;

/** Nom du restaurant par défaut d'un nouveau client : celui du client (nettoyé). */
function defaultRestaurantName(clientName: unknown): string {
  // Coupe par graphèmes (T14t) : jamais un emoji coupé en deux (sinon le nom
  // serait refusé et le restaurant s'appellerait « Restaurant »).
  const name = typeof clientName === "string" ? truncateGraphemes(clientName.trim(), RESTAURANT_NAME_MAX_LENGTH).trim() : "";
  return name === "" || hasForbiddenCharacters(name) ? "Restaurant" : name;
}

async function findVisible(tx: Executor, ctx: AccessContext, id: string): Promise<Client> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "client");
  const [row] = await tx
    .select()
    .from(clients)
    .where(and(eq(clients.id, id), scopeCondition(scope, clients.id)));
  if (!row) throw new NotFoundError("client");
  return row;
}

export function clientsRepository(db: Database) {
  return {
    /** Admin : tous les clients ; client (ou admin dans son espace) : le sien. */
    async list(ctx: AccessContext): Promise<Client[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(clients)
        .where(scopeCondition(scope, clients.id))
        .orderBy(asc(clients.name), asc(clients.id));
    },

    get(ctx: AccessContext, id: string): Promise<Client> {
      return findVisible(db, ctx, id);
    },

    /**
     * Crée le client ET, dans la même transaction, son restaurant par défaut
     * (même nom) : un client a toujours au moins un restaurant.
     */
    async create(ctx: AccessContext, input: ClientCreate): Promise<Client> {
      requireGlobalAdmin(ctx);
      assertOnlyFields(input, CLIENT_FIELDS);
      assertNoForbiddenCharacters(input, CLIENT_TEXT_ERRORS);
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(clients).values(input).returning();
        const restaurant = await insertRestaurant(tx, ctx, row!.id, defaultRestaurantName(input.name), {
          audit: false,
        });
        await writeAudit(tx, ctx, {
          action: "client.create",
          targetType: "client",
          targetId: row!.id,
          clientId: row!.id,
          details: { ...input, defaultRestaurant: { id: restaurant.id, name: restaurant.name } },
        });
        return row!;
      });
    },

    async update(ctx: AccessContext, id: string, patch: ClientUpdate): Promise<Client> {
      return db.transaction(async (tx) => {
        await findVisible(tx, ctx, id);
        const scope = requireAdmin(ctx);
        assertOnlyFields(patch, CLIENT_UPDATE_FIELDS);
        assertNoForbiddenCharacters(patch, CLIENT_TEXT_ERRORS);
        const row = firstOrNotFound(
          await tx
            .update(clients)
            .set(patch)
            .where(and(eq(clients.id, id), scopeCondition(scope, clients.id)))
            .returning(),
          "client",
        );
        await writeAudit(tx, ctx, {
          action: "client.update",
          targetType: "client",
          targetId: id,
          clientId: id,
          details: { ...patch },
        });
        return row;
      });
    },

    /**
     * T32 : désactive ou réactive le client ET demande, dans la même
     * transaction, les tâches qui coupent (ou remettent) sa liste habituelle,
     * ses campagnes et sa diffusion express sur ses écrans. Admin global seulement.
     */
    async setActive(ctx: AccessContext, id: string, active: boolean, now: Date): Promise<ClientStateChange> {
      return db.transaction((tx) => setClientActiveWithJobs(tx, ctx, id, active, now));
    },

    /**
     * T33 : « Relancer l'arrêt » d'un client désactivé dont l'arrêt est
     * incomplet : redemande les tâches de retrait, sans changer son état.
     * Admin global seulement.
     */
    async retryStop(ctx: AccessContext, id: string, now: Date): Promise<ClientStopRetry> {
      return db.transaction((tx) => retryClientStopWithJobs(tx, ctx, id, now));
    },

    /** T32 : suivi du dernier changement d'état (tâches) et campagnes suspendues. Admin global seulement. */
    async screensState(ctx: AccessContext, id: string, now: Date) {
      const [latest, suspended] = await Promise.all([
        latestClientStateJobs(db, ctx, id),
        suspendedCampaignCount(db, ctx, id, now),
      ]);
      return { latest, suspendedCampaigns: suspended };
    },

    /**
     * Admin global seulement. En pratique presque toujours refusé par la base :
     * dès qu'un client a un historique (journal d'audit, utilisateurs, écrans,
     * médias, campagnes…), les clés étrangères RESTRICT bloquent la
     * suppression. On désactive le client (`active = false`) à la place. Ses
     * jobs et alertes, eux, seraient supprimés avec lui (CASCADE).
     */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        await findVisible(tx, ctx, id);
        requireGlobalAdmin(ctx);
        firstOrNotFound(await tx.delete(clients).where(eq(clients.id, id)).returning(), "client");
        await writeAudit(tx, ctx, {
          action: "client.delete",
          targetType: "client",
          targetId: id,
          clientId: null,
        });
      });
    },
  };
}
