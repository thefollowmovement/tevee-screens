// T202 — `create-admin` (via `upsertAdmin`, le vrai code de la commande) sur
// un membre de l'équipe Tevee qui a une invitation encore ouverte :
// - l'invitation est marquée remplacée dans la même transaction, lien chiffré
//   effacé ; le worker ne l'envoie pas et ne la passe pas en « échec », même
//   après l'expiration du lien (horloge du worker avancée) ; page Équipe « annulée » ;
// - compte sans invitation, invitation déjà acceptée : rien ne change ;
//   l'invitation d'un AUTRE compte (équipe ou commerçant) n'est jamais touchée ;
// - invitation restée ouverte avant T202 (ancien état) : toujours « annulée » ;
// - course acceptation / `create-admin` (mot de passe posé entre l'ouverture
//   de la page et l'envoi du formulaire) : refus, le mot de passe de
//   `create-admin` reste, la connexion marche avec lui.
// La course sur un vrai PostgreSQL : bootstrap-invitation-course.t202.test.ts.
// Aucune date fixe : décalages relatifs à l'horloge (règle T38 sans objet).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { auditLog, invitations, serviceState } from "@/server/db/schema";
import type { AlertMail } from "@/worker/notify";
import { createInvitationSender, INVITATION_EXPIRED_UNSENT } from "@/worker/invitations";
import { createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { upsertAdmin } from "./bootstrap";
import { createInvitationService, type InvitationService } from "./invitations";
import { readPasswordHash } from "./password-storage";
import { createTeamService, type TeamService } from "./team";

const SECRET = "secret-de-test-t202-create-admin-0123456789abcdef";
const APP = "http://localhost:3000";
const PASSWORD = "Choisi-sur-la-page-T202-42";
const CLI_PASSWORD = "Pose-par-create-admin-T202-77";
const HOUR = 3_600_000;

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
const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});

