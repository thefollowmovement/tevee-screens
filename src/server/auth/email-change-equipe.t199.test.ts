// T199 : changement d'adresse d'un membre de l'équipe Tevee (moteur). Un
// membre invité dont l'invitation a expiré, sans mot de passe, doit recevoir
// une nouvelle invitation (`needsInvitation`), comme un commerçant ; rien ne
// change pour un membre avec mot de passe, ni pour une invitation encore
// valable (elle repart vers la nouvelle adresse), ni pour un commerçant.
// Aucune date fixe : l'heure de la base suit l'horloge du test (Date.now), la
// durée d'un lien (72 h) est relative (règle T38 sans objet).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, isNull, sql } from "drizzle-orm";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { invitations, serviceState, sessions, users } from "@/server/db/schema";
import type { AlertMail } from "@/worker/notify";
import { createInvitationSender } from "@/worker/invitations";
import { createAuthFixture, EMAILS, type AuthFixture } from "./auth-test-helpers";
import { createEmailChangeService, type EmailChangeService } from "./email-change";
import { AccessDeniedError } from "./errors";
import { createInvitationService, type InvitationService } from "./invitations";
import { LoginRateLimiter } from "./login-rate-limit";
import { createTeamService, type TeamService } from "./team";

const SECRET = "secret-de-test-adresse-equipe-t199-0123456789";
const APP = "http://localhost:3000";
const PASSWORD = "Choisi-par-le-membre-apres-t199";

let f: AuthFixture;
let service: EmailChangeService;
let team: TeamService;
let links: InvitationService;
let ip = 0;
const nextIp = () => `198.51.100.${((ip += 1) % 250) + 1}`;
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
const adminInSpace = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null, actingAsClientId: f.ids.A });
const clientA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });
const gerantA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A, restaurantIds: [] as string[] });

const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
function fakeMailer() {
  const sent: AlertMail[] = [];
  return {
    sent,
    mailer: {
      async send(mail: AlertMail) {
        sent.push(mail);
        return { rejected: [] };
      },
    },
  };
}
async function smtp(enabled: boolean) {
  await f.handle.db
    .insert(serviceState)
    .values({ id: 1, emailEnabled: enabled })
    .onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: enabled } });
}
async function emailOf(userId: string) {
  const [row] = await f.handle.db.select({ email: users.email, active: users.active }).from(users).where(eq(users.id, userId));
  return row!;
}
async function invitedMember(email = "nina@tevee.example.com") {
  const { user, invitationId } = await team.inviteMember(admin(), { name: "Nina Équipe", email });
  return { user, invitationId };
}
async function expire(userId: string) {
  await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.userId, userId));
}
/** Invitations encore utilisables du compte (ni remplacées, ni acceptées). */
async function openInvitations(userId: string) {
  return f.handle.db
    .select()
    .from(invitations)
    .where(and(eq(invitations.userId, userId), isNull(invitations.replacedAt), isNull(invitations.usedAt)));
}

beforeEach(async () => {
  f = await createAuthFixture();
  service = createEmailChangeService({ db: f.handle.db, auth: f.auth, secret: SECRET, passwordLimiter: new LoginRateLimiter() });
  team = createTeamService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  links = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await smtp(true);
});
afterEach(async () => {
  await f.close();
});

