import "server-only";
import { asc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { clients } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertOnlyFields,
  requireAdmin,
  requireGlobalAdmin,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { NotFoundError } from "../errors";

export type Client = typeof clients.$inferSelect;
export interface ClientCreate {
  name: string;
  city?: string | null;
  active?: boolean;
}
export type ClientUpdate = Partial<ClientCreate>;

async function findVisible(tx: Executor, ctx: AccessContext, id: string): Promise<Client> {
  const scope = resolveScope(ctx);
  if (scope.kind === "client" && scope.clientId !== id) throw new NotFoundError("client");
  const [row] = await tx.select().from(clients).where(eq(clients.id, id));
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

    async create(ctx: AccessContext, input: ClientCreate): Promise<Client> {
      requireGlobalAdmin(ctx);
      assertOnlyFields(input, ["name", "city", "active"]);
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(clients).values(input).returning();
        await writeAudit(tx, ctx, {
          action: "client.create",
          targetType: "client",
          targetId: row!.id,
          clientId: row!.id,
          details: { ...input },
        });
        return row!;
      });
    },

    async update(ctx: AccessContext, id: string, patch: ClientUpdate): Promise<Client> {
      await findVisible(db, ctx, id);
      requireAdmin(ctx);
      assertOnlyFields(patch, ["name", "city", "active"]);
      return db.transaction(async (tx) => {
        const [row] = await tx.update(clients).set(patch).where(eq(clients.id, id)).returning();
        await writeAudit(tx, ctx, {
          action: "client.update",
          targetType: "client",
          targetId: id,
          clientId: id,
          details: { ...patch },
        });
        return row!;
      });
    },

    /** Réservé à l'admin global ; refusé par la base si le client a encore des données. */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await findVisible(db, ctx, id);
      requireGlobalAdmin(ctx);
      await db.transaction(async (tx) => {
        await tx.delete(clients).where(eq(clients.id, id));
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
