// Lien entre la session et les pages / actions serveur de Next.
//
// Chaque page protégée et chaque action serveur appelle l'une des fonctions
// `require…` ci-dessous (le proxy `src/proxy.ts` ne fait qu'une redirection
// rapide quand aucun cookie n'est présent : ce n'est PAS une protection).
import "server-only";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { getSystemDatabase } from "@/server/db/unsafe-system";
import { createAuth } from "./better-auth";
import type { AccessContext } from "./context";
import { LoginRateLimiter } from "./login-rate-limit";
import { createAuthService, type AuthService, type CurrentSession } from "./session";

let service: AuthService | undefined;

/** Service de connexion de l'application (créé au premier appel, jamais au build). */
export function getAuthService(): AuthService {
  if (!service) {
    const { db } = getSystemDatabase();
    service = createAuthService({ db, auth: createAuth(db), limiter: new LoginRateLimiter() });
  }
  return service;
}

/** Session de la requête en cours (lue une seule fois par rendu), ou null. */
export const getCurrentSession = cache(async (): Promise<CurrentSession | null> => {
  // Lire la requête AVANT de créer le service : pendant le build, `headers()`
  // interrompt le pré-rendu et la base n'est jamais ouverte.
  const requestHeaders = await headers();
  return getAuthService().getSession(requestHeaders);
});

/** Contexte d'accès de la requête en cours (à passer à la garde), ou null si non connecté. */
export async function getAccessContext(): Promise<AccessContext | null> {
  return (await getCurrentSession())?.ctx ?? null;
}

/** Connecté, sinon redirection vers /connexion. */
export async function requireSession(): Promise<CurrentSession> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  return session;
}

/**
 * Pages de l'espace client : un utilisateur client, ou un admin qui a ouvert
 * l'espace d'un client. Un admin sans espace ouvert retourne à /admin.
 */
export async function requireClientSpace(): Promise<CurrentSession & { client: { id: string; name: string } }> {
  const session = await requireSession();
  if (!session.client) redirect("/admin");
  return session as CurrentSession & { client: { id: string; name: string } };
}

/**
 * Pages de l'espace admin. Un client reçoit une 404 (on ne révèle pas que la
 * page existe). Un admin dans l'espace d'un client y est renvoyé : il doit
 * d'abord « Quitter ».
 */
export async function requireAdminSpace(): Promise<CurrentSession> {
  const session = await requireSession();
  if (session.user.role !== "admin") notFound();
  if (session.actingAs) redirect("/ecrans");
  return session;
}

/** Adresse IP du visiteur, telle que transmise par le proxy inverse. */
export function clientIp(h: Headers): string {
  const forwarded = h.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || h.get("x-real-ip")?.trim() || "inconnue";
}