describe("T199 — membre de l'équipe invité, invitation expirée", () => {
  it("adresse changée : il faut une nouvelle invitation ; « Renvoyer l'invitation » l'envoie à la nouvelle adresse et le lien marche", async () => {
    const { user } = await invitedMember();
    await expire(user.id);
    const result = await service.changeEmail(admin(), { userId: user.id, email: "nina.nouvelle@tevee.example.com" });
    expect(result).toMatchObject({ invitation: null, needsInvitation: true, clientActive: true, notices: "queued" });
    expect(result.user).toMatchObject({ role: "admin", clientId: null, email: "nina.nouvelle@tevee.example.com" });
    // Aucune invitation ne repart d'elle-même.
    expect(await openInvitations(user.id)).toHaveLength(1);

    await team.resendInvitation(admin(), { userId: user.id });
    const mail = fakeMailer();
    const sender = createInvitationSender({ config: smtpConfig, mailer: mail.mailer, appUrl: APP, secret: SECRET });
    expect(await sender.run({ db: f.handle.db, logger, now: () => new Date() })).toEqual({ sent: 1, failed: 0 });
    expect(mail.sent.map((m) => m.to)).toEqual([["nina.nouvelle@tevee.example.com"]]);
    const fragment = /\/invitation#([A-Za-z0-9_-]{43})/.exec(mail.sent[0]!.text)![1]!;
    expect(await links.readLink(fragment)).toMatchObject({ state: "valide", email: "nina.nouvelle@tevee.example.com" });
    expect(await links.acceptInvitation({ token: fragment, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true, userId: user.id });
    expect((await f.service.signIn({ email: "nina.nouvelle@tevee.example.com", password: PASSWORD, ip: nextIp() })).ok).toBe(true);
  });

  it("envoi d'e-mails non réglé : il faut aussi une nouvelle invitation, et le renvoi est refusé tant que l'envoi n'est pas réglé", async () => {
    const { user } = await invitedMember();
    await expire(user.id);
    await smtp(false);
    const result = await service.changeEmail(admin(), { userId: user.id, email: "nina.off@tevee.example.com" });
    expect(result).toMatchObject({ invitation: null, needsInvitation: true, notices: "emailOff" });
    await expect(team.resendInvitation(admin(), { userId: user.id })).rejects.toThrow();
    await smtp(true);
    await team.resendInvitation(admin(), { userId: user.id });
    expect(await openInvitations(user.id)).toHaveLength(1);
  });

  it("compte désactivé : il faut une nouvelle invitation, il reste désactivé ; renvoi refusé tant qu'il n'est pas réactivé", async () => {
    const { user } = await invitedMember();
    await expire(user.id);
    await team.deactivateMember(admin(), { userId: user.id });
    const result = await service.changeEmail(admin(), { userId: user.id, email: "nina.off@tevee.example.com" });
    expect(result).toMatchObject({ invitation: null, needsInvitation: true });
    expect(result.user.active).toBe(false);
    expect(await emailOf(user.id)).toEqual({ email: "nina.off@tevee.example.com", active: false });
    await expect(team.resendInvitation(admin(), { userId: user.id })).rejects.toThrow();
    await team.reactivateMember(admin(), { userId: user.id });
    await team.resendInvitation(admin(), { userId: user.id });
  });
});

describe("T199 — rien ne change dans les autres cas", () => {
  it("membre invité, invitation encore valable : elle repart vers la nouvelle adresse (pas de « nouvelle invitation à renvoyer »)", async () => {
    const { user, invitationId } = await invitedMember();
    const result = await service.changeEmail(admin(), { userId: user.id, email: "nina.bis@tevee.example.com" });
    expect(result.invitation).toEqual({ id: expect.any(String), emailSending: true });
    expect(result.invitation!.id).not.toBe(invitationId);
    expect(result.needsInvitation).toBe(false);
    const mail = fakeMailer();
    await createInvitationSender({ config: smtpConfig, mailer: mail.mailer, appUrl: APP, secret: SECRET }).run({
      db: f.handle.db,
      logger,
      now: () => new Date(),
    });
    expect(mail.sent.map((m) => m.to)).toEqual([["nina.bis@tevee.example.com"]]);
  });

  it("membre avec mot de passe : déconnecté, aucune invitation, pas de « nouvelle invitation »", async () => {
    const { user, initialPassword } = await team.createMemberWithInitialPassword(admin(), { name: "Bob Équipe", email: "bob@tevee.example.com" });
    expect((await f.service.signIn({ email: "bob@tevee.example.com", password: initialPassword, ip: nextIp() })).ok).toBe(true);
    const result = await service.changeEmail(admin(), { userId: user.id, email: "bob.nouveau@tevee.example.com" });
    expect(result).toMatchObject({ invitation: null, needsInvitation: false });
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
    expect(await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id))).toEqual([]);
  });

  it("commerçant : invitation expirée → nouvelle invitation à renvoyer ; avec mot de passe → non (comme T151a)", async () => {
    const { user, invitationId } = await links.createInvitation(admin(), { clientId: f.ids.A, email: "invite@comptoir.example.com", name: "Invité" });
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.id, invitationId));
    expect((await service.changeEmail(admin(), { userId: user.id, email: "invite2@comptoir.example.com" })).needsInvitation).toBe(true);
    expect((await service.changeEmail(admin(), { userId: f.ids.userA, email: "a2@comptoir.example.com" })).needsInvitation).toBe(false);
  });
});

describe("T199 — garde : équipe Tevee hors de l'espace d'un client seulement", () => {
  it.each([
    ["compte client", clientA],
    ["gérant", gerantA],
    ["admin dans l'espace d'un client", adminInSpace],
  ])("%s : refusé pour un membre de l'équipe invité, rien ne change", async (_label, ctx) => {
    const { user } = await invitedMember();
    await expire(user.id);
    await expect(service.changeEmail(ctx(), { userId: user.id, email: "pirate@example.com" })).rejects.toBeInstanceOf(AccessDeniedError);
    expect((await emailOf(user.id)).email).toBe("nina@tevee.example.com");
    expect((await emailOf(f.ids.admin)).email).toBe(EMAILS.admin);
  });
});
