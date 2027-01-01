// Invitations des commerçants par e-mail (T107a, moteur ; écrans : T107b).
//
// - Créer (équipe Tevee hors espace) : compte client SANS mot de passe + une
//   invitation. Le lien n'est jamais rendu à l'admin : c'est l'e-mail, envoyé
//   par le worker (src/worker/invitations.ts), qui le porte.
// - Renvoyer : nouvelle invitation, l'ancienne marquée remplacée (son lien ne
//   marche plus) ; refusé si l'invitation a déjà été acceptée, ou sans SMTP.
// - Lire un lien (page publique) : valide (nom et e-mail affichables) ou une
//   raison, sans jamais dire si une adresse existe pour un jeton inconnu.
// - Accepter : le mot de passe choisi (règles de passwords.ts) est enregistré
//   par une seule écriture conditionnelle : un lien ne sert qu'une fois, même
//   envoyé deux fois en même temps.
// T152a : la page du lien sert aussi aux membres de l'équipe Tevee (invitation
// sans client, compte admin ; créée et renvoyée par ./team.ts) ; après
// l'acceptation, la connexion mène à /admin.
// Le jeton en clair n'est écrit ni en base, ni dans l'audit, ni dans un
// journal, ni dans un message d'erreur. Toutes les dates viennent de
// l'horloge de la base (`now()`).
import "server-only";
import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { isLocale, translate, type Locale } from "@/i18n";
import type { Database } from "@/server/db";
import { accounts, clients, invitations, serviceState, users } from "@/server/db/schema";
import { writeAudit } from "./audit";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, type Auth } from "./better-auth";
import { assertIdentifier, requireGlobalAdmin, type AccessContext, type Executor } from "./context";
import { NotFoundError, ValidationError } from "./errors";
import { generateInvitationToken, hashInvitationToken, isInvitationTokenShape, sealInvitationToken } from "./invitation-token";
import { readPasswordHash, storePasswordHash } from "./password-storage";
import { hashPassword, passwordProblem } from "./passwords";
import { insertInvitation, usersRepository, type InvitationSeed, type User } from "./repositories/users";
import { parseNewClientUser } from "./session";

export type InvitationLinkState =
  /** `team` (T202) : présent, et vrai, seulement pour un membre de l'équipe Tevee (invitation sans client). */
  | { state: "valide"; name: string; email: string; locale: Locale; team?: true }
  | { state: "expiree" | "utilisee" | "remplacee" | "inconnue" };

export type AcceptInvitationResult =
  | { ok: true; userId: string; email: string }
  | { ok: false; reason: "expiree" | "utilisee" | "remplacee" | "inconnue" }
  | { ok: false; reason: "password"; field: "new" | "confirm"; message: string };

/** L'envoi des invitations est-il possible (réglage SMTP vu par le worker, T12) ? */
export type InvitationEmailAvailability =
  | { canSend: true }
  | { canSend: false; reason: "off" | "unknown"; message: string };

/** Textes pour l'équipe Tevee (T107b les affiche ; l'ancienne création reste proposée). */
export const INVITATION_EMAIL_OFF =
  "L'envoi d'e-mails n'est pas réglé sur le serveur\u00a0: l'invitation ne peut pas partir. Créez le compte avec un mot de passe initial.";
export const INVITATION_EMAIL_UNKNOWN =
  "Le programme de fond n'a pas encore indiqué si l'envoi d'e-mails est réglé\u00a0: l'invitation ne peut pas partir pour l'instant. Créez le compte avec un mot de passe initial.";

/** Réglage SMTP noté par le worker (`service_state.email_enabled`, T66). Lisible aussi dans une transaction (T159). */
export async function readEmailAvailability(db: Executor): Promise<InvitationEmailAvailability> {
  const [row] = await db.select({ enabled: serviceState.emailEnabled }).from(serviceState).where(eq(serviceState.id, 1));
  if (row?.enabled === true) return { canSend: true };
  if (row?.enabled === false) return { canSend: false, reason: "off", message: INVITATION_EMAIL_OFF };
  return { canSend: false, reason: "unknown", message: INVITATION_EMAIL_UNKNOWN };
}

