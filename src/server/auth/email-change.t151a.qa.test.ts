// QA T151a — changer l'adresse e-mail d'un compte : cas limites (PGlite).
// Garde appelée directement (sans le service), entrées bizarres (espaces
// insécables, majuscules accentuées, longueur exacte), sessions et ancien
// lien après un échec, invitation changée deux fois, file d'envoi du worker
// (échec puis réussite, reprise d'une prise abandonnée, pas de doublon,
// limite des 24 h, compte et commerce désactivés, nom piégé, langue), textes
// FR/EN sans jargon. Aucune date fixe : tout est relatif à Date.now
// (compatible TEST_AVANCE_JOURS).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { auditLog, clients, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { findClientJargon } from "@/test-utils/jargon";
import { buildEmailChangeEmail } from "@/worker/email-change-email";
import { createEmailChangeNoticeSender, NOTICE_CLAIM_STALE_MS, NOTICE_MAX_AGE_MS } from "@/worker/email-change-notices";
import type { AlertMail } from "@/worker/notify";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { createEmailChangeService, type EmailChangeService } from "./email-change";
import { AccessDeniedError, ValidationError } from "./errors";
import { openInvitationToken } from "./invitation-token";
import { createInvitationService, newInvitationSeed, type InvitationService } from "./invitations";
import { LoginRateLimiter } from "./login-rate-limit";
import { readPasswordHash, storePasswordHash } from "./password-storage";
import { hashPassword } from "./passwords";
import { usersRepository } from "./repositories/users";

const SECRET = "secret-de-test-qa-changement-adresse-t151a-0123456789";
const IP = "203.0.113.60";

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
const adminInSpaceB = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null, actingAsClientId: f.ids.B });
const clientA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });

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
const notices = () => f.handle.db.select().from(emailChangeNotices).orderBy(emailChangeNotices.createdAt, emailChangeNotices.kind);
const changeAudits = () => f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.email_change"));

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
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice-qa@smtp.example.com:587",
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

describe("QA T151a — la garde elle-même (appel direct, sans le service)", () => {
  const seed = () => newInvitationSeed(SECRET);

  it.each([
    ["compte client", clientA],
    ["admin dans l'espace d'un AUTRE client", adminInSpaceB],
  ])("%s : la garde refuse, rien n'est écrit", async (_label, ctx) => {
    await refused(
      usersRepository(f.handle.db).changeEmail(ctx(), { userId: f.ids.userA, email: "pirate@example.com" }, { invitation: seed(), notices: true }),
      AccessDeniedError,
    );
    expect((await emailOf(f.ids.userA)).email).toBe(EMAILS.a);
    expect(await notices()).toEqual([]);
    expect(await changeAudits()).toEqual([]);
  });

  it("admin dans l'espace du client B : refusé aussi pour un compte de B (son propre espace)", async () => {
    await refused(service.changeEmail(adminInSpaceB(), { userId: f.ids.userB, email: "b-nouveau@example.com" }), AccessDeniedError);
    expect((await emailOf(f.ids.userB)).email).toBe(EMAILS.b);
  });

  it("son propre compte sans l'empreinte vérifiée : la garde refuse (le service ne peut pas être contourné)", async () => {
    await f.login("admin", IP);
    await refused(
      usersRepository(f.handle.db).changeEmail(admin(), { userId: f.ids.admin, email: "moi@example.com" }, { invitation: seed(), notices: true }),
      ValidationError,
      "admin.error.emailChangePasswordWrong",
    );
    expect((await emailOf(f.ids.admin)).email).toBe(EMAILS.admin);
    expect(await sessionCount(f.ids.admin)).toBe(1);
  });

  it("mot de passe changé entre la vérification et l'écriture : refusé", async () => {
    const oldHash = (await readPasswordHash(f.handle.db, f.ids.admin))!;
    expect(typeof oldHash).toBe("string");
    await storePasswordHash(f.handle.db, f.ids.admin, await hashPassword(f.auth, "un-tout-autre-mot-de-passe"));
    await refused(
      usersRepository(f.handle.db).changeEmail(
        admin(),
        { userId: f.ids.admin, email: "moi@example.com", ownPasswordHash: oldHash },
        { invitation: seed(), notices: true },
      ),
      ValidationError,
      "admin.error.emailChangePasswordWrong",
    );
    expect((await emailOf(f.ids.admin)).email).toBe(EMAILS.admin);
  });

  it("un commerçant qui envoie son mot de passe ET l'identifiant d'un autre compte : refusé", async () => {
    await refused(
      service.changeEmail(clientA(), { userId: f.ids.userB, email: "pirate@example.com", currentPassword: PASSWORDS.a }),
      AccessDeniedError,
    );
    expect((await emailOf(f.ids.userB)).email).toBe(EMAILS.b);
  });
});

