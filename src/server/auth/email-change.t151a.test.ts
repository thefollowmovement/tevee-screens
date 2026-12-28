// T151a : changer l'adresse e-mail d'un compte depuis l'administration (moteur).
// Aucune date fixe : l'heure de la base suit l'horloge du test (Date.now), les
// délais (72 h des invitations, 24 h des informations) sont relatifs.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { auditLog, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { translateAdmin } from "@/i18n/admin";
import type { AlertMail } from "@/worker/notify";
import { createEmailChangeNoticeSender, NOTICE_MAX_AGE_MS, NOTICE_MAX_ATTEMPTS, NOTICE_TOO_OLD } from "@/worker/email-change-notices";
import { createInvitationSender } from "@/worker/invitations";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { createEmailChangeService, type EmailChangeService } from "./email-change";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { openInvitationToken } from "./invitation-token";
import { createInvitationService, type InvitationService } from "./invitations";
import { LoginRateLimiter } from "./login-rate-limit";
import { readPasswordHash } from "./password-storage";

const SECRET = "secret-de-test-changement-adresse-t151a-0123456789";
const APP = "http://localhost:3000";
const IP = "203.0.113.20";

let f: AuthFixture;
let service: EmailChangeService;
let invitationsService: InvitationService;
const logs: string[] = [];
const logger = {
  info: (m: string) => void logs.push(m),
  warn: (m: string) => void logs.push(m),
  error: (m: string) => void logs.push(m),
};

const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
const adminInSpace = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null, actingAsClientId: f.ids.A });
const clientA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });
const gerantA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A, restaurantIds: [] as string[] });

async function refused(promise: Promise<unknown>, type: abstract new (...args: never[]) => Error, key?: string) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(type);
  if (key !== undefined) expect((error as { messageRef?: { key: string } }).messageRef?.key).toBe(key);
  return error as Error;
}
async function emailOf(userId: string) {
  const [row] = await f.handle.db.select({ email: users.email, active: users.active }).from(users).where(eq(users.id, userId));
  return row!;
}
async function sessionCount(userId: string) {
  return (await f.handle.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId))).length;
}
async function smtp(enabled: boolean | null) {
  await f.handle.db
    .insert(serviceState)
    .values({ id: 1, emailEnabled: enabled })
    .onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: enabled } });
}
async function notices() {
  return f.handle.db.select().from(emailChangeNotices).orderBy(emailChangeNotices.kind);
}

function fakeMailer() {
  const sent: AlertMail[] = [];
  const state = { fail: null as Error | null };
  return {
    sent,
    state,
    mailer: {
      async send(mail: AlertMail) {
        if (state.fail) throw state.fail;
        sent.push(mail);
        return { rejected: [] };
      },
    },
  };
}
const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
const workerDeps = (now = () => new Date()) => ({ db: f.handle.db, logger, now });

beforeEach(async () => {
  logs.length = 0;
  f = await createAuthFixture();
  service = createEmailChangeService({ db: f.handle.db, auth: f.auth, secret: SECRET, passwordLimiter: new LoginRateLimiter() });
  invitationsService = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await smtp(true);
});
afterEach(async () => {
  await f.close();
});

