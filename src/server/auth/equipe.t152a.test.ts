// T152a : comptes de l'équipe Tevee depuis l'administration (moteur).
// Aucune date fixe : l'heure de la base suit l'horloge du test (Date.now),
// la durée d'un lien (72 h) est relative (règle T38 sans objet).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, isNull, sql } from "drizzle-orm";
import { translateAdmin } from "@/i18n/admin";
import { auditActionLabel } from "@/app/admin/journal/labels";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { accounts, auditLog, invitations, serviceState, sessions, users } from "@/server/db/schema";
import type { AlertMail } from "@/worker/notify";
import { createInvitationSender } from "@/worker/invitations";
import { createAuthFixture, EMAILS, everything, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { upsertAdmin } from "./bootstrap";
import { createEmailChangeService } from "./email-change";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { hashInvitationToken } from "./invitation-token";
import { createInvitationService, type InvitationService } from "./invitations";
import { LoginRateLimiter } from "./login-rate-limit";
import { readPasswordHash } from "./password-storage";
import { createTeamService, type TeamService } from "./team";

const SECRET = "secret-de-test-equipe-tevee-t152a-0123456789";
const APP = "http://localhost:3000";
const PASSWORD = "Choisi-par-le-nouveau-membre-42";

let f: AuthFixture;
let team: TeamService;
let links: InvitationService;
let ip = 0;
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
const asAdmin = (userId: string) => ({ userId, role: "admin" as const, clientId: null });

async function refused(promise: Promise<unknown>, type: abstract new (...args: never[]) => Error, key?: string) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(type);
  if (key !== undefined) expect((error as { messageRef?: { key: string } }).messageRef?.key).toBe(key);
  return error as Error;
}
async function smtp(enabled: boolean | null) {
  await f.handle.db
    .insert(serviceState)
    .values({ id: 1, emailEnabled: enabled })
    .onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: enabled } });
}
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
const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
/** Fait passer le worker une fois ; renvoie les e-mails partis et le jeton du dernier. */
async function runWorker() {
  const mail = fakeMailer();
  await createInvitationSender({ config: smtpConfig, mailer: mail.mailer, appUrl: APP, secret: SECRET }).run({
    db: f.handle.db,
    logger,
    now: () => new Date(),
  });
  const last = mail.sent.at(-1);
  const token = last ? /\/invitation#([A-Za-z0-9_-]{43})/.exec(last.text)?.[1] : undefined;
  return { sent: mail.sent, token };
}
async function signIn(email: string, password: string) {
  return f.service.signIn({ email, password, ip: `198.51.100.${(ip += 1) % 250}`, headers: new Headers(), locale: "fr" });
}
async function audit(action: string) {
  return f.handle.db.select().from(auditLog).where(eq(auditLog.action, action));
}
async function counts() {
  const [u] = await f.handle.db.select({ n: sql<number>`count(*)::int` }).from(users);
  const [i] = await f.handle.db.select({ n: sql<number>`count(*)::int` }).from(invitations);
  const [a] = await f.handle.db.select({ n: sql<number>`count(*)::int` }).from(auditLog);
  return { users: u!.n, invitations: i!.n, audit: a!.n };
}
/** Un deuxième membre de l'équipe, avec un mot de passe initial connu de ce test. */
async function memberWithPassword(email = "second@tevee.example.com") {
  const created = await team.createMemberWithInitialPassword(admin(), { email, name: "Second Membre" });
  return { id: created.user.id, email, password: created.initialPassword };
}
async function sessionCount(userId: string) {
  return (await f.handle.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId))).length;
}
async function isActive(userId: string) {
  const [row] = await f.handle.db.select({ active: users.active }).from(users).where(eq(users.id, userId));
  return row!.active;
}

beforeEach(async () => {
  logs.length = 0;
  f = await createAuthFixture();
  team = createTeamService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  links = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await smtp(true);
});
afterEach(async () => {
  await f.close();
});