/**
 * T107b1 : SMTP non réglé (ou pas encore vu par le worker) → refus, à appeler
 * AVANT toute écriture (aussi pour l'équipe, T152a). Pour un renvoi (T159) :
 * après les contrôles d'état (compte, invitation, déjà acceptée, mot de passe
 * posé), dans la transaction, pour que l'admin lise la vraie raison du refus.
 */
export async function requireEmailSending(db: Executor): Promise<void> {
  const availability = await readEmailAvailability(db);
  if (!availability.canSend) {
    throw new ValidationError({
      key: availability.reason === "off" ? "admin.error.invitationEmailOff" : "admin.error.invitationEmailUnknown",
    });
  }
}

/** Nouveau jeton, son empreinte et le lien chiffré pour une nouvelle invitation. Le jeton en clair n'en sort pas. */
export function newInvitationSeed(secret: string): InvitationSeed {
  const id = randomUUID();
  const token = generateInvitationToken();
  return { id, tokenHash: hashInvitationToken(token), linkCiphertext: sealInvitationToken(secret, id, token) };
}

export function createInvitationService(deps: { db: Database; auth: Auth; secret: string }) {
  const { db, auth, secret } = deps;
  const seed = () => newInvitationSeed(secret);

  return {
    /** Équipe Tevee hors espace : l'envoi d'une invitation est-il possible ? */
    async emailAvailability(ctx: AccessContext): Promise<InvitationEmailAvailability> {
      requireGlobalAdmin(ctx);
      return readEmailAvailability(db);
    },

    /**
     * Équipe Tevee hors espace : crée le compte (sans mot de passe) et
     * l'invitation ; l'e-mail est mis en file pour le worker. `locale` :
     * langue de l'e-mail et du compte (français par défaut).
     */
    async createInvitation(
      ctx: AccessContext,
      input: { clientId: unknown; email: unknown; name: unknown; restaurantIds?: unknown; locale?: unknown },
    ): Promise<{ user: User; invitationId: string }> {
      requireGlobalAdmin(ctx);
      const { email, name, clientId, restaurantIds } = parseNewClientUser(input);
      // T107b1 : SMTP non réglé (ou pas encore vu par le worker) → rien n'est créé.
      await requireEmailSending(db);
      const locale = input.locale === undefined ? "fr" : input.locale;
      if (!isLocale(locale)) throw new ValidationError("Langue inconnue.");
      const invitation = seed();
      const user = await usersRepository(db).createInvitedClientUser(
        ctx,
        { email, name, clientId },
        invitation,
        restaurantIds === undefined ? { locale } : { restaurantIds, locale },
      );
      return { user, invitationId: invitation.id };
    },

    /**
     * Équipe Tevee hors espace : nouveau lien pour un utilisateur ACTIF de CE
     * client qui n'a pas encore accepté. Les liens précédents ne marchent
     * plus (et leurs e-mails pas encore partis ne partiront pas). SMTP non
     * réglé : refusé avant toute écriture, l'ancien lien reste valable (T107b1) ;
     * contrôlé APRÈS les refus d'état (T159), qui gardent leur propre message.
     */
    async resendInvitation(ctx: AccessContext, input: { clientId: unknown; userId: unknown }): Promise<{ invitationId: string }> {
      requireGlobalAdmin(ctx);
      const clientId = typeof input.clientId === "string" ? input.clientId : "";
      const userId = typeof input.userId === "string" ? input.userId : "";
      assertIdentifier(clientId, "client");
      assertIdentifier(userId, "utilisateur");
      const invitation = seed();
      await db.transaction(async (tx) => {
        // Ordre des verrous (le même dans acceptInvitation, sinon interblocage) :
        // client (partagé), puis utilisateur, puis invitations.
        const [client] = await tx.select({ active: clients.active }).from(clients).where(eq(clients.id, clientId)).for("share");
        const [user] = await tx
          .select()
          .from(users)
          .where(and(eq(users.id, userId), eq(users.clientId, clientId), eq(users.role, "client")))
          .for("update");
        if (!client || !user) throw new NotFoundError("utilisateur");
        if (!client.active) throw new ValidationError({ key: "admin.error.clientInactiveUser" });
        if (!user.active) throw new ValidationError({ key: "admin.error.invitationUserInactive" });
        const [latest] = await tx
          .select({ id: invitations.id })
          .from(invitations)
          .where(eq(invitations.userId, user.id))
          .orderBy(desc(invitations.createdAt))
          .limit(1);
        if (!latest) throw new NotFoundError("invitation", { key: "admin.error.invitationNotFound" });
        const [accepted] = await tx
          .select({ id: invitations.id })
          .from(invitations)
          .where(and(eq(invitations.userId, user.id), sql`${invitations.usedAt} IS NOT NULL`))
          .limit(1);
        // Déjà acceptée, ou mot de passe posé autrement (mot de passe initial) : plus
        // rien à inviter. Chaque cas a son message (T111) : sans invitation acceptée,
        // seul « Nouveau mot de passe » a pu poser le mot de passe.
        if (accepted) throw new ValidationError({ key: "admin.error.invitationAccepted" });
        if ((await readPasswordHash(tx, user.id)) !== null) {
          throw new ValidationError({ key: "admin.error.invitationClosedByPassword" });
        }
        // T107b1 : sans SMTP, le nouveau lien ne partirait jamais et l'ancien serait
        // cassé → refus AVANT la première écriture (rien n'est fermé ni créé). T159 :
        // après les contrôles d'état, pour que l'admin lise la vraie raison.
        await requireEmailSending(tx);
        await tx
          .update(invitations)
          .set({ replacedAt: sql`now()`, linkCiphertext: null })
          .where(and(eq(invitations.userId, user.id), isNull(invitations.replacedAt), isNull(invitations.usedAt)));
        await insertInvitation(tx, ctx, { userId: user.id, clientId, email: user.email }, invitation, "invitation.resend");
      });
      return { invitationId: invitation.id };
    },

    /**
     * Équipe Tevee hors espace (T107b1) : toutes les invitations d'un client,
     * la plus récente d'abord, avec leur état pour l'écran de l'admin. Ni le
     * jeton, ni son empreinte, ni le lien chiffré ne sont lus.
     */
    async listInvitations(ctx: AccessContext, clientId: string): Promise<InvitationSummary[]> {
      requireGlobalAdmin(ctx);
      assertIdentifier(clientId, "client");
      const rows = await db
        .select(INVITATION_SUMMARY_FIELDS)
        .from(invitations)
        .where(eq(invitations.clientId, clientId))
        .orderBy(desc(invitations.createdAt), desc(invitations.id));
      return summarizeInvitations(rows);
    },

    /** Page publique : état du lien. Jeton inconnu ou mal formé : « inconnue », rien d'autre. */
    async readLink(token: unknown): Promise<InvitationLinkState> {
      if (!isInvitationTokenShape(token)) return { state: "inconnue" };
      const [row] = await db
        .select({
          usedAt: invitations.usedAt,
          replacedAt: invitations.replacedAt,
          expired: sql<boolean>`${invitations.expiresAt} <= now()`,
          name: users.name,
          email: users.email,
          locale: users.locale,
          userActive: users.active,
          userRole: users.role,
          invitedRole: invitations.userRole,
          clientId: invitations.clientId,
          clientActive: clients.active,
          hasPassword: sql<boolean>`${accounts.password} IS NOT NULL`,
        })
        .from(invitations)
        .innerJoin(users, eq(users.id, invitations.userId))
        // T152a : membre de l'équipe Tevee invité → aucun client.
        .leftJoin(clients, eq(clients.id, invitations.clientId))
        .leftJoin(accounts, and(eq(accounts.providerId, "credential"), eq(accounts.accountId, users.id)))
        .where(eq(invitations.tokenHash, hashInvitationToken(token)));
      return linkState(row);
    },

    /**
     * Page publique : la personne choisit son mot de passe. Un seul succès par
     * lien (écriture conditionnelle `used_at IS NULL`, sous le verrou de l'utilisateur).
     * Ensuite, la page ouvre la session avec `signIn` (même e-mail, même mot
     * de passe), voir docs/decisions.md (T107a).
     */
    async acceptInvitation(input: { token: unknown; password: unknown; confirm: unknown; locale?: Locale }): Promise<AcceptInvitationResult> {
      const locale = input.locale ?? "fr";
      const { token, password, confirm } = input;
      if (!isInvitationTokenShape(token)) return { ok: false, reason: "inconnue" };
      const problem = passwordProblem(password);
      if (typeof password !== "string" || problem === "tooShort") {
        return { ok: false, reason: "password", field: "new", message: translate(locale, "error.password.tooShort", { min: PASSWORD_MIN_LENGTH }) };
      }
      if (problem === "tooLong") {
        return { ok: false, reason: "password", field: "new", message: translate(locale, "error.password.tooLong", { max: PASSWORD_MAX_LENGTH }) };
      }
      if (problem === "tooSimple") {
        return { ok: false, reason: "password", field: "new", message: translate(locale, "error.password.tooSimple") };
      }
      if (confirm !== password) {
        return { ok: false, reason: "password", field: "confirm", message: translate(locale, "error.password.confirmMismatch") };
      }
      const tokenHash = hashInvitationToken(token);
      // Lien inconnu ou déjà fini : réponse sans hacher le mot de passe.
      const before = await this.readLink(token);
      if (before.state !== "valide") return { ok: false, reason: before.state };
      const hash = await hashPassword(auth, password);

      return db.transaction(async (tx): Promise<AcceptInvitationResult> => {
        // Ordre des verrous, le même que resendInvitation (sinon interblocage
        // possible en PostgreSQL) : client (partagé), puis utilisateur, puis
        // seulement l'invitation. La ligne de l'invitation est d'abord lue
        // SANS verrou, juste pour savoir quel client et quel utilisateur verrouiller.
        const [target] = await tx
          .select({ userId: invitations.userId, clientId: invitations.clientId })
          .from(invitations)
          .where(eq(invitations.tokenHash, tokenHash));
        if (!target) return { ok: false, reason: "inconnue" };
        // T152a : invitation d'un membre de l'équipe Tevee (aucun client) →
        // seulement un compte admin, sans client ; sinon, comme avant, un
        // commerçant de CE client actif.
        const teamMember = target.clientId === null;
        const [client] = teamMember
          ? [{ active: true }]
          : await tx.select({ active: clients.active }).from(clients).where(eq(clients.id, target.clientId!)).for("share");
        const [user] = await tx
          .select()
          .from(users)
          .where(
            and(
              eq(users.id, target.userId),
              teamMember ? and(isNull(users.clientId), eq(users.role, "admin")) : and(eq(users.clientId, target.clientId!), eq(users.role, "client")),
            ),
          )
          .for("update");
        // Compte ou commerce désactivé entre-temps : rien n'est écrit.
        if (!client?.active || !user?.active) return { ok: false, reason: "inconnue" };
        // T152a (tour 2) : membre de l'équipe qui a déjà un mot de passe (posé par
        // `create-admin`, par exemple) : l'invitation est fermée, rien n'est écrit.
        if (teamMember && (await readPasswordHash(tx, user.id)) !== null) return { ok: false, reason: "remplacee" };
        // Usage unique : écriture conditionnelle (deux acceptations simultanées
        // attendent toutes deux le verrou de l'utilisateur ; la seconde ne trouve plus de ligne).
        const [taken] = await tx
          .update(invitations)
          .set({ usedAt: sql`now()`, linkCiphertext: null })
          .where(
            and(
              eq(invitations.tokenHash, tokenHash),
              isNull(invitations.usedAt),
              isNull(invitations.replacedAt),
              sql`${invitations.expiresAt} > now()`,
            ),
          )
          .returning({ id: invitations.id });
        if (!taken) {
          const [row] = await tx
            .select({ usedAt: invitations.usedAt, replacedAt: invitations.replacedAt, expired: sql<boolean>`${invitations.expiresAt} <= now()` })
            .from(invitations)
            .where(eq(invitations.tokenHash, tokenHash));
          if (row?.usedAt) return { ok: false, reason: "utilisee" };
          if (row?.replacedAt) return { ok: false, reason: "remplacee" };
          if (row?.expired) return { ok: false, reason: "expiree" };
          return { ok: false, reason: "utilisee" };
        }
        await storePasswordHash(tx, user.id, hash);
        await writeAudit(
          tx,
          { userId: user.id, role: user.role, clientId: target.clientId },
          {
            action: "invitation.accept",
            targetType: "user",
            targetId: user.id,
            clientId: target.clientId,
            details: { email: user.email, invitationId: taken.id },
          },
        );
        return { ok: true, userId: user.id, email: user.email };
      });
    },
  };
}

