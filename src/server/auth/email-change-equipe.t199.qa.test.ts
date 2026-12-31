// T199 (QA) : changement d'adresse d'un membre de l'équipe Tevee dont
// l'invitation a expiré — cas limites du moteur, avec le worker et PGlite.
// - invitation qui expire pile au moment du changement (horloge de la base figée) ;
// - adresse changée deux fois de suite (invitation expirée, puis valable) ;
// - membre sans aucune invitation (base retouchée) ;
// - « admin rattaché à un client » : refusé par la base, rien à traiter ;
// - compte désactivé puis réactivé, envoi non réglé puis réglé : renvoi → e-mail
//   à la NOUVELLE adresse, acceptation, connexion ;
// - parcours complet changement → renvoi → worker → acceptation → connexion ;
// - isolation : compte client, gérant, admin dans l'espace d'un client.
// Aucune date fixe : tout est relatif à Date.now (compatible TEST_AVANCE_JOURS=366).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, isNull, sql } from "drizzle-orm";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { auditLog, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { createEmailChangeNoticeSender } from "@/worker/email-change-notices";
import { createInvitationSender } from "@/worker/invitations";
import type { AlertMail } from "@/worker/notify";
import { createAuthFixture, EMAILS, type AuthFixture } from "./auth-test-helpers";
import { createEmailChangeService, type EmailChangeService } from "./email-change";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { reglerHorlogeBase } from "./horloge-test-helpers";
import { createInvitationService, type InvitationService } from "./invitations";
import { LoginRateLimiter } from "./login-rate-limit";
import { createTeamService, type TeamService } from "./team";

const SECRET = "secret-de-test-qa-adresse-equipe-t199-0123456789";
const APP = "http://localhost:3000";
const PASSWORD = "Choisi-par-le-membre-qa-t199";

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
async function invitedMember(email = "nina@tevee.example.com", locale?: "fr" | "en") {
  return team.inviteMember(admin(), { name: "Nina Équipe", email, ...(locale ? { locale } : {}) });
}
async function expire(userId: string) {
  await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.userId, userId));
}
async function openInvitations(userId: string) {
  return f.handle.db
    .select()
    .from(invitations)
    .where(and(eq(invitations.userId, userId), isNull(invitations.replacedAt), isNull(invitations.usedAt)));
}
async function userRow(userId: string) {
  const [row] = await f.handle.db.select().from(users).where(eq(users.id, userId));
  return row!;
}
/** Passe du worker des invitations : e-mails envoyés (destinataire, lien). */
async function runInvitationWorker() {
  const mail = fakeMailer();
  const sender = createInvitationSender({ config: smtpConfig, mailer: mail.mailer, appUrl: APP, secret: SECRET });
  const result = await sender.run({ db: f.handle.db, logger, now: () => new Date() });
  return {
    result,
    sent: mail.sent,
    tokens: mail.sent.map((m) => /\/invitation#([A-Za-z0-9_-]{43})/.exec(m.text)?.[1] ?? ""),
  };
}
async function runNoticeWorker() {
  const mail = fakeMailer();
  const sender = createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer });
  await sender.run({ db: f.handle.db, logger, now: () => new Date() });
  return mail.sent;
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