describe("T151a — adresse nettoyée, vérifiée, unique", () => {
  it("espaces autour et majuscules : enregistrée en minuscules, mot de passe inchangé", async () => {
    const before = await readPasswordHash(f.handle.db, f.ids.userA);
    const result = await service.changeEmail(admin(), { userId: f.ids.userA, email: "  Nouveau.Gerant@Comptoir.Example.COM \t" });
    expect(result.user.email).toBe("nouveau.gerant@comptoir.example.com");
    expect(result.oldEmail).toBe(EMAILS.a);
    expect((await emailOf(f.ids.userA)).email).toBe("nouveau.gerant@comptoir.example.com");
    expect(await readPasswordHash(f.handle.db, f.ids.userA)).toBe(before);
  });

  it.each(["", "   ", "sans-arobase.example.com", "a@b", "deux@@example.com", "espace dedans@example.com", "x\u0000@example.com", 42, null])(
    "format invalide (%j) : refusé, rien ne change",
    async (email) => {
      await refused(service.changeEmail(admin(), { userId: f.ids.userA, email }), ValidationError, "admin.error.emailInvalid");
      expect((await emailOf(f.ids.userA)).email).toBe(EMAILS.a);
    },
  );

  it("adresse trop longue : refusée", async () => {
    const email = `${"a".repeat(250)}@example.com`;
    await refused(service.changeEmail(admin(), { userId: f.ids.userA, email }), ValidationError, "admin.error.emailInvalid");
  });

  it("déjà prise par un compte d'un autre client, casse différente : message clair, rien ne change", async () => {
    const error = await refused(
      service.changeEmail(admin(), { userId: f.ids.userA, email: EMAILS.b.toUpperCase() }),
      ValidationError,
      "admin.error.emailTaken",
    );
    expect(error.message).toBe("Cette adresse e-mail est déjà utilisée par un autre compte.");
    expect(translateAdmin("en", "admin.error.emailTaken")).toBe("This email address is already used by another account.");
    expect((await emailOf(f.ids.userA)).email).toBe(EMAILS.a);
    expect(await notices()).toEqual([]);
    expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.email_change"))).toEqual([]);
  });

  it("déjà prise par un admin : refusée", async () => {
    await refused(
      service.changeEmail(admin(), { userId: f.ids.userB, email: ` ${EMAILS.admin.replace("admin", "ADMIN")} ` }),
      ValidationError,
      "admin.error.emailTaken",
    );
  });

  it("même adresse qu'avant (casse et espaces différents) : message clair, rien ne change", async () => {
    await f.login("a", IP);
    const error = await refused(
      service.changeEmail(admin(), { userId: f.ids.userA, email: ` ${EMAILS.a.toUpperCase()} ` }),
      ValidationError,
      "admin.error.emailUnchanged",
    );
    expect(error.message).toBe("C'est déjà l'adresse e-mail de ce compte\u00a0: rien n'a été changé.");
    expect(translateAdmin("en", "admin.error.emailUnchanged")).toBe("This is already the email address of this account: nothing was changed.");
    expect(await sessionCount(f.ids.userA)).toBe(1);
    expect(await notices()).toEqual([]);
  });

  // PGlite n'a qu'une connexion : les deux transactions passent l'une après
  // l'autre, la seconde échoue sur l'index unique (aucune lecture avant
  // l'écriture). La vraie course, sur PostgreSQL, est couverte par
  // `email-change-course.t151a.qa.test.ts`.
  it("course : deux changements en même temps vers la même adresse, un seul passe (index unique)", async () => {
    const wanted = "meme-adresse@example.com";
    const results = await Promise.allSettled([
      service.changeEmail(admin(), { userId: f.ids.userA, email: wanted }),
      service.changeEmail(admin(), { userId: f.ids.userB, email: wanted.toUpperCase() }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const ko = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(ko).toHaveLength(1);
    expect(ko[0]!.reason).toBeInstanceOf(ValidationError);
    expect((ko[0]!.reason as ValidationError).messageRef).toEqual({ key: "admin.error.emailTaken" });
    const rows = await f.handle.db.select({ id: users.id }).from(users).where(eq(users.email, wanted));
    expect(rows).toHaveLength(1);
    // Une seule ligne d'audit, deux informations seulement (celles du changement qui a passé).
    expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.email_change"))).toHaveLength(1);
    expect(await notices()).toHaveLength(2);
  });
});

describe("T151a — garde : admin global seulement", () => {
  it.each([
    ["compte client", clientA],
    ["gérant", gerantA],
    ["admin dans l'espace d'un client", adminInSpace],
  ])("%s : refusé, rien ne change", async (_label, ctx) => {
    await refused(service.changeEmail(ctx(), { userId: f.ids.userA, email: "pirate@example.com" }), AccessDeniedError);
    await refused(service.changeEmail(ctx(), { userId: f.ids.userB, email: "pirate@example.com" }), AccessDeniedError);
    expect((await emailOf(f.ids.userA)).email).toBe(EMAILS.a);
    expect((await emailOf(f.ids.userB)).email).toBe(EMAILS.b);
  });

  it("un commerçant ne change pas sa propre adresse ici, même avec son mot de passe", async () => {
    await refused(
      service.changeEmail(clientA(), { userId: f.ids.userA, email: "moi@example.com", currentPassword: PASSWORDS.a }),
      AccessDeniedError,
    );
    expect((await emailOf(f.ids.userA)).email).toBe(EMAILS.a);
  });

  it.each(["inconnu-0000", "", "x\u0000y", "a".repeat(500), 12])("compte inexistant (%j) : message neutre « introuvable »", async (userId) => {
    const error = await refused(service.changeEmail(admin(), { userId, email: "personne@example.com" }), NotFoundError);
    expect((error as NotFoundError).what).toBe("utilisateur");
  });

  it("l'admin global change le compte de n'importe quel client", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "a2@example.com" });
    await service.changeEmail(admin(), { userId: f.ids.userB, email: "b2@example.com" });
    expect((await emailOf(f.ids.userA)).email).toBe("a2@example.com");
    expect((await emailOf(f.ids.userB)).email).toBe("b2@example.com");
  });
});

