// QA T152a — comptes de l'équipe Tevee (moteur) : cas limites.
// - invitation d'équipe présentée par un chemin commerçant (renvoi, mot de
//   passe, désactivation, invitation d'un commerce) : jamais acceptée ;
// - membre invité puis désactivé avant d'accepter : lien fermé, e-mail retenu ;
//   réactivé : le lien et l'e-mail repartent ;
// - dernier compte actif quand l'autre n'a pas encore de mot de passe ;
//   `canDeactivate` de la liste = réponse réelle de la désactivation ;
// - adresse : majuscules, espaces, espace insécable, caractère invisible ;
// - changement d'adresse d'un membre invité vers une adresse prise ;
// - e-mail d'équipe (FR + EN) : nom échappé, aucun commerce ;
// - audit de tout le parcours : ni jeton, ni empreinte, ni lien chiffré, ni mot de passe.
// Aucune date fixe : l'heure de la base suit l'horloge du test (règle T38 sans objet).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { setClientUserActive } from "@/server/admin/management";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { accounts, auditLog, invitations, serviceState, sessions, users } from "@/server/db/schema";
import type { AlertMail } from "@/worker/notify";
import { createInvitationSender } from "@/worker/invitations";
import { createAuthFixture, EMAILS, everything, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { createEmailChangeService } from "./email-change";
import { NotFoundError, ValidationError } from "./errors";
import { createDataAccess } from "./index";
import { createInvitationService, type InvitationService } from "./invitations";
import { LoginRateLimiter } from "./login-rate-limit";
import { readPasswordHash } from "./password-storage";
import { usersRepository } from "./repositories/users";
import { createTeamService, type TeamService } from "./team";

const SECRET = "secret-de-test-qa-equipe-t152a-0123456789abcdef";
const APP = "http://localhost:3000";
const PASSWORD = "Choisi-par-la-QA-equipe-42";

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
const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
/** Un passage du worker : e-mails partis, jeton du dernier. */
async function runWorker() {
  const sent: AlertMail[] = [];
  await createInvitationSender({
    config: smtpConfig,
    mailer: {
      async send(mail: AlertMail) {
        sent.push(mail);
        return { rejected: [] };
      },
    },
    appUrl: APP,
    secret: SECRET,
  }).run({ db: f.handle.db, logger, now: () => new Date() });
  const last = sent.at(-1);
  const token = last ? /\/invitation#([A-Za-z0-9_-]{43})/.exec(last.text)?.[1] : undefined;
  return { sent, token };
}
async function signIn(email: string, password: string) {
  return f.service.signIn({ email, password, ip: `198.51.100.${(ip += 1) % 250}`, headers: new Headers(), locale: "fr" });
}
async function counts() {
  const n = async (table: typeof users | typeof invitations | typeof auditLog | typeof accounts) =>
    (await f.handle.db.select({ n: sql<number>`count(*)::int` }).from(table))[0]!.n;
  return { users: await n(users), invitations: await n(invitations), audit: await n(auditLog), accounts: await n(accounts) };
}
async function isActive(userId: string) {
  return (await f.handle.db.select({ active: users.active }).from(users).where(eq(users.id, userId)))[0]!.active;
}
async function memberWithPassword(email: string, name = "Membre Équipe") {
  const created = await team.createMemberWithInitialPassword(admin(), { email, name });
  return { id: created.user.id, email, password: created.initialPassword };
}
/** Écrit une ligne que les clés étrangères refuseraient (déclencheurs coupés pour la session de test). */
async function withoutForeignKeys<T>(run: () => Promise<T>): Promise<T> {
  await f.handle.db.execute(sql`SET session_replication_role = replica`);
  try {
    return await run();
  } finally {
    await f.handle.db.execute(sql`SET session_replication_role = DEFAULT`);
  }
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

describe("QA T152a — un membre de l'équipe par un chemin commerçant", () => {
  it("renvoi, mot de passe, désactivation et invitation d'un commerce : refusés, rien n'est écrit", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const first = await runWorker();
    const second = await memberWithPassword("second@tevee.example.com");
    const before = await counts();
    // Renvoi « commerçant » d'un membre de l'équipe, en prétendant qu'il est du client A.
    await refused(links.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }), NotFoundError);
    // Mot de passe « commerçant » (T52) donné à un membre de l'équipe.
    await refused(usersRepository(f.handle.db).resetClientUserPasswordHash(admin(), { clientId: f.ids.A, userId: user.id }, "empreinte-factice"), NotFoundError);
    // Désactivation « commerçant » (fiche client) : ne contourne pas la règle du dernier compte.
    const data = createDataAccess(f.handle.db);
    await refused(setClientUserActive(admin(), second.id, false, { data }), NotFoundError);
    await refused(setClientUserActive(admin(), f.ids.admin, false, { data }), NotFoundError);
    // Invitation d'un commerce avec l'adresse d'un membre (casse différente) : adresse déjà prise.
    await refused(
      links.createInvitation(admin(), { clientId: f.ids.A, email: " NINA@Tevee.Example.com ", name: "Nina bis" }),
      ValidationError,
      "admin.error.emailTaken",
    );
    expect(await counts()).toEqual(before);
    expect(await isActive(second.id)).toBe(true);
    expect(await readPasswordHash(f.handle.db, user.id)).toBeNull();
    expect(await links.readLink(first.token)).toMatchObject({ state: "valide" });
    expect(await links.listInvitations(admin(), f.ids.A)).toEqual([]);
  });

  it("inviter dans l'équipe l'adresse d'un commerçant encore invité (sans mot de passe) : adresse déjà prise", async () => {
    await links.createInvitation(admin(), { clientId: f.ids.A, email: "nouveau@comptoir.example.com", name: "Nouveau" });
    const before = await counts();
    await refused(team.inviteMember(admin(), { email: "Nouveau@Comptoir.Example.COM", name: "Pirate" }), ValidationError, "admin.error.emailTaken");
    await refused(team.createMemberWithInitialPassword(admin(), { email: "nouveau@comptoir.example.com ", name: "Pirate" }), ValidationError, "admin.error.emailTaken");
    expect(await counts()).toEqual(before);
  });

  it("lien d'équipe dont le compte serait devenu un commerçant (ligne forcée) : inconnu, refusé, rien n'est écrit", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const { token } = await runWorker();
    // La base refuse ce changement tant que l'invitation d'équipe vise le compte.
    await expect(f.handle.db.update(users).set({ role: "client", clientId: f.ids.A }).where(eq(users.id, user.id))).rejects.toThrow();
    await withoutForeignKeys(() => f.handle.db.update(users).set({ role: "client", clientId: f.ids.A }).where(eq(users.id, user.id)));
    expect(await links.readLink(token)).toEqual({ state: "inconnue" });
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "inconnue" });
    expect(await readPasswordHash(f.handle.db, user.id)).toBeNull();
    expect((await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId)))[0]!.usedAt).toBeNull();
  });

  it("lien d'un commerçant dont la ligne serait notée « admin » sans client (forcée) : inconnu, refusé", async () => {
    const { user } = await links.createInvitation(admin(), { clientId: f.ids.A, email: "lea@comptoir.example.com", name: "Léa" });
    const { token, sent } = await runWorker();
    expect(sent[0]!.subject).toBe("Votre accès à Tevee Screens");
    await withoutForeignKeys(() =>
      f.handle.db.update(invitations).set({ clientId: null, userRole: "admin" }).where(eq(invitations.userId, user.id)),
    );
    expect(await links.readLink(token)).toEqual({ state: "inconnue" });
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "inconnue" });
    expect(await readPasswordHash(f.handle.db, user.id)).toBeNull();
  });
});

