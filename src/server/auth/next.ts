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
import { processSingleton } from "@/server/db/process-singleton";
import { createAuth } from "./better-auth";
import { resolveSecret, resolveTrustedProxyHops } from "./config";
import type { AccessContext } from "./context";
import { createEmailChangeService, type EmailChangeService } from "./email-change";
import { createInvitationService, type InvitationService } from "./invitations";
import { LoginAttemptGuard, LoginRateLimiter, UNKNOWN_IP } from "./login-rate-limit";
import { safeFailure } from "./safe-log";
import { createAuthService, type AuthService, type CurrentSession } from "./session";
import { createTeamService, type TeamService } from "./team";

let service: AuthService | undefined;

/**
 * Service de connexion de l'application (créé au premier appel, jamais au
 * build). Next compile pages, actions et routes dans des paquets séparés :
 * chaque paquet a son service (et ses classes d'erreur, testées par
 * `instanceof`), mais tous partagent la MÊME base et le MÊME limiteur de
 * tentatives, rangés sur `globalThis` (voir `processSingleton`). Sinon chaque
 * paquet aurait ses propres compteurs de tentatives.
 */
export function getAuthService(): AuthService {
  if (!service) {
    const { db } = getSystemDatabase();
    const limiter = processSingleton("loginLimiter", () => new LoginAttemptGuard());
    const passwordLimiter = processSingleton("passwordChangeLimiter", () => new LoginRateLimiter());
    service = createAuthService({ db, auth: createAuth(db), limiter, passwordLimiter });
  }
  return service;
}

let invitationService: InvitationService | undefined;

/**
 * Service des invitations (T107b1) : même base, better-auth et secret de
 * l'app (BETTER_AUTH_SECRET, celui qui chiffre le lien pour le worker). Les
 * pages et actions n'assemblent rien elles-mêmes.
 */
export function getInvitationService(): InvitationService {
  if (!invitationService) {
    const { db } = getSystemDatabase();
    invitationService = createInvitationService({ db, auth: createAuth(db), secret: resolveSecret(process.env.BETTER_AUTH_SECRET) });
  }
  return invitationService;
}

let emailChangeService: EmailChangeService | undefined;

/**
 * Changement d'adresse e-mail d'un compte (T151a) : même base, better-auth,
 * secret de l'app (nouvelle invitation) et compteur d'essais du mot de passe
 * actuel que le changement de mot de passe (T67).
 */
export function getEmailChangeService(): EmailChangeService {
  if (!emailChangeService) {
    const { db } = getSystemDatabase();
    const passwordLimiter = processSingleton("passwordChangeLimiter", () => new LoginRateLimiter());
    emailChangeService = createEmailChangeService({
      db,
      auth: createAuth(db),
      secret: resolveSecret(process.env.BETTER_AUTH_SECRET),
      passwordLimiter,
    });
  }
  return emailChangeService;
}

let teamService: TeamService | undefined;

/**
 * Comptes de l'équipe Tevee (T152a) : même base, better-auth et secret de
 * l'app (lien chiffré de l'invitation pour le worker) que les invitations.
 */
export function getTeamService(): TeamService {
  if (!teamService) {
    const { db } = getSystemDatabase();
    teamService = createTeamService({ db, auth: createAuth(db), secret: resolveSecret(process.env.BETTER_AUTH_SECRET) });
  }
  return teamService;
}

/** Session de la requête en cours (lue une seule fois par rendu), ou null. */
export const getCurrentSession = cache(async (): Promise<CurrentSession | null> => {
  // Lire la requête AVANT de créer le service : pendant le build, `headers()`
  // interrompt le pré-rendu et la base n'est jamais ouverte.
  const requestHeaders = await headers();
  try {
    return await getAuthService().getSession(requestHeaders);
  } catch (error) {
    // Écrite au journal par Next si la page ou l'action ne la rattrape pas (T83b).
    throw safeFailure("Lecture de la session", error);
  }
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

/**
 * Adresse IP du visiteur pour la limitation des tentatives.
 * Avec N = TRUSTED_PROXY_HOPS proxys de confiance devant l'app, c'est la
 * valeur de X-Forwarded-For située à N positions de la fin (chaque proxy
 * ajoute à la fin l'adresse qu'il voit ; ce qui est avant a pu être inventé
 * par le visiteur). N = 0 (par défaut) : l'en-tête est ignoré — Next ne
 * fournit pas l'adresse de la connexion séparément — et la clé est « inconnue »
 * (`UNKNOWN_IP` : la limite devient alors 5 échecs par e-mail, sans limite par
 * IP commune à tous les visiteurs, T14c).
 */
export function clientIp(h: Headers, hops: number = resolveTrustedProxyHops()): string {
  if (hops <= 0) return UNKNOWN_IP;
  const parts = (h.get("x-forwarded-for") ?? "").split(",").map((p) => p.trim());
  if (parts.length < hops) return UNKNOWN_IP;
  return parts[parts.length - hops] || UNKNOWN_IP;
}

/** Message quand une action vise un autre espace que celui de la session. */
export { OTHER_TAB_ERROR } from "./errors";

/**
 * Règle des actions d'écriture faites dans un espace client : le formulaire
 * envoie le `clientId` de l'espace affiché (champ caché `espaceClientId`) ; si
 * la session est entre-temps passée dans un autre espace (autre onglet), on
 * refuse au lieu d'écrire chez le mauvais client.
 */
export function isSameSpace(session: CurrentSession, formData: FormData): boolean {
  const expected = formData.get("espaceClientId");
  return typeof expected === "string" && expected !== "" && session.client?.id === expected;
}