describe("T151a — sessions et connexion", () => {
  it("toutes les sessions du compte sont fermées ; connexion avec la nouvelle adresse, refus avec l'ancienne", async () => {
    const headers = await f.login("a", "203.0.113.30");
    await f.login("a", "203.0.113.31");
    const otherHeaders = await f.login("b", "203.0.113.32");
    expect(await sessionCount(f.ids.userA)).toBe(2);
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "nouvelle@comptoir.example.com" });
    expect(await sessionCount(f.ids.userA)).toBe(0);
    expect(await f.service.getSession(headers)).toBeNull();
    // Les autres comptes ne sont pas touchés.
    expect(await f.service.getSession(otherHeaders)).not.toBeNull();

    const old = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP });
    expect(old.ok).toBe(false);
    const fresh = await f.service.signIn({ email: "nouvelle@comptoir.example.com", password: PASSWORDS.a, ip: IP });
    expect(fresh.ok).toBe(true);
    const session = await f.service.getSession(requestHeadersFrom((fresh as { headers: Headers }).headers));
    expect(session?.user.id).toBe(f.ids.userA);
    expect(session?.user.email).toBe("nouvelle@comptoir.example.com");
  });

  it("connexion avec la nouvelle adresse écrite en majuscules : acceptée", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userB, email: "Nouveau@Martin.example.com" });
    const result = await f.service.signIn({ email: "NOUVEAU@martin.example.com", password: PASSWORDS.b, ip: IP });
    expect(result.ok).toBe(true);
  });

  it("compte désactivé : changement permis, il reste désactivé (aucune connexion)", async () => {
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "desactive@example.com" });
    expect(await emailOf(f.ids.userA)).toEqual({ email: "desactive@example.com", active: false });
    const result = await f.service.signIn({ email: "desactive@example.com", password: PASSWORDS.a, ip: IP });
    expect(result.ok).toBe(false);
  });
});