describe("QA T151a — entrées bizarres", () => {
  it("espaces insécables (fines ou non) autour : retirées ; au milieu : refusée", async () => {
    const result = await service.changeEmail(admin(), { userId: f.ids.userA, email: "\u00a0\u202fnbsp@comptoir.example.com\u00a0" });
    expect(result.user.email).toBe("nbsp@comptoir.example.com");
    await refused(
      service.changeEmail(admin(), { userId: f.ids.userB, email: "deux\u00a0mots@example.com" }),
      ValidationError,
      "admin.error.emailInvalid",
    );
    await refused(
      service.changeEmail(admin(), { userId: f.ids.userB, email: "retour\n@example.com" }),
      ValidationError,
      "admin.error.emailInvalid",
    );
    expect((await emailOf(f.ids.userB)).email).toBe(EMAILS.b);
  });

  it("majuscules : connexion avec la nouvelle adresse tapée autrement", async () => {
    const result = await service.changeEmail(admin(), { userId: f.ids.userA, email: "O'Brien+Ecrans@Comptoir.EXAMPLE.com" });
    expect(result.user.email).toBe("o'brien+ecrans@comptoir.example.com");
    expect((await f.service.signIn({ email: " O'BRIEN+ecrans@comptoir.example.COM ", password: PASSWORDS.a, ip: IP })).ok).toBe(true);
  });

  it("majuscules accentuées : unicité insensible à la casse, accents compris (si l'adresse est acceptée)", async () => {
    const first = await service.changeEmail(admin(), { userId: f.ids.userA, email: "ÉLODIE.CRÊPES@CAFÉ.EXAMPLE.COM" }).catch((e: unknown) => e);
    if (first instanceof ValidationError) return; // adresse refusée dès la saisie : rien à comparer.
    expect((await emailOf(f.ids.userA)).email).toBe("élodie.crêpes@café.example.com");
    await refused(
      service.changeEmail(admin(), { userId: f.ids.userB, email: "Élodie.CRÊPES@café.example.com" }),
      ValidationError,
      "admin.error.emailTaken",
    );
  });

  // Une adresse que le changement accepte mais avec laquelle la connexion est
  // ensuite impossible enferme le compte dehors (toutes ses sessions viennent
  // d'être fermées). Attendu : refusée à la saisie (« adresse pas valide »),
  // OU connexion possible avec elle et le même mot de passe.
  it.each([
    ["accent dans le nom", "élodie@comptoir.example.com"],
    ["accent dans le domaine", "elodie@café.example.com"],
    ["espace sans chasse collée à la fin (copier-coller)", "elodie@comptoir.example.com\u200b"],
    ["deux points de suite (faute de frappe)", "elodie..martin@comptoir.example.com"],
    ["extension d'une seule lettre (faute de frappe)", "elodie@comptoir.example.c"],
    ["chevrons collés", "<elodie@comptoir.example.com>"],
  ])("%s : jamais une adresse acceptée qui empêche ensuite de se connecter", async (_label, email) => {
    await f.login("a", IP);
    const outcome = await service.changeEmail(admin(), { userId: f.ids.userA, email }).then(
      (r) => r,
      (e: unknown) => e,
    );
    if (outcome instanceof ValidationError) {
      expect(outcome.messageRef).toEqual({ key: "admin.error.emailInvalid" });
      expect((await emailOf(f.ids.userA)).email).toBe(EMAILS.a);
      expect(await sessionCount(f.ids.userA)).toBe(1);
      return;
    }
    const stored = (await emailOf(f.ids.userA)).email;
    const login = await f.service.signIn({ email: stored, password: PASSWORDS.a, ip: "203.0.113.70" });
    expect({ adresse: stored, connexion: login.ok }).toEqual({ adresse: stored, connexion: true });
  });

  it("254 caractères : acceptée ; 255 : refusée", async () => {
    const domain = "@example.com";
    const ok = `${"a".repeat(254 - domain.length)}${domain}`;
    expect(ok).toHaveLength(254);
    expect((await service.changeEmail(admin(), { userId: f.ids.userA, email: ok })).user.email).toBe(ok);
    await refused(service.changeEmail(admin(), { userId: f.ids.userB, email: `b${ok}` }), ValidationError, "admin.error.emailInvalid");
  });

  it("adresse d'un compte désactivé d'un autre client : déjà prise", async () => {
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userB));
    await refused(service.changeEmail(admin(), { userId: f.ids.userA, email: EMAILS.b }), ValidationError, "admin.error.emailTaken");
  });

  it("l'ancienne adresse est libérée : un autre compte peut la prendre ensuite (échange d'adresses)", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "temporaire@example.com" });
    await service.changeEmail(admin(), { userId: f.ids.userB, email: EMAILS.a });
    await service.changeEmail(admin(), { userId: f.ids.userA, email: EMAILS.b });
    expect((await emailOf(f.ids.userA)).email).toBe(EMAILS.b);
    expect((await emailOf(f.ids.userB)).email).toBe(EMAILS.a);
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.b, ip: IP })).ok).toBe(true);
    expect((await f.service.signIn({ email: EMAILS.b, password: PASSWORDS.a, ip: "203.0.113.61" })).ok).toBe(true);
  });

  it.each([{}, { toString: () => "objet@example.com" }, ["liste@example.com"], undefined])("adresse qui n'est pas un texte (%j) : refusée", async (email) => {
    await refused(service.changeEmail(admin(), { userId: f.ids.userA, email }), ValidationError, "admin.error.emailInvalid");
  });

  it("adresse invalide pour son propre compte : refusée AVANT la vérification du mot de passe (aucun essai compté)", async () => {
    for (let i = 0; i < 8; i++) {
      await refused(
        service.changeEmail(admin(), { userId: f.ids.admin, email: "pas-une-adresse", currentPassword: "faux" }),
        ValidationError,
        "admin.error.emailInvalid",
      );
    }
    const ok = await service.changeEmail(admin(), { userId: f.ids.admin, email: "moi@tevee.example.com", currentPassword: PASSWORDS.admin });
    expect(ok.user.email).toBe("moi@tevee.example.com");
  });

  it("mot de passe actuel démesuré : refusé comme faux, sans erreur", async () => {
    await refused(
      service.changeEmail(admin(), { userId: f.ids.admin, email: "moi@tevee.example.com", currentPassword: "x".repeat(100_000) }),
      ValidationError,
      "admin.error.emailChangePasswordWrong",
    );
  });
});