export type InvitationService = ReturnType<typeof createInvitationService>;

/**
 * Une invitation « en attente d'envoi » depuis plus longtemps que ceci est
 * signalée à l'admin (T107b1) : le worker passe chaque minute, l'e-mail
 * devrait être parti (cas du worker sans BETTER_AUTH_SECRET, ou arrêté).
 */
export const INVITATION_STALE_MINUTES = 15;

/**
 * État d'une invitation vu par l'admin (T107b1). « annulee » : fermée par un
 * mot de passe initial donné avant l'acceptation (aucune invitation plus récente).
 */
export type InvitationAdminState = "envoyee" | "en_attente" | "echec" | "acceptee" | "expiree" | "remplacee" | "annulee";

export interface InvitationSummary {
  id: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
  sentAt: Date | null;
  state: InvitationAdminState;
  /**
   * Message de l'échec d'envoi (définitif, ou dernier essai raté d'une
   * invitation encore en attente), déjà masqué par le worker (jamais le lien).
   */
  error: string | null;
  /**
   * En attente d'envoi depuis plus de INVITATION_STALE_MINUTES minutes sans
   * essai raté ; avec un essai raté (`error` rempli) : nouvel essai prévu en
   * retard de plus de INVITATION_STALE_MINUTES minutes (T111).
   */
  stale: boolean;
}

