// Comptes de l'équipe Tevee depuis l'administration (T152a, moteur ; page : T152b).
//
// Réservé à l'équipe Tevee hors de l'espace d'un client (`requireGlobalAdmin`) :
// un compte commerçant, un gérant ou un admin « dans l'espace » d'un client est
// refusé pour chaque fonction, avant toute lecture ou écriture.
// - Liste des comptes (`listMembers`) : deux requêtes, quel que soit leur nombre.
// - Invitation par e-mail (`inviteMember`, `resendInvitation`) : comme pour les
//   commerçants (T107) ; compte admin sans mot de passe, lien de 72 h envoyé
//   par le worker, la personne choisit son mot de passe sur la page du lien
//   puis arrive sur /admin. Jamais de lien rendu à l'admin (T107a). Envoi
//   d'e-mails non réglé : refus AVANT toute écriture (T107b1).
// - Sans envoi d'e-mails : `createMemberWithInitialPassword` (mot de passe
//   initial généré comme T52, montré une fois à l'admin, jamais enregistré en clair).
// - Désactiver / réactiver (`deactivateMember`, `reactivateMember`) : voir
//   `teamRepository` (sessions fermées, ni soi-même ni le dernier compte actif).
// Les écritures et l'audit sont faits par la garde (`repositories/team.ts`).
// `create-admin` (bootstrap.ts) : depuis T202, il marque remplacée l'invitation
// encore ouverte du compte dont il pose le mot de passe ; la liste la montre
// « annulée » (dernière invitation remplacée). Une invitation restée ouverte
// avant T202 (mot de passe posé, invitation non remplacée) est montrée
// « annulée » aussi (règle du tour 2, plus bas).
import "server-only";
import { and, asc, desc, eq, isNull, max, sql } from "drizzle-orm";
import { isLocale, type Locale } from "@/i18n";
import type { Database } from "@/server/db";
import { accounts, invitations, sessions, users } from "@/server/db/schema";
import type { Auth } from "./better-auth";
import { assertIdentifier, requireGlobalAdmin, type AccessContext } from "./context";
import { readEmailAvailability, requireEmailSending, type InvitationEmailAvailability } from "./email-availability";
import { ValidationError } from "./errors";
import { INVITATION_SUMMARY_FIELDS, newInvitationSeed, summarizeInvitations, type InvitationSummary } from "./invitations";
import { generateInitialPassword, hashPassword } from "./passwords";
import { isTeamAccount, teamRepository } from "./repositories/team";
import type { User } from "./repositories/users";
import { parseUserEmail, parseUserName } from "./session";

/** Un compte de l'équipe Tevee, tel que l'administration le montre. */
export interface TeamMember {
  id: string;
  name: string;
  email: string;
  locale: Locale;
  active: boolean;
  createdAt: Date;
  /**
   * Dernière connexion connue : création de la session la plus récente encore
   * en base (une déconnexion retire la session, voir docs/decisions.md T152a).
   * Nul : aucune session connue.
   */
  lastSignInAt: Date | null;
  /** Mot de passe posé (invitation acceptée, mot de passe initial, `create-admin`). */
  hasPassword: boolean;
  /** Dernière invitation du compte, avec son état ; nulle s'il n'en a jamais eu. */
  invitation: InvitationSummary | null;
  /** C'est le compte de la personne connectée. */
  self: boolean;
  /** La désactivation serait acceptée maintenant : actif, pas soi-même, pas le dernier qui peut se connecter. */
  canDeactivate: boolean;
}

/** Saisie d'un nouveau membre : mêmes règles d'adresse que la connexion (T151a), mêmes règles de nom. */
function parseNewMember(input: { email: unknown; name: unknown; locale?: unknown }): { email: string; name: string; locale: Locale } {
  const email = parseUserEmail(input.email);
  const name = parseUserName(input.name);
  const locale = input.locale === undefined ? "fr" : input.locale;
  if (!isLocale(locale)) throw new ValidationError({ key: "error.language.invalid" });
  return { email, name, locale };
}

const userIdOf = (input: { userId: unknown }): string => {
  const userId = typeof input.userId === "string" ? input.userId : "";
  assertIdentifier(userId, "utilisateur");
  return userId;
};

