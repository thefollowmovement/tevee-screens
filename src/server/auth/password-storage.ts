// Enregistrement d'un mot de passe DÉJÀ HACHÉ. À part de passwords.ts (T52) :
// les dépôts de la garde, chargés aussi par le worker, s'en servent sans
// charger better-auth.
import "server-only";
import { and, eq, ne } from "drizzle-orm";
import type { Database } from "@/server/db";
import { accounts, sessions, users } from "@/server/db/schema";
import type { Executor } from "./context";
import { hidingDbError } from "./db-error";

/**
 * Enregistre le mot de passe (déjà haché) de l'utilisateur et ferme ses
 * sessions ouvertes, sauf `keepSessionId` (T67 : la personne change le sien).
 * À appeler dans une transaction. L'ordre (empreinte, puis sessions) compte :
 * voir `readSettledPasswordHash`.
 */
export async function storePasswordHash(
  tx: Executor | Database,
  userId: string,
  hash: string,
  options: { keepSessionId?: string } = {},
): Promise<void> {
  const where = and(eq(accounts.providerId, "credential"), eq(accounts.accountId, userId));
  const updated = await hidingDbError(() =>
    tx.update(accounts).set({ password: hash }).where(where).returning({ id: accounts.id }),
  );
  if (updated.length === 0) {
    await hidingDbError(() =>
      tx.insert(accounts).values({ userId, accountId: userId, providerId: "credential", password: hash }),
    );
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

/** Même lecture à partir de l'adresse e-mail, avant une connexion (T78) ; null aussi si elle est inconnue. */
export async function readPasswordHashByEmail(db: Database, email: string): Promise<string | null> {
  const [row] = await db
    .select({ password: accounts.password })
    .from(users)
    .innerJoin(accounts, and(eq(accounts.providerId, "credential"), eq(accounts.accountId, users.id)))
    .where(eq(users.email, email));
  return row?.password ?? null;
}

/**
 * Empreinte relue APRÈS la création d'une session (T78). `FOR SHARE` attend la
 * fin d'un changement de mot de passe en cours : `storePasswordHash` écrit
 * l'empreinte AVANT de fermer les sessions. Donc soit on lit ici la nouvelle
 * empreinte, soit le changement commence après et ferme lui-même la session.
 */
export async function readSettledPasswordHash(db: Database, userId: string): Promise<string | null> {
  const [row] = await db
    .select({ password: accounts.password })
    .from(accounts)
    .where(and(eq(accounts.providerId, "credential"), eq(accounts.accountId, userId)))
    .for("share");
  return row?.password ?? null;
}
