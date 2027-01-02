import "server-only";
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { isLocale, type Locale } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import type { Database } from "@/server/db";
import { accounts, auditLog, clients, emailChangeNotices, invitations, restaurants, sessions, userRestaurants, users } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertNoForbiddenCharacters,
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  requireAdmin,
  requireGlobalAdmin,
  assertIdentifier,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { hasForbiddenCharacters } from "@/server/text";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { INVITATION_VALIDITY_HOURS } from "../invitation-token";
import { constraintOf, hidingDbError } from "../db-error";
import { readPasswordHash, storePasswordHash } from "../password-storage";

export type User = typeof users.$inferSelect;
export interface UserCreate {
  /** Facultatif : better-auth (T04) peut fournir son propre identifiant. */
  id?: string;
  email: string;
  name: string;
  role: "admin" | "client";
  clientId?: string | null;
  active?: boolean;
}
export type UserUpdate = Partial<Pick<UserCreate, "email" | "name" | "active">>;

const normalizeEmail = (email: string) => email.trim().toLowerCase();
/** Textes saisis d'un utilisateur → message si un caractère interdit s'y trouve (T14t). */
const USER_TEXT_ERRORS = { email: "admin.error.emailInvalid", name: "admin.error.userNameInvalid" } as const;

/** Compte « limité à certains restaurants » sans aucun restaurant choisi (création, page de l'admin). */
export const RESTAURANT_CHOICE_REQUIRED = translateAdmin("fr", "admin.error.checkRestaurant");

/** Message quand l'adresse e-mail appartient déjà à un compte. */
export const USER_EMAIL_TAKEN = translateAdmin("fr", "admin.error.emailTaken");

/**
 * Violation d'unicité PostgreSQL (code 23505), éventuellement enveloppée par
 * Drizzle. `constraint` (T151a) : seulement cet index, quand l'erreur dit lequel
 * (T205 : sous `constraint`, PGlite, ou `constraint_name`, postgres.js).
 */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    if ((e as { code?: unknown }).code === "23505") {
      const named = constraintOf(e);
      return constraint === undefined || named === undefined || named === constraint;
    }
  }
  return false;
}

async function findVisible(tx: Executor, ctx: AccessContext, id: string): Promise<User> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "utilisateur");
  const [row] = await tx
    .select()
    .from(users)
    .where(and(eq(users.id, id), scopeCondition(scope, users.clientId)));
  if (!row) throw new NotFoundError("utilisateur");
  return row;
}

/**
 * Pose la restriction « restaurants » d'un compte client DANS la transaction
 * de l'appelant (T15c1, T15c3) : chaque restaurant doit être du client du
 * compte (sinon introuvable, rien n'est écrit), liste remplacée, une ligne de
 * journal `user.restaurants`.
 */
async function applyRestaurantAccess(
  tx: Executor,
  ctx: AccessContext,
  user: { id: string; email: string; clientId: string },
  limited: boolean,
  wanted: readonly string[],
): Promise<User> {
  if (wanted.length > 0) {
    const found = await tx
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(and(eq(restaurants.clientId, user.clientId), inArray(restaurants.id, [...wanted])))
      .for("share");
    if (found.length !== wanted.length) throw new NotFoundError("restaurant");
  }
  const row = firstOrNotFound(
    await tx.update(users).set({ limitedToRestaurants: limited }).where(eq(users.id, user.id)).returning(),
    "utilisateur",
  );
  await tx.delete(userRestaurants).where(eq(userRestaurants.userId, user.id));
  if (wanted.length > 0) {
    await tx
      .insert(userRestaurants)
      .values(wanted.map((restaurantId) => ({ userId: user.id, restaurantId, clientId: user.clientId })));
  }
  await writeAudit(tx, ctx, {
    action: "user.restaurants",
    targetType: "user",
    targetId: user.id,
    clientId: user.clientId,
    details: { email: user.email, limited, restaurantIds: [...wanted] },
  });
  return row;
}

