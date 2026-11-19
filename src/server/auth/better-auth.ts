// Configuration de better-auth (e-mail + mot de passe).
//
// Choix (voir docs/decisions.md, T04) :
// - pas d'inscription publique : seuls l'équipe Tevee et le script
//   `npm run create-admin` créent des comptes ;
// - le gestionnaire HTTP de better-auth (/api/auth/*) n'est PAS monté : la
//   connexion et la déconnexion passent par nos actions serveur, qui appellent
//   `auth.api.*` côté serveur. Aucun point d'entrée better-auth n'est exposé au
//   navigateur (pas de changement d'e-mail, de mot de passe ou de profil par
//   cette voie) ;
// - la table `users` reste la nôtre : better-auth y lit l'utilisateur, mais le
//   rôle, le client et l'état actif ne sont jamais modifiables par lui
//   (`input: false`) ;
// - aucune session n'est créée pour un utilisateur ou un client désactivé.
import "server-only";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { accounts, clients, sessions, users, verifications } from "@/server/db/schema";

/** Nom du cookie de session : `tevee.session_token` (préfixé `__Secure-` en https). */
export const COOKIE_PREFIX = "tevee";

/** Mot de passe : 12 caractères minimum (exigence du projet), 128 maximum. */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/** Durée d'une session : 7 jours, prolongée au plus une fois par jour d'utilisation. */
const SESSION_EXPIRES_IN = 60 * 60 * 24 * 7;
const SESSION_UPDATE_AGE = 60 * 60 * 24;

const DEV_SECRET = "secret-de-dev-tevee-screens-jamais-en-production-0000";

export interface AuthOptions {
  /** Clé de signature des cookies (BETTER_AUTH_SECRET). */
  secret?: string;
  /** Adresse publique de l'app (BETTER_AUTH_URL), ex. https://ecrans.example.com */
  baseURL?: string;
}

/**
 * Clé de signature : obligatoire et longue en production ; en dev et en test,
 * une valeur fixe (sans valeur de sécurité) est utilisée si elle manque.
 */
export function resolveSecret(value: string | undefined, nodeEnv = process.env.NODE_ENV): string {
  const secret = value?.trim() ?? "";
  if (nodeEnv === "production") {
    if (secret.length < 32 || secret === "change-moi") {
      throw new Error(
        "BETTER_AUTH_SECRET manquant ou trop court (32 caractères minimum) : générez une valeur aléatoire, par exemple avec « openssl rand -base64 32 ».",
      );
    }
    return secret;
  }
  return secret.length >= 32 ? secret : DEV_SECRET;
}

export function createAuth(db: Database, options: AuthOptions = {}) {
  return betterAuth({
    appName: "Tevee Screens",
    secret: resolveSecret(options.secret ?? process.env.BETTER_AUTH_SECRET),
    baseURL: options.baseURL ?? process.env.BETTER_AUTH_URL ?? "http://localhost:3000",
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: { user: users, session: sessions, account: accounts, verification: verifications },
    }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      autoSignIn: false,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
    },
    user: {
      additionalFields: {
        role: { type: "string", required: true, input: false },
        clientId: { type: "string", required: false, input: false },
        active: { type: "boolean", required: true, input: false },
      },
      changeEmail: { enabled: false },
      deleteUser: { enabled: false },
    },
    session: {
      expiresIn: SESSION_EXPIRES_IN,
      updateAge: SESSION_UPDATE_AGE,
      // Pas de cache de session dans un cookie : chaque requête relit la base,
      // donc une désactivation ou une déconnexion est prise en compte aussitôt.
      cookieCache: { enabled: false },
      additionalFields: {
        actingAsClientId: { type: "string", required: false, input: false },
      },
    },
    advanced: {
      cookiePrefix: COOKIE_PREFIX,
      // Identifiants générés par notre schéma (UUID).
      database: { generateId: false },
    },
    // Limitation des tentatives : faite par nous (login-rate-limit.ts), par
    // e-mail + adresse IP. Celle de better-auth ne couvre que son gestionnaire
    // HTTP, que nous ne montons pas.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    // Les avertissements de better-auth (« mot de passe invalide »…) ne
    // contiennent ni e-mail ni mot de passe ; coupés pendant les tests.
    logger: { disabled: process.env.NODE_ENV === "test" },
    databaseHooks: {
      session: {
        create: {
          // Dernier verrou : jamais de session pour un compte ou un client désactivé.
          before: async (session) => {
            const [row] = await db
              .select({ active: users.active, clientActive: clients.active, clientId: users.clientId })
              .from(users)
              .leftJoin(clients, eq(clients.id, users.clientId))
              .where(eq(users.id, session.userId));
            if (!row || !row.active) return false;
            if (row.clientId !== null && row.clientActive !== true) return false;
            return { data: { ...session, actingAsClientId: null } };
          },
        },
      },
    },
    // Écrit les cookies de session via `cookies()` de Next dans une action
    // serveur ; sans effet hors d'une requête Next (tests, scripts).
    plugins: [nextCookies()],
  });
}

export type Auth = ReturnType<typeof createAuth>;