describe("QA T151a — sessions", () => {
  it("échec (adresse prise) : aucune session fermée, aucun e-mail, aucun audit", async () => {
    await f.login("a", IP);
    await f.login("a", "203.0.113.62");
    await refused(service.changeEmail(admin(), { userId: f.ids.userA, email: EMAILS.b }), ValidationError, "admin.error.emailTaken");
    expect(await sessionCount(f.ids.userA)).toBe(2);
    expect(await notices()).toEqual([]);
    expect(await changeAudits()).toEqual([]);
  });

  it("ancien cookie après le changement : refusé ; la session gardée de l'admin montre la nouvelle adresse", async () => {
    const mineHeaders = await f.login("admin", "203.0.113.63");
    const mine = await f.service.getSession(mineHeaders);
    const otherHeaders = await f.login("admin", "203.0.113.64");
    await service.changeEmail(admin(), {
      userId: f.ids.admin,
      email: "mehdi@tevee.example.com",
      currentPassword: PASSWORDS.admin,
      sessionId: mine!.sessionId,
    });
    expect(await f.service.getSession(otherHeaders)).toBeNull();
    const kept = await f.service.getSession(mineHeaders);
    expect(kept?.user.email).toBe("mehdi@tevee.example.com");
    // L'ancienne adresse ne rouvre rien.
    expect((await f.service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: IP })).ok).toBe(false);
  });

  it("son propre compte avec une session « à garder » qui n'est pas la sienne : toutes ses sessions sont fermées", async () => {
    await f.login("admin", "203.0.113.65");
    await f.login("a", "203.0.113.66");
    const [sessionA] = await f.handle.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, f.ids.userA));
    await service.changeEmail(admin(), {
      userId: f.ids.admin,
      email: "moi@tevee.example.com",
      currentPassword: PASSWORDS.admin,
      sessionId: sessionA!.id,
    });
    expect(await sessionCount(f.ids.admin)).toBe(0);
    expect(await sessionCount(f.ids.userA)).toBe(1);
  });
});