describe("QA T152a — membre invité, désactivé avant d'accepter, puis réactivé", () => {
  it("désactivé avant l'envoi : l'e-mail ne part pas ; réactivé : il part, le lien marche, connexion → /admin", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    expect(await team.deactivateMember(admin(), { userId: user.id })).toMatchObject({ changed: true, sessionsClosed: 0 });
    expect((await runWorker()).sent).toEqual([]);
    const listed = (await team.listMembers(admin())).find((m) => m.id === user.id)!;
    expect(listed).toMatchObject({ active: false, canDeactivate: false, hasPassword: false, invitation: { id: invitationId, state: "en_attente" } });
    expect(await team.reactivateMember(admin(), { userId: user.id })).toMatchObject({ changed: true, user: { active: true } });
    const { sent, token } = await runWorker();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual(["nina@tevee.example.com"]);
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true, userId: user.id });
    expect(await signIn("nina@tevee.example.com", PASSWORD)).toMatchObject({ ok: true, home: "/admin" });
  });

  it("e-mail parti puis désactivé : le lien ne marche plus (lecture ET acceptation), aucun mot de passe posé", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const { token } = await runWorker();
    await team.deactivateMember(admin(), { userId: user.id });
    expect(await links.readLink(token)).toEqual({ state: "inconnue" });
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "inconnue" });
    expect(await readPasswordHash(f.handle.db, user.id)).toBeNull();
    expect((await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId)))[0]!.usedAt).toBeNull();
    expect(await signIn("nina@tevee.example.com", PASSWORD)).toMatchObject({ ok: false });
    // Renvoi refusé tant qu'il est désactivé ; réactivé, lien expiré : le renvoi marche, l'ancien lien est fermé.
    await refused(team.resendInvitation(admin(), { userId: user.id }), ValidationError, "admin.error.invitationUserInactive");
    await team.reactivateMember(admin(), { userId: user.id });
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 second'` as never }).where(eq(invitations.id, invitationId));
    expect(await links.readLink(token)).toEqual({ state: "expiree" });
    await team.resendInvitation(admin(), { userId: user.id });
    expect(await links.readLink(token)).toEqual({ state: "remplacee" });
    const again = await runWorker();
    expect(again.sent).toHaveLength(1);
    expect(await links.acceptInvitation({ token: again.token, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true });
  });

  it("deux renvois de suite : seul le dernier lien part et marche", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await team.resendInvitation(admin(), { userId: user.id });
    const last = await team.resendInvitation(admin(), { userId: user.id });
    const { sent, token } = await runWorker();
    expect(sent).toHaveLength(1);
    const open = await f.handle.db
      .select({ id: invitations.id })
      .from(invitations)
      .where(and(eq(invitations.userId, user.id), sql`${invitations.replacedAt} IS NULL`));
    expect(open).toEqual([{ id: last.invitationId }]);
    expect(await links.readLink(token)).toMatchObject({ state: "valide" });
    expect((await team.listMembers(admin())).find((m) => m.id === user.id)!.invitation).toMatchObject({ id: last.invitationId, state: "envoyee" });
  });

  it("session écrite après la désactivation (course avec une connexion) : refusée à la lecture", async () => {
    const second = await memberWithPassword("second@tevee.example.com");
    const signed = await signIn(second.email, second.password);
    const headers = requestHeadersFrom((signed as { headers: Headers }).headers);
    const [kept] = await f.handle.db.select().from(sessions).where(eq(sessions.userId, second.id));
    await team.deactivateMember(admin(), { userId: second.id });
    // La connexion concurrente a écrit sa session juste après la fermeture des sessions.
    await f.handle.db.insert(sessions).values(kept!);
    expect(await f.service.getSession(headers)).toBeNull();
  });
});

