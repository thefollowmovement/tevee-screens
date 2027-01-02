// Mots de passe : règles et enregistrement (toujours haché par better-auth).
import "server-only";
import { randomInt } from "node:crypto";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, type Auth } from "./better-auth";
import { ValidationError } from "./errors";

export { storePasswordHash } from "./password-storage";

/** Défaut d'un mot de passe choisi, ou null s'il convient : règle unique de l'application. */
export function passwordProblem(password: unknown): "tooShort" | "tooLong" | "tooSimple" | null {
  if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH) return "tooShort";
  if (password.length > PASSWORD_MAX_LENGTH) return "tooLong";
  if (password.trim().length < PASSWORD_MIN_LENGTH || new Set(password).size < 4) return "tooSimple";
  return null;
}

/** Refuse un mot de passe trop court ou trop long (message lisible, sans le mot de passe). */
export function assertStrongPassword(password: unknown): asserts password is string {
  const problem = passwordProblem(password);
  if (problem === "tooShort") {
    throw new ValidationError(
      `Mot de passe trop faible\u00a0: ${PASSWORD_MIN_LENGTH} caractères minimum.`,
    );
  }
  if (problem === "tooLong") {
    throw new ValidationError(`Mot de passe trop long\u00a0: ${PASSWORD_MAX_LENGTH} caractères maximum.`);
  }
  if (problem === "tooSimple") {
    throw new ValidationError("Mot de passe trop faible\u00a0: variez les caractères.");
  }
}

/** Hache un mot de passe avec l'algorithme configuré dans better-auth. */
export async function hashPassword(auth: Auth, password: string): Promise<string> {
  const ctx = await auth.$context;
  return ctx.password.hash(password);
}

/** Ce mot de passe est-il celui de l'empreinte ? */
export async function verifyPassword(auth: Auth, hash: string, password: string): Promise<boolean> {
  const ctx = await auth.$context;
  return ctx.password.verify({ hash, password });
}

/** Caractères du mot de passe initial (sans 0/O, 1/l/I : lisible à recopier). */
const INITIAL_PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/**
 * Mot de passe initial d'un utilisateur (création, ou mot de passe perdu :
 * T52) : 4 groupes de 5 caractères tirés au hasard (générateur
 * cryptographique), ex. « k7Pqa-3mXab-… ». Environ 115 bits d'entropie.
 * Affiché une seule fois à l'admin, jamais enregistré en clair ni écrit dans
 * un journal.
 */
export function generateInitialPassword(): string {
  for (;;) {
    const groups = Array.from({ length: 4 }, () =>
      Array.from({ length: 5 }, () => INITIAL_PASSWORD_ALPHABET[randomInt(INITIAL_PASSWORD_ALPHABET.length)]).join(""),
    );
    const password = groups.join("-");
    try {
      assertStrongPassword(password);
      return password;
    } catch {
      // Tirage trop peu varié (improbable) : on recommence.
    }
  }
}