describe("QA T151a — invitation en attente", () => {
  async function invite(email = "invite@comptoir.example.com") {
    const { user, invitationId } = await invitationsService.createInvitation(admin(), { clientId: f.ids.A, email, name: "Invité" });
    const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId));
    return { user, invitationId, token: openInvitationToken(SECRET, invitationId, row!.linkCiphertext!)! };
  }
  const tokenOf = async (id: string) => {
    const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, id));
    return openInvitationToken(SECRET, id, row!.linkCiphertext!)!;
  };

  it("adresse changée deux fois : seul le dernier lien marche, une seule invitation ouverte", async () => {
    const { user, token } = await invite();
    const first = await service.changeEmail(admin(), { userId: user.id, email: "deuxieme@comptoir.example.com" });
    const secondToken = await tokenOf(first.invitation!.id);
    const second = await service.changeEmail(admin(), { userId: user.id, email: "troisieme@comptoir.example.com" });
    const lastToken = await tokenOf(second.invitation!.id);
    expect(await invitationsService.readLink(token)).toEqual({ state: "remplacee" });
    expect(await invitationsService.readLink(secondToken)).toEqual({ state: "remplacee" });
    expect(await invitationsService.readLink(lastToken)).toMatchObject({ state: "valide", email: "troisieme@comptoir.example.com" });
    const open = (await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id))).filter((i) => i.replacedAt === null);
    expect(open.map((i) => i.id)).toEqual([second.invitation!.id]);
  });

  it("invitation déjà renvoyée une fois : tous les anciens liens sont fermés", async () => {
    const { user, token } = await invite();
    await invitationsService.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id });
    const [resent] = (await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id))).filter((i) => i.replacedAt === null);
    const resentToken = await tokenOf(resent!.id);
    const result = await service.changeEmail(admin(), { userId: user.id, email: "corrigee@comptoir.example.com" });
    expect(result.invitation).not.toBeNull();
    for (const t of [token, resentToken]) expect(await invitationsService.readLink(t)).toEqual({ state: "remplacee" });
    const [audit] = await changeAudits();
    expect(audit!.details).toMatchObject({ invitationId: result.invitation!.id, ownAccount: false });
  });

  it("adresse prise : l'invitation en cours n'est pas touchée (son lien marche encore)", async () => {
    const { user, token } = await invite();
    await refused(service.changeEmail(admin(), { userId: user.id, email: EMAILS.b.toUpperCase() }), ValidationError, "admin.error.emailTaken");
    expect(await invitationsService.readLink(token)).toMatchObject({ state: "valide", email: "invite@comptoir.example.com" });
  });
});