describe("T199 QA — invitation qui expire pile au moment du changement", () => {
  it("expiresAt = now() de la base : expirée (needsInvitation, aucune invitation ne repart) ; la page dit « expirée »", async () => {
    const { user } = await invitedMember();
    const instant = Date.now() + 60_000;
    reglerHorlogeBase(f.handle.db, () => instant);
    await f.handle.db.update(invitations).set({ expiresAt: new Date(instant) }).where(eq(invitations.userId, user.id));
    const result = await service.changeEmail(admin(), { userId: user.id, email: "nina.pile@tevee.example.com" });
    expect(result).toMatchObject({ invitation: null, needsInvitation: true });
    const card = (await team.listMembers(admin())).find((m) => m.id === user.id)!;
    expect(card.invitation?.state).toBe("expiree");
    expect(card.hasPassword).toBe(false);
  });

  it("expiresAt = now() + 1 ms : encore valable, elle repart vers la nouvelle adresse (needsInvitation faux)", async () => {
    const { user, invitationId } = await invitedMember();
    const instant = Date.now() + 60_000;
    reglerHorlogeBase(f.handle.db, () => instant);
    await f.handle.db.update(invitations).set({ expiresAt: new Date(instant + 1) }).where(eq(invitations.userId, user.id));
    const result = await service.changeEmail(admin(), { userId: user.id, email: "nina.juste@tevee.example.com" });
    expect(result.needsInvitation).toBe(false);
    expect(result.invitation).toEqual({ id: expect.any(String), emailSending: true });
    expect(result.invitation!.id).not.toBe(invitationId);
  });
});

describe("T199 QA — adresse changée deux fois de suite", () => {
  it("invitation expirée : les deux fois « nouvelle invitation », aucune invitation créée ; le renvoi part vers la DERNIÈRE adresse seulement", async () => {
    const { user } = await invitedMember();
    await expire(user.id);
    const first = await service.changeEmail(admin(), { userId: user.id, email: "nina.1@tevee.example.com" });
    const second = await service.changeEmail(admin(), { userId: user.id, email: "nina.2@tevee.example.com" });
    for (const r of [first, second]) expect(r).toMatchObject({ invitation: null, needsInvitation: true, notices: "queued" });
    expect(second.oldEmail).toBe("nina.1@tevee.example.com");
    expect(await openInvitations(user.id)).toHaveLength(1);
    // Aucune invitation ne part toute seule.
    expect((await runInvitationWorker()).sent).toEqual([]);

    await team.resendInvitation(admin(), { userId: user.id });
    const { sent, tokens } = await runInvitationWorker();
    expect(sent.map((m) => m.to)).toEqual([["nina.2@tevee.example.com"]]);
    expect(await links.readLink(tokens[0]!)).toMatchObject({ state: "valide", email: "nina.2@tevee.example.com" });
  });

  it("invitation valable : la première change repart, la seconde aussi (remplace la première), un seul lien utilisable, vers la dernière adresse", async () => {
    const { user } = await invitedMember();
    const first = await service.changeEmail(admin(), { userId: user.id, email: "nina.a@tevee.example.com" });
    const second = await service.changeEmail(admin(), { userId: user.id, email: "nina.b@tevee.example.com" });
    for (const r of [first, second]) expect(r.needsInvitation).toBe(false);
    expect(second.invitation!.id).not.toBe(first.invitation!.id);
    const open = await openInvitations(user.id);
    expect(open.map((i) => i.id)).toEqual([second.invitation!.id]);
    const { sent } = await runInvitationWorker();
    expect(sent.map((m) => m.to)).toEqual([["nina.b@tevee.example.com"]]);
  });
});

describe("T199 QA — membre sans aucune invitation (base retouchée)", () => {
  it("sans mot de passe ni invitation : needsInvitation vrai ; le renvoi est refusé par « Aucune invitation pour ce compte » (comportement T157)", async () => {
    const { user } = await invitedMember();
    await f.handle.db.delete(invitations).where(eq(invitations.userId, user.id));
    const result = await service.changeEmail(admin(), { userId: user.id, email: "nina.sans@tevee.example.com" });
    expect(result).toMatchObject({ invitation: null, needsInvitation: true });
    const card = (await team.listMembers(admin())).find((m) => m.id === user.id)!;
    expect(card).toMatchObject({ invitation: null, hasPassword: false, active: true });
    const refused = await team.resendInvitation(admin(), { userId: user.id }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(NotFoundError);
    expect((refused as NotFoundError).messageRef).toMatchObject({ key: "admin.error.invitationNotFound" });
    expect(await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id))).toEqual([]);
  });
});

