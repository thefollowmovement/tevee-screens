// Mots de passe : règles et enregistrement (toujours haché par better-auth).
import "server-only";
import { and, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { accounts, sessions } from "@/server/db/schema";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, type Auth } from "./better-auth";
import type { Executor } from "./context";
import { ValidationError } from "./errors";

/** Refuse un mot de passe trop court ou trop long (message lisible, sans le mot de passe). */
export function assertStrongPassword(password: unknown): asserts password is string {
  if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH) {
    throw new ValidationError(
      `Mot de passe trop faible : ${PASSWORD_MIN_LENGTH} caractères minimum.`,
    );
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw new ValidationError(`Mot de passe trop long : ${PASSWORD_MAX_LENGTH} caractères maximum.`);
  }
  if (password.trim().length < PASSWORD_MIN_LENGTH || new Set(password).size < 4) {
    throw new ValidationError("Mot de passe trop faible : variez les caractères.");
  }
}

/** Hache un mot de passe avec l'algorithme configuré dans better-auth. */
export async function hashPassword(auth: Auth, password: string): Promise<string> {
  const ctx = await auth.$context;
  return ctx.password.hash(password);
}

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
