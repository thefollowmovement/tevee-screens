// Comptes de l'équipe Tevee (T152a, moteur) : écritures de la garde.
//
// Admin global seulement (`requireGlobalAdmin`) : un commerçant, un gérant ou
// un admin « dans l'espace » d'un client est refusé, avant toute lecture.
// - Création : compte admin (aucun client) SANS mot de passe + invitation, ou
//   AVEC un mot de passe initial déjà haché ; adresse libre parmi TOUS les
//   comptes (commerçants compris, insensible à la casse).
// - Renvoi : l'invitation ouverte est remplacée (son lien ne marche plus).
// - Désactivation : sessions fermées ; jamais soi-même ; jamais le dernier
//   compte de l'équipe actif qui peut se connecter. Verrou (`FOR NO KEY
//   UPDATE`) : toutes les lignes des comptes admin, dans l'ordre de leur
//   identifiant ; deux désactivations
//   croisées passent l'une après l'autre et la seconde voit la première.
// Chaque action écrit une ligne d'audit (`team.*`), sans mot de passe, jeton
// ni empreinte. Voir docs/decisions.md (T152a).
import "server-only";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { isLocale, type Locale } from "@/i18n";
import type { Database } from "@/server/db";
import { accounts, invitations, sessions, users } from "@/server/db/schema";
import { hasForbiddenCharacters } from "@/server/text";
import { writeAudit } from "../audit";
import { assertIdentifier, requireGlobalAdmin, type AccessContext, type Executor } from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { hidingDbError } from "../db-error";
import { requireEmailSending } from "../email-availability";
import { readPasswordHash } from "../password-storage";
import { insertInvitation, isUniqueViolation, type InvitationSeed, type User } from "./users";

/** Condition « compte de l'équipe Tevee » (admin, sans client). */
export const isTeamAccount = and(eq(users.role, "admin"), isNull(users.clientId));