describe("T152a — réservé à l'équipe Tevee hors de l'espace d'un client", () => {
  const who = [
    ["commerçant", clientA],
    ["gérant", gerantA],
    ["admin dans l'espace d'un client", adminInSpace],
  ] as const;
  it.each(who)("%s : chaque fonction est refusée, rien n'est écrit", async (_label, ctx) => {
    const second = await memberWithPassword();
    const invited = await team.inviteMember(admin(), { email: "invite@tevee.example.com", name: "Invité" });
    const before = await counts();
    const sessionsBefore = await sessionCount(second.id);
    await refused(team.listMembers(ctx()), AccessDeniedError);
    await refused(team.emailAvailability(ctx()), AccessDeniedError);
    await refused(team.inviteMember(ctx(), { email: "pirate@tevee.example.com", name: "Pirate" }), AccessDeniedError);
    await refused(team.createMemberWithInitialPassword(ctx(), { email: "pirate2@tevee.example.com", name: "Pirate" }), AccessDeniedError);
    await refused(team.resendInvitation(ctx(), { userId: invited.user.id }), AccessDeniedError);
    await refused(team.deactivateMember(ctx(), { userId: second.id }), AccessDeniedError);
    await refused(team.reactivateMember(ctx(), { userId: second.id }), AccessDeniedError);
    expect(await counts()).toEqual(before);
    expect(await isActive(second.id)).toBe(true);
    expect(await sessionCount(second.id)).toBe(sessionsBefore);
  });

  it("une invitation d'équipe n'apparaît pas dans les invitations d'un client", async () => {
    await team.inviteMember(admin(), { email: "invite@tevee.example.com", name: "Invité" });
    expect(await links.listInvitations(admin(), f.ids.A)).toEqual([]);
    expect(await links.listInvitations(admin(), f.ids.B)).toEqual([]);
  });
});

describe("T152a — liste des comptes de l'équipe", () => {
  it("nom, e-mail, actif, dernière connexion, mot de passe, état de l'invitation ; pas de commerçant", async () => {
    await f.login("admin");
    const invited = await team.inviteMember(admin(), { email: "invite@tevee.example.com", name: "Bérénice Invitée" });
    const second = await memberWithPassword();
    const list = await team.listMembers(admin());
    expect(list.map((m) => m.email)).toEqual([EMAILS.admin, invited.user.email, second.email]);
    const [me, inv, sec] = list;
    expect(me).toMatchObject({ name: "Admin Tevee", active: true, hasPassword: true, self: true, canDeactivate: false, invitation: null });
    expect(me!.lastSignInAt).toBeInstanceOf(Date);
    expect(Math.abs(me!.lastSignInAt!.getTime() - Date.now())).toBeLessThan(60_000);
    expect(inv).toMatchObject({ name: "Bérénice Invitée", active: true, hasPassword: false, self: false, lastSignInAt: null, canDeactivate: true });
    expect(inv!.invitation).toMatchObject({ id: invited.invitationId, state: "en_attente", userId: invited.user.id });
    expect(sec).toMatchObject({ hasPassword: true, lastSignInAt: null, canDeactivate: true, invitation: null });
    await team.deactivateMember(admin(), { userId: second.id });
    const after = await team.listMembers(admin());
    expect(after.find((m) => m.id === second.id)).toMatchObject({ active: false, canDeactivate: false });
    expect(JSON.stringify(after)).not.toMatch(/token|ciphertext|empreinte|scrypt/i);
  });

  it("nombre de requêtes fixe, quel que soit le nombre de comptes", async () => {
    const client = (f.handle.db as unknown as { $client: { query: (...a: unknown[]) => Promise<unknown> } }).$client;
    const query = client.query.bind(client);
    let n = 0;
    client.query = (...args: unknown[]) => {
      n += 1;
      return query(...args);
    };
    n = 0;
    await team.listMembers(admin());
    const withOne = n;
    for (let i = 0; i < 4; i++) await team.inviteMember(admin(), { email: `membre-${i}@tevee.example.com`, name: `Membre ${i}` });
    await memberWithPassword();
    n = 0;
    const list = await team.listMembers(admin());
    expect(list).toHaveLength(6);
    expect(n).toBeGreaterThan(0);
    expect(n).toBe(withOne);
    expect(n).toBeLessThanOrEqual(2);
    client.query = query;
  });
});

