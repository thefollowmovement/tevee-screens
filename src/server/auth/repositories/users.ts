import "server-only";
import { and, asc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { users } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  requireGlobalAdmin,
  assertIdentifier,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { NotFoundError, ValidationError } from "../errors";

export type User = typeof users.$inferSelect;
export interface UserCreate {
  /** Facultatif : better-auth (T04) peut fournir son propre identifiant. */
  id?: string;
  email: string;
  name: string;
  role: "admin" | "client";
  clientId?: string | null;
  active?: boolean;
}
export type UserUpdate = Partial<Pick<UserCreate, "email" | "name" | "active">>;

const normalizeEmail = (email: string) => email.trim().toLowerCase();

async function findVisible(tx: Executor, ctx: AccessContext, id: string): Promise<User> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "utilisateur");
  const [row] = await tx
    .select()
    .from(users)
    .where(and(eq(users.id, id), scopeCondition(scope, users.clientId)));
  if (!row) throw new NotFoundError("utilisateur");
  return row;
}

export function usersRepository(db: Database) {
  return {
    /** Admin : tout le monde ; dans l'espace d'un client : les utilisateurs de ce client. */
    async list(ctx: AccessContext): Promise<User[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(users)
        .where(scopeCondition(scope, users.clientId))
        .orderBy(asc(users.email));
    },

    get(ctx: AccessContext, id: string): Promise<User> {
      return findVisible(db, ctx, id);
    },

    /** Équipe Tevee seulement. Créer un admin : admin global seulement. */
    async create(ctx: AccessContext, input: UserCreate): Promise<User> {
      const scope = requireAdmin(ctx);
      assertOnlyFields(input, ["id", "email", "name", "role", "clientId", "active"]);
      let clientId: string | null;
      if (input.role === "admin") {
        requireGlobalAdmin(ctx);
        if (input.clientId) {
          throw new ValidationError("Un administrateur n'est rattaché à aucun client.");
        }
        clientId = null;
      } else if (input.role === "client") {
        clientId = ownerForCreate(scope, input.clientId, { nullable: false });
      } else {
        throw new ValidationError("Rôle inconnu.");
      }
      const values = { ...input, email: normalizeEmail(input.email), clientId };
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(users).values(values).returning();
        await writeAudit(tx, ctx, {
          action: "user.create",
          targetType: "user",
          targetId: row!.id,
          clientId,
          details: { email: row!.email, role: row!.role },
        });
        return row!;
      });
    },

    /** Le rôle et le client d'un utilisateur ne changent jamais ici. */
    async update(ctx: AccessContext, id: string, patch: UserUpdate): Promise<User> {
      return db.transaction(async (tx) => {
        const existing = await findVisible(tx, ctx, id);
        const scope = requireAdmin(ctx);
        assertOnlyFields(patch, ["email", "name", "active"]);
        const values = patch.email ? { ...patch, email: normalizeEmail(patch.email) } : patch;
        const row = firstOrNotFound(
          await tx
            .update(users)
            .set(values)
            .where(and(eq(users.id, id), scopeCondition(scope, users.clientId)))
            .returning(),
          "utilisateur",
        );
        await writeAudit(tx, ctx, {
          action: "user.update",
          targetType: "user",
          targetId: id,
          clientId: existing.clientId,
          details: { ...values },
        });
        return row;
      });
    },

    /** On désactive plutôt que de supprimer ; la base refuse si l'utilisateur a un historique. */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisible(tx, ctx, id);
        const scope = requireAdmin(ctx);
        firstOrNotFound(
          await tx
            .delete(users)
            .where(and(eq(users.id, id), scopeCondition(scope, users.clientId)))
            .returning(),
          "utilisateur",
        );
        await writeAudit(tx, ctx, {
          action: "user.delete",
          targetType: "user",
          targetId: id,
          clientId: existing.clientId,
          details: { email: existing.email },
        });
      });
    },
  };
}