describe("T151a — son propre compte (admin) : mot de passe actuel exigé", () => {
  it("sans mot de passe, ou avec un faux : refusé, rien ne change", async () => {
    await refused(
      service.changeEmail(admin(), { userId: f.ids.admin, email: "moi@tevee.example.com" }),
      ValidationError,
      "admin.error.emailChangePasswordMissing",
    );
    const wrong = await refused(
      service.changeEmail(admin(), { userId: f.ids.admin, email: "moi@tevee.example.com", currentPassword: "pas-le-bon-mot-de-passe" }),
      ValidationError,
      "admin.error.emailChangePasswordWrong",
    );
    expect(wrong.message).toBe("Ce n'est pas votre mot de passe actuel\u00a0: l'adresse e-mail n'a pas été changée.");
    expect(translateAdmin("en", "admin.error.emailChangePasswordWrong")).toBe("That's not your current password: the email address was not changed.");
    expect(translateAdmin("en", "admin.error.emailChangePasswordMissing")).toBe(
      "To change the email address of your own account, enter your current password.",
    );
    expect((await emailOf(f.ids.admin)).email).toBe(EMAILS.admin);
  });

  it("bon mot de passe : changé ; la session de la demande reste, les autres sont fermées", async () => {
    const mine = await f.service.getSession(await f.login("admin", "203.0.113.40"));
    const other = await f.login("admin", "203.0.113.41");
    expect(await sessionCount(f.ids.admin)).toBe(2);
    const result = await service.changeEmail(admin(), {
      userId: f.ids.admin,
      email: "Mehdi@Tevee.example.com",
      currentPassword: PASSWORDS.admin,
      sessionId: mine!.sessionId,
    });
    expect(result.user.email).toBe("mehdi@tevee.example.com");
    const left = await f.handle.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, f.ids.admin));
    expect(left).toEqual([{ id: mine!.sessionId }]);
    expect(await f.service.getSession(other)).toBeNull();
    const [audit] = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.email_change"));
    expect(audit!.details).toMatchObject({ oldEmail: EMAILS.admin, newEmail: "mehdi@tevee.example.com", ownAccount: true });
    expect((await f.service.signIn({ email: "mehdi@tevee.example.com", password: PASSWORDS.admin, ip: IP })).ok).toBe(true);
  });

  it("la session gardée ne peut être que celle de l'admin lui-même, pour son propre compte", async () => {
    const adminSession = await f.service.getSession(await f.login("admin", "203.0.113.42"));
    await f.login("a", "203.0.113.43");
    const [sessionA] = await f.handle.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, f.ids.userA));
    // Compte d'un autre : la session « à garder » est ignorée, toutes sont fermées.
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "a3@example.com", sessionId: sessionA!.id });
    expect(await sessionCount(f.ids.userA)).toBe(0);
    expect(await sessionCount(f.ids.admin)).toBe(1);
    expect(adminSession).not.toBeNull();
  });

  it("trop d'essais faux : refusé même avec le bon mot de passe", async () => {
    for (let i = 0; i < 5; i++) {
      await service
        .changeEmail(admin(), { userId: f.ids.admin, email: "moi@tevee.example.com", currentPassword: `faux-mot-de-passe-${i}` })
        .catch(() => undefined);
    }
    await refused(
      service.changeEmail(admin(), { userId: f.ids.admin, email: "moi@tevee.example.com", currentPassword: PASSWORDS.admin }),
      ValidationError,
      "admin.error.emailChangeTooManyAttempts",
    );
    expect((await emailOf(f.ids.admin)).email).toBe(EMAILS.admin);
  });

  it("le compte d'un AUTRE admin se change sans mot de passe", async () => {
    const [other] = await f.handle.db.insert(users).values({ email: "collegue@tevee.example.com", name: "Collègue", role: "admin" }).returning();
    await service.changeEmail(admin(), { userId: other!.id, email: "collegue2@tevee.example.com" });
    expect((await emailOf(other!.id)).email).toBe("collegue2@tevee.example.com");
  });
});