describe("QA T152a — dernier compte actif de l'équipe", () => {
  it("l'autre membre n'a pas encore de mot de passe : il ne compte pas, sauf après avoir accepté", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const { token } = await runWorker();
    let list = await team.listMembers(admin());
    // L'admin (seul avec un mot de passe) ne peut être désactivé par personne : l'invitée n'a aucune session possible.
    await refused(team.deactivateMember(asAdmin(user.id), { userId: f.ids.admin }), ValidationError, "admin.error.teamLastActiveAdmin");
    expect(await isActive(f.ids.admin)).toBe(true);
    expect(list.find((m) => m.id === f.ids.admin)).toMatchObject({ self: true, canDeactivate: false });
    // Elle accepte : elle peut désactiver l'admin, puis plus personne ne peut la désactiver.
    await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD });
    list = await team.listMembers(asAdmin(user.id));
    expect(list.find((m) => m.id === f.ids.admin)).toMatchObject({ canDeactivate: true });
    expect(await team.deactivateMember(asAdmin(user.id), { userId: f.ids.admin })).toMatchObject({ changed: true });
    expect(await signIn(EMAILS.admin, PASSWORDS.admin)).toMatchObject({ ok: false });
    await refused(team.deactivateMember(asAdmin(user.id), { userId: user.id }), ValidationError, "admin.error.teamSelfDeactivate");
    list = await team.listMembers(asAdmin(user.id));
    expect(list.every((m) => m.canDeactivate === false)).toBe(true);
    expect(await isActive(user.id)).toBe(true);
  });

  it("`canDeactivate` de la liste = réponse réelle de la désactivation, membre par membre", async () => {
    await team.inviteMember(admin(), { email: "invitee@tevee.example.com", name: "A Invitée" });
    await memberWithPassword("avec-mdp@tevee.example.com", "B Avec mot de passe");
    const off = await memberWithPassword("desactive@tevee.example.com", "C Désactivé");
    await team.deactivateMember(admin(), { userId: off.id });
    const list = await team.listMembers(admin());
    expect(list).toHaveLength(4);
    for (const member of list) {
      const outcome = await team.deactivateMember(admin(), { userId: member.id }).then(
        (r) => r.changed,
        () => false,
      );
      expect({ email: member.email, accepted: outcome }).toEqual({ email: member.email, accepted: member.canDeactivate });
      if (outcome) await team.reactivateMember(admin(), { userId: member.id });
    }
  });
});