/** Client d'un compte commerçant qui agit sur lui-même ; équipe Tevee (même dans un espace) : refusé. */
function ownClientId(ctx: AccessContext): string {
  resolveScope(ctx);
  assertIdentifier(ctx.userId, "utilisateur");
  if (ctx.role !== "client" || ctx.clientId === null) throw new AccessDeniedError();
  return ctx.clientId;
}

export function usersRepository(db: Database) {
  return {
    /** Admin : tout le monde ; dans l'espace d'un client : les utilisateurs de ce client. */
    async list(ctx: AccessContext): Promise<User[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(users)
        .where(scopeCondition(scope, users.clientId))
        .orderBy(asc(users.email));
    },

    get(ctx: AccessContext, id: string): Promise<User> {
      return findVisible(db, ctx, id);
    },

    /**
     * Langue de l'interface de la personne CONNECTÉE (T16a), et d'elle seule :
     * la ligne modifiée est celle de `ctx.userId`, jamais un identifiant venu
     * du formulaire. Un admin dans l'espace d'un client change SA langue, pas
     * celle des comptes du client. Pas de journal d'audit (préférence
     * personnelle, sans effet sur les écrans).
     */
    async setOwnLocale(ctx: AccessContext, locale: unknown): Promise<Locale> {
      resolveScope(ctx);
      assertIdentifier(ctx.userId, "utilisateur");
      if (!isLocale(locale)) throw new ValidationError({ key: "error.language.invalid" });
      const owner =
        ctx.role === "client" && ctx.clientId !== null
          ? and(eq(users.role, "client"), eq(users.clientId, ctx.clientId))
          : and(eq(users.role, "admin"), isNull(users.clientId));
      firstOrNotFound(
        await db
          .update(users)
          .set({ locale })
          .where(and(eq(users.id, ctx.userId), owner))
          .returning({ id: users.id }),
        "utilisateur",
      );
      return locale;
    },

    /**
     * Équipe Tevee (T15c3) : restaurants des comptes limités d'un client
     * (identifiant du compte → restaurants, triés par nom). Un compte absent
     * n'a aucune ligne (non limité, ou limité à aucun restaurant).
     */
    async restaurantAccessByUser(ctx: AccessContext, clientId: string): Promise<Map<string, string[]>> {
      const scope = requireAdmin(ctx);
      assertIdentifier(clientId, "client");
      const rows = await db
        .select({ userId: userRestaurants.userId, restaurantId: userRestaurants.restaurantId })
        .from(userRestaurants)
        .innerJoin(restaurants, eq(restaurants.id, userRestaurants.restaurantId))
        .where(and(eq(userRestaurants.clientId, clientId), scopeCondition(scope, userRestaurants.clientId)))
        .orderBy(asc(restaurants.name), asc(restaurants.id));
      const byUser = new Map<string, string[]>();
      for (const row of rows) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.restaurantId]);
      return byUser;
    },

    /**
     * Équipe Tevee hors espace (T201) : comptes de ce client qui ont un mot de
     * passe (l'aide du changement d'adresse sur sa fiche en dépend). Jamais
     * l'empreinte elle-même.
     */
    async withPasswordOf(ctx: AccessContext, clientId: string): Promise<Set<string>> {
      requireGlobalAdmin(ctx);
      assertIdentifier(clientId, "client");
      const rows = await db
        .select({ id: users.id })
        .from(users)
        .innerJoin(accounts, and(eq(accounts.providerId, "credential"), eq(accounts.accountId, users.id)))
        .where(and(eq(users.clientId, clientId), isNotNull(accounts.password)));
      return new Set(rows.map((r) => r.id));
    },

    /** Équipe Tevee seulement. Créer un admin : admin global seulement. */
    async create(ctx: AccessContext, input: UserCreate): Promise<User> {
      const scope = requireAdmin(ctx);
      assertOnlyFields(input, ["id", "email", "name", "role", "clientId", "active"]);
      assertNoForbiddenCharacters(input, USER_TEXT_ERRORS);
      let clientId: string | null;
      if (input.role === "admin") {
        requireGlobalAdmin(ctx);
        if (input.clientId) {
          throw new ValidationError("Un administrateur n'est rattaché à aucun client.");
        }
        clientId = null;
      } else if (input.role === "client") {
        clientId = ownerForCreate(scope, input.clientId, { nullable: false });
      } else {
        throw new ValidationError("Rôle inconnu.");
      }
      const values = { ...input, email: normalizeEmail(input.email), clientId };
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(users).values(values).returning();
        await writeAudit(tx, ctx, {
          action: "user.create",
          targetType: "user",
          targetId: row!.id,
          clientId,
          details: { email: row!.email, role: row!.role },
        });
        return row!;
      });
    },

    /**
     * Équipe Tevee hors espace : crée un utilisateur CLIENT et son moyen de
     * connexion (mot de passe DÉJÀ HACHÉ par better-auth), dans une seule
     * transaction. Le client doit exister et être actif ; l'e-mail doit être
     * libre (insensible à la casse). Le journal d'audit ne reçoit ni le mot de
     * passe ni son empreinte.
     */
    async createClientUserWithPasswordHash(
      ctx: AccessContext,
      input: { email: string; name: string; clientId: string },
      passwordHash: string,
      options: { restaurantIds?: readonly string[] } = {},
    ): Promise<User> {
      requireGlobalAdmin(ctx);
      if (typeof passwordHash !== "string" || passwordHash === "") {
        throw new ValidationError("Mot de passe manquant.");
      }
      return createClientUserRow(ctx, input, { passwordHash }, options);
    },

    /**
     * Équipe Tevee hors espace (T107a) : crée un utilisateur CLIENT SANS mot
     * de passe (aucune connexion possible avant d'avoir accepté l'invitation)
     * et sa première invitation (jeton haché, lien chiffré pour le worker),
     * dans une seule transaction, mêmes règles que la création avec mot de
     * passe. Le journal d'audit ne reçoit ni le jeton ni son empreinte.
     */
    async createInvitedClientUser(
      ctx: AccessContext,
      input: { email: string; name: string; clientId: string },
      invitation: InvitationSeed,
      options: { restaurantIds?: readonly string[]; locale?: Locale } = {},
    ): Promise<User> {
      return createClientUserRow(ctx, input, { invitation }, options);
    },

    /**
     * Équipe Tevee hors espace (T52) : remplace le mot de passe d'un
     * utilisateur ACTIF de CE client par un autre, DÉJÀ HACHÉ par better-auth,
     * et ferme toutes ses sessions. Tout ou rien (une transaction, journal
     * compris). Compte de l'équipe Tevee ou d'un autre client : introuvable.
     * Le journal ne reçoit ni le mot de passe ni son empreinte. Ses
     * invitations pas encore acceptées sont fermées (T107b1).
     */
    async resetClientUserPasswordHash(
      ctx: AccessContext,
      target: { clientId: string; userId: string },
      passwordHash: string,
    ): Promise<User> {
      requireGlobalAdmin(ctx);
      assertIdentifier(target.clientId, "utilisateur");
      assertIdentifier(target.userId, "utilisateur");
      if (typeof passwordHash !== "string" || passwordHash === "") {
        throw new ValidationError("Mot de passe manquant.");
      }
      return db.transaction(async (tx) => {
        const [client] = await tx
          .select({ active: clients.active })
          .from(clients)
          .where(eq(clients.id, target.clientId))
          .for("share");
        // Verrou : deux demandes simultanées, ou une désactivation, passent l'une après l'autre.
        const [user] = await tx
          .select()
          .from(users)
          .where(and(eq(users.id, target.userId), eq(users.clientId, target.clientId), eq(users.role, "client")))
          .for("update");
        if (!client || !user) throw new NotFoundError("utilisateur");
        if (!client.active) throw new ValidationError({ key: "admin.error.clientInactivePassword" });
        if (!user.active) throw new ValidationError({ key: "admin.error.userInactivePassword" });
        await storePasswordHash(tx, user.id, passwordHash);
        // T107b1 : une invitation pas encore acceptée ne doit plus partir ni
        // servir (son lien écraserait le mot de passe donné ici). Même ordre de
        // verrous que resendInvitation : client, utilisateur, puis invitations.
        await tx
          .update(invitations)
          .set({ replacedAt: sql`now()`, linkCiphertext: null })
          .where(and(eq(invitations.userId, user.id), isNull(invitations.replacedAt), isNull(invitations.usedAt)));
        await writeAudit(tx, ctx, {
          action: "user.password_reset",
          targetType: "user",
          targetId: user.id,
          clientId: target.clientId,
          details: { email: user.email, via: "admin" },
        });
        return user;
      });
    },

    /**
     * Commerçant CONNECTÉ (T67) : remplace SON mot de passe (la ligne de
     * `ctx.userId`, jamais un identifiant reçu) par un autre, DÉJÀ HACHÉ, et
     * ferme ses autres sessions ; `sessionId`, celle de la demande, reste.
     * Tout ou rien (une transaction, journal compris). Équipe Tevee : refusé,
     * même dans l'espace d'un client. `expectedHash` : empreinte avec laquelle
     * le mot de passe actuel vient d'être vérifié.
     * Renvoie « stale » si l'empreinte a changé depuis, « signedOut » si la
     * session est fermée ou si le compte ou le client est désactivé : rien
     * n'est alors changé.
     */
    async changeOwnPasswordHash(
      ctx: AccessContext,
      input: { sessionId: string; expectedHash: string; newHash: string },
    ): Promise<"changed" | "stale" | "signedOut"> {
      const clientId = ownClientId(ctx);
      if (typeof input.newHash !== "string" || input.newHash === "") throw new ValidationError("Mot de passe manquant.");
      return db.transaction(async (tx) => {
        // Même ordre de verrous que `resetClientUserPasswordHash` : client, puis utilisateur.
        const [client] = await tx
          .select({ active: clients.active })
          .from(clients)
          .where(eq(clients.id, clientId))
          .for("share");
        const [user] = await tx
          .select()
          .from(users)
          .where(and(eq(users.id, ctx.userId), eq(users.clientId, clientId), eq(users.role, "client")))
          .for("update");
        if (!client?.active || !user?.active) return "signedOut";
        const [session] = await tx
          .select({ id: sessions.id })
          .from(sessions)
          .where(and(eq(sessions.id, input.sessionId), eq(sessions.userId, user.id)));
        if (!session) return "signedOut";
        if ((await readPasswordHash(tx, user.id)) !== input.expectedHash) return "stale";
        await storePasswordHash(tx, user.id, input.newHash, { keepSessionId: session.id });
        await writeAudit(tx, ctx, {
          action: "user.password_change",
          targetType: "user",
          targetId: user.id,
          clientId,
          details: { email: user.email, via: "self" },
        });
        return "changed";
      });
    },

    /** La personne connectée a-t-elle changé SON mot de passe dans ce délai (T67, horloge de la base) ? */
    async hasJustChangedOwnPassword(ctx: AccessContext, withinMs: number): Promise<boolean> {
      ownClientId(ctx);
      const [row] = await db
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.action, "user.password_change"),
            eq(auditLog.targetId, ctx.userId),
            eq(auditLog.actorUserId, ctx.userId),
            gt(auditLog.createdAt, sql`now() - ${withinMs} * interval '1 millisecond'`),
          ),
        )
        .limit(1);
      return row !== undefined;
    },

    /**
     * Équipe Tevee hors espace (T151a) : remplace l'adresse e-mail d'un compte
     * (commerçant ou équipe Tevee, actif ou désactivé), dans une transaction :
     * - `email` : déjà nettoyée et vérifiée par l'appelant (`parseUserEmail`) ;
     *   même adresse qu'avant → `admin.error.emailUnchanged`, rien n'est écrit ;
     *   adresse d'un autre compte → `admin.error.emailTaken`, tranché par
     *   l'index unique `lower(email)` (deux changements simultanés vers la même
     *   adresse : un seul passe) ;
     * - son propre compte : `ownPasswordHash` = empreinte avec laquelle le mot
     *   de passe actuel vient d'être vérifié ; changée depuis (ou absente) → refus ;
     * - mot de passe inchangé ; sessions du compte fermées, sauf `keepSessionId`
     *   quand c'est son propre compte (la session de la demande) ;
     * - invitation encore valable (ni acceptée, ni remplacée, ni expirée, compte
     *   sans mot de passe) → fermée, et une nouvelle (`invitation`) part vers
     *   la nouvelle adresse ;
     * - `notices` : un e-mail d'information mis en file pour l'ancienne et la
     *   nouvelle adresse (envoyés par le worker) ; pas pour la nouvelle quand
     *   une invitation y repart (l'invitation suffit) ;
     * - une ligne d'audit `user.email_change` (ancienne → nouvelle adresse).
     * Rend aussi `hasPassword` (le compte a un mot de passe) et `clientActive`
     * (client du compte actif ; vrai pour l'équipe Tevee), lus pour la page (T151b),
     * et `invited` (au moins une invitation, même expirée, avant le changement ;
     * T201 : « jamais invité » a son propre message).
     * Compte inexistant : NotFoundError (message neutre).
     */
    async changeEmail(
      ctx: AccessContext,
      input: { userId: string; email: string; ownPasswordHash?: string; keepSessionId?: string },
      extras: { invitation: InvitationSeed; notices: boolean },
    ): Promise<{ user: User; oldEmail: string; invitationId: string | null; hasPassword: boolean; clientActive: boolean; invited: boolean }> {
      requireGlobalAdmin(ctx);
      assertIdentifier(input.userId, "utilisateur");
      const email = normalizeEmail(input.email);
      if (email === "" || hasForbiddenCharacters(email)) throw new ValidationError({ key: "admin.error.emailInvalid" });
      const self = input.userId === ctx.userId;
      try {
        return await db.transaction(async (tx) => {
          // Ordre des verrous : utilisateur, puis invitations (sous-suite de
          // celui de resendInvitation / acceptInvitation : pas d'interblocage).
          const [user] = await tx.select().from(users).where(eq(users.id, input.userId)).for("update");
          if (!user) throw new NotFoundError("utilisateur");
          if (normalizeEmail(user.email) === email) throw new ValidationError({ key: "admin.error.emailUnchanged" });
          const passwordHash = await readPasswordHash(tx, user.id);
          if (self && (input.ownPasswordHash === undefined || passwordHash === null || passwordHash !== input.ownPasswordHash)) {
            throw new ValidationError({ key: "admin.error.emailChangePasswordWrong" });
          }
          const [row] = await tx.update(users).set({ email }).where(eq(users.id, user.id)).returning();
          const keep = self && typeof input.keepSessionId === "string" && input.keepSessionId !== "" ? input.keepSessionId : null;
          await tx.delete(sessions).where(and(eq(sessions.userId, user.id), keep === null ? undefined : ne(sessions.id, keep)));
          let invitationId: string | null = null;
          // T201 : une invitation (même expirée, remplacée ou acceptée) existait-elle ?
          const invited =
            (await tx.select({ id: invitations.id }).from(invitations).where(eq(invitations.userId, user.id)).limit(1)).length > 0;
          // T152a : aussi un membre de l'équipe Tevee invité (aucun client).
          if (passwordHash === null) {
            const open = await tx
              .select({ id: invitations.id })
              .from(invitations)
              .where(
                and(
                  eq(invitations.userId, user.id),
                  isNull(invitations.usedAt),
                  isNull(invitations.replacedAt),
                  sql`${invitations.expiresAt} > now()`,
                ),
              )
              .limit(1);
            if (open.length > 0) {
              // L'ancien lien (parti, ou en file, vers l'ancienne adresse) ne marche plus.
              await tx
                .update(invitations)
                .set({ replacedAt: sql`now()`, linkCiphertext: null })
                .where(and(eq(invitations.userId, user.id), isNull(invitations.replacedAt), isNull(invitations.usedAt)));
              await insertInvitation(
                tx,
                ctx,
                { userId: user.id, clientId: user.clientId, email },
                extras.invitation,
                user.clientId === null ? "team.invite_resend" : "invitation.resend",
              );
              invitationId = extras.invitation.id;
            }
          }
          if (extras.notices) {
            // Tour 2 : une invitation repart vers la nouvelle adresse → elle suffit
            // (pas d'information « nouvelle adresse » qui parlerait d'un mot de passe
            // que la personne n'a pas encore). Compte sans mot de passe : l'information
            // à l'ancienne adresse n'en parle pas non plus.
            const hasPassword = passwordHash !== null;
            await tx.insert(emailChangeNotices).values([
              { userId: user.id, kind: "old", toEmail: normalizeEmail(user.email), hasPassword },
              ...(invitationId === null ? [{ userId: user.id, kind: "new" as const, toEmail: email, hasPassword }] : []),
            ]);
          }
          await writeAudit(tx, ctx, {
            action: "user.email_change",
            targetType: "user",
            targetId: user.id,
            clientId: user.clientId,
            details: {
              oldEmail: user.email,
              newEmail: email,
              ownAccount: self,
              ...(invitationId === null ? {} : { invitationId }),
            },
          });
          // Client désactivé : le worker n'envoie pas l'invitation (T151b, message juste).
          const [client] =
            user.clientId === null ? [] : await tx.select({ active: clients.active }).from(clients).where(eq(clients.id, user.clientId));
          const clientActive = client?.active ?? true;
          return { user: row!, oldEmail: user.email, invitationId, hasPassword: passwordHash !== null, clientActive, invited };
        });
      } catch (error) {
        // Adresse prise entre-temps (ou par un autre changement simultané) : l'index unique tranche.
        if (isUniqueViolation(error, "users_email_lower_idx")) throw new ValidationError({ key: "admin.error.emailTaken" });
        throw error;
      }
    },

    /** Le rôle et le client d'un utilisateur ne changent jamais ici. */
    async update(ctx: AccessContext, id: string, patch: UserUpdate): Promise<User> {
      return db.transaction(async (tx) => {
        const existing = await findVisible(tx, ctx, id);
        const scope = requireAdmin(ctx);
        assertOnlyFields(patch, ["email", "name", "active"]);
        assertNoForbiddenCharacters(patch, USER_TEXT_ERRORS);
        const values = patch.email ? { ...patch, email: normalizeEmail(patch.email) } : patch;
        const row = firstOrNotFound(
          await tx
            .update(users)
            .set(values)
            .where(and(eq(users.id, id), scopeCondition(scope, users.clientId)))
            .returning(),
          "utilisateur",
        );
        await writeAudit(tx, ctx, {
          action: "user.update",
          targetType: "user",
          targetId: id,
          clientId: existing.clientId,
          details: { ...values },
        });
        return row;
      });
    },

    /**
     * Équipe Tevee (admin global ou dans l'espace du client) : règle les
     * restaurants d'un compte client (T15c1). `limited: false` = franchisé,
     * voit tout son client (la liste est vidée) ; `limited: true` = gérant,
     * ne voit que `restaurantIds` (liste vide = aucun écran). Chaque
     * restaurant doit être du client de l'utilisateur (sinon introuvable).
     * Liste remplacée en une transaction, une ligne de journal. Effet au
     * prochain chargement de page du compte (relu à chaque requête).
     */
    async setRestaurantAccess(
      ctx: AccessContext,
      id: string,
      access: { limited: boolean; restaurantIds: readonly string[] },
    ): Promise<{ user: User; restaurantIds: string[] }> {
      requireAdmin(ctx);
      assertIdentifier(id, "utilisateur");
      if (!access || typeof access.limited !== "boolean" || !Array.isArray(access.restaurantIds)) {
        throw new ValidationError({ key: "admin.error.restaurantSettingInvalid" });
      }
      for (const rid of access.restaurantIds) assertIdentifier(rid, "restaurant");
      // Reprise T15c1 : une liste avec un compte non limité est une erreur de l'appelant (jamais ignorée).
      if (!access.limited && access.restaurantIds.length > 0) {
        throw new ValidationError("Un compte non limité ne peut pas avoir de liste de restaurants.");
      }
      const wanted = access.limited ? [...new Set(access.restaurantIds)] : [];
      return db.transaction(async (tx) => {
        const scope = resolveScope(ctx);
        const [existing] = await tx
          .select()
          .from(users)
          .where(and(eq(users.id, id), scopeCondition(scope, users.clientId)))
          .for("update");
        if (!existing) throw new NotFoundError("utilisateur");
        if (existing.role !== "client" || existing.clientId === null) {
          throw new ValidationError("Seul un compte client peut être limité à des restaurants.");
        }
        const user = { id, email: existing.email, clientId: existing.clientId };
        const row = await applyRestaurantAccess(tx, ctx, user, access.limited, wanted);
        return { user: row, restaurantIds: wanted };
      });
    },

    /** On désactive plutôt que de supprimer ; la base refuse si l'utilisateur a un historique. */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisible(tx, ctx, id);
        const scope = requireAdmin(ctx);
        firstOrNotFound(
          await tx
            .delete(users)
            .where(and(eq(users.id, id), scopeCondition(scope, users.clientId)))
            .returning(),
          "utilisateur",
        );
        await writeAudit(tx, ctx, {
          action: "user.delete",
          targetType: "user",
          targetId: id,
          clientId: existing.clientId,
          details: { email: existing.email },
        });
      });
    },
  };

  async function createClientUserRow(
    ctx: AccessContext,
    input: { email: string; name: string; clientId: string },
    credential: { passwordHash: string } | { invitation: InvitationSeed },
    options: { restaurantIds?: readonly string[]; locale?: Locale },
  ): Promise<User> {
    requireGlobalAdmin(ctx);
    assertOnlyFields(input, ["email", "name", "clientId"]);
    assertIdentifier(input.clientId, "client");
    // Gérant (T15c3) : compte limité à ces restaurants dès sa création.
    // Entrée forgée (chaîne, nombre, objet) : refusée AVANT toute lecture (`new Set` découperait une chaîne).
    const forced = options.restaurantIds;
    if (forced !== undefined && (!Array.isArray(forced) || forced.length === 0)) {
      throw new ValidationError({ key: "admin.error.checkRestaurant" });
    }
    const limitedTo = forced === undefined ? null : [...new Set(forced)];
    if (limitedTo !== null) {
      for (const rid of limitedTo) assertIdentifier(rid, "restaurant");
    }
    const locale = options.locale ?? "fr";
    if (!isLocale(locale)) throw new ValidationError("Langue inconnue.");
    const email = normalizeEmail(input.email);
    const name = input.name.trim();
    if (hasForbiddenCharacters(email)) throw new ValidationError({ key: "admin.error.emailInvalid" });
    if (hasForbiddenCharacters(name)) throw new ValidationError({ key: "admin.error.userNameInvalid" });
    try {
      return await db.transaction(async (tx) => {
        const [client] = await tx
          .select({ active: clients.active })
          .from(clients)
          .where(eq(clients.id, input.clientId))
          .for("share");
        if (!client) throw new NotFoundError("client");
        if (!client.active) {
          throw new ValidationError({ key: "admin.error.clientInactiveUser" });
        }
        const [taken] = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(sql`lower(${users.email})`, email))
          .limit(1);
        if (taken) throw new ValidationError({ key: "admin.error.emailTaken" });
        const [row] = await tx
          .insert(users)
          .values({ email, name, role: "client", clientId: input.clientId, locale })
          .returning();
        if ("passwordHash" in credential) {
          await hidingDbError(() =>
            tx
              .insert(accounts)
              .values({ userId: row!.id, accountId: row!.id, providerId: "credential", password: credential.passwordHash }),
          );
        }
        await writeAudit(tx, ctx, {
          action: "user.create",
          targetType: "user",
          targetId: row!.id,
          clientId: input.clientId,
          details: { email: row!.email, role: "client", via: "passwordHash" in credential ? "admin" : "invitation" },
        });
        if ("invitation" in credential) {
          await insertInvitation(tx, ctx, { userId: row!.id, clientId: input.clientId, email: row!.email }, credential.invitation, "invitation.create");
        }
        // Même transaction : jamais un compte créé avec accès à tout s'il devait être limité.
        if (limitedTo !== null) {
          return applyRestaurantAccess(tx, ctx, { id: row!.id, email: row!.email, clientId: input.clientId }, true, limitedTo);
        }
        return row!;
      });
    } catch (error) {
      // Deux créations simultanées de la même adresse : l'index unique tranche.
      // T157 : seulement cet index (un doublon d'invitation n'est pas une adresse prise).
      if (isUniqueViolation(error, "users_email_lower_idx")) throw new ValidationError({ key: "admin.error.emailTaken" });
      throw error;
    }
  }
}

