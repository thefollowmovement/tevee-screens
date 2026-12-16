// Enregistrement d'un mot de passe DÉJÀ HACHÉ. À part de passwords.ts (T52) :
// les dépôts de la garde, chargés aussi par le worker, s'en servent sans
// charger better-auth.
import "server-only";
import { and, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { accounts, sessions } from "@/server/db/schema";
import type { Executor } from "./context";

/**
 * Enregistre le mot de passe (déjà haché) de l'utilisateur et ferme ses
 * sessions ouvertes. À appeler dans une transaction.
 */
export async function storePasswordHash(tx: Executor | Database, userId: string, hash: string): Promise<void> {
  const where = and(eq(accounts.providerId, "credential"), eq(accounts.accountId, userId));
  const updated = await tx.update(accounts).set({ password: hash }).where(where).returning({ id: accounts.id });
  if (updated.length === 0) {
    await tx.insert(accounts).values({ userId, accountId: userId, providerId: "credential", password: hash });
  }
  await tx.delete(sessions).where(eq(sessions.userId, userId));
}