describe("T152a — inviter un membre de l'équipe par e-mail", () => {
  it("compte admin sans mot de passe, invitation sans client, audit sans jeton ; adresse nettoyée", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "  Nouvelle.Recrue@Tevee.Example.COM ", name: "  Nina Recrue " });
    expect(user).toMatchObject({ email: "nouvelle.recrue@tevee.example.com", name: "Nina Recrue", role: "admin", clientId: null, active: true, locale: "fr" });
    expect(await readPasswordHash(f.handle.db, user.id)).toBeNull();
    const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId));
    expect(row).toMatchObject({ userId: user.id, clientId: null, userRole: "admin", emailStatus: "pending" });
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBe(72 * 3_600_000);
    const [line] = await audit("team.invite");
    expect(line).toMatchObject({ actorUserId: f.ids.admin, clientId: null, targetId: user.id, details: { email: user.email, invitationId } });
    expect(everything(line)).not.toContain(row!.tokenHash);
    expect(await audit("user.create")).toEqual([]);
  });

  it("e-mail d'invitation propre à l'équipe (FR, puis EN), sans nom de commerce ; le lien mène à /admin", async () => {
    const fr = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const first = await runWorker();
    expect(first.sent).toHaveLength(1);
    const mail = first.sent[0]!;
    expect(mail.to).toEqual(["nina@tevee.example.com"]);
    expect(mail.subject).toBe("Votre accès à l'administration Tevee Screens");
    expect(mail.text).toContain("Bonjour Nina,");
    expect(mail.text).toContain("compte d'administration de Tevee Screens");
    expect(mail.text).toContain("demandez un nouveau lien à un membre de l'équipe Tevee");
    for (const body of [mail.text, mail.html ?? ""]) {
      expect(body).not.toMatch(/Le Comptoir|Boulangerie Martin|écrans de |xibo/i);
      expect(body).toContain(`${APP}/invitation#${first.token}`);
    }
    expect(logs.join("\n")).not.toContain(first.token!);
    expect(await links.readLink(first.token)).toEqual({ state: "valide", name: "Nina", email: "nina@tevee.example.com", locale: "fr", team: true });
    const accepted = await links.acceptInvitation({ token: first.token, password: PASSWORD, confirm: PASSWORD });
    expect(accepted).toEqual({ ok: true, userId: fr.user.id, email: "nina@tevee.example.com" });
    const [acceptLine] = await audit("invitation.accept");
    expect(acceptLine).toMatchObject({ actorUserId: fr.user.id, clientId: null, targetId: fr.user.id });
    const signed = await signIn("nina@tevee.example.com", PASSWORD);
    expect(signed).toMatchObject({ ok: true, home: "/admin" });
    const session = await f.service.getSession(requestHeadersFrom((signed as { headers: Headers }).headers));
    expect(session).toMatchObject({ user: { role: "admin" }, actingAs: false, client: null });
    expect((await team.listMembers(admin())).find((m) => m.id === fr.user.id)).toMatchObject({ hasPassword: true, invitation: { state: "acceptee" } });

    await team.inviteMember(admin(), { email: "nick@tevee.example.com", name: "Nick", locale: "en" });
    const en = await runWorker();
    expect(en.sent[0]!.subject).toBe("Your Tevee Screens administration access");
    expect(en.sent[0]!.text).toContain("Hello Nick,");
    expect(en.sent[0]!.text).toContain("Tevee Screens administration account");
    expect(en.sent[0]!.text).not.toMatch(/Le Comptoir|Boulangerie Martin|screens of /);
    expect(en.sent[0]!.html).toContain('<html lang="en">');
  });

  it("adresse déjà prise par un commerçant (casse différente) ou par un admin : message clair, rien n'est créé", async () => {
    const before = await counts();
    const error = await refused(
      team.inviteMember(admin(), { email: ` ${EMAILS.a.toUpperCase()} `, name: "Doublon" }),
      ValidationError,
      "admin.error.emailTaken",
    );
    expect(error.message).toBe("Cette adresse e-mail est déjà utilisée par un autre compte.");
    await refused(team.inviteMember(admin(), { email: "Admin@Tevee.Example.com", name: "Doublon" }), ValidationError, "admin.error.emailTaken");
    await refused(team.createMemberWithInitialPassword(admin(), { email: EMAILS.b.toUpperCase(), name: "Doublon" }), ValidationError, "admin.error.emailTaken");
    expect(await counts()).toEqual(before);
  });

  it("deux invitations simultanées de la même adresse : une seule passe", async () => {
    const results = await Promise.allSettled([
      team.inviteMember(admin(), { email: "meme@tevee.example.com", name: "Un" }),
      team.inviteMember(admin(), { email: "MEME@tevee.example.com", name: "Deux" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((failure.reason as { messageRef?: { key: string } }).messageRef?.key).toBe("admin.error.emailTaken");
  });

  it.each(["", "sans-arobase.example.com", "a@b", "espace dedans@example.com", "x\u0000@example.com", 42, null])(
    "adresse invalide (%j) : refusée avec la règle de la connexion",
    async (email) => {
      await refused(team.inviteMember(admin(), { email, name: "X" }), ValidationError, "admin.error.emailInvalid");
    },
  );

  it("nom vide ou langue inconnue : refusés", async () => {
    await refused(team.inviteMember(admin(), { email: "x@tevee.example.com", name: "   " }), ValidationError, "admin.error.userNameLength");
    await refused(team.inviteMember(admin(), { email: "x@tevee.example.com", name: "X", locale: "de" }), ValidationError, "error.language.invalid");
  });

  it.each([
    [false, "admin.error.invitationEmailOff"],
    [null, "admin.error.invitationEmailUnknown"],
  ] as const)("envoi d'e-mails non réglé (%s) : refus clair avant toute écriture ; le mot de passe initial reste possible", async (enabled, key) => {
    await smtp(enabled);
    const before = await counts();
    await refused(team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" }), ValidationError, key);
    expect(await counts()).toEqual(before);
    expect(await team.emailAvailability(admin())).toMatchObject({ canSend: false });
    const created = await team.createMemberWithInitialPassword(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    expect(created.user).toMatchObject({ role: "admin", clientId: null, email: "nina@tevee.example.com" });
    expect(await signIn("nina@tevee.example.com", created.initialPassword)).toMatchObject({ ok: true, home: "/admin" });
  });
});

describe("T152a — mot de passe initial", () => {
  it("généré, haché, jamais dans l'audit ; ligne team.create", async () => {
    const created = await team.createMemberWithInitialPassword(admin(), { email: "Paul@Tevee.example.com", name: "Paul", locale: "en" });
    expect(created.initialPassword.length).toBeGreaterThanOrEqual(12);
    expect(created.user).toMatchObject({ email: "paul@tevee.example.com", locale: "en", role: "admin" });
    const hash = await readPasswordHash(f.handle.db, created.user.id);
    expect(hash).not.toBeNull();
    expect(hash).not.toContain(created.initialPassword);
    const [line] = await audit("team.create");
    expect(line).toMatchObject({ clientId: null, targetId: created.user.id, details: { email: "paul@tevee.example.com", via: "initialPassword" } });
    expect(everything(await f.handle.db.select().from(auditLog))).not.toContain(created.initialPassword);
    expect(everything(await f.handle.db.select().from(auditLog))).not.toContain(hash!);
    expect(await f.handle.db.select().from(invitations)).toEqual([]);
  });
});

describe("T152a — renvoyer l'invitation d'un membre", () => {
  it("invitation expirée puis renvoyée : l'ancien lien est fermé, le nouveau marche", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const first = await runWorker();
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 second'` as never }).where(eq(invitations.id, invitationId));
    expect(await links.readLink(first.token)).toEqual({ state: "expiree" });
    expect((await team.listMembers(admin())).find((m) => m.id === user.id)!.invitation!.state).toBe("expiree");
    const again = await team.resendInvitation(admin(), { userId: user.id });
    expect(again.invitationId).not.toBe(invitationId);
    expect(await links.readLink(first.token)).toEqual({ state: "remplacee" });
    const second = await runWorker();
    expect(second.sent).toHaveLength(1);
    expect(second.sent[0]!.subject).toBe("Votre accès à l'administration Tevee Screens");
    expect(await links.readLink(second.token)).toMatchObject({ state: "valide" });
    const [line] = await audit("team.invite_resend");
    expect(line).toMatchObject({ clientId: null, targetId: user.id, details: { email: user.email, invitationId: again.invitationId } });
    expect(await links.acceptInvitation({ token: first.token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    expect(await links.acceptInvitation({ token: second.token, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true });
  });

  it("refus : envoi non réglé (ancien lien gardé), déjà acceptée, compte désactivé, commerçant, inconnu, jamais invité", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const first = await runWorker();
    await smtp(false);
    await refused(team.resendInvitation(admin(), { userId: user.id }), ValidationError, "admin.error.invitationEmailOff");
    expect(await links.readLink(first.token)).toMatchObject({ state: "valide" });
    await smtp(true);
    await team.deactivateMember(admin(), { userId: user.id });
    await refused(team.resendInvitation(admin(), { userId: user.id }), ValidationError, "admin.error.invitationUserInactive");
    expect(await links.readLink(first.token)).toEqual({ state: "inconnue" });
    await team.reactivateMember(admin(), { userId: user.id });
    expect(await links.readLink(first.token)).toMatchObject({ state: "valide" });
    await links.acceptInvitation({ token: first.token, password: PASSWORD, confirm: PASSWORD });
    await refused(team.resendInvitation(admin(), { userId: user.id }), ValidationError, "admin.error.invitationAccepted");
    await refused(team.resendInvitation(admin(), { userId: f.ids.userA }), NotFoundError);
    await refused(team.resendInvitation(admin(), { userId: "inconnu" }), NotFoundError);
    const second = await memberWithPassword();
    await refused(team.resendInvitation(admin(), { userId: second.id }), NotFoundError);
    expect(await audit("team.invite_resend")).toEqual([]);
  });

  it("mot de passe posé sans invitation acceptée : plus d'invitation à renvoyer", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await f.handle.db.insert(accounts).values({ userId: user.id, accountId: user.id, providerId: "credential", password: "empreinte-factice" });
    const error = await refused(team.resendInvitation(admin(), { userId: user.id }), ValidationError, "admin.error.teamInvitationClosedByPassword");
    expect(error.message).toContain("déjà un mot de passe");
  });

  it("mot de passe posé par create-admin sur un membre invité : lien fermé, e-mail jamais envoyé, mot de passe gardé", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    // Lien connu du test : l'e-mail est parti une première fois…
    const first = await runWorker();
    expect(first.sent).toHaveLength(1);
    // … puis une seconde invitation, encore en file, avant que create-admin ne pose un mot de passe.
    await team.resendInvitation(admin(), { userId: user.id });
    await upsertAdmin(f.handle.db, { email: "Nina@Tevee.example.com", password: "Pose-par-create-admin-77" });
    const hash = await readPasswordHash(f.handle.db, user.id);
    expect(hash).not.toBeNull();
    expect((await runWorker()).sent).toEqual([]);
    // T202 : create-admin a marqué remplacée l'invitation encore en file (lien chiffré effacé), jamais essayée.
    expect(await f.handle.db.select().from(invitations).where(and(eq(invitations.userId, user.id), isNull(invitations.replacedAt)))).toEqual([]);
    const queued = (await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id))).find((r) => r.tokenHash !== hashInvitationToken(first.token!));
    expect(queued).toMatchObject({ emailStatus: "pending", emailAttempts: 0, linkCiphertext: null, usedAt: null });
    expect(queued!.replacedAt).not.toBeNull();
    // L'ancien lien (déjà remplacé) et un lien encore ouvert répondent « remplacé ».
    expect(await links.readLink(first.token)).toEqual({ state: "remplacee" });
    await f.handle.db.update(invitations).set({ replacedAt: null }).where(eq(invitations.tokenHash, hashInvitationToken(first.token!)));
    expect(await links.readLink(first.token)).toEqual({ state: "remplacee" });
    expect(await links.acceptInvitation({ token: first.token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    expect(await readPasswordHash(f.handle.db, user.id)).toBe(hash);
    expect(await audit("invitation.accept")).toEqual([]);
    expect(await signIn("nina@tevee.example.com", "Pose-par-create-admin-77")).toMatchObject({ ok: true, home: "/admin" });
    expect((await team.listMembers(admin())).find((m) => m.id === user.id)).toMatchObject({ hasPassword: true, invitation: { state: "annulee", stale: false } });
    await refused(team.resendInvitation(admin(), { userId: user.id }), ValidationError, "admin.error.teamInvitationClosedByPassword");
  });

  it("acceptation pendant laquelle un mot de passe apparaît (lu après la vérification du lien) : rien n'est écrit", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const { token } = await runWorker();
    // Le mot de passe est posé juste après la lecture du lien (hachage du mot de passe choisi).
    const before = links.readLink.bind(links);
    const spy = vi.spyOn(links, "readLink").mockImplementationOnce(async (t) => {
      const state = await before(t);
      await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: "Pose-par-create-admin-77" });
      return state;
    });
    const hash = async () => readPasswordHash(f.handle.db, user.id);
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    spy.mockRestore();
    expect(await signIn("nina@tevee.example.com", PASSWORD)).toMatchObject({ ok: false });
    expect(await hash()).not.toBeNull();
    expect(await audit("invitation.accept")).toEqual([]);
  });

  it("changement d'adresse d'un membre invité (T151a) : l'invitation repart vers la nouvelle adresse", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const first = await runWorker();
    const change = createEmailChangeService({ db: f.handle.db, auth: f.auth, secret: SECRET, passwordLimiter: new LoginRateLimiter() });
    const result = await change.changeEmail(admin(), { userId: user.id, email: "nina.bis@tevee.example.com" });
    expect(result.invitation).toMatchObject({ emailSending: true });
    expect(await links.readLink(first.token)).toEqual({ state: "remplacee" });
    const second = await runWorker();
    expect(second.sent.map((m) => m.to)).toContainEqual(["nina.bis@tevee.example.com"]);
    const invite = second.sent.find((m) => m.subject === "Votre accès à l'administration Tevee Screens")!;
    expect(invite.to).toEqual(["nina.bis@tevee.example.com"]);
    expect(await audit("team.invite_resend")).toHaveLength(1);
  });
});

describe("T152a — désactiver / réactiver un membre", () => {
  it("se désactiver soi-même : refusé, message clair (FR + EN)", async () => {
    await memberWithPassword();
    const error = await refused(team.deactivateMember(admin(), { userId: f.ids.admin }), ValidationError, "admin.error.teamSelfDeactivate");
    expect(error.message).toBe(translateAdmin("fr", "admin.error.teamSelfDeactivate"));
    expect(translateAdmin("en", "admin.error.teamSelfDeactivate")).toContain("your own account");
    expect(await isActive(f.ids.admin)).toBe(true);
  });

  it("désactivé : sessions fermées, ne peut plus se connecter ; réactivé : se reconnecte ; audit des deux", async () => {
    const second = await memberWithPassword();
    const signed = await signIn(second.email, second.password);
    expect(signed).toMatchObject({ ok: true, home: "/admin" });
    const headers = requestHeadersFrom((signed as { headers: Headers }).headers);
    expect(await f.service.getSession(headers)).not.toBeNull();
    const done = await team.deactivateMember(admin(), { userId: second.id });
    expect(done).toMatchObject({ changed: true, sessionsClosed: 1, user: { active: false } });
    expect(await sessionCount(second.id)).toBe(0);
    expect(await f.service.getSession(headers)).toBeNull();
    expect(await signIn(second.email, second.password)).toMatchObject({ ok: false, reason: "invalid" });
    const [off] = await audit("team.deactivate");
    expect(off).toMatchObject({ actorUserId: f.ids.admin, clientId: null, targetId: second.id, details: { email: second.email, sessionsClosed: 1 } });
    // Deuxième demande (double clic) : rien ne change, pas de seconde ligne.
    expect(await team.deactivateMember(admin(), { userId: second.id })).toMatchObject({ changed: false });
    expect(await audit("team.deactivate")).toHaveLength(1);

    expect(await team.reactivateMember(admin(), { userId: second.id })).toMatchObject({ changed: true, user: { active: true } });
    expect(await signIn(second.email, second.password)).toMatchObject({ ok: true, home: "/admin" });
    const [on] = await audit("team.reactivate");
    expect(on).toMatchObject({ actorUserId: f.ids.admin, clientId: null, targetId: second.id, details: { email: second.email } });
    expect(await team.reactivateMember(admin(), { userId: second.id })).toMatchObject({ changed: false });
    expect(await audit("team.reactivate")).toHaveLength(1);
  });

  it("un commerçant ou un compte inconnu n'est pas un membre de l'équipe : introuvable, rien ne change", async () => {
    await refused(team.deactivateMember(admin(), { userId: f.ids.userA }), NotFoundError);
    await refused(team.reactivateMember(admin(), { userId: f.ids.userB }), NotFoundError);
    await refused(team.deactivateMember(admin(), { userId: "inconnu" }), NotFoundError);
    await refused(team.deactivateMember(admin(), { userId: 42 }), NotFoundError);
    expect(await isActive(f.ids.userA)).toBe(true);
  });

  it("dernier compte actif qui peut se connecter : refusé (la personne qui agit a été désactivée entre-temps)", async () => {
    const second = await memberWithPassword();
    // Un membre invité (actif, sans mot de passe) ne compte pas : il ne peut pas encore se connecter.
    await team.inviteMember(admin(), { email: "invite@tevee.example.com", name: "Invité" });
    await team.deactivateMember(admin(), { userId: second.id });
    // `second` agit avec une session d'avant sa désactivation.
    const error = await refused(
      team.deactivateMember(asAdmin(second.id), { userId: f.ids.admin }),
      ValidationError,
      "admin.error.teamLastActiveAdmin",
    );
    expect(error.message).toBe(translateAdmin("fr", "admin.error.teamLastActiveAdmin"));
    expect(translateAdmin("en", "admin.error.teamLastActiveAdmin")).toContain("last active Tevee team account");
    expect(await isActive(f.ids.admin)).toBe(true);
  });

  it("course : deux admins se désactivent l'un l'autre au même moment → un seul passe, il en reste un actif", async () => {
    const second = await memberWithPassword();
    const results = await Promise.allSettled([
      team.deactivateMember(admin(), { userId: second.id }),
      team.deactivateMember(asAdmin(second.id), { userId: f.ids.admin }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((failure.reason as { messageRef?: { key: string } }).messageRef?.key).toBe("admin.error.teamLastActiveAdmin");
    const active = await f.handle.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, "admin"), eq(users.active, true)));
    expect(active).toHaveLength(1);
    expect(await audit("team.deactivate")).toHaveLength(1);
  });

  it("trois admins : la personne désactivée entre-temps ne peut plus désactiver les autres", async () => {
    const second = await memberWithPassword();
    const third = await memberWithPassword("troisieme@tevee.example.com");
    await team.deactivateMember(admin(), { userId: second.id });
    await refused(team.deactivateMember(asAdmin(second.id), { userId: third.id }), AccessDeniedError);
    await refused(team.reactivateMember(asAdmin(second.id), { userId: second.id }), AccessDeniedError);
    expect(await isActive(third.id)).toBe(true);
    expect(await isActive(second.id)).toBe(false);
  });
});

describe("T152a — la base refuse une invitation incohérente avec le compte", () => {
  const insert = (values: { userId: string; clientId: string | null; userRole?: "admin" | "client" }) =>
    f.handle.db.insert(invitations).values({
      ...values,
      tokenHash: `empreinte-${Math.random()}`,
      expiresAt: sql`now() + interval '72 hours'` as never,
    });
  it.each([
    ["commerçant sans client", () => ({ userId: f.ids.userA, clientId: null, userRole: "client" as const })],
    ["commerçant noté admin", () => ({ userId: f.ids.userA, clientId: null, userRole: "admin" as const })],
    ["admin avec un client", () => ({ userId: f.ids.admin, clientId: f.ids.A, userRole: "admin" as const })],
    ["admin noté commerçant", () => ({ userId: f.ids.admin, clientId: f.ids.A })],
    ["commerçant avec le client d'un autre", () => ({ userId: f.ids.userA, clientId: f.ids.B })],
  ])("%s : refusé", async (_label, values) => {
    await expect(insert(values())).rejects.toThrow();
    expect(await f.handle.db.select().from(invitations)).toEqual([]);
  });
});

describe("T152a — journal d'audit : étiquettes FR + EN", () => {
  it.each([
    ["team.invite", "Membre de l'équipe Tevee invité", "Tevee team member invited"],
    ["team.invite_resend", "Nouvelle invitation pour un membre de l'équipe Tevee", "New invitation for a Tevee team member"],
    ["team.create", "Membre de l'équipe Tevee créé avec un mot de passe initial", "Tevee team member created with an initial password"],
    ["team.deactivate", "Membre de l'équipe Tevee désactivé", "Tevee team member deactivated"],
    ["team.reactivate", "Membre de l'équipe Tevee réactivé", "Tevee team member reactivated"],
  ])("%s", (action, fr, en) => {
    expect(auditActionLabel(action)).toBe(fr);
    expect(auditActionLabel(action, "en")).toBe(en);
  });
});