/**
 * Acceptée et remplacée d'abord (une invitation remplacée garde
 * `emailStatus = "pending"` : on se fie à `replacedAt`), puis l'échec
 * d'envoi (avec son message), le lien expiré, l'envoi.
 */
function invitationState(r: {
  usedAt: Date | null;
  replacedAt: Date | null;
  emailStatus: "pending" | "sending" | "sent" | "failed";
  expired: boolean;
}): InvitationAdminState {
  if (r.usedAt) return "acceptee";
  if (r.replacedAt) return "remplacee";
  if (r.emailStatus === "failed") return "echec";
  if (r.expired) return "expiree";
  if (r.emailStatus === "sent") return "envoyee";
  return "en_attente";
}

/**
 * Colonnes lues pour l'état d'une invitation vu par l'admin (T107b1 ; aussi
 * pour l'équipe Tevee, T152a). Ni le jeton, ni son empreinte, ni le lien chiffré.
 */
export const INVITATION_SUMMARY_FIELDS = {
  id: invitations.id,
  userId: invitations.userId,
  createdAt: invitations.createdAt,
  expiresAt: invitations.expiresAt,
  usedAt: invitations.usedAt,
  replacedAt: invitations.replacedAt,
  emailStatus: invitations.emailStatus,
  emailSentAt: invitations.emailSentAt,
  emailLastError: invitations.emailLastError,
  expired: sql<boolean>`${invitations.expiresAt} <= now()`,
  stale: sql<boolean>`${invitations.createdAt} <= now() - ${sql.raw(`interval '${INVITATION_STALE_MINUTES} minutes'`)}`,
  retryOverdue: sql<boolean>`${invitations.emailNextAttemptAt} < now() - ${sql.raw(`interval '${INVITATION_STALE_MINUTES} minutes'`)}`,
};