/** Un passage du worker, son horloge décalée de `offsetMs`. */
async function runWorker(offsetMs = 0) {
  const sent: AlertMail[] = [];
  const result = await createInvitationSender({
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
  const token = sent.length > 0 ? /\/invitation#([A-Za-z0-9_-]{43})/.exec(sent.at(-1)!.text)?.[1] : undefined;
  return { sent, token, result };
}
const row = async (id: string) => (await f.handle.db.select().from(invitations).where(eq(invitations.id, id)))[0]!;
const allInvitations = () => f.handle.db.select().from(invitations).orderBy(invitations.id);
const memberInvitation = async (userId: string) => (await team.listMembers(admin())).find((m) => m.id === userId)!.invitation;
const signIn = (email: string, password: string) =>
  f.service.signIn({ email, password, ip: `198.51.100.${(ip += 1) % 250}`, headers: new Headers(), locale: "fr" });
const accepts = async () => f.handle.db.select().from(auditLog).where(eq(auditLog.action, "invitation.accept"));

beforeEach(async () => {
  logs.length = 0;
  f = await createAuthFixture();
  team = createTeamService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  links = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

describe("T202 — create-admin ferme l'invitation encore ouverte du compte", () => {
  it("invitation en file : remplacée, lien effacé ; jamais envoyée ni « échec », même après l'expiration ; page Équipe « annulée »", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    expect((await row(invitationId)).linkCiphertext).not.toBeNull();
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    const closed = await row(invitationId);
    expect(closed.replacedAt).not.toBeNull();
    expect(closed).toMatchObject({ linkCiphertext: null, usedAt: null, emailStatus: "pending", emailAttempts: 0, emailLastError: null });
    // Worker maintenant, puis 2 h, puis 73 h plus tard (lien de 72 h expiré) : rien ne part, rien ne passe en « échec ».
    for (const offset of [0, 2 * HOUR, 73 * HOUR]) {
      const { sent, result } = await runWorker(offset);
      expect(sent).toEqual([]);
      expect(result).toEqual({ sent: 0, failed: 0 });
    }
    expect(await row(invitationId)).toEqual(closed);
    expect(logs.join("\n")).not.toContain("expiré");
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee", error: null, stale: false });
    // Lien expiré aussi pour la base : la page Équipe garde « annulée ».
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` as never }).where(eq(invitations.id, invitationId));
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee", error: null, stale: false });
    expect(await signIn("nina@tevee.example.com", CLI_PASSWORD)).toMatchObject({ ok: true, home: "/admin" });
  });

  it("invitation déjà envoyée : remplacée, le lien reçu répond « remplacée », page Équipe « annulée »", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const { token } = await runWorker();
    expect(await links.readLink(token)).toMatchObject({ state: "valide" });
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    const closed = await row(invitationId);
    expect(closed.replacedAt).not.toBeNull();
    expect(closed).toMatchObject({ emailStatus: "sent", linkCiphertext: null, usedAt: null });
    expect(await links.readLink(token)).toEqual({ state: "remplacee" });
    expect((await runWorker(73 * HOUR)).sent).toEqual([]);
    expect(await row(invitationId)).toEqual(closed);
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee", error: null });
  });

  it("compte sans invitation : aucune invitation créée ni changée", async () => {
    const other = await team.inviteMember(admin(), { email: "autre@tevee.example.com", name: "Autre" });
    const before = await allInvitations();
    // Compte existant (l'admin de la fixture) puis nouveau compte.
    expect(await upsertAdmin(f.handle.db, { email: "admin@tevee.example.com", password: CLI_PASSWORD })).toMatchObject({ created: false });
    expect(await upsertAdmin(f.handle.db, { email: "nouveau@tevee.example.com", password: CLI_PASSWORD })).toMatchObject({ created: true });
    expect(await allInvitations()).toEqual(before);
    expect((await row(other.invitationId)).linkCiphertext).not.toBeNull();
  });

  it("invitation déjà acceptée : rien ne change (toujours « acceptée »), le nouveau mot de passe marche", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const { token } = await runWorker();
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true });
    const accepted = await row(invitationId);
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    expect(await row(invitationId)).toEqual(accepted);
    expect(accepted.replacedAt).toBeNull();
    expect(await memberInvitation(user.id)).toMatchObject({ state: "acceptee" });
    expect(await signIn("nina@tevee.example.com", CLI_PASSWORD)).toMatchObject({ ok: true, home: "/admin" });
  });

  it("l'invitation d'un AUTRE compte (membre de l'équipe, commerçant) n'est jamais touchée et part normalement", async () => {
    const nina = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const other = await team.inviteMember(admin(), { email: "paul@tevee.example.com", name: "Paul" });
    const shop = await links.createInvitation(admin(), { clientId: f.ids.A, email: "lea@comptoir.example.com", name: "Léa" });
    const before = await Promise.all([row(other.invitationId), row(shop.invitationId)]);
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    expect((await row(nina.invitationId)).replacedAt).not.toBeNull();
    expect(await Promise.all([row(other.invitationId), row(shop.invitationId)])).toEqual(before);
    const { sent } = await runWorker();
    expect(sent.map((m) => m.to).sort()).toEqual([["lea@comptoir.example.com"], ["paul@tevee.example.com"]]);
    expect(await memberInvitation(other.user.id)).toMatchObject({ state: "envoyee" });
  });

  it("invitation restée ouverte avant T202 (mot de passe posé, invitation non marquée) : page Équipe « annulée », jamais envoyée", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const sealed = (await row(invitationId)).linkCiphertext;
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    // Ancien état en base : ce que laissait create-admin avant T202.
    await f.handle.db.update(invitations).set({ replacedAt: null, linkCiphertext: sealed }).where(eq(invitations.id, invitationId));
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee", error: null, stale: false });
    expect((await runWorker()).sent).toEqual([]);
    // Même passée en « échec » par le balayage (ancien comportement pour ces lignes), la page dit « annulée ».
    expect((await runWorker(73 * HOUR)).sent).toEqual([]);
    expect((await row(invitationId)).emailLastError).toBe(INVITATION_EXPIRED_UNSENT);
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` as never }).where(eq(invitations.id, invitationId));
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee", error: null, stale: false });
  });
});

describe("T202 — course : create-admin pose le mot de passe entre l'ouverture de la page et l'envoi du formulaire", () => {
  it.each([
    ["invitation marquée par create-admin (T202)", false],
    ["ancien état : invitation non marquée, seul le contrôle « déjà un mot de passe » refuse", true],
  ])("%s → refus, mot de passe de create-admin gardé, connexion avec lui", async (_label, oldState) => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const { token } = await runWorker();
    const sealed = (await row(invitationId)).linkCiphertext;
    // La page a été ouverte (lien valide) ; create-admin passe avant l'envoi du formulaire.
    const realRead = links.readLink.bind(links);
    let hashAfterCli: string | null = null;
    vi.spyOn(links, "readLink").mockImplementationOnce(async (t) => {
      const seen = await realRead(t);
      expect(seen).toMatchObject({ state: "valide" });
      await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
      if (oldState) await f.handle.db.update(invitations).set({ replacedAt: null, linkCiphertext: sealed }).where(eq(invitations.id, invitationId));
      hashAfterCli = await readPasswordHash(f.handle.db, user.id);
      return seen;
    });
    expect(await links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    expect(hashAfterCli).not.toBeNull();
    expect(await readPasswordHash(f.handle.db, user.id)).toBe(hashAfterCli);
    expect((await row(invitationId)).usedAt).toBeNull();
    expect(await accepts()).toEqual([]);
    expect(await signIn("nina@tevee.example.com", CLI_PASSWORD)).toMatchObject({ ok: true, home: "/admin" });
    expect(await signIn("nina@tevee.example.com", PASSWORD)).toMatchObject({ ok: false });
    expect(await memberInvitation(user.id)).toMatchObject({ state: "annulee" });
  });
});
