// Connexion, session et « espace ouvert » d'un admin.
//
// Le contexte d'accès (`AccessContext`) est construit ICI, uniquement à partir
// de la session enregistrée en base (cookie signé → ligne `sessions`) et de la
// ligne `users` : jamais à partir d'un paramètre envoyé par le navigateur.
// À chaque requête :
// - un utilisateur désactivé, ou dont le client est désactivé, est refusé et
//   toutes ses sessions sont supprimées ;
// - les restaurants d'un compte gérant (T15c1) sont relus ;
// - l'espace ouvert par un admin (`sessions.acting_as_client_id`) doit désigner
//   un client existant et actif, sinon le choix est effacé.
import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "@/server/db";
import { clients, sessions, userRestaurants, users } from "@/server/db/schema";
import { writeAudit } from "./audit";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, type Auth } from "./better-auth";
import { parseLocale, translate, translatePlural, type Locale } from "@/i18n";
import { assertIdentifier, requireGlobalAdmin, type AccessContext, type Tx } from "./context";
import { hasForbiddenCharacters } from "@/server/text";
import { isLoginEmail } from "./email-format";
import { AccessDeniedError, NotFoundError, OtherTabError, ValidationError } from "./errors";
import { LoginAttemptGuard, LoginRateLimiter } from "./login-rate-limit";
import { readPasswordHash, readPasswordHashByEmail, readSettledPasswordHash } from "./password-storage";
import { generateInitialPassword, hashPassword, passwordProblem, verifyPassword } from "./passwords";
import { usersRepository, type User } from "./repositories/users";
import { safeErrorLabel } from "./safe-log";
import { expireResponseCookies, restoreResponseCookies } from "./session-cookie";

/** Message unique pour toute connexion refusée (on ne révèle pas si l'e-mail existe). */
export const LOGIN_ERROR = translate("fr", "error.login.invalid");

/**
 * Table du limiteur pleine d'entrées encore valides (inondation) : protection
 * de dernier recours, on refuse plutôt que d'oublier un compte bloqué.
 */
export const RATE_LIMIT_FULL_ERROR = translate("fr", "error.login.tooManyAttemptsLater");

/** Longueur maximale d'une adresse e-mail (RFC 5321). Au-delà : refus immédiat. */
export const EMAIL_MAX_LENGTH = 254;

/** Longueur maximale du nom d'un utilisateur. */
export const USER_NAME_MAX_LENGTH = 100;

/**
 * Saisie d'un nouvel utilisateur client (création avec mot de passe initial,
 * ou invitation, T107a) : mêmes règles partout. Lève une ValidationError.
 */
export function parseNewClientUser(input: { clientId: unknown; email: unknown; name: unknown; restaurantIds?: unknown }): {
  email: string;
  name: string;
  clientId: string;
  restaurantIds: string[] | undefined;
} {
  let restaurantIds: string[] | undefined;
  if (input.restaurantIds !== undefined) {
    if (!Array.isArray(input.restaurantIds) || !input.restaurantIds.every((r) => typeof r === "string")) {
      throw new ValidationError({ key: "admin.error.restaurantSettingInvalid" });
    }
    restaurantIds = input.restaurantIds as string[];
    if (restaurantIds.length === 0) throw new ValidationError({ key: "admin.error.checkRestaurant" });
  }
  const email = parseUserEmail(input.email);
  const name = parseUserName(input.name);
  const clientId = typeof input.clientId === "string" ? input.clientId : "";
  return { email, name, clientId, restaurantIds };
}

/**
 * Nom saisi pour un nouveau compte (commerçant, ou membre de l'équipe Tevee
 * T152a) : espaces autour retirées, 1 à USER_NAME_MAX_LENGTH caractères, sans
 * caractère invisible interdit. Lève une ValidationError.
 */
export function parseUserName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (name === "" || name.length > USER_NAME_MAX_LENGTH) {
    throw new ValidationError({ key: "admin.error.userNameLength", params: { max: USER_NAME_MAX_LENGTH } });
  }
  if (hasForbiddenCharacters(name)) throw new ValidationError({ key: "admin.error.userNameInvalid" });
  return name;
}

