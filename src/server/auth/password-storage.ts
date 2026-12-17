// Enregistrement d'un mot de passe DÉJÀ HACHÉ. À part de passwords.ts (T52) :
// les dépôts de la garde, chargés aussi par le worker, s'en servent sans
// charger better-auth.
import "server-only";
import { and, eq, ne } from "drizzle-orm";
import type { Database } from "@/server/db";
import { accounts, sessions } from "@/server/db/schema";
import type { Executor } from "./context";

/**
 * Enregistre le mot de passe (déjà haché) de l'utilisateur et ferme ses
 * sessions ouvertes, sauf `keepSessionId` (T67 : la personne change le sien).
 * À appeler dans une transaction.
 */
export async function storePasswordHash(
  tx: Executor | Database,
  userId: string,
  hash: string,
  options: { keepSessionId?: string } = {},
): Promise<void> {
  const where = and(eq(accounts.providerId, "credential"), eq(accounts.accountId, userId));
  const updated = await tx.update(accounts).set({ password: hash }).where(where).returning({ id: accounts.id });
  if (updated.length === 0) {
    await tx.insert(accounts).values({ userId, accountId: userId, providerId: "credential", password: hash });
  }
  await tx
    .delete(sessions)
    .where(and(eq(sessions.userId, userId), options.keepSessionId ? ne(sessions.id, options.keepSessionId) : undefined));
}

/** Empreinte du mot de passe actuel de l'utilisateur, ou null s'il n'en a pas. */
export async function readPasswordHash(tx: Executor | Database, userId: string): Promise<string | null> {
  const [row] = await tx
    .select({ password: accounts.password })
    .from(accounts)
    .where(and(eq(accounts.providerId, "credential"), eq(accounts.accountId, userId)));
  return row?.password ?? null;
}