type InvitationSummaryRow = {
  id: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
  replacedAt: Date | null;
  emailStatus: "pending" | "sending" | "sent" | "failed";
  emailSentAt: Date | null;
  emailLastError: string | null;
  expired: boolean;
  stale: boolean;
  retryOverdue: boolean;
};

/** Lignes lues avec INVITATION_SUMMARY_FIELDS, la plus récente d'abord → état de chacune pour l'admin. */
export function summarizeInvitations(rows: readonly InvitationSummaryRow[]): InvitationSummary[] {
  const seenUsers = new Set<string>();
  return rows.map((r) => {
    // La plus récente d'un compte, remplacée : aucun renvoi ne l'a suivie,
    // c'est un mot de passe initial qui l'a fermée (T107b1).
    const latest = !seenUsers.has(r.userId);
    seenUsers.add(r.userId);
    const base = invitationState(r);
    const state = base === "remplacee" && latest ? "annulee" : base;
    // Essai raté : la raison est montrée. L'alerte « en attente depuis
    // longtemps » (programme de fond arrêté) n'est donnée que si le nouvel
    // essai prévu a plus de INVITATION_STALE_MINUTES minutes de retard (T111) ;
    // sans essai raté, elle compte depuis la création.
    const retrying = state === "en_attente" && r.emailLastError !== null;
    const waitingTooLong = retrying ? r.retryOverdue === true : r.stale === true;
    return {
      id: r.id,
      userId: r.userId,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      sentAt: r.emailSentAt,
      state,
      error: state === "echec" || retrying ? r.emailLastError : null,
      stale: state === "en_attente" && waitingTooLong,
    };
  });
}