describe("QA T152a — adresse d'un nouveau membre", () => {
  it.each([
    ["majuscules et espaces", "  NINA.Recrue@Tevee.Example.COM  "],
    ["espace insécable et tabulation autour", "\u00a0nina.recrue@tevee.example.com\t"],
    ["marque d'ordre d'octets en tête", "\ufeffNina.Recrue@tevee.example.com"],
  ])("%s : nettoyée, et la connexion marche avec l'adresse tapée autrement", async (_label, typed) => {
    const created = await team.createMemberWithInitialPassword(admin(), { email: typed, name: "Nina" });
    expect(created.user.email).toBe("nina.recrue@tevee.example.com");
    expect(await signIn("Nina.Recrue@TEVEE.example.com ", created.initialPassword)).toMatchObject({ ok: true, home: "/admin" });
  });

  it.each([
    ["espace sans chasse au milieu", "nina\u200b@tevee.example.com"],
    ["espace sans chasse à la fin", "nina@tevee.example.com\u200b"],
    ["inversion de sens", "nina@\u202etevee.example.com"],
    ["moitié d'emoji isolée", "nina\ud800@tevee.example.com"],
    ["retour à la ligne", "nina@tevee.example.com\nbcc@example.com"],
    ["arobase pleine chasse", "nina\uff20tevee.example.com"],
    ["deux arobases", "nina@@tevee.example.com"],
    ["tableau", ["nina@tevee.example.com"]],
    ["objet", { email: "nina@tevee.example.com" }],
  ])("%s : refusée avant toute écriture (invitation et mot de passe initial)", async (_label, email) => {
    const before = await counts();
    await refused(team.inviteMember(admin(), { email, name: "Nina" }), ValidationError, "admin.error.emailInvalid");
    await refused(team.createMemberWithInitialPassword(admin(), { email, name: "Nina" }), ValidationError, "admin.error.emailInvalid");
    expect(await counts()).toEqual(before);
  });

  it("nom trop long, nom avec caractère de contrôle, nom non texte : refusés avant toute écriture", async () => {
    const before = await counts();
    await refused(team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "N".repeat(1000) }), ValidationError, "admin.error.userNameLength");
    await refused(team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina\u0007" }), ValidationError, "admin.error.userNameInvalid");
    await refused(team.inviteMember(admin(), { email: "nina@tevee.example.com", name: 42 }), ValidationError, "admin.error.userNameLength");
    await refused(team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina", locale: "EN" }), ValidationError, "error.language.invalid");
    expect(await counts()).toEqual(before);
  });

  it("identifiant forgé (objet, tableau, vide) pour renvoyer / désactiver / réactiver : introuvable, rien ne change", async () => {
    const before = await counts();
    for (const userId of [{ id: f.ids.admin }, [f.ids.admin], "", undefined]) {
      await refused(team.resendInvitation(admin(), { userId }), NotFoundError);
      await refused(team.deactivateMember(admin(), { userId }), NotFoundError);
      await refused(team.reactivateMember(admin(), { userId }), NotFoundError);
    }
    expect(await counts()).toEqual(before);
  });
});