/** Invitation à enregistrer : identifiant tiré d'avance (données associées du lien chiffré), empreinte du jeton, lien chiffré. */
export interface InvitationSeed {
  id: string;
  tokenHash: string;
  linkCiphertext: string;
}

/** Erreur neutre d'une invitation qui n'a pas pu être enregistrée (T157) : ni empreinte ni lien chiffré. */
export const INVITATION_WRITE_FAILED = "Enregistrement de l'invitation impossible\u00a0: erreur de la base de données.";

/** Actions d'audit d'une invitation : commerçant (T107a) ou membre de l'équipe Tevee (T152a). */
export type InvitationAuditAction = "invitation.create" | "invitation.resend" | "team.invite" | "team.invite_resend";

/**
 * Enregistre une invitation (expiration = maintenant + 72 h, horloge de la
 * base) et l'écrit dans l'audit SANS le jeton ni son empreinte. À appeler
 * dans une transaction. `clientId` nul : membre de l'équipe Tevee (compte
 * admin, T152a) ; la base refuse une invitation dont le rôle ou le client ne
 * sont pas ceux du compte.
 */
export async function insertInvitation(
  tx: Executor,
  ctx: AccessContext,
  user: { userId: string; clientId: string | null; email: string },
  seed: InvitationSeed,
  action: InvitationAuditAction,
): Promise<void> {
  // T157 : l'erreur de la base (valeurs envoyées, ligne refusée) contiendrait
  // l'empreinte du jeton et le lien chiffré → erreur neutre, code gardé.
  await hidingDbError(
    () =>
      tx.insert(invitations).values({
        id: seed.id,
        userId: user.userId,
        clientId: user.clientId,
        userRole: user.clientId === null ? "admin" : "client",
        tokenHash: seed.tokenHash,
        linkCiphertext: seed.linkCiphertext,
        expiresAt: sql`now() + ${INVITATION_VALIDITY_HOURS} * interval '1 hour'`,
        emailNextAttemptAt: sql`now()`,
      }),
    { message: INVITATION_WRITE_FAILED, keepConstraint: true },
  );
  await writeAudit(tx, ctx, {
    action,
    targetType: "user",
    targetId: user.userId,
    clientId: user.clientId,
    details: { email: user.email, invitationId: seed.id },
  });
}
