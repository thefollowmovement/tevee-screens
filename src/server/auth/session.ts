// Connexion, session et « espace ouvert » d'un admin.
//
// Le contexte d'accès (`AccessContext`) est construit ICI, uniquement à partir
// de la session enregistrée en base (cookie signé → ligne `sessions`) et de la
// ligne `users` : jamais à partir d'un paramètre envoyé par le navigateur.
// À chaque requête :
// - un utilisateur désactivé, ou dont le client est désactivé, est refusé et
//   toutes ses sessions sont supprimées ;
// - l'espace ouvert par un admin (`sessions.acting_as_client_id`) doit désigner
//   un client existant et actif, sinon le choix est effacé.
import "server-only";
import { and, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { clients, sessions, users } from "@/server/db/schema";
import { writeAudit } from "./audit";
import type { Auth } from "./better-auth";
import type { AccessContext } from "./context";
import { AccessDeniedError, NotFoundError } from "./errors";
import { LoginRateLimiter } from "./login-rate-limit";

/** Message unique pour toute connexion refusée (on ne révèle pas si l'e-mail existe). */
export const LOGIN_ERROR = "E-mail ou mot de passe incorrect.";

export interface CurrentSession {
  sessionId: string;
  user: { id: string; email: string; name: string; role: "admin" | "client" };
  /** Contexte à passer à la garde d'accès. */
  ctx: AccessContext;
  /** Commerce affiché : celui de l'utilisateur client, ou celui ouvert par l'admin. */
  client: { id: string; name: string } | null;
  /** Vrai quand un admin est dans l'espace d'un client (bandeau visible). */
  actingAs: boolean;
}

export type SignInResult =
  | { ok: true; userId: string; home: string; headers: Headers }
  | { ok: false; reason: "invalid" | "rate_limited"; message: string };

export interface SignInInput {
  email: unknown;
  password: unknown;
  /** Adresse IP vue par le serveur (pour la limitation des tentatives). */
  ip: string;
  /** En-têtes de la requête (adresse IP et navigateur notés dans la session). */
  headers?: Headers;
}

/** Page d'accueil selon le rôle. */
export function homePathFor(session: CurrentSession | null): string {
  if (!session) return "/connexion";
  if (session.user.role === "admin" && !session.actingAs) return "/admin";
  return "/ecrans";
}

function minutesText(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

export function createAuthService(deps: { db: Database; auth: Auth; limiter?: LoginRateLimiter }) {
  const { db, auth } = deps;
  const limiter = deps.limiter ?? new LoginRateLimiter();

  async function revokeAllSessions(userId: string): Promise<void> {
    await db.delete(sessions).where(eq(sessions.userId, userId));
  }

  async function getSession(headers: Headers): Promise<CurrentSession | null> {
    let found: Awaited<ReturnType<Auth["api"]["getSession"]>>;
    try {
      found = await auth.api.getSession({ headers });
    } catch {
      return null;
    }
    if (!found) return null;

    const [row] = await db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        role: users.role,
        active: users.active,
        clientId: users.clientId,
        clientName: clients.name,
        clientActive: clients.active,
      })
      .from(users)
      .leftJoin(clients, eq(clients.id, users.clientId))
      .where(eq(users.id, found.user.id));
    if (!row) return null;

    const clientOk = row.role === "admin" ? row.clientId === null : row.clientActive === true;
    if (!row.active || !clientOk) {
      await revokeAllSessions(row.id);
      return null;
    }

    const user = { id: row.id, email: row.email, name: row.name, role: row.role };
    const sessionId = found.session.id;
    const [sessionRow] = await db
      .select({ actingAsClientId: sessions.actingAsClientId })
      .from(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, row.id)));
    if (!sessionRow) return null;

    if (row.role === "client") {
      if (sessionRow.actingAsClientId !== null) {
        await db.update(sessions).set({ actingAsClientId: null }).where(eq(sessions.id, sessionId));
      }
      return {
        sessionId,
        user,
        ctx: { userId: row.id, role: "client", clientId: row.clientId },
        client: { id: row.clientId!, name: row.clientName! },
        actingAs: false,
      };
    }

    const actingAsId = sessionRow.actingAsClientId;
    if (actingAsId !== null) {
      const [target] = await db
        .select({ id: clients.id, name: clients.name, active: clients.active })
        .from(clients)
        .where(eq(clients.id, actingAsId));
      if (target?.active) {
        return {
          sessionId,
          user,
          ctx: { userId: row.id, role: "admin", clientId: null, actingAsClientId: target.id },
          client: { id: target.id, name: target.name },
          actingAs: true,
        };
      }
      // Client supprimé ou désactivé : on efface le choix (l'admin revient à son espace).
      await db
        .update(sessions)
        .set({ actingAsClientId: null })
        .where(and(eq(sessions.id, sessionId), eq(sessions.actingAsClientId, actingAsId)));
    }
    return {
      sessionId,
      user,
      ctx: { userId: row.id, role: "admin", clientId: null },
      client: null,
      actingAs: false,
    };
  }

  /** Revérifie en base que l'utilisateur est un admin actif (ne se fie pas à l'objet reçu). */
  async function assertActiveAdmin(session: CurrentSession): Promise<void> {
    if (session?.user?.role !== "admin") throw new AccessDeniedError();
    const [row] = await db
      .select({ role: users.role, active: users.active })
      .from(users)
      .where(eq(users.id, session.user.id));
    if (row?.role !== "admin" || !row.active) throw new AccessDeniedError();
  }

  async function leaveClientSpace(session: CurrentSession, reason?: string): Promise<void> {
    await assertActiveAdmin(session);
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ actingAsClientId: sessions.actingAsClientId })
        .from(sessions)
        .where(and(eq(sessions.id, session.sessionId), eq(sessions.userId, session.user.id)));
      const current = row?.actingAsClientId;
      if (!current) return;
      await tx.update(sessions).set({ actingAsClientId: null }).where(eq(sessions.id, session.sessionId));
      await writeAudit(
        tx,
        { userId: session.user.id, role: "admin", clientId: null, actingAsClientId: current },
        {
          action: "space.close",
          targetType: "client",
          targetId: current,
          clientId: current,
          details: reason ? { reason } : {},
        },
      );
    });
  }

  return {
    limiter,
    getSession,
    leaveClientSpace,

    async signIn(input: SignInInput): Promise<SignInResult> {
      const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
      const password = typeof input.password === "string" ? input.password : "";
      const key = LoginRateLimiter.key(email, input.ip);
      const check = limiter.check(key);
      if (!check.allowed) {
        return {
          ok: false,
          reason: "rate_limited",
          message: `Trop de tentatives. Réessayez dans ${minutesText(check.retryAfterMs)}.`,
        };
      }
      if (email === "" || password === "") {
        limiter.recordFailure(key);
        return { ok: false, reason: "invalid", message: LOGIN_ERROR };
      }
      try {
        const result = await auth.api.signInEmail({
          body: { email, password, rememberMe: true },
          headers: input.headers ?? new Headers(),
          returnHeaders: true,
        });
        limiter.reset(key);
        const [row] = await db.select({ role: users.role }).from(users).where(eq(users.id, result.response.user.id));
        return {
          ok: true,
          userId: result.response.user.id,
          home: row?.role === "admin" ? "/admin" : "/ecrans",
          headers: result.headers,
        };
      } catch {
        // Mauvais mot de passe, e-mail inconnu, compte ou client désactivé :
        // même réponse dans tous les cas.
        limiter.recordFailure(key);
        return { ok: false, reason: "invalid", message: LOGIN_ERROR };
      }
    },

    /** Déconnecte l'appareil (ferme d'abord l'espace client ouvert, s'il y en a un). */
    async signOut(headers: Headers): Promise<void> {
      const session = await getSession(headers);
      if (session?.actingAs) await leaveClientSpace(session, "déconnexion");
      try {
        await auth.api.signOut({ headers });
      } catch {
        // Session déjà expirée : rien à faire.
      }
    },

    /** Admin : ouvre l'espace d'un client actif (écrit dans le journal d'audit). */
    async openClientSpace(session: CurrentSession, clientId: unknown): Promise<{ id: string; name: string }> {
      await assertActiveAdmin(session);
      if (typeof clientId !== "string" || clientId === "") throw new NotFoundError("client");
      const [target] = await db
        .select({ id: clients.id, name: clients.name, active: clients.active })
        .from(clients)
        .where(eq(clients.id, clientId));
      if (!target?.active) throw new NotFoundError("client");
      if (session.actingAs && session.client?.id === target.id) return { id: target.id, name: target.name };
      if (session.actingAs) {
        await leaveClientSpace(session, "ouverture d'un autre espace");
      }
      await db.transaction(async (tx) => {
        const updated = await tx
          .update(sessions)
          .set({ actingAsClientId: target.id })
          .where(and(eq(sessions.id, session.sessionId), eq(sessions.userId, session.user.id)))
          .returning({ id: sessions.id });
        if (updated.length === 0) throw new AccessDeniedError("Votre session a expiré.");
        await writeAudit(
          tx,
          { userId: session.user.id, role: "admin", clientId: null, actingAsClientId: target.id },
          { action: "space.open", targetType: "client", targetId: target.id, clientId: target.id },
        );
      });
      return { id: target.id, name: target.name };
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