describe("QA T152a — changement d'adresse d'un membre invité (T151a)", () => {
  it("vers l'adresse d'un commerçant (casse différente) : refusé, l'invitation en cours reste valable", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const { token } = await runWorker();
    const change = createEmailChangeService({ db: f.handle.db, auth: f.auth, secret: SECRET, passwordLimiter: new LoginRateLimiter() });
    const before = await counts();
    await refused(change.changeEmail(admin(), { userId: user.id, email: ` ${EMAILS.a.toUpperCase()} ` }), ValidationError, "admin.error.emailTaken");
    expect(await counts()).toEqual(before);
    expect(await links.readLink(token)).toMatchObject({ state: "valide", email: "nina@tevee.example.com" });
  });

  it("vers une adresse avec majuscules : nettoyée ; la nouvelle invitation est celle de l'équipe (anglais gardé) et mène à /admin", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nick@tevee.example.com", name: "Nick", locale: "en" });
    await runWorker();
    const change = createEmailChangeService({ db: f.handle.db, auth: f.auth, secret: SECRET, passwordLimiter: new LoginRateLimiter() });
    const result = await change.changeEmail(admin(), { userId: user.id, email: "  Nick.New@Tevee.Example.com " });
    expect(result.user.email).toBe("nick.new@tevee.example.com");
    const [latest] = await f.handle.db
      .select()
      .from(invitations)
      .where(and(eq(invitations.userId, user.id), sql`${invitations.replacedAt} IS NULL`));
    expect(latest).toMatchObject({ clientId: null, userRole: "admin" });
    const { sent } = await runWorker();
    const invite = sent.find((m) => m.subject === "Your Tevee Screens administration access");
    expect(invite?.to).toEqual(["nick.new@tevee.example.com"]);
    const token = /\/invitation#([A-Za-z0-9_-]{43})/.exec(invite!.text)![1]!;
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true, userId: user.id });
    expect(await signIn("nick.new@tevee.example.com", PASSWORD)).toMatchObject({ ok: true, home: "/admin" });
    expect(await signIn("nick@tevee.example.com", PASSWORD)).toMatchObject({ ok: false });
  });
});

describe("QA T152a — e-mail d'équipe et audit", () => {
  it("nom avec balises (FR et EN) : échappé dans le HTML ; aucun commerce, aucun jargon", async () => {
    await team.inviteMember(admin(), { email: "html@tevee.example.com", name: `<img src=x onerror="alert(1)">` });
    await team.inviteMember(admin(), { email: "html-en@tevee.example.com", name: "<b>Bob</b> & Co", locale: "en" });
    const { sent } = await runWorker();
    expect(sent).toHaveLength(2);
    for (const mail of sent) {
      expect(mail.html).not.toMatch(/<img src=x|<b>Bob/);
      expect(mail.text).not.toMatch(/Le Comptoir|Boulangerie Martin|xibo|écrans de |screens of /i);
      expect(mail.html).not.toMatch(/Le Comptoir|Boulangerie Martin|xibo|écrans de |screens of /i);
    }
    const en = sent.find((m) => m.to[0] === "html-en@tevee.example.com")!;
    expect(en.subject).toBe("Your Tevee Screens administration access");
    expect(en.html).toContain("&lt;b&gt;Bob&lt;/b&gt; &amp; Co");
    expect(en.text).toContain("ask a member of the Tevee team for a new link");
    expect(en.text).not.toMatch(/[éèàç]|Bonjour|Choisir/);
  });

  it("tout le parcours : l'audit ne contient ni jeton, ni empreinte, ni lien chiffré, ni mot de passe (clair ou haché)", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const first = await runWorker();
    await team.resendInvitation(admin(), { userId: user.id });
    const [open] = await f.handle.db
      .select()
      .from(invitations)
      .where(and(eq(invitations.userId, user.id), sql`${invitations.replacedAt} IS NULL`));
    const second = await runWorker();
    await links.acceptInvitation({ token: second.token, password: PASSWORD, confirm: PASSWORD });
    const created = await team.createMemberWithInitialPassword(admin(), { email: "paul@tevee.example.com", name: "Paul" });
    await team.deactivateMember(admin(), { userId: created.user.id });
    await team.reactivateMember(admin(), { userId: created.user.id });
    const hashes = (await f.handle.db.select({ p: accounts.password }).from(accounts)).map((r) => r.p!);
    const allInvitations = await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id));
    const lines = await f.handle.db.select().from(auditLog);
    const actions = lines.map((l) => l.action);
    for (const a of ["team.invite", "team.invite_resend", "invitation.accept", "team.create", "team.deactivate", "team.reactivate"]) {
      expect(actions).toContain(a);
    }
    const dump = everything(lines);
    const forbidden = [first.token!, second.token!, PASSWORD, created.initialPassword, ...hashes, ...allInvitations.map((i) => i.tokenHash)];
    expect(open!.linkCiphertext).not.toBeNull();
    forbidden.push(open!.linkCiphertext!);
    for (const secret of forbidden) expect(dump).not.toContain(secret);
    expect(logs.join("\n")).not.toContain(first.token!);
    expect(logs.join("\n")).not.toContain(second.token!);
    // Chaque ligne de l'équipe est hors de tout client.
    expect(lines.filter((l) => l.action.startsWith("team.")).every((l) => l.clientId === null)).toBe(true);
  });
});