/**
 * Adresse e-mail saisie pour un compte (création, invitation, changement
 * d'adresse T151a) : espaces autour retirées, minuscules, longueur vérifiée,
 * et forme acceptée par la connexion better-auth (`isLoginEmail`, tour 2 de
 * T151a : jamais une adresse enregistrée avec laquelle on ne peut pas se
 * connecter). Lève une ValidationError (`admin.error.emailInvalid`).
 */
export function parseUserEmail(value: unknown): string {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length > EMAIL_MAX_LENGTH || hasForbiddenCharacters(email) || !isLoginEmail(email)) {
    throw new ValidationError({ key: "admin.error.emailInvalid" });
  }
  return email;
}

export interface CurrentSession {
  sessionId: string;
  user: {
    id: string;
    email: string;
    name: string;
    role: "admin" | "client";
    /**
     * Langue enregistrée de l'utilisateur (T16a), toujours renseignée par
     * `getSession` (celle de l'admin même dans l'espace d'un client). Absente
     * seulement dans une session construite à la main : français.
     */
    locale?: Locale;
  };
  /** Contexte à passer à la garde d'accès. */
  ctx: AccessContext;
  /** Commerce affiché : celui de l'utilisateur client, ou celui ouvert par l'admin. */
  client: { id: string; name: string } | null;
  /** Vrai quand un admin est dans l'espace d'un client (bandeau visible). */
  actingAs: boolean;
}

export type SignInResult =
  | { ok: true; userId: string; home: string; headers: Headers }
  | { ok: false; reason: "invalid" | "rate_limited" | "unavailable"; message: string };

export interface SignInInput {
  email: unknown;
  password: unknown;
  /** Adresse IP vue par le serveur (pour la limitation des tentatives). */
  ip: string;
  /** En-têtes de la requête (adresse IP et navigateur notés dans la session). */
  headers?: Headers;
  /** Langue du message d'erreur renvoyé (T16a) ; français par défaut. */
  locale?: Locale;
}

/** Champ du formulaire « Changer mon mot de passe » auquel se rapporte un refus. */
export type PasswordField = "current" | "new" | "confirm";

export type ChangePasswordResult =
  | { ok: true }
  /** `field` nul : le refus ne vient d'aucun champ (trop d'essais). */
  | { ok: false; reason: "refused"; field: PasswordField | null; message: string }
  /** Session fermée, ou compte désactivé entre-temps. */
  | { ok: false; reason: "signed_out" };

/** Même demande reçue deux fois (double appui) : délai pendant lequel la seconde est reconnue. */
const REPEATED_CHANGE_MS = 60_000;

/** Page d'accueil selon le rôle. */
export function homePathFor(session: CurrentSession | null): string {
  if (!session) return "/connexion";
  if (session.user.role === "admin" && !session.actingAs) return "/admin";
  return "/ecrans";
}

/** « Trop de tentatives. Réessayez dans 15 minutes. » dans la langue demandée. */
function tooManyAttemptsText(locale: Locale, ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return translatePlural(locale, "error.login.tooManyAttempts", minutes);
}

/** Session à peine créée par `signIn`, avec les cookies que better-auth a déjà posés dans la réponse. */
interface CreatedSession {
  token: string;
  userId: string;
  headers: Headers;
}

