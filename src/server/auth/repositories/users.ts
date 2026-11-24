import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import { accounts, clients, users } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  requireGlobalAdmin,
  assertIdentifier,
  hasControlCharacters,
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

/** Message quand l'adresse e-mail appartient déjà à un compte. */
export const USER_EMAIL_TAKEN = "Cette adresse e-mail est déjà utilisée par un autre compte.";

/** Violation d'unicité PostgreSQL (code 23505), éventuellement enveloppée par Drizzle. */
function isUniqueViolation(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    if ((e as { code?: unknown }).code === "23505") return true;
  }
  return false;
}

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

    /**
     * Équipe Tevee hors espace : crée un utilisateur CLIENT et son moyen de
     * connexion (mot de passe DÉJÀ HACHÉ par better-auth), dans une seule
     * transaction. Le client doit exister et être actif ; l'e-mail doit être
     * libre (insensible à la casse). Le journal d'audit ne reçoit ni le mot de
     * passe ni son empreinte.
     */
    async createClientUserWithPasswordHash(
      ctx: AccessContext,
      input: { email: string; name: string; clientId: string },
      passwordHash: string,
    ): Promise<User> {
      requireGlobalAdmin(ctx);
      assertOnlyFields(input, ["email", "name", "clientId"]);
      assertIdentifier(input.clientId, "client");
      if (typeof passwordHash !== "string" || passwordHash === "") {
        throw new ValidationError("Mot de passe manquant.");
      }
      const email = normalizeEmail(input.email);
      const name = input.name.trim();
      if (hasControlCharacters(email)) throw new ValidationError("Adresse e-mail invalide.");
      if (hasControlCharacters(name)) throw new ValidationError("Le nom contient des caractères invalides.");
      try {
        return await db.transaction(async (tx) => {
          const [client] = await tx
            .select({ active: clients.active })
            .from(clients)
            .where(eq(clients.id, input.clientId))
            .for("share");
          if (!client) throw new NotFoundError("client");
          if (!client.active) {
            throw new ValidationError("Ce client est désactivé : réactivez-le avant d'ajouter un utilisateur.");
          }
          const [taken] = await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(sql`lower(${users.email})`, email))
            .limit(1);
          if (taken) throw new ValidationError(USER_EMAIL_TAKEN);
          const [row] = await tx
            .insert(users)
            .values({ email, name, role: "client", clientId: input.clientId })
            .returning();
          await tx
            .insert(accounts)
            .values({ userId: row!.id, accountId: row!.id, providerId: "credential", password: passwordHash });
          await writeAudit(tx, ctx, {
            action: "user.create",
            targetType: "user",
            targetId: row!.id,
            clientId: input.clientId,
            details: { email: row!.email, role: "client", via: "admin" },
          });
          return row!;
        });
      } catch (error) {
        // Deux créations simultanées de la même adresse : l'index unique tranche.
        if (isUniqueViolation(error)) throw new ValidationError(USER_EMAIL_TAKEN);
        throw error;
      }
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