describe("T199 QA — « admin rattaché à un client »", () => {
  it("la base refuse un compte admin avec un client : la règle « admin sans client » couvre tous les admins possibles", async () => {
    const { user } = await invitedMember();
    await expect(f.handle.db.update(users).set({ clientId: f.ids.A }).where(eq(users.id, user.id))).rejects.toThrow();
    expect((await userRow(user.id)).clientId).toBeNull();
  });

  it("commerçant invité, invitation expirée, adresse changée deux fois : needsInvitation à chaque fois (inchangé)", async () => {
    const { user, invitationId } = await links.createInvitation(admin(), { clientId: f.ids.A, email: "c1@comptoir.example.com", name: "Invité" });
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.id, invitationId));
    for (const email of ["c2@comptoir.example.com", "c3@comptoir.example.com"]) {
      expect(await service.changeEmail(admin(), { userId: user.id, email })).toMatchObject({ needsInvitation: true, invitation: null });
    }
  });
});

describe("T199 QA — parcours complet changement → renvoi → worker → acceptation", () => {
  it("invitation expirée, adresse changée, e-mails d'information aux deux adresses, renvoi, lien accepté, connexion avec la nouvelle adresse seulement", async () => {
    const { user } = await invitedMember("nina.ancienne@tevee.example.com");
    // L'ancien lien, reçu avant l'expiration.
    const before = await runInvitationWorker();
    expect(before.sent.map((m) => m.to)).toEqual([["nina.ancienne@tevee.example.com"]]);
    const oldToken = before.tokens[0]!;
    await expire(user.id);
    expect((await links.readLink(oldToken)).state).not.toBe("valide");

    const result = await service.changeEmail(admin(), { userId: user.id, email: "nina.nouvelle@tevee.example.com" });
    expect(result).toMatchObject({ needsInvitation: true, invitation: null, notices: "queued" });
    const notices = await runNoticeWorker();
    expect(notices.map((m) => m.to).sort()).toEqual([["nina.ancienne@tevee.example.com"], ["nina.nouvelle@tevee.example.com"]]);

    await team.resendInvitation(admin(), { userId: user.id });
    const after = await runInvitationWorker();
    expect(after.result).toEqual({ sent: 1, failed: 0 });
    expect(after.sent.map((m) => m.to)).toEqual([["nina.nouvelle@tevee.example.com"]]);
    // L'ancien lien ne marche toujours pas.
    expect((await links.readLink(oldToken)).state).not.toBe("valide");
    expect(await links.acceptInvitation({ token: oldToken, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: false });

    expect(await links.acceptInvitation({ token: after.tokens[0]!, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true, userId: user.id });
    expect((await f.service.signIn({ email: "nina.ancienne@tevee.example.com", password: PASSWORD, ip: nextIp() })).ok).toBe(false);
    expect((await f.service.signIn({ email: "nina.nouvelle@tevee.example.com", password: PASSWORD, ip: nextIp() })).ok).toBe(true);

    // Désormais avec un mot de passe : un nouveau changement déconnecte, plus de « nouvelle invitation ».
    const again = await service.changeEmail(admin(), { userId: user.id, email: "nina.troisieme@tevee.example.com" });
    expect(again).toMatchObject({ needsInvitation: false, invitation: null });
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
    // Refus du renvoi : l'invitation est acceptée.
    await expect(team.resendInvitation(admin(), { userId: user.id })).rejects.toBeInstanceOf(ValidationError);
  });

  it("membre en anglais : l'invitation renvoyée part en anglais vers la nouvelle adresse", async () => {
    const { user } = await invitedMember("nina.en@tevee.example.com", "en");
    await expire(user.id);
    await service.changeEmail(admin(), { userId: user.id, email: "nina.en2@tevee.example.com" });
    await team.resendInvitation(admin(), { userId: user.id });
    const { sent } = await runInvitationWorker();
    expect(sent.map((m) => m.to)).toEqual([["nina.en2@tevee.example.com"]]);
    expect(sent[0]!.subject).toBe("Your Tevee Screens administration access");
  });

  it("compte désactivé pendant le changement, puis réactivé : renvoi → e-mail à la nouvelle adresse, acceptation", async () => {
    const { user } = await invitedMember();
    await expire(user.id);
    await team.deactivateMember(admin(), { userId: user.id });
    const result = await service.changeEmail(admin(), { userId: user.id, email: "nina.reactivee@tevee.example.com" });
    expect(result).toMatchObject({ needsInvitation: true, invitation: null });
    expect(result.user.active).toBe(false);
    const refused = await team.resendInvitation(admin(), { userId: user.id }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as ValidationError).messageRef).toMatchObject({ key: "admin.error.invitationUserInactive" });

    await team.reactivateMember(admin(), { userId: user.id });
    await team.resendInvitation(admin(), { userId: user.id });
    const { sent, tokens } = await runInvitationWorker();
    expect(sent.map((m) => m.to)).toEqual([["nina.reactivee@tevee.example.com"]]);
    expect(await links.acceptInvitation({ token: tokens[0]!, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true });
    expect((await f.service.signIn({ email: "nina.reactivee@tevee.example.com", password: PASSWORD, ip: nextIp() })).ok).toBe(true);
  });

  it("envoi non réglé pendant le changement, puis réglé : aucun e-mail d'information en file, renvoi → e-mail à la nouvelle adresse", async () => {
    const { user } = await invitedMember();
    await expire(user.id);
    await smtp(false);
    const result = await service.changeEmail(admin(), { userId: user.id, email: "nina.reglee@tevee.example.com" });
    expect(result).toMatchObject({ needsInvitation: true, invitation: null, notices: "emailOff" });
    expect(await f.handle.db.select().from(emailChangeNotices).where(eq(emailChangeNotices.userId, user.id))).toEqual([]);
    // Renvoi refusé AVANT toute écriture : l'invitation expirée reste la seule.
    const before = await openInvitations(user.id);
    await expect(team.resendInvitation(admin(), { userId: user.id })).rejects.toThrow();
    expect((await openInvitations(user.id)).map((i) => i.id)).toEqual(before.map((i) => i.id));

    await smtp(true);
    await team.resendInvitation(admin(), { userId: user.id });
    const { sent } = await runInvitationWorker();
    expect(sent.map((m) => m.to)).toEqual([["nina.reglee@tevee.example.com"]]);
  });
});

describe("T199 QA — isolation", () => {
  it.each([
    ["compte client", clientA],
    ["gérant", gerantA],
    ["admin dans l'espace d'un client", adminInSpace],
  ])("%s : ni changement d'adresse ni renvoi pour un membre invité expiré ; rien n'est écrit", async (_label, ctx) => {
    const { user } = await invitedMember();
    await expire(user.id);
    const auditBefore = (await f.handle.db.select().from(auditLog)).length;
    const invitationsBefore = await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id));
    await expect(service.changeEmail(ctx(), { userId: user.id, email: "pirate@example.com" })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(team.resendInvitation(ctx(), { userId: user.id })).rejects.toBeInstanceOf(AccessDeniedError);
    // Ni l'adresse de l'admin connecté.
    await expect(service.changeEmail(ctx(), { userId: f.ids.admin, email: "pirate2@example.com" })).rejects.toBeInstanceOf(AccessDeniedError);
    expect((await userRow(user.id)).email).toBe("nina@tevee.example.com");
    expect((await userRow(f.ids.admin)).email).toBe(EMAILS.admin);
    expect(await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id))).toEqual(invitationsBefore);
    expect(await f.handle.db.select().from(emailChangeNotices)).toEqual([]);
    expect((await f.handle.db.select().from(auditLog)).length).toBe(auditBefore);
  });
});