describe("T151a — invitation en attente", () => {
  async function invite(email = "invite@comptoir.example.com") {
    const { user, invitationId } = await invitationsService.createInvitation(admin(), { clientId: f.ids.A, email, name: "Invité" });
    const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId));
    const token = openInvitationToken(SECRET, invitationId, row!.linkCiphertext!)!;
    return { user, invitationId, token };
  }

  it("nouvelle invitation vers la nouvelle adresse ; l'ancien lien ne marche plus", async () => {
    const { user, invitationId, token } = await invite();
    const result = await service.changeEmail(admin(), { userId: user.id, email: "bonne.adresse@comptoir.example.com" });
    expect(result.invitation).toEqual({ id: expect.any(String), emailSending: true });
    expect(result.invitation!.id).not.toBe(invitationId);

    expect(await invitationsService.readLink(token)).toEqual({ state: "remplacee" });
    expect(await invitationsService.acceptInvitation({ token, password: "un-mot-de-passe-tout-neuf", confirm: "un-mot-de-passe-tout-neuf" })).toEqual({
      ok: false,
      reason: "remplacee",
    });
    const [old] = await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId));
    expect(old!.replacedAt).not.toBeNull();
    expect(old!.linkCiphertext).toBeNull();

    // Le worker envoie la nouvelle invitation à la nouvelle adresse, avec un lien qui marche.
    const mail = fakeMailer();
    const sender = createInvitationSender({ config: smtpConfig, mailer: mail.mailer, appUrl: APP, secret: SECRET });
    expect(await sender.run(workerDeps())).toEqual({ sent: 1, failed: 0 });
    expect(mail.sent.map((m) => m.to)).toEqual([["bonne.adresse@comptoir.example.com"]]);
    const fragment = /\/invitation#([A-Za-z0-9_-]{43})/.exec(mail.sent[0]!.text)![1]!;
    expect(await invitationsService.readLink(fragment)).toMatchObject({ state: "valide", email: "bonne.adresse@comptoir.example.com" });
    const accepted = await invitationsService.acceptInvitation({ token: fragment, password: "un-mot-de-passe-tout-neuf", confirm: "un-mot-de-passe-tout-neuf" });
    expect(accepted).toEqual({ ok: true, userId: user.id, email: "bonne.adresse@comptoir.example.com" });

    const actions = await f.handle.db.select({ action: auditLog.action, details: auditLog.details }).from(auditLog).where(eq(auditLog.targetId, user.id));
    expect(actions.map((a) => a.action)).toEqual(expect.arrayContaining(["invitation.create", "invitation.resend", "user.email_change"]));
    expect(actions.find((a) => a.action === "invitation.resend")!.details).toMatchObject({ email: "bonne.adresse@comptoir.example.com" });
  });

  it("tour 2 : compte invité sans mot de passe → l'invitation seule à la nouvelle adresse ; l'ancienne ne parle pas de mot de passe", async () => {
    const { user } = await invite("mal.saisie@comptoir.example.com");
    await service.changeEmail(admin(), { userId: user.id, email: "bien.saisie@comptoir.example.com" });
    expect((await notices()).map((r) => [r.kind, r.toEmail, r.hasPassword])).toEqual([["old", "mal.saisie@comptoir.example.com", false]]);
    const mail = fakeMailer();
    await createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer }).run(workerDeps());
    await createInvitationSender({ config: smtpConfig, mailer: mail.mailer, appUrl: APP, secret: SECRET }).run(workerDeps());
    expect(mail.sent.map((m) => [m.to[0], m.subject])).toEqual([
      ["mal.saisie@comptoir.example.com", "L'adresse e-mail de votre compte Tevee Screens a changé"],
      ["bien.saisie@comptoir.example.com", "Votre accès à Tevee Screens"],
    ]);
    const toOld = mail.sent[0]!;
    expect(toOld.text + (toOld.html ?? "")).not.toMatch(/mot de passe/i);
    expect(toOld.text).not.toContain("bien.saisie");
  });

  it("tour 2 : compte avec mot de passe → les deux informations parlent du mot de passe inchangé", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "avec.mdp@comptoir.example.com" });
    expect((await notices()).map((r) => [r.kind, r.hasPassword])).toEqual([
      ["new", true],
      ["old", true],
    ]);
    const mail = fakeMailer();
    await createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer }).run(workerDeps());
    expect(mail.sent).toHaveLength(2);
    for (const m of mail.sent) expect(m.text).toContain("Le mot de passe du compte ne change pas.");
  });

  it("envoi d'e-mails non réglé : la nouvelle invitation attend en file (elle partira une fois l'envoi réglé)", async () => {
    const { user, token } = await invite();
    await smtp(false);
    const result = await service.changeEmail(admin(), { userId: user.id, email: "bonne@comptoir.example.com" });
    expect(result.invitation).toEqual({ id: expect.any(String), emailSending: false });
    expect(result.notices).toBe("emailOff");
    expect(await invitationsService.readLink(token)).toEqual({ state: "remplacee" });
    const [fresh] = await f.handle.db.select().from(invitations).where(eq(invitations.id, result.invitation!.id));
    expect(fresh!.emailStatus).toBe("pending");
  });

  it("invitation déjà acceptée : pas de nouvelle invitation", async () => {
    const { user, token } = await invite();
    await invitationsService.acceptInvitation({ token, password: "un-mot-de-passe-tout-neuf", confirm: "un-mot-de-passe-tout-neuf" });
    const result = await service.changeEmail(admin(), { userId: user.id, email: "autre@comptoir.example.com" });
    expect(result.invitation).toBeNull();
    expect(await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id))).toHaveLength(1);
  });

  it("invitation expirée : rien de nouveau (l'équipe renvoie l'invitation si besoin)", async () => {
    const { user, invitationId } = await invite();
    await f.handle.db.update(invitations).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(invitations.id, invitationId));
    const result = await service.changeEmail(admin(), { userId: user.id, email: "autre@comptoir.example.com" });
    expect(result.invitation).toBeNull();
  });
});