export function teamRepository(db: Database) {
  /** Création d'un compte admin (aucun client), avec une invitation OU un mot de passe déjà haché. */
  async function createMemberRow(
    ctx: AccessContext,
    input: { email: string; name: string; locale: Locale },
    credential: { invitation: InvitationSeed } | { passwordHash: string },
  ): Promise<User> {
    requireGlobalAdmin(ctx);
    const email = input.email.trim().toLowerCase();
    const name = input.name.trim();
    if (email === "" || hasForbiddenCharacters(email)) throw new ValidationError({ key: "admin.error.emailInvalid" });
    if (name === "" || hasForbiddenCharacters(name)) throw new ValidationError({ key: "admin.error.userNameInvalid" });
    if (!isLocale(input.locale)) throw new ValidationError("Langue inconnue.");
    if ("passwordHash" in credential && (typeof credential.passwordHash !== "string" || credential.passwordHash === "")) {
      throw new ValidationError("Mot de passe manquant.");
    }
    try {
      return await db.transaction(async (tx) => {
        // Unicité avec TOUS les comptes (commerçants compris), insensible à la casse ;
        // deux créations simultanées : l'index unique `lower(email)` tranche (plus bas).
        const [taken] = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(sql`lower(${users.email})`, email))
          .limit(1);
        if (taken) throw new ValidationError({ key: "admin.error.emailTaken" });
        const [row] = await tx.insert(users).values({ email, name, role: "admin", clientId: null, locale: input.locale }).returning();
        if ("invitation" in credential) {
          await insertInvitation(tx, ctx, { userId: row!.id, clientId: null, email: row!.email }, credential.invitation, "team.invite");
        } else {
          await hidingDbError(() =>
            tx.insert(accounts).values({ userId: row!.id, accountId: row!.id, providerId: "credential", password: credential.passwordHash }),
          );
          await writeAudit(tx, ctx, {
            action: "team.create",
            targetType: "user",
            targetId: row!.id,
            clientId: null,
            details: { email: row!.email, via: "initialPassword" },
          });
        }
        return row!;
      });
    } catch (error) {
      if (isUniqueViolation(error, "users_email_lower_idx")) throw new ValidationError({ key: "admin.error.emailTaken" });
      throw error;
    }
  }

  /**
   * Verrouille TOUS les comptes admin (ordre des identifiants : toujours le
   * même, pas d'interblocage entre deux désactivations) et les renvoie à jour.
   * `FOR NO KEY UPDATE` et non `FOR UPDATE` (tour 2) : deux désactivations
   * passent toujours l'une après l'autre, mais la vérification d'une clé
   * étrangère vers un admin (`KEY SHARE`, par exemple l'audit écrit par un
   * autre admin pendant un renvoi d'invitation ou un changement d'adresse)
   * n'est pas bloquée : sinon interblocage, vu sur un vrai PostgreSQL.
   */
  async function lockTeam(tx: Executor) {
    return tx
      .select({ id: users.id, email: users.email, active: users.active })
      .from(users)
      .where(isTeamAccount)
      .orderBy(asc(users.id))
      .for("no key update");
  }

  return {
    /** Compte admin SANS mot de passe + sa première invitation, dans une transaction. */
    createInvitedMember(ctx: AccessContext, input: { email: string; name: string; locale: Locale }, invitation: InvitationSeed): Promise<User> {
      return createMemberRow(ctx, input, { invitation });
    },

    /** Compte admin avec un mot de passe initial DÉJÀ HACHÉ (jamais écrit dans l'audit). */
    createMemberWithPasswordHash(ctx: AccessContext, input: { email: string; name: string; locale: Locale }, passwordHash: string): Promise<User> {
      return createMemberRow(ctx, input, { passwordHash });
    },

    /**
     * Nouvelle invitation pour un membre ACTIF de l'équipe qui n'a pas encore
     * de mot de passe ; les liens précédents ne marchent plus (et leurs e-mails
     * pas encore partis ne partiront pas). Ordre des verrous : le compte, puis
     * ses invitations (comme l'acceptation d'une invitation d'équipe). Envoi
     * d'e-mails non réglé : refusé après les contrôles d'état (T159) et avant
     * toute écriture, l'ancien lien reste valable.
     */
    async resendInvitation(ctx: AccessContext, userId: string, invitation: InvitationSeed): Promise<void> {
      requireGlobalAdmin(ctx);
      assertIdentifier(userId, "utilisateur");
      await db.transaction(async (tx) => {
        const [user] = await tx
          .select()
          .from(users)
          .where(and(eq(users.id, userId), isTeamAccount))
          .for("update");
        if (!user) throw new NotFoundError("utilisateur");
        if (!user.active) throw new ValidationError({ key: "admin.error.invitationUserInactive" });
        const [existing] = await tx.select({ id: invitations.id }).from(invitations).where(eq(invitations.userId, user.id)).limit(1);
        if (!existing) throw new NotFoundError("invitation", { key: "admin.error.invitationNotFound" });
        const [accepted] = await tx
          .select({ id: invitations.id })
          .from(invitations)
          .where(and(eq(invitations.userId, user.id), isNotNull(invitations.usedAt)))
          .limit(1);
        if (accepted) throw new ValidationError({ key: "admin.error.invitationAccepted" });
        // Mot de passe posé autrement (par `create-admin`, par exemple) : plus rien à inviter.
        if ((await readPasswordHash(tx, user.id)) !== null) throw new ValidationError({ key: "admin.error.teamInvitationClosedByPassword" });
        // T159 : contrôle de l'envoi après les refus d'état, avant la première écriture.
        await requireEmailSending(tx);
        await tx
          .update(invitations)
          .set({ replacedAt: sql`now()`, linkCiphertext: null })
          .where(and(eq(invitations.userId, user.id), isNull(invitations.replacedAt), isNull(invitations.usedAt)));
        await insertInvitation(tx, ctx, { userId: user.id, clientId: null, email: user.email }, invitation, "team.invite_resend");
      });
    },

    /**
     * Désactive un membre de l'équipe et ferme toutes ses sessions. Refus :
     * soi-même ; dernier compte de l'équipe actif avec un mot de passe (il en
     * reste toujours au moins un qui peut se connecter) ; personne connectée
     * désactivée entre-temps. Déjà désactivé : rien n'est changé (`changed: false`).
     */
    async deactivate(ctx: AccessContext, userId: string): Promise<{ user: User; changed: boolean; sessionsClosed: number }> {
      requireGlobalAdmin(ctx);
      assertIdentifier(userId, "utilisateur");
      if (userId === ctx.userId) throw new ValidationError({ key: "admin.error.teamSelfDeactivate" });
      return db.transaction(async (tx) => {
        const team = await lockTeam(tx);
        const target = team.find((m) => m.id === userId);
        if (!target) throw new NotFoundError("utilisateur");
        if (!target.active) {
          const [row] = await tx.select().from(users).where(eq(users.id, userId));
          return { user: row!, changed: false, sessionsClosed: 0 };
        }
        // Comptes qui pourront encore se connecter : actifs (lus SOUS le verrou), avec un mot de passe.
        const others = team.filter((m) => m.active && m.id !== userId).map((m) => m.id);
        const withPassword =
          others.length === 0
            ? []
            : await tx
                .select({ userId: accounts.userId })
                .from(accounts)
                .where(and(eq(accounts.providerId, "credential"), inArray(accounts.accountId, others), isNotNull(accounts.password)));
        if (withPassword.length === 0) throw new ValidationError({ key: "admin.error.teamLastActiveAdmin" });
        // La personne qui agit vient d'être désactivée par quelqu'un d'autre : refusé.
        if (!team.find((m) => m.id === ctx.userId)?.active) throw new AccessDeniedError();
        const [row] = await tx.update(users).set({ active: false }).where(eq(users.id, userId)).returning();
        const closed = await tx.delete(sessions).where(eq(sessions.userId, userId)).returning({ id: sessions.id });
        await writeAudit(tx, ctx, {
          action: "team.deactivate",
          targetType: "user",
          targetId: userId,
          clientId: null,
          details: { email: target.email, sessionsClosed: closed.length },
        });
        return { user: row!, changed: true, sessionsClosed: closed.length };
      });
    },

    /** Réactive un membre de l'équipe (il peut de nouveau se connecter). Déjà actif : rien n'est changé. */
    async reactivate(ctx: AccessContext, userId: string): Promise<{ user: User; changed: boolean }> {
      requireGlobalAdmin(ctx);
      assertIdentifier(userId, "utilisateur");
      return db.transaction(async (tx) => {
        const team = await lockTeam(tx);
        const target = team.find((m) => m.id === userId);
        if (!target) throw new NotFoundError("utilisateur");
        if (!team.find((m) => m.id === ctx.userId)?.active) throw new AccessDeniedError();
        if (target.active) {
          const [row] = await tx.select().from(users).where(eq(users.id, userId));
          return { user: row!, changed: false };
        }
        const [row] = await tx.update(users).set({ active: true }).where(eq(users.id, userId)).returning();
        await writeAudit(tx, ctx, {
          action: "team.reactivate",
          targetType: "user",
          targetId: userId,
          clientId: null,
          details: { email: target.email },
        });
        return { user: row!, changed: true };
      });
    },
  };
}

export type TeamRepository = ReturnType<typeof teamRepository>;
