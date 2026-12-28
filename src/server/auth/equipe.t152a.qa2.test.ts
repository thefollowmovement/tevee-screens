// QA T152a (tour 2) — invitation d'équipe fermée par un mot de passe posé
// autrement (`create-admin`, via `upsertAdmin`, le vrai code de la commande) :
// - le lien est « remplacé » à la lecture ET à l'acceptation, rien n'est écrit ;
// - la file d'envoi ne l'envoie pas, même réessayée plus tard ;
// - le balayage d'expiration efface le lien chiffré, la liste reste « annulée » ;
// - renvoi après `create-admin` : refusé, rien n'est écrit ;
// - `create-admin` APRÈS l'envoi : le lien reçu ne marche plus ;
// - invitation d'un COMMERÇANT : non touchée par la nouvelle règle (même si
//   une ligne de mot de passe existe) ;
// - un compte de l'équipe avec une ligne `credential` SANS mot de passe : l'invitation part.
// Aucune date fixe : décalages relatifs à l'horloge (règle T38 sans objet).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { accounts, auditLog, invitations, serviceState, users } from "@/server/db/schema";
import type { AlertMail } from "@/worker/notify";
import { createInvitationSender } from "@/worker/invitations";
import { createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { upsertAdmin } from "./bootstrap";
import { ValidationError } from "./errors";
import { openInvitationToken } from "./invitation-token";
import { createInvitationService, type InvitationService } from "./invitations";
import { readPasswordHash } from "./password-storage";
import { createTeamService, type TeamService } from "./team";

const SECRET = "secret-de-test-qa2-equipe-t152a-0123456789abcdef";
const APP = "http://localhost:3000";
const PASSWORD = "Choisi-par-la-QA-tour2-42";
const CLI_PASSWORD = "Pose-par-create-admin-QA2-77";
const HOUR = 3_600_000;

let f: AuthFixture;
let team: TeamService;
let links: InvitationService;
const logs: string[] = [];
const logger = {
  info: (m: string) => void logs.push(m),
  warn: (m: string) => void logs.push(m),
  error: (m: string) => void logs.push(m),
};
const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});

async function runWorker(offsetMs = 0) {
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
  }).run({ db: f.handle.db, logger, now: () => new Date(Date.now() + offsetMs) });
  const last = sent.at(-1);
  const token = last ? /\/invitation#([A-Za-z0-9_-]{43})/.exec(last.text)?.[1] : undefined;
  return { sent, token };
}
async function invitationRow(id: string) {
  return (await f.handle.db.select().from(invitations).where(eq(invitations.id, id)))[0]!;
}
async function counts() {
  const n = async (table: typeof users | typeof invitations | typeof auditLog | typeof accounts) =>
    (await f.handle.db.select({ n: sql<number>`count(*)::int` }).from(table))[0]!.n;
  return { users: await n(users), invitations: await n(invitations), audit: await n(auditLog), accounts: await n(accounts) };
}
async function refused(promise: Promise<unknown>, key: string) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as { messageRef?: { key: string } }).messageRef?.key).toBe(key);
}
/** Le lien chiffré tel qu'il est en base, ouvert comme le ferait le worker (pour lire le jeton sans envoyer). */
async function tokenFromSeal(invitationId: string): Promise<string> {
  const row = await invitationRow(invitationId);
  const token = openInvitationToken(SECRET, invitationId, row.linkCiphertext!);
  expect(token).not.toBeNull();
  return token!;
}

beforeEach(async () => {
  logs.length = 0;
  f = await createAuthFixture();
  team = createTeamService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  links = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
});
afterEach(async () => {
  await f.close();
});