describe("T151a — audit", () => {
  it("une ligne : ancienne → nouvelle adresse, faite par l'admin, client du compte", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userB, email: "nouveau@martin.example.com" });
    const rows = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.email_change"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorUserId: f.ids.admin,
      actingAsClientId: null,
      clientId: f.ids.B,
      targetType: "user",
      targetId: f.ids.userB,
      details: { oldEmail: EMAILS.b, newEmail: "nouveau@martin.example.com", ownAccount: false },
    });
    expect(JSON.stringify(rows[0]!.details)).not.toContain(PASSWORDS.b);
  });
});

describe("T151a — e-mails d'information à l'ancienne et à la nouvelle adresse", () => {
  it("envoi réglé : deux e-mails, l'ancienne adresse ne reçoit pas la nouvelle ; ni lien ni mot de passe", async () => {
    const result = await service.changeEmail(admin(), { userId: f.ids.userA, email: "nouvelle@comptoir.example.com" });
    expect(result.notices).toBe("queued");
    const mail = fakeMailer();
    const sender = createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer });
    expect(await sender.run(workerDeps())).toEqual({ sent: 2, failed: 0 });
    const byTo = new Map(mail.sent.map((m) => [m.to[0], m]));
    expect([...byTo.keys()].sort()).toEqual([EMAILS.a, "nouvelle@comptoir.example.com"].sort());
    const toOld = byTo.get(EMAILS.a)!;
    const toNew = byTo.get("nouvelle@comptoir.example.com")!;
    expect(toOld.subject).toBe("L'adresse e-mail de votre compte Tevee Screens a changé");
    expect(toOld.text).toContain("Bonjour Gérant A,");
    expect(toOld.text).not.toContain("nouvelle@comptoir.example.com");
    expect(toOld.html).not.toContain("nouvelle@comptoir.example.com");
    expect(toNew.text).toContain("nouvelle@comptoir.example.com");
    for (const m of mail.sent) {
      for (const body of [m.text, m.html ?? ""]) {
        expect(body).not.toMatch(/https?:|href=|www\./i);
        expect(body).not.toContain(PASSWORDS.a);
      }
      expect(m.from).toBe("tevee-screens@example.com");
    }
    const rows = await notices();
    expect(rows.map((r) => [r.kind, r.toEmail, r.emailStatus])).toEqual([
      ["new", "nouvelle@comptoir.example.com", "sent"],
      ["old", EMAILS.a, "sent"],
    ]);
    // Rien de plus au passage suivant.
    expect(await sender.run(workerDeps())).toEqual({ sent: 0, failed: 0 });
  });

  it("compte en anglais : e-mails en anglais", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userB));
    await service.changeEmail(admin(), { userId: f.ids.userB, email: "new@martin.example.com" });
    const mail = fakeMailer();
    await createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer }).run(workerDeps());
    expect(mail.sent).toHaveLength(2);
    for (const m of mail.sent) {
      expect(m.subject).toBe("The email address of your Tevee Screens account has changed");
      expect(m.text).toContain("Hello Gérant B,");
      expect(m.text).toContain("Your password has not changed.");
    }
  });

  it("envoi non réglé (ou pas encore connu) : aucun e-mail en file, le changement est fait", async () => {
    for (const [state, email] of [
      [false, "off@example.com"],
      [null, "inconnu@example.com"],
    ] as const) {
      await smtp(state);
      const result = await service.changeEmail(admin(), { userId: f.ids.userA, email });
      expect(result.notices).toBe("emailOff");
      expect((await emailOf(f.ids.userA)).email).toBe(email);
    }
    expect(await notices()).toEqual([]);
  });

  it("envoi en échec : le changement reste, l'échec est noté (nouvel essai, puis abandon)", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "nouvelle@comptoir.example.com" });
    const mail = fakeMailer();
    mail.state.fail = new Error("serveur d'e-mails injoignable");
    let now = Date.now();
    const sender = createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer });
    expect(await sender.run(workerDeps(() => new Date(now)))).toEqual({ sent: 0, failed: 0 });
    let rows = await notices();
    expect(rows.every((r) => r.emailStatus === "pending" && r.emailAttempts === 1 && r.emailLastError?.includes("injoignable"))).toBe(true);
    const [state] = await f.handle.db.select().from(serviceState);
    expect(state!.emailLastError).toContain("injoignable");
    expect(state!.emailFailingSince).not.toBeNull();
    expect((await emailOf(f.ids.userA)).email).toBe("nouvelle@comptoir.example.com");
    // Les essais suivants, à leur heure, jusqu'à l'abandon.
    for (let i = 1; i < NOTICE_MAX_ATTEMPTS; i++) {
      now += 3_600_000;
      await sender.run(workerDeps(() => new Date(now)));
    }
    rows = await notices();
    expect(rows.map((r) => [r.emailStatus, r.emailAttempts])).toEqual([
      ["failed", NOTICE_MAX_ATTEMPTS],
      ["failed", NOTICE_MAX_ATTEMPTS],
    ]);
    expect(rows[0]!.emailLastError).not.toContain("motdepasse-factice");
    expect((await emailOf(f.ids.userA)).email).toBe("nouvelle@comptoir.example.com");
  });

  it("information jamais partie au bout de 24 h : abandonnée sans partir", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "nouvelle@comptoir.example.com" });
    const mail = fakeMailer();
    const later = new Date(Date.now() + NOTICE_MAX_AGE_MS + 60_000);
    expect(await createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer }).run(workerDeps(() => later))).toEqual({
      sent: 0,
      failed: 0,
    });
    expect(mail.sent).toEqual([]);
    const rows = await notices();
    expect(rows.map((r) => [r.emailStatus, r.emailLastError])).toEqual([
      ["failed", NOTICE_TOO_OLD],
      ["failed", NOTICE_TOO_OLD],
    ]);
  });

  it("sans réglage SMTP dans le worker : rien ne part, les lignes restent en attente", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "nouvelle@comptoir.example.com" });
    const off = readAlertEmailConfig({});
    expect(await createEmailChangeNoticeSender({ config: off, mailer: null }).run(workerDeps())).toEqual({ sent: 0, failed: 0 });
    const rows = await f.handle.db
      .select()
      .from(emailChangeNotices)
      .where(and(eq(emailChangeNotices.userId, f.ids.userA), eq(emailChangeNotices.emailStatus, "pending")));
    expect(rows).toHaveLength(2);
  });
});