export function createTeamService(deps: { db: Database; auth: Auth; secret: string }) {
  const { db, auth, secret } = deps;
  const repository = teamRepository(db);

  return {
    /** L'envoi d'une invitation est-il possible (réglage noté par le programme de fond) ? */
    async emailAvailability(ctx: AccessContext): Promise<InvitationEmailAvailability> {
      requireGlobalAdmin(ctx);
      return readEmailAvailability(db);
    },

    /** Les comptes de l'équipe Tevee, par nom puis e-mail. Deux requêtes, quel que soit leur nombre. */
    async listMembers(ctx: AccessContext): Promise<TeamMember[]> {
      requireGlobalAdmin(ctx);
      const lastSession = db
        .select({ userId: sessions.userId, at: max(sessions.createdAt).as("last_sign_in_at") })
        .from(sessions)
        .groupBy(sessions.userId)
        .as("last_session");
      const rows = await db
        .select({
          id: users.id,
          name: users.name,
          email: users.email,
          locale: users.locale,
          active: users.active,
          createdAt: users.createdAt,
          lastSignInAt: lastSession.at,
          hasPassword: sql<boolean>`${accounts.password} IS NOT NULL`,
        })
        .from(users)
        .leftJoin(lastSession, eq(lastSession.userId, users.id))
        .leftJoin(accounts, and(eq(accounts.providerId, "credential"), eq(accounts.accountId, users.id)))
        .where(isTeamAccount)
        .orderBy(asc(users.name), asc(users.email), asc(users.id));
      const summaries = summarizeInvitations(
        await db
          .select(INVITATION_SUMMARY_FIELDS)
          .from(invitations)
          .where(and(isNull(invitations.clientId), eq(invitations.userRole, "admin")))
          .orderBy(desc(invitations.createdAt), desc(invitations.id)),
      );
      const latest = new Map<string, InvitationSummary>();
      for (const s of summaries) if (!latest.has(s.userId)) latest.set(s.userId, s);
      const canSignIn = rows.filter((r) => r.active && r.hasPassword === true).length;
      return rows.map((r) => {
        const self = r.id === ctx.userId;
        const hasPassword = r.hasPassword === true;
        const othersLeft = canSignIn - (r.active && hasPassword ? 1 : 0);
        // Tour 2 : mot de passe posé sans acceptation (`create-admin` avant T202,
        // qui ne marquait pas l'invitation) → l'invitation est fermée (lien refusé,
        // e-mail jamais envoyé) : montrée « annulée ». Depuis T202, `create-admin`
        // la marque remplacée : elle est déjà « annulée » (`summarizeInvitations`).
        const found = latest.get(r.id) ?? null;
        const invitation: InvitationSummary | null =
          found && hasPassword && found.state !== "acceptee" && found.state !== "annulee"
            ? { ...found, state: "annulee", error: null, stale: false }
            : found;
        return {
          id: r.id,
          name: r.name,
          email: r.email,
          locale: isLocale(r.locale) ? r.locale : "fr",
          active: r.active,
          createdAt: r.createdAt,
          lastSignInAt: r.lastSignInAt === null ? null : new Date(r.lastSignInAt),
          hasPassword,
          invitation,
          self,
          canDeactivate: r.active && !self && othersLeft >= 1,
        };
      });
    },

    /**
     * Invite un membre de l'équipe : compte admin SANS mot de passe et
     * invitation, l'e-mail est mis en file pour le worker. Envoi d'e-mails non
     * réglé : refusé, rien n'est créé. `locale` : langue de l'e-mail et du compte.
     */
    async inviteMember(ctx: AccessContext, input: { email: unknown; name: unknown; locale?: unknown }): Promise<{ user: User; invitationId: string }> {
      requireGlobalAdmin(ctx);
      const member = parseNewMember(input);
      await requireEmailSending(db);
      const invitation = newInvitationSeed(secret);
      const user = await repository.createInvitedMember(ctx, member, invitation);
      return { user, invitationId: invitation.id };
    },

    /**
     * Nouveau lien pour un membre actif qui n'a pas encore choisi son mot de
     * passe ; les liens précédents ne marchent plus. Envoi d'e-mails non
     * réglé : refusé avant toute écriture, l'ancien lien reste valable ; le
     * contrôle est fait par le dépôt, après les refus d'état (T159).
     */
    async resendInvitation(ctx: AccessContext, input: { userId: unknown }): Promise<{ invitationId: string }> {
      requireGlobalAdmin(ctx);
      const userId = userIdOf(input);
      const invitation = newInvitationSeed(secret);
      await repository.resendInvitation(ctx, userId, invitation);
      return { invitationId: invitation.id };
    },

    /**
     * Crée un membre avec un mot de passe initial (cas « envoi d'e-mails non
     * réglé », ou personne sans accès à sa boîte), généré et haché comme pour
     * un commerçant (T52). Le mot de passe en clair n'est renvoyé qu'ici, pour
     * être montré UNE fois à l'admin.
     */
    async createMemberWithInitialPassword(
      ctx: AccessContext,
      input: { email: unknown; name: unknown; locale?: unknown },
    ): Promise<{ user: User; initialPassword: string }> {
      requireGlobalAdmin(ctx);
      const member = parseNewMember(input);
      const initialPassword = generateInitialPassword();
      const hash = await hashPassword(auth, initialPassword);
      const user = await repository.createMemberWithPasswordHash(ctx, member, hash);
      return { user, initialPassword };
    },

    /** Désactive un membre (sessions fermées). Refus : soi-même, dernier compte actif qui peut se connecter. */
    async deactivateMember(ctx: AccessContext, input: { userId: unknown }): Promise<{ user: User; changed: boolean; sessionsClosed: number }> {
      requireGlobalAdmin(ctx);
      return repository.deactivate(ctx, userIdOf(input));
    },

    /** Réactive un membre : il peut de nouveau se connecter (une invitation en attente repart). */
    async reactivateMember(ctx: AccessContext, input: { userId: unknown }): Promise<{ user: User; changed: boolean }> {
      requireGlobalAdmin(ctx);
      return repository.reactivate(ctx, userIdOf(input));
    },
  };
}

export type TeamService = ReturnType<typeof createTeamService>;
