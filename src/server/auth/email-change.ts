// Changer l'adresse e-mail d'un compte depuis l'administration (T151a, moteur).
//
// Réservé à l'équipe Tevee hors de l'espace d'un client (`requireGlobalAdmin`) :
// un compte commerçant, un gérant ou un admin « dans l'espace » d'un client est
// refusé. L'écriture (adresse, sessions, invitation, e-mails d'information,
// audit) est faite par la garde (`usersRepository.changeEmail`), en une seule
// transaction. Ici : lecture de la saisie, mot de passe actuel quand l'admin
// change SA propre adresse, réglage de l'envoi d'e-mails.
// Le mot de passe du compte ne change jamais ; aucun mot de passe n'est
// renvoyé, écrit dans un journal ou dans un e-mail.
import "server-only";
import type { Database } from "@/server/db";
import { PASSWORD_MAX_LENGTH, type Auth } from "./better-auth";
import { requireGlobalAdmin, type AccessContext } from "./context";
import { ValidationError } from "./errors";
import { readEmailAvailability } from "./email-availability";
import { newInvitationSeed } from "./invitations";
import { LoginRateLimiter } from "./login-rate-limit";
import { readPasswordHash } from "./password-storage";
import { verifyPassword } from "./passwords";
import { usersRepository, type User } from "./repositories/users";
import { parseUserEmail } from "./session";

export interface EmailChangeResult {
  /** Le compte, avec sa nouvelle adresse. */
  user: User;
  oldEmail: string;
  /**
   * Invitation encore valable au moment du changement : une nouvelle est
   * partie vers la nouvelle adresse (`emailSending` : l'envoi d'e-mails est
   * réglé ; sinon elle attend en file, comme une invitation T107). Nul : aucune.
   */
  invitation: { id: string; emailSending: boolean } | null;
  /**
   * Compte commerçant, ou membre de l'équipe Tevee (admin sans client, T199),
   * sans mot de passe et sans invitation encore valable (expirée) : la
   * personne ne peut pas se connecter tant qu'elle n'a pas reçu une nouvelle
   * invitation (« Renvoyer l'invitation » : fiche du client, T151b ; page
   * « Équipe Tevee », T152b).
   */
  needsInvitation: boolean;
  /**
   * T201 : `needsInvitation` et le compte n'a jamais eu d'invitation (pas même
   * expirée) : « Renvoyer l'invitation » ne peut rien renvoyer.
   */
  neverInvited: boolean;
  /**
   * Client du compte actif (toujours vrai pour l'équipe Tevee). Désactivé : une
   * invitation préparée ne part pas tant qu'il n'est pas réactivé (T151b).
   */
  clientActive: boolean;
  /** E-mails d'information à l'ancienne et à la nouvelle adresse : en file, ou pas d'envoi d'e-mails réglé. */
  notices: "queued" | "emailOff";
}

/**
 * Compte qui se connecte par une invitation : un commerçant, ou un membre de
 * l'équipe Tevee (admin sans client, même règle que `isTeamAccount`, T199).
 */
function invitable(user: User): boolean {
  return user.role === "client" || (user.role === "admin" && user.clientId === null);
}

export function createEmailChangeService(deps: {
  db: Database;
  auth: Auth;
  /** BETTER_AUTH_SECRET : chiffre le lien d'une nouvelle invitation pour le worker (T107a). */
  secret: string;
  /** Essais du mot de passe actuel, par utilisateur (le même compteur que T67 dans l'app). */
  passwordLimiter?: LoginRateLimiter;
}) {
  const { db, auth, secret } = deps;
  const passwordLimiter = deps.passwordLimiter ?? new LoginRateLimiter();

  /** Mot de passe actuel de l'admin connecté, vérifié ; renvoie l'empreinte vérifiée. */
  async function checkOwnPassword(userId: string, password: unknown): Promise<string> {
    if (typeof password !== "string" || password === "") {
      throw new ValidationError({ key: "admin.error.emailChangePasswordMissing" });
    }
    // Essai noté avant la vérification : jamais plus d'essais que la limite, même envoyés ensemble.
    if (!passwordLimiter.check(userId).allowed || passwordLimiter.recordFailure(userId) === null) {
      throw new ValidationError({ key: "admin.error.emailChangeTooManyAttempts" });
    }
    const hash = await readPasswordHash(db, userId);
    const ok = hash !== null && password.length <= PASSWORD_MAX_LENGTH && (await verifyPassword(auth, hash, password));
    if (!ok) throw new ValidationError({ key: "admin.error.emailChangePasswordWrong" });
    passwordLimiter.reset(userId);
    return hash;
  }

  return {
    /**
     * Équipe Tevee hors espace : remplace l'adresse e-mail du compte `userId`
     * (n'importe quel client, ou un autre admin). Son propre compte : seulement
     * avec `currentPassword` (vérifié ici) ; la session `sessionId` (celle de
     * la demande) reste ouverte, les autres sont fermées. Erreurs : voir
     * `usersRepository.changeEmail` (adresse invalide, déjà prise, inchangée,
     * compte introuvable, mot de passe faux).
     */
    async changeEmail(
      ctx: AccessContext,
      input: { userId: unknown; email: unknown; currentPassword?: unknown; sessionId?: unknown },
    ): Promise<EmailChangeResult> {
      requireGlobalAdmin(ctx);
      const userId = typeof input.userId === "string" ? input.userId : "";
      const email = parseUserEmail(input.email);
      const self = userId === ctx.userId;
      const ownPasswordHash = self ? await checkOwnPassword(ctx.userId, input.currentPassword) : undefined;
      const availability = await readEmailAvailability(db);
      const changed = await usersRepository(db).changeEmail(
        ctx,
        {
          userId,
          email,
          ...(ownPasswordHash === undefined ? {} : { ownPasswordHash }),
          ...(self && typeof input.sessionId === "string" ? { keepSessionId: input.sessionId } : {}),
        },
        { invitation: newInvitationSeed(secret), notices: availability.canSend },
      );
      const needsInvitation = invitable(changed.user) && !changed.hasPassword && changed.invitationId === null;
      return {
        user: changed.user,
        oldEmail: changed.oldEmail,
        invitation: changed.invitationId === null ? null : { id: changed.invitationId, emailSending: availability.canSend },
        needsInvitation,
        neverInvited: needsInvitation && !changed.invited,
        clientActive: changed.clientActive,
        notices: availability.canSend ? "queued" : "emailOff",
      };
    },
  };
}

export type EmailChangeService = ReturnType<typeof createEmailChangeService>;