export function createAuthService(deps: {
  db: Database;
  auth: Auth;
  /** Limites de tentatives ; un simple `LoginRateLimiter` sert de limite (e-mail + IP). */
  limiter?: LoginAttemptGuard | LoginRateLimiter;
  /**
   * Essais du mot de passe ACTUEL dans les réglages (T67), par utilisateur :
   * compteur à part, pour ne jamais bloquer la connexion.
   */
  passwordLimiter?: LoginRateLimiter;
}) {
  const { db, auth } = deps;
  const limiter =
    deps.limiter instanceof LoginRateLimiter
      ? new LoginAttemptGuard({ byEmailAndIp: deps.limiter })
      : (deps.limiter ?? new LoginAttemptGuard());

  const passwordLimiter = deps.passwordLimiter ?? new LoginRateLimiter();

  /** Changements de mot de passe en cours, par utilisateur (T72). */
  const passwordTurns = new Map<string, Promise<unknown>>();
  /**
   * Un changement de mot de passe à la fois par utilisateur : la demande
   * suivante est comptée une fois la précédente jugée. Sinon, après 4 erreurs,
   * un double appui avec le bon mot de passe verrait l'essai réservé par le
   * premier et répondrait « Trop de tentatives ».
   */
  function inPasswordTurn<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const turn = (passwordTurns.get(userId) ?? Promise.resolve()).then(work);
    const settled = turn
      .catch(() => undefined)
      .then(() => {
        if (passwordTurns.get(userId) === settled) passwordTurns.delete(userId);
      });
    passwordTurns.set(userId, settled);
    return turn;
  }

  async function revokeAllSessions(userId: string): Promise<void> {
    await db.delete(sessions).where(eq(sessions.userId, userId));
  }

  /**
   * Session à peine créée, finalement refusée (T80) : son cookie est d'abord
   * effacé de la réponse (sans la base, donc même en panne), puis la session
   * est supprimée, en deux essais. Si les deux échouent, la ligne reste en
   * base (c'est noté au journal, sans le jeton) et l'erreur est relancée ; son
   * jeton n'est jamais arrivé au navigateur.
   */
  async function dropCreatedSession(created: CreatedSession): Promise<void> {
    await expireResponseCookies(created.headers);
    const remove = async () => {
      await db.delete(sessions).where(eq(sessions.token, created.token));
    };
    try {
      await remove().catch(remove);
    } catch (error) {
      console.error(
        "Connexion\u00a0: la session refusée n'a pas pu être supprimée\u00a0; elle reste en base jusqu'à son expiration, son cookie est effacé de la réponse.",
      );
      throw error;
    }
  }

  /**
   * Session à peine créée par `signIn` (T78) : le mot de passe a pu changer
   * entre sa vérification et la création de la session, après que le
   * changement a fermé les sessions existantes. Vrai si le mot de passe donné
   * est toujours le bon ; sinon (ou si on ne peut pas le savoir) la session est
   * retirée. Empreinte inchangée, donc rien à recalculer : cas normal.
   */
  async function keepOnlyIfPasswordUnchanged(created: CreatedSession, password: string, hashBefore: string | null): Promise<boolean> {
    let valid = false;
    try {
      const hash = await readSettledPasswordHash(db, created.userId);
      valid = hash !== null && (hash === hashBefore || (await verifyPassword(auth, hash, password)));
    } finally {
      if (!valid) await dropCreatedSession(created);
    }
    return valid;
  }

  async function getSession(headers: Headers): Promise<CurrentSession | null> {
    let found: Awaited<ReturnType<Auth["api"]["getSession"]>>;
    try {
      found = await auth.api.getSession({ headers });
    } catch {
      return null;
    }
    return found ? sessionFrom(found) : null;
  }

  /**
   * `signIn` (T80) : session déjà présente sur l'appareil, lue APRÈS la
   * création de la nouvelle. Contrairement à `getSession` : une panne de la
   * base lève une erreur (pas « aucune session ») ; l'ancienne session n'est
   * pas prolongée ; et si better-auth a écrit des cookies en la lisant (cookie
   * expiré quand elle n'existe plus), ceux de la nouvelle session sont réécrits
   * dans la réponse, sinon la personne devrait se connecter deux fois.
   */
  async function deviceSessionAtSignIn(headers: Headers, created: CreatedSession): Promise<CurrentSession | null> {
    const read = await auth.api.getSession({ headers, query: { disableRefresh: true }, returnHeaders: true });
    if (read.headers.get("set-cookie")) await restoreResponseCookies(created.headers);
    return read.response ? sessionFrom(read.response) : null;
  }

  /** Contexte d'une session trouvée par better-auth, relu dans notre base. */
  async function sessionFrom(found: { user: { id: string }; session: { id: string } }): Promise<CurrentSession | null> {
    const [row] = await db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        role: users.role,
        active: users.active,
        clientId: users.clientId,
        limitedToRestaurants: users.limitedToRestaurants,
        locale: users.locale,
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

    const user = { id: row.id, email: row.email, name: row.name, role: row.role, locale: parseLocale(row.locale) };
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
      // Compte gérant (T15c1) : ses restaurants, relus en base à chaque requête
      // (un changement s'applique au prochain chargement, sans reconnexion).
      // Aucune ligne = aucun restaurant (jamais « tout »).
      const ctx: AccessContext = { userId: row.id, role: "client", clientId: row.clientId };
      if (row.limitedToRestaurants) {
        const links = await db
          .select({ restaurantId: userRestaurants.restaurantId })
          .from(userRestaurants)
          .where(and(eq(userRestaurants.userId, row.id), eq(userRestaurants.clientId, row.clientId!)));
        ctx.restaurantIds = links.map((l) => l.restaurantId);
      }
      return {
        sessionId,
        user,
        ctx,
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
      // Client désactivé (ou supprimé) : on efface le choix, l'admin revient à
      // son espace. La condition sur la valeur courante évite une double
      // fermeture si deux requêtes arrivent en même temps.
      await db.transaction(async (tx) => {
        const cleared = await tx
          .update(sessions)
          .set({ actingAsClientId: null })
          .where(and(eq(sessions.id, sessionId), eq(sessions.actingAsClientId, actingAsId)))
          .returning({ id: sessions.id });
        if (cleared.length > 0 && target) {
          await writeAudit(
            tx,
            { userId: row.id, role: "admin", clientId: null, actingAsClientId: actingAsId },
            {
              action: "space.close",
              targetType: "client",
              targetId: actingAsId,
              clientId: actingAsId,
              details: { reason: "client désactivé" },
            },
          );
        }
      });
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

  /**
   * Lit l'espace ouvert dans la ligne de session en la verrouillant jusqu'à la
   * fin de la transaction : deux onglets qui ouvrent ou quittent un espace en
   * même temps passent l'un après l'autre, et l'audit reste cohérent.
   */
  async function lockActingAs(tx: Tx, session: CurrentSession): Promise<string | null> {
    const [row] = await tx
      .select({ actingAsClientId: sessions.actingAsClientId })
      .from(sessions)
      .where(and(eq(sessions.id, session.sessionId), eq(sessions.userId, session.user.id)))
      .for("update");
    if (!row) throw new AccessDeniedError("Votre session a expiré.");
    return row.actingAsClientId;
  }

  async function leaveClientSpace(session: CurrentSession, reason?: string): Promise<void> {
    await assertActiveAdmin(session);
    await db.transaction(async (tx) => {
      const current = await lockActingAs(tx, session);
      if (!current) return;
      await tx
        .update(sessions)
        .set({ actingAsClientId: null })
        .where(and(eq(sessions.id, session.sessionId), eq(sessions.actingAsClientId, current)));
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
      const locale = parseLocale(input.locale);
      const invalid: SignInResult = { ok: false, reason: "invalid", message: translate(locale, "error.login.invalid") };
      const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
      const password = typeof input.password === "string" ? input.password : "";
      // E-mail vide, sans « @ » ou démesuré, mot de passe vide : refusé avant
      // tout (ni limiteur, ni better-auth). Ces tentatives ne coûtent rien à
      // l'attaquant : elles ne doivent pas pouvoir remplir les tables du limiteur.
      // Caractère interdit dans l'e-mail (caractère nul…, T14t) : aucun compte
      // ne peut l'avoir, refusé de même avant toute requête en base.
      if (email === "" || !email.includes("@") || email.length > EMAIL_MAX_LENGTH || password === "") return invalid;
      if (hasForbiddenCharacters(email)) return invalid;

      // Réservation AVANT toute attente : des tentatives simultanées ne peuvent
      // pas dépasser la limite.
      const attempt = limiter.acquire(email, input.ip);
      if (!attempt.allowed) {
        return {
          ok: false,
          reason: "rate_limited",
          message:
            attempt.reason === "full"
              ? translate(locale, "error.login.tooManyAttemptsLater")
              : tooManyAttemptsText(locale, attempt.retryAfterMs),
        };
      }
      // Conclue dans tous les cas (T131) : une tentative encore en cours garde
      // sa réservation si l'équipe Tevee oublie les essais ratés du compte.
      try {
        const requestHeaders = input.headers ?? new Headers();
        // Base injoignable pendant nos propres lectures (T79b) : ce n'est pas le
        // mot de passe, on le dit (l'essai reste compté, comme un échec).
        const unavailable: SignInResult = { ok: false, reason: "unavailable", message: translate(locale, "error.login.unavailable") };
        let hashBefore: string | null;
        try {
          // Lue avant, pour savoir ensuite si le mot de passe a changé pendant la connexion (T78).
          hashBefore = await readPasswordHashByEmail(db, email);
        } catch {
          console.error("Connexion\u00a0: base de données injoignable avant la vérification du mot de passe.");
          return unavailable;
        }
        let result;
        try {
          result = await auth.api.signInEmail({
            body: { email, password, rememberMe: true },
            headers: requestHeaders,
            returnHeaders: true,
          });
        } catch {
          // Mauvais mot de passe, e-mail inconnu, compte ou client désactivé :
          // même réponse dans tous les cas (l'échec reste compté).
          return invalid;
        }
        // Ancien mot de passe, remplacé pendant cette connexion (T78) : refus
        // ordinaire, compté comme les autres ; la session d'avant n'est pas touchée.
        const created = { token: result.response.token, userId: result.response.user.id, headers: result.headers };
        let kept: boolean;
        try {
          kept = await keepOnlyIfPasswordUnchanged(created, password, hashBefore);
        } catch {
          // Relecture (ou suppression) impossible : le cookie de la session vient
          // d'être effacé de la réponse ; si la session n'a pas pu être supprimée,
          // `dropCreatedSession` l'a noté. Pas le détail de l'erreur : il peut
          // contenir le jeton de la session.
          console.error("Connexion\u00a0: base de données injoignable pendant la relecture du mot de passe\u00a0; connexion refusée, cookie de la session effacé.");
          return unavailable;
        }
        if (!kept) return invalid;
        let home: string;
        try {
          // Session déjà présente sur cet appareil (autre compte ou même compte) :
          // elle est fermée, il n'en reste qu'une.
          const previous = await deviceSessionAtSignIn(requestHeaders, created);
          if (previous) {
            if (previous.actingAs) {
              // L'échec de la fermeture de l'espace (audit) ne doit pas empêcher la
              // connexion, mais il doit laisser une trace.
              await leaveClientSpace(previous, "nouvelle connexion").catch((error: unknown) => {
                console.error(
                  `Connexion\u00a0: impossible de fermer l'espace client de la session précédente (${previous.sessionId}). Cause\u00a0: ${safeErrorLabel(error)}.`,
                );
              });
            }
            await db.delete(sessions).where(eq(sessions.id, previous.sessionId));
          }
          const [row] = await db.select({ role: users.role }).from(users).where(eq(users.id, result.response.user.id));
          home = row?.role === "admin" ? "/admin" : "/ecrans";
        } catch {
          // Base injoignable juste après la relecture (T80), y compris quand
          // better-auth relit la session de l'appareil : même réponse
          // « réessayez », jamais une page d'erreur, et la nouvelle session est
          // retirée (l'essai reste compté). Pas le détail de l'erreur (jeton).
          console.error("Connexion\u00a0: base de données injoignable après la relecture du mot de passe\u00a0; connexion refusée, cookie de la session effacé.");
          // Suppression ratée deux fois : déjà notée par `dropCreatedSession`.
          await dropCreatedSession(created).catch(() => undefined);
          return unavailable;
        }
        attempt.succeeded();
        return {
          ok: true,
          userId: result.response.user.id,
          home,
          headers: result.headers,
        };
      } finally {
        attempt.finished();
      }
    },

    /**
     * Équipe Tevee hors espace : crée un utilisateur pour un client, avec un
     * mot de passe initial généré, haché par better-auth et enregistré par la
     * garde (`users.createClientUserWithPasswordHash`). Le mot de passe en
     * clair n'est renvoyé qu'ici, pour être affiché UNE fois à l'admin.
     * `restaurantIds` (facultatif, T15c3) : compte gérant limité à ces
     * restaurants du client (au moins un), posé dans la même transaction.
     */
    async createClientUser(
      ctx: AccessContext,
      input: { clientId: unknown; email: unknown; name: unknown; restaurantIds?: unknown },
    ): Promise<{ user: User; initialPassword: string }> {
      requireGlobalAdmin(ctx);
      const { email, name, clientId, restaurantIds } = parseNewClientUser(input);
      const initialPassword = generateInitialPassword();
      const hash = await hashPassword(auth, initialPassword);
      const user = await usersRepository(db).createClientUserWithPasswordHash(
        ctx,
        { email, name, clientId },
        hash,
        restaurantIds === undefined ? {} : { restaurantIds },
      );
      return { user, initialPassword };
    },

    /**
     * Équipe Tevee hors espace (T52, mot de passe perdu) : nouveau mot de passe
     * initial pour un utilisateur actif de ce client, généré et haché comme à
     * la création. L'ancien ne marche plus et toutes les sessions de
     * l'utilisateur sont fermées (`users.resetClientUserPasswordHash`). Le mot
     * de passe en clair n'est renvoyé qu'ici, pour être affiché UNE fois.
     */
    async resetClientUserPassword(
      ctx: AccessContext,
      input: { clientId: unknown; userId: unknown },
    ): Promise<{ user: User; initialPassword: string }> {
      requireGlobalAdmin(ctx);
      const clientId = typeof input.clientId === "string" ? input.clientId : "";
      const userId = typeof input.userId === "string" ? input.userId : "";
      const initialPassword = generateInitialPassword();
      const hash = await hashPassword(auth, initialPassword);
      const user = await usersRepository(db).resetClientUserPasswordHash(ctx, { clientId, userId }, hash);
      // T131 : transaction validée, ses essais ratés sont oubliés (pas ceux
      // de son IP) ; la personne peut se connecter tout de suite. Changement
      // refusé : l'erreur est levée avant, rien n'est oublié.
      // T180 : le mot de passe est déjà changé en base ; si l'oubli lève
      // (en dev : limiteur gardé d'avant un rechargement à chaud), il est
      // quand même renvoyé pour être affiché. Journal sans e-mail, sans mot
      // de passe ni identifiant, seulement le code ou le nom de l'erreur.
      try {
        limiter.forgetEmail(user.email);
      } catch (error) {
        console.error(
          `Nouveau mot de passe initial\u00a0: enregistré, mais les essais ratés du compte n'ont pas pu être oubliés (la limite de connexion peut s'appliquer jusqu'à 15\u00a0minutes). Cause\u00a0: ${safeErrorLabel(error)}.`,
        );
      }
      return { user, initialPassword };
    },

    /**
     * Commerçant connecté (T67) : change SON mot de passe, après vérification
     * de l'actuel. Ses autres sessions sont fermées, celle de la demande reste.
     * 5 mots de passe actuels faux par utilisateur en 15 minutes, sans effet
     * sur la limite de connexion. Équipe Tevee : refusé (AccessDeniedError).
     * Aucun mot de passe n'est renvoyé ni journalisé.
     */
    async changeOwnPassword(
      session: CurrentSession,
      input: { current: unknown; next: unknown; confirm: unknown },
    ): Promise<ChangePasswordResult> {
      const { ctx } = session;
      if (ctx.role !== "client" || session.actingAs) throw new AccessDeniedError();
      const locale = parseLocale(session.user.locale);
      const refuse = (field: PasswordField | null, message: string): ChangePasswordResult => ({
        ok: false,
        reason: "refused",
        field,
        message,
      });
      const { current, next, confirm } = input;
      // Fautes de saisie d'abord : elles ne disent rien du mot de passe actuel et ne comptent pas comme un essai.
      if (typeof current !== "string" || current === "") {
        return refuse("current", translate(locale, "error.password.currentMissing"));
      }
      const problem = passwordProblem(next);
      if (typeof next !== "string" || problem === "tooShort") {
        return refuse("new", translate(locale, "error.password.tooShort", { min: PASSWORD_MIN_LENGTH }));
      }
      if (problem === "tooLong") {
        return refuse("new", translate(locale, "error.password.tooLong", { max: PASSWORD_MAX_LENGTH }));
      }
      if (problem === "tooSimple") return refuse("new", translate(locale, "error.password.tooSimple"));
      // Comparés comme better-auth les hache (forme Unicode NFKC).
      if (next.normalize("NFKC") === current.normalize("NFKC")) {
        return refuse("new", translate(locale, "error.password.sameAsCurrent"));
      }
      if (confirm !== next) return refuse("confirm", translate(locale, "error.password.confirmMismatch"));

      return inPasswordTurn(ctx.userId, async () => {
        // Essai noté avant la vérification : jamais plus d'essais que la limite, même envoyés ensemble.
        const allowed = passwordLimiter.check(ctx.userId);
        if (!allowed.allowed) return refuse(null, tooManyAttemptsText(locale, allowed.retryAfterMs));
        if (passwordLimiter.recordFailure(ctx.userId) === null) {
          return refuse(null, translate(locale, "error.login.tooManyAttemptsLater"));
        }

        const repository = usersRepository(db);
        // Second tour : seulement si le mot de passe a changé pendant la vérification.
        for (let round = 0; round < 2; round += 1) {
          const hash = await readPasswordHash(db, ctx.userId);
          const matches = (password: string) =>
            hash !== null && password.length <= PASSWORD_MAX_LENGTH ? verifyPassword(auth, hash, password) : false;
          if (!(await matches(current))) {
            // Double appui : la première demande vient de réussir, l'actuel est
            // déjà le nouveau. Rien à refaire, et surtout pas « mot de passe faux ».
            if (!(await repository.hasJustChangedOwnPassword(ctx, REPEATED_CHANGE_MS)) || !(await matches(next))) {
              return refuse("current", translate(locale, "error.password.currentWrong"));
            }
            passwordLimiter.reset(ctx.userId);
            return { ok: true };
          }
          passwordLimiter.reset(ctx.userId);
          const outcome = await repository.changeOwnPasswordHash(ctx, {
            sessionId: session.sessionId,
            expectedHash: hash!,
            newHash: await hashPassword(auth, next),
          });
          if (outcome === "signedOut") return { ok: false, reason: "signed_out" };
          if (outcome === "changed") return { ok: true };
        }
        return refuse("current", translate(locale, "error.password.currentWrong"));
      });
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

    /**
     * Admin : ouvre l'espace d'un client actif. Si un autre espace était ouvert
     * (autre onglet), il est fermé dans la même transaction. Écrit dans l'audit.
     */
    async openClientSpace(session: CurrentSession, clientId: unknown): Promise<{ id: string; name: string }> {
      await assertActiveAdmin(session);
      // Identifiant mal formé (vide, trop long, caractère nul ou de contrôle) :
      // même refus qu'un client inconnu, sans interroger la base (T14f).
      assertIdentifier(clientId, "client");
      const [target] = await db
        .select({ id: clients.id, name: clients.name, active: clients.active })
        .from(clients)
        .where(eq(clients.id, clientId));
      if (!target?.active) throw new NotFoundError("client");
      const admin = { userId: session.user.id, role: "admin" as const, clientId: null };
      await db.transaction(async (tx) => {
        const current = await lockActingAs(tx, session);
        if (current === target.id) return;
        const updated = await tx
          .update(sessions)
          .set({ actingAsClientId: target.id })
          .where(
            and(
              eq(sessions.id, session.sessionId),
              current === null ? isNull(sessions.actingAsClientId) : eq(sessions.actingAsClientId, current),
            ),
          )
          .returning({ id: sessions.id });
        if (updated.length === 0) throw new OtherTabError();
        if (current !== null) {
          await writeAudit(tx, { ...admin, actingAsClientId: current }, {
            action: "space.close",
            targetType: "client",
            targetId: current,
            clientId: current,
            details: { reason: "ouverture d'un autre espace" },
          });
        }
        await writeAudit(tx, { ...admin, actingAsClientId: target.id }, {
          action: "space.open",
          targetType: "client",
          targetId: target.id,
          clientId: target.id,
        });
      });
      return { id: target.id, name: target.name };
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