describe("QA T151a — file d'envoi des e-mails d'information (worker)", () => {
  it("échec puis réussite : pas de nouvel essai avant l'heure, puis envoyé une seule fois, état d'envoi rétabli", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "nouvelle@comptoir.example.com" });
    const mail = fakeMailer();
    const sender = createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer });
    let now = Date.now();
    mail.state.fail = new Error("connexion refusée");
    await sender.run(workerDeps(() => new Date(now)));
    mail.state.fail = null;
    // Tout de suite après : rien (le prochain essai est dans 1 min).
    expect(await sender.run(workerDeps(() => new Date(now)))).toEqual({ sent: 0, failed: 0 });
    expect(mail.sent).toEqual([]);
    now += 61_000;
    expect(await sender.run(workerDeps(() => new Date(now)))).toEqual({ sent: 2, failed: 0 });
    expect(await sender.run(workerDeps(() => new Date(now + 3_600_000)))).toEqual({ sent: 0, failed: 0 });
    expect(mail.sent.map((m) => m.to[0]).sort()).toEqual([EMAILS.a, "nouvelle@comptoir.example.com"].sort());
    const rows = await notices();
    expect(rows.map((r) => [r.emailStatus, r.emailAttempts, r.emailLastError])).toEqual([
      ["sent", 2, null],
      ["sent", 2, null],
    ]);
    const [state] = await f.handle.db.select().from(serviceState);
    expect(state!.emailFailingSince).toBeNull();
    expect(state!.emailLastError).toBeNull();
  });

  it("deux passages lancés ensemble (même worker) : chaque e-mail part une seule fois", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "nouvelle@comptoir.example.com" });
    const mail = fakeMailer();
    const sender = createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer });
    const other = createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer });
    await Promise.all([sender.run(workerDeps()), sender.run(workerDeps()), other.run(workerDeps())]);
    expect(mail.sent).toHaveLength(2);
    expect(new Set(mail.sent.map((m) => m.to[0])).size).toBe(2);
  });

  it("prise jamais finie (worker arrêté net) : reprise après le délai, envoyée une seule fois", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "nouvelle@comptoir.example.com" });
    const now = Date.now();
    await f.handle.db.update(emailChangeNotices).set({ emailStatus: "sending", emailAttempts: 1, emailClaimedAt: new Date(now - 60_000) });
    const mail = fakeMailer();
    const sender = createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer });
    // Prise récente : pas reprise (un autre worker l'envoie peut-être).
    expect(await sender.run(workerDeps(() => new Date(now)))).toEqual({ sent: 0, failed: 0 });
    const later = now + NOTICE_CLAIM_STALE_MS;
    expect(await sender.run(workerDeps(() => new Date(later)))).toEqual({ sent: 2, failed: 0 });
    expect(await sender.run(workerDeps(() => new Date(later + 1000)))).toEqual({ sent: 0, failed: 0 });
    expect(mail.sent).toHaveLength(2);
  });

  it("juste avant 24 h : encore envoyée ; juste après : abandonnée", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "a-temps@comptoir.example.com" });
    const [first] = await notices();
    const createdAt = first!.createdAt.getTime();
    const mail = fakeMailer();
    const sender = createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer });
    expect(await sender.run(workerDeps(() => new Date(createdAt + NOTICE_MAX_AGE_MS - 60_000)))).toEqual({ sent: 2, failed: 0 });

    await service.changeEmail(admin(), { userId: f.ids.userB, email: "trop-tard@martin.example.com" });
    const late = (await notices()).filter((r) => r.userId === f.ids.userB);
    const lateCreated = Math.max(...late.map((r) => r.createdAt.getTime()));
    expect(await sender.run(workerDeps(() => new Date(lateCreated + NOTICE_MAX_AGE_MS + 1000)))).toEqual({ sent: 0, failed: 0 });
    expect(mail.sent).toHaveLength(2);
    const rows = (await notices()).filter((r) => r.userId === f.ids.userB);
    expect(rows.map((r) => r.emailStatus)).toEqual(["failed", "failed"]);
    // Les informations déjà parties ne sont pas réécrites.
    expect((await notices()).filter((r) => r.userId === f.ids.userA).map((r) => r.emailStatus)).toEqual(["sent", "sent"]);
  });

  it("compte désactivé ET commerce désactivé : l'information part quand même", async () => {
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    const result = await service.changeEmail(admin(), { userId: f.ids.userA, email: "desactive@comptoir.example.com" });
    expect(result.notices).toBe("queued");
    expect(await emailOf(f.ids.userA)).toEqual({ email: "desactive@comptoir.example.com", active: false });
    const mail = fakeMailer();
    expect(await createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer }).run(workerDeps())).toEqual({ sent: 2, failed: 0 });
  });

  it("plus de 5 informations en file : tout part en deux passages, sans doublon", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "a1@example.com" });
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "a2@example.com" });
    await service.changeEmail(admin(), { userId: f.ids.userB, email: "b1@example.com" });
    const mail = fakeMailer();
    const sender = createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer });
    const first = await sender.run(workerDeps());
    const second = await sender.run(workerDeps());
    expect(first.sent + second.sent).toBe(6);
    expect(first.sent).toBeLessThanOrEqual(5);
    expect(mail.sent).toHaveLength(6);
    // Changé deux fois : l'adresse intermédiaire reçoit « nouvelle » puis « ancienne ».
    expect(mail.sent.filter((m) => m.to[0] === "a1@example.com")).toHaveLength(2);
    expect(mail.sent.filter((m) => m.to[0] === EMAILS.a)).toHaveLength(1);
    for (const m of mail.sent.filter((x) => x.to[0] === EMAILS.a)) {
      expect(m.text).not.toContain("a1@example.com");
      expect(m.text).not.toContain("a2@example.com");
    }
  });

  it("nom piégé (balises, retours à la ligne) et adresse avec caractères spéciaux : rien d'interprété", async () => {
    // Tour 2 : l'adresse garde une apostrophe (à échapper en HTML) mais n'a plus
    // de chevrons, que la connexion refuse (voir « chevrons collés » plus haut) ;
    // les balises et l'injection d'en-tête restent dans le nom.
    const address = "o'brien+test_1-x@comptoir.example.com";
    await f.handle.db.update(users).set({ name: "<b>Gérant</b>\r\nBcc: pirate@example.com" }).where(eq(users.id, f.ids.userA));
    await service.changeEmail(admin(), { userId: f.ids.userA, email: address });
    const mail = fakeMailer();
    await createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer }).run(workerDeps());
    expect(mail.sent).toHaveLength(2);
    for (const m of mail.sent) {
      expect(m.html).not.toContain("<b>Gérant");
      expect(m.html).toContain("&lt;b&gt;Gérant&lt;/b&gt;");
      expect(m.html).not.toContain("o'brien");
      expect(m.text).not.toMatch(/\r|\nBcc:/);
      expect(m.html).not.toMatch(/\r|\nBcc:/);
      expect(m.subject).not.toMatch(/[\r\n]/);
    }
    const toNew = mail.sent.find((m) => m.to[0] === address)!;
    expect(toNew.html).toContain("o&#39;brien+test_1-x@comptoir.example.com");
    expect(toNew.text).toContain(address);
  });

  it("arrêt du worker (drain) : plus aucun envoi ensuite", async () => {
    await service.changeEmail(admin(), { userId: f.ids.userA, email: "nouvelle@comptoir.example.com" });
    const mail = fakeMailer();
    const sender = createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer });
    await sender.drain({ logger }, 1000);
    expect(await sender.run(workerDeps())).toEqual({ sent: 0, failed: 0 });
    expect(mail.sent).toEqual([]);
    expect((await notices()).map((r) => r.emailStatus)).toEqual(["pending", "pending"]);
  });
});