describe("QA2 T152a — invitation d'équipe puis `create-admin` avant l'envoi", () => {
  it("lien remplacé (lecture et acceptation), rien d'écrit ; file : jamais envoyée ; liste « annulée »", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const token = await tokenFromSeal(invitationId);
    expect(await links.readLink(token)).toMatchObject({ state: "valide" });
    // create-admin avec la même adresse, en majuscules : remplace le mot de passe du compte existant.
    expect(await upsertAdmin(f.handle.db, { email: "  NINA@Tevee.Example.com ", password: CLI_PASSWORD })).toMatchObject({
      userId: user.id,
      created: false,
    });
    const hashAfterCli = await readPasswordHash(f.handle.db, user.id);
    expect(hashAfterCli).not.toBeNull();
    const before = await counts();
    expect(await links.readLink(token)).toEqual({ state: "remplacee" });
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    expect(await counts()).toEqual(before);
    expect(await readPasswordHash(f.handle.db, user.id)).toBe(hashAfterCli);
    expect((await invitationRow(invitationId)).usedAt).toBeNull();
    // Le mot de passe de la commande marche, celui de l'acceptation refusée non.
    expect(await f.service.signIn({ email: "nina@tevee.example.com", password: CLI_PASSWORD, ip: "198.51.100.21", headers: new Headers(), locale: "fr" })).toMatchObject({ ok: true, home: "/admin" });
    expect((await f.service.signIn({ email: "nina@tevee.example.com", password: PASSWORD, ip: "198.51.100.22", headers: new Headers(), locale: "fr" })).ok).toBe(false);
    // File d'envoi : maintenant, puis 2 h plus tard (après un éventuel délai de nouvel essai).
    expect((await runWorker()).sent).toEqual([]);
    expect((await runWorker(2 * HOUR)).sent).toEqual([]);
    expect((await invitationRow(invitationId)).emailAttempts).toBe(0);
    const listed = (await team.listMembers(admin())).find((m) => m.id === user.id)!;
    expect(listed).toMatchObject({ hasPassword: true, invitation: { id: invitationId, state: "annulee", error: null, stale: false } });
  });

  it("balayage d'expiration : lien chiffré effacé, la liste reste « annulée », le lien reste refusé", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const token = await tokenFromSeal(invitationId);
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    // L'invitation a expiré en base (vrai délai : 72 h).
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` as never }).where(eq(invitations.id, invitationId));
    expect((await runWorker()).sent).toEqual([]);
    const row = await invitationRow(invitationId);
    expect(row.linkCiphertext).toBeNull();
    expect(row.usedAt).toBeNull();
    const listed = (await team.listMembers(admin())).find((m) => m.id === user.id)!;
    expect(listed.invitation).toMatchObject({ id: invitationId, state: "annulee", error: null, stale: false });
    // Fermé par le mot de passe : ce motif passe avant « expirée ».
    expect(await links.readLink(token)).toEqual({ state: "remplacee" });
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
  });

  it("renvoi après `create-admin` : refusé (« fermée par un mot de passe »), rien n'est écrit, rien ne part", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    const before = await counts();
    await refused(team.resendInvitation(admin(), { userId: user.id }), "admin.error.teamInvitationClosedByPassword");
    expect(await counts()).toEqual(before);
    expect((await runWorker()).sent).toEqual([]);
  });

  it("`create-admin` APRÈS l'envoi : le lien reçu ne marche plus, le mot de passe de la commande reste", async () => {
    const { user } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const { sent, token } = await runWorker();
    expect(sent).toHaveLength(1);
    expect(await links.readLink(token)).toMatchObject({ state: "valide" });
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    const hash = await readPasswordHash(f.handle.db, user.id);
    expect(await links.readLink(token)).toEqual({ state: "remplacee" });
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    expect(await readPasswordHash(f.handle.db, user.id)).toBe(hash);
    // Liste : l'invitation envoyée est montrée « annulée » (et non « envoyée »).
    expect((await team.listMembers(admin())).find((m) => m.id === user.id)!.invitation).toMatchObject({ state: "annulee" });
    expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "invitation.accept"))).toEqual([]);
  });

  it("ligne `credential` sans mot de passe (vide) : l'invitation d'équipe part et s'accepte normalement", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await f.handle.db.insert(accounts).values({ userId: user.id, accountId: user.id, providerId: "credential", password: null });
    // Une ligne d'un autre fournisseur, avec un « mot de passe », ne compte pas.
    await f.handle.db.insert(accounts).values({ userId: user.id, accountId: user.id, providerId: "autre-fournisseur", password: "valeur-factice" });
    const { sent, token } = await runWorker();
    expect(sent).toHaveLength(1);
    expect(await links.readLink(token)).toMatchObject({ state: "valide" });
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true, userId: user.id });
    expect((await invitationRow(invitationId)).usedAt).not.toBeNull();
    expect((await team.listMembers(admin())).find((m) => m.id === user.id)!.invitation).toMatchObject({ state: "acceptee" });
  });
});

describe("QA2 T152a — invitation d'un commerçant : la règle du tour 2 ne s'applique pas", () => {
  it("commerçant invité dont le compte a une ligne de mot de passe : lien valide, e-mail envoyé, acceptation possible", async () => {
    const { user, invitationId } = await links.createInvitation(admin(), { clientId: f.ids.A, email: "lea@comptoir.example.com", name: "Léa" });
    // Ligne posée directement (aucun chemin de l'app ne le fait pour un commerçant invité) :
    // seule l'équipe Tevee est concernée par « mot de passe → invitation fermée ».
    await f.handle.db.insert(accounts).values({ userId: user.id, accountId: user.id, providerId: "credential", password: "empreinte-factice-commercant" });
    const { sent, token } = await runWorker();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual(["lea@comptoir.example.com"]);
    expect(await links.readLink(token)).toMatchObject({ state: "valide", email: "lea@comptoir.example.com" });
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true, userId: user.id });
    expect((await invitationRow(invitationId)).usedAt).not.toBeNull();
    expect(await f.service.signIn({ email: "lea@comptoir.example.com", password: PASSWORD, ip: "198.51.100.31", headers: new Headers(), locale: "fr" })).toMatchObject({ ok: true });
  });

  it("commerçant invité sans mot de passe, à côté d'une invitation d'équipe fermée : seul le commerçant reçoit l'e-mail", async () => {
    const { invitationId: teamInvitation } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    const { invitationId: shopInvitation } = await links.createInvitation(admin(), { clientId: f.ids.A, email: "lea@comptoir.example.com", name: "Léa" });
    const { sent } = await runWorker();
    expect(sent.map((m) => m.to)).toEqual([["lea@comptoir.example.com"]]);
    expect((await invitationRow(shopInvitation)).emailStatus).toBe("sent");
    expect((await invitationRow(teamInvitation)).emailStatus).toBe("pending");
    // La liste du commerce ne voit jamais l'invitation d'équipe.
    expect((await links.listInvitations(admin(), f.ids.A)).map((i) => i.id)).toEqual([shopInvitation]);
  });
});
