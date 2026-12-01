import "server-only";
import { and, asc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { clients } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertOnlyFields,
  firstOrNotFound,
  hasControlCharacters,
  requireAdmin,
  requireGlobalAdmin,
  assertIdentifier,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { NotFoundError } from "../errors";
import { insertRestaurant, RESTAURANT_NAME_MAX_LENGTH } from "./restaurants";

export type Client = typeof clients.$inferSelect;
export interface ClientCreate {
  name: string;
  city?: string | null;
  active?: boolean;
}
export type ClientUpdate = Partial<ClientCreate>;

const CLIENT_FIELDS = ["name", "city", "active"] as const;

/** Nom du restaurant par défaut d'un nouveau client : celui du client (nettoyé). */
function defaultRestaurantName(clientName: unknown): string {
  const name = typeof clientName === "string" ? clientName.trim().slice(0, RESTAURANT_NAME_MAX_LENGTH).trim() : "";
  return name === "" || hasControlCharacters(name) ? "Restaurant" : name;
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
        .orderBy(asc(clients.name));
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
        assertOnlyFields(patch, CLIENT_FIELDS);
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