describe("QA T151a — textes FR et EN", () => {
  const KEYS = [
    "admin.error.emailUnchanged",
    "admin.error.emailChangePasswordMissing",
    "admin.error.emailChangePasswordWrong",
    "admin.error.emailChangeTooManyAttempts",
    "admin.error.emailTaken",
    "admin.error.emailInvalid",
  ] as const;

  it.each(KEYS)("%s : présent en FR et en EN, différent, sans jargon", (key) => {
    const fr = adminFr[key];
    const en = adminEn[key];
    expect(fr.length).toBeGreaterThan(10);
    expect(en.length).toBeGreaterThan(10);
    expect(fr).not.toBe(en);
    expect(findClientJargon(fr)).toBeNull();
    expect(findClientJargon(en)).toBeNull();
  });

  it.each(["fr", "en"] as const)("e-mails d'information (%s) : sans jargon, sans lien, l'ancienne adresse ne voit pas la nouvelle", (locale) => {
    const old = buildEmailChangeEmail({ locale, kind: "old", name: "Élodie", email: "secrete@example.com" });
    const fresh = buildEmailChangeEmail({ locale, kind: "new", name: "Élodie", email: "nouvelle@example.com" });
    for (const m of [old, fresh]) {
      expect(findClientJargon(m.subject)).toBeNull();
      expect(findClientJargon(m.text)).toBeNull();
      expect(m.text + m.html).not.toMatch(/https?:|href=|www\./i);
      expect(m.html).toContain(`lang="${locale}"`);
    }
    expect(old.text + old.html).not.toContain("secrete@example.com");
    expect(fresh.text).toContain("nouvelle@example.com");
  });
});