function linkState(
  row:
    | {
        usedAt: Date | null;
        replacedAt: Date | null;
        expired: boolean;
        name: string;
        email: string;
        locale: string;
        userActive: boolean;
        userRole: "admin" | "client";
        invitedRole: "admin" | "client";
        clientId: string | null;
        clientActive: boolean | null;
        hasPassword: boolean;
      }
    | undefined,
): InvitationLinkState {
  // Compte ou commerce désactivé : le lien ne marche plus, comme s'il n'existait pas.
  // T152a : sans client, seul un compte de l'équipe Tevee (admin) est valable.
  const placeOk = row?.clientId === null ? row.userRole === "admin" && row.invitedRole === "admin" : row?.clientActive === true;
  if (!row || !row.userActive || !placeOk) return { state: "inconnue" };
  if (row.usedAt) return { state: "utilisee" };
  if (row.replacedAt) return { state: "remplacee" };
  // T152a (tour 2) : membre de l'équipe qui a déjà un mot de passe → invitation fermée.
  if (row.clientId === null && row.hasPassword) return { state: "remplacee" };
  if (row.expired) return { state: "expiree" };
  const valid = { state: "valide", name: row.name, email: row.email, locale: isLocale(row.locale) ? row.locale : "fr" } as const;
  // T202 : la page du lien a son propre texte pour l'équipe Tevee ; rien d'autre
  // n'est ajouté, et rien ne change pour un commerçant.
  return row.clientId === null ? { ...valid, team: true } : valid;
}
