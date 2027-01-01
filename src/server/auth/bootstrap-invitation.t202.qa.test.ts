// T202 (QA) : cas limites de `create-admin` (via `upsertAdmin`, le vrai code de
// la commande) sur un compte qui a une ou plusieurs invitations encore ouvertes :
// - plusieurs invitations ouvertes sur le même compte (ancien état) ;
// - invitation ouverte mais expirée, pas encore balayée ou déjà passée en « échec » ;
// - invitation en cours d'envoi (`emailStatus = "sending"`), envoi réussi ou raté,
//   prise périmée d'un worker arrêté ;
// - compte désactivé, puis réactivé ;
// - create-admin relancé deux fois : rien n'est remarqué, la date reste ;
// - compte CLIENT avec invitation ouverte : refus, rien n'est touché ;
// - invitations des autres comptes (équipe et commerçants) intactes ;
// - panne de la base au moment de fermer l'invitation : rien n'est écrit (même transaction) ;
// - balayage du worker à l'heure des changements d'heure (fin mars, fin octobre).
// Dates : relatives à l'horloge (règle T38) ; les changements d'heure sont
// calculés à partir de l'expiration de l'invitation, jamais écrits en dur.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { accounts, auditLog, invitations, serviceState, users } from "@/server/db/schema";
import type { AlertMail } from "@/worker/notify";
import { createInvitationSender, INVITATION_CLAIM_STALE_MS, INVITATION_EXPIRED_UNSENT } from "@/worker/invitations";
import { breakQueries, createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { upsertAdmin } from "./bootstrap";
import { ValidationError } from "./errors";
import { generateInvitationToken, hashInvitationToken } from "./invitation-token";
import { createInvitationService, type InvitationService } from "./invitations";
import { readPasswordHash } from "./password-storage";
import { createTeamService, type TeamService } from "./team";

const SECRET = "secret-de-test-t202-qa-create-admin-0123456789abcdef";
const APP = "http://localhost:3000";
const CLI_PASSWORD = "Pose-par-create-admin-QA-T202-77";
const CLI_PASSWORD_2 = "Second-create-admin-QA-T202-88";
const HOUR = 3_600_000;
const CLIENT_REFUSED = "Cet e-mail appartient déjà à un compte client\u00a0: choisissez une autre adresse.";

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

type Send = (mail: AlertMail) => Promise<{ rejected: string[] }>;
const okSend: Send = async () => ({ rejected: [] });

/** Un passage du worker, à l'heure donnée (par défaut : maintenant + `offsetMs`). */
async function runWorker(at: number | Date = 0, send: Send = okSend) {
  const sent: AlertMail[] = [];
  const when = () => (at instanceof Date ? new Date(at.getTime()) : new Date(Date.now() + at));
  const result = await createInvitationSender({
    config: smtpConfig,
    mailer: {
      async send(mail: AlertMail) {
        sent.push(mail);
        return send(mail);
      },
    },
    appUrl: APP,
    secret: SECRET,
  }).run({ db: f.handle.db, logger, now: when });
  const token = sent.length > 0 ? /\/invitation#([A-Za-z0-9_-]{43})/.exec(sent.at(-1)!.text)?.[1] : undefined;
  return { sent, token, result };
}
const row = async (id: string) => (await f.handle.db.select().from(invitations).where(eq(invitations.id, id)))[0]!;
const allInvitations = () => f.handle.db.select().from(invitations).orderBy(invitations.id);
const members = () => team.listMembers(admin());
const memberInvitation = async (userId: string) => (await members()).find((m) => m.id === userId)!.invitation;
const signIn = (email: string, password: string) =>
  f.service.signIn({ email, password, ip: `198.51.100.${(ip += 1) % 250}`, headers: new Headers(), locale: "fr" });
const resets = async (userId: string) =>
  (await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.password_reset"))).filter((a) => a.targetId === userId);

/** Invitation d'équipe ajoutée à la main (ancien état : plusieurs ouvertes sur un même compte). */
async function rawTeamInvitation(userId: string, values: Partial<typeof invitations.$inferInsert> = {}) {
  const token = generateInvitationToken();
  const [inv] = await f.handle.db
    .insert(invitations)
    .values({
      userId,
      clientId: null,
      userRole: "admin",
      tokenHash: hashInvitationToken(token),
      emailStatus: "sent",
      expiresAt: sql`now() + interval '72 hours'` as never,
      ...values,
    })
    .returning();
  return { token, id: inv!.id };
}

/** Dernier dimanche du mois (UTC), à `hourUtc` h : 01:00 UTC = changement d'heure en Europe/Paris. */
function lastSunday(year: number, month: number, hourUtc: number, minute = 0): Date {
  const d = new Date(Date.UTC(year, month + 1, 0, hourUtc, minute));
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d;
}
/** Les prochains changements d'heure (mars et octobre) après `after`. */
function nextDstSwitches(after: Date): Date[] {
  const out: Date[] = [];
  for (let y = after.getUTCFullYear(); out.length < 2; y++) {
    for (const m of [2, 9]) {
      const at = lastSunday(y, m, 1);
      if (at.getTime() > after.getTime() && out.length < 2 && !out.some((o) => o.getUTCMonth() === m)) out.push(at);
    }
  }
  return out;
}

beforeEach(async () => {
  logs.length = 0;
  f = await createAuthFixture();
  team = createTeamService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  links = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await f.close();
});

describe("T202 QA — plusieurs invitations ouvertes, expirées, en cours d'envoi", () => {
  it("plusieurs invitations ouvertes sur le même compte (ancien état) : toutes fermées, liens refusés, la plus récente « annulée »", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const { token: first } = await runWorker();
    // Deux autres lignes ouvertes sur le même compte, plus récentes (dont une en file, lien chiffré présent).
    const second = await rawTeamInvitation(user.id, { createdAt: sql`now() + interval '1 second'` as never });
    const third = await rawTeamInvitation(user.id, {
      createdAt: sql`now() + interval '2 seconds'` as never,
      emailStatus: "pending",
      linkCiphertext: (await row(invitationId)).linkCiphertext ?? "faux-lien-chiffre",
    });
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    for (const id of [invitationId, second.id, third.id]) {
      const r = await row(id);
      expect({ id, replaced: r.replacedAt !== null, link: r.linkCiphertext, used: r.usedAt }).toEqual({ id, replaced: true, link: null, used: null });
    }
    for (const t of [first!, second.token, third.token]) expect(await links.readLink(t)).toEqual({ state: "remplacee" });
    const before = await allInvitations();
    for (const offset of [0, 2 * HOUR, 73 * HOUR]) expect((await runWorker(offset)).result).toEqual({ sent: 0, failed: 0 });
    expect(await allInvitations()).toEqual(before);
    expect(await memberInvitation(user.id)).toMatchObject({ id: third.id, state: "annulee", error: null, stale: false });
  });

  it("invitation ouverte dont le lien a expiré, pas encore balayée : fermée, jamais passée en « échec »", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` as never }).where(eq(invitations.id, invitationId));
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    const closed = await row(invitationId);
    expect(closed).toMatchObject({ emailStatus: "pending", linkCiphertext: null, emailLastError: null, usedAt: null });
    expect(closed.replacedAt).not.toBeNull();
    expect((await runWorker()).result).toEqual({ sent: 0, failed: 0 });
    expect(await row(invitationId)).toEqual(closed);
    expect(logs.join("\n")).not.toContain("expiré");
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee", error: null, stale: false });
  });

  it("invitation déjà passée en « échec » par le balayage (ancien état) : create-admin relancé la ferme, page Équipe « annulée » sans erreur", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` as never }).where(eq(invitations.id, invitationId));
    await runWorker();
    expect(await row(invitationId)).toMatchObject({ emailStatus: "failed", emailLastError: INVITATION_EXPIRED_UNSENT, replacedAt: null });
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    expect((await row(invitationId)).replacedAt).not.toBeNull();
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee", error: null, stale: false });
  });

  it("create-admin pendant l'envoi de l'e-mail (« sending ») : l'envoi finit, l'invitation reste fermée, le lien reçu répond « remplacée »", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const seen: { during?: Awaited<ReturnType<typeof row>> } = {};
    const { sent, token } = await runWorker(0, async () => {
      expect((await row(invitationId)).emailStatus).toBe("sending");
      await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
      seen.during = await row(invitationId);
      return { rejected: [] };
    });
    expect(sent).toHaveLength(1);
    const during = seen.during!;
    expect(during).toMatchObject({ emailStatus: "sending", linkCiphertext: null });
    expect(during.replacedAt).not.toBeNull();
    const after = await row(invitationId);
    expect(after).toMatchObject({ emailStatus: "sent", linkCiphertext: null, usedAt: null, replacedAt: during.replacedAt });
    expect(await links.readLink(token)).toEqual({ state: "remplacee" });
    expect((await runWorker(73 * HOUR)).sent).toEqual([]);
    expect(await row(invitationId)).toEqual(after);
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee", error: null });
    expect(await signIn("nina@tevee.example.com", CLI_PASSWORD)).toMatchObject({ ok: true, home: "/admin" });
  });

  it("create-admin pendant un envoi qui rate : jamais de nouvel essai, jamais « échec », page Équipe « annulée » sans l'erreur", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await runWorker(0, async () => {
      await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
      throw new Error("serveur SMTP indisponible");
    });
    const after = await row(invitationId);
    expect(after.replacedAt).not.toBeNull();
    expect(after.linkCiphertext).toBeNull();
    expect(after.emailStatus).not.toBe("failed");
    for (const offset of [2 * HOUR, 30 * HOUR, 73 * HOUR]) expect((await runWorker(offset)).sent).toEqual([]);
    expect((await row(invitationId)).emailStatus).not.toBe("failed");
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee", error: null, stale: false });
  });

  it("prise périmée d'un worker arrêté (« sending » ancien) : create-admin la ferme, aucun worker ne la reprend ni ne la passe en « échec »", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await f.handle.db
      .update(invitations)
      .set({ emailStatus: "sending", emailAttempts: 1, emailClaimedAt: new Date(Date.now() - INVITATION_CLAIM_STALE_MS - 60_000) })
      .where(eq(invitations.id, invitationId));
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    const closed = await row(invitationId);
    expect(closed.replacedAt).not.toBeNull();
    for (const offset of [0, 73 * HOUR]) expect((await runWorker(offset)).result).toEqual({ sent: 0, failed: 0 });
    expect(await row(invitationId)).toEqual(closed);
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee", error: null, stale: false });
  });
});

describe("T202 QA — comptes : désactivé, relancé deux fois, client, autres comptes", () => {
  it("compte désactivé avec invitation ouverte : fermée quand même ; après réactivation, rien ne part et le lien répond « remplacée »", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const { token } = await runWorker();
    await team.deactivateMember(admin(), { userId: user.id });
    expect(await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD })).toMatchObject({ created: false, active: false });
    expect((await row(invitationId)).replacedAt).not.toBeNull();
    expect(await links.readLink(token)).toEqual({ state: "inconnue" });
    await team.reactivateMember(admin(), { userId: user.id });
    expect(await links.readLink(token)).toEqual({ state: "remplacee" });
    for (const offset of [0, 73 * HOUR]) expect((await runWorker(offset)).result).toEqual({ sent: 0, failed: 0 });
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee", error: null });
    expect(await signIn("nina@tevee.example.com", CLI_PASSWORD)).toMatchObject({ ok: true, home: "/admin" });
  });

  it("create-admin relancé deux fois : l'invitation n'est pas remarquée (date gardée), le dernier mot de passe marche, deux audits identiques", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    const once = await allInvitations();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await upsertAdmin(f.handle.db, { email: " NINA@Tevee.example.com ", password: CLI_PASSWORD_2 });
    expect(await allInvitations()).toEqual(once);
    expect((await row(invitationId)).replacedAt).not.toBeNull();
    expect((await resets(user.id)).map((a) => a.details)).toEqual([{ via: "create-admin" }, { via: "create-admin" }]);
    expect(await signIn("nina@tevee.example.com", CLI_PASSWORD_2)).toMatchObject({ ok: true, home: "/admin" });
    expect(await signIn("nina@tevee.example.com", CLI_PASSWORD)).toMatchObject({ ok: false });
    expect(await memberInvitation(user.id)).toMatchObject({ id: invitationId, state: "annulee" });
  });

  it("chaîne renvoyée (ancienne remplacée + dernière ouverte) : seule la dernière est fermée, l'ancienne garde sa date", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await runWorker();
    const { invitationId: resentId } = await team.resendInvitation(admin(), { userId: user.id });
    const old = await row(invitationId);
    expect(old.replacedAt).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    expect(await row(invitationId)).toEqual(old);
    const resent = await row(resentId);
    expect(resent.replacedAt).not.toBeNull();
    expect(resent.linkCiphertext).toBeNull();
    expect(await memberInvitation(user.id)).toMatchObject({ id: resentId, state: "annulee" });
  });

  it("compte CLIENT avec invitation ouverte : refus, rien n'est touché (invitation, mot de passe, audit), l'invitation part normalement", async () => {
    const shop = await links.createInvitation(admin(), { clientId: f.ids.A, email: "lea@comptoir.example.com", name: "Léa" });
    const before = await allInvitations();
    const auditBefore = await f.handle.db.select().from(auditLog);
    for (const email of ["lea@comptoir.example.com", "  LEA@comptoir.example.com"]) {
      const error = await upsertAdmin(f.handle.db, { email, password: CLI_PASSWORD }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toBe(CLIENT_REFUSED);
    }
    expect(await allInvitations()).toEqual(before);
    expect(await f.handle.db.select().from(auditLog)).toEqual(auditBefore);
    const [lea] = await f.handle.db.select().from(users).where(eq(users.email, "lea@comptoir.example.com"));
    expect(lea).toMatchObject({ role: "client", clientId: f.ids.A });
    expect(await readPasswordHash(f.handle.db, lea!.id)).toBeNull();
    const { sent, token } = await runWorker();
    expect(sent.map((m) => m.to)).toEqual([["lea@comptoir.example.com"]]);
    expect((await row(shop.invitationId)).emailStatus).toBe("sent");
    expect(await links.readLink(token)).toEqual({ state: "valide", name: "Léa", email: "lea@comptoir.example.com", locale: "fr" });
  });

  it("invitations des autres comptes (équipe en file, équipe envoyée, commerçants A et B) : aucune ligne ne change", async () => {
    const nina = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const paul = await team.inviteMember(admin(), { email: "paul@tevee.example.com", name: "Paul" });
    await runWorker();
    const zoe = await team.inviteMember(admin(), { email: "zoe@tevee.example.com", name: "Zoé" });
    const lea = await links.createInvitation(admin(), { clientId: f.ids.A, email: "lea@comptoir.example.com", name: "Léa" });
    const marc = await links.createInvitation(admin(), { clientId: f.ids.B, email: "marc@martin.example.com", name: "Marc" });
    // Nina : invitation renvoyée et encore ouverte aussi.
    const { invitationId: ninaResent } = await team.resendInvitation(admin(), { userId: nina.user.id });
    const others = [paul.invitationId, zoe.invitationId, lea.invitationId, marc.invitationId];
    const before = await Promise.all(others.map(row));
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    expect(await Promise.all(others.map(row))).toEqual(before);
    expect((await row(ninaResent)).replacedAt).not.toBeNull();
    const { sent } = await runWorker();
    expect(sent.map((m) => m.to[0]).sort()).toEqual(["lea@comptoir.example.com", "marc@martin.example.com", "zoe@tevee.example.com"]);
    const list = await members();
    expect(list.find((m) => m.id === paul.user.id)!.invitation).toMatchObject({ state: "envoyee" });
    expect(list.find((m) => m.id === zoe.user.id)!.invitation).toMatchObject({ state: "envoyee" });
    expect(list.find((m) => m.id === nina.user.id)!.invitation).toMatchObject({ id: ninaResent, state: "annulee" });
  });

  it("adresse du compte enregistrée avec majuscules et espaces (T200) : l'invitation du compte est fermée aussi", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await f.handle.db.update(users).set({ email: "  Nina@Tevee.Example.com " }).where(eq(users.id, user.id));
    const result = await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    expect(result).toMatchObject({ userId: user.id, created: false });
    expect((await row(invitationId)).replacedAt).not.toBeNull();
  });
});

describe("T202 QA — même transaction, changements d'heure", () => {
  it("panne de la base au moment de fermer l'invitation : create-admin échoue, mot de passe NON posé, invitation intacte", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const before = await row(invitationId);
    const down = breakQueries(f.handle, (text) => /^update "invitations"/i.test(text.trim()));
    await expect(upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD })).rejects.toThrow();
    down.repair();
    expect(down.hits).toBe(1);
    expect(await row(invitationId)).toEqual(before);
    expect(await readPasswordHash(f.handle.db, user.id)).toBeNull();
    expect(await f.handle.db.select().from(accounts).where(eq(accounts.accountId, user.id))).toEqual([]);
    expect(await resets(user.id)).toEqual([]);
    // L'invitation part toujours.
    expect((await runWorker()).sent.map((m) => m.to)).toEqual([["nina@tevee.example.com"]]);
  });

  it("balayage du worker juste avant, pendant et après les changements d'heure (fin mars, fin octobre) : rien ne part, rien ne passe en « échec »", async () => {
    const { user, invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    await upsertAdmin(f.handle.db, { email: "nina@tevee.example.com", password: CLI_PASSWORD });
    const closed = await row(invitationId);
    const switches = nextDstSwitches(closed.expiresAt);
    expect(switches.map((d) => d.getUTCMonth()).sort()).toEqual([2, 9]);
    for (const at of switches) {
      // Heure de Paris : 01:59:59 → 03:00 (mars) ; 02:59:59 → 02:00 (octobre).
      for (const delta of [-1_000, 0, 30 * 60_000, HOUR]) {
        expect((await runWorker(new Date(at.getTime() + delta))).result).toEqual({ sent: 0, failed: 0 });
      }
    }
    expect(await row(invitationId)).toEqual(closed);
    expect(logs.join("\n")).not.toContain("expiré");
    expect(await memberInvitation(user.id)).toMatchObject({ state: "annulee", error: null });
  });

  it("témoin : la même invitation SANS create-admin passe bien en « échec » au changement d'heure (le test ci-dessus voit le balayage)", async () => {
    const { invitationId } = await team.inviteMember(admin(), { email: "nina@tevee.example.com", name: "Nina" });
    const [at] = nextDstSwitches((await row(invitationId)).expiresAt);
    await runWorker(new Date(at!.getTime()), async () => {
      throw new Error("pas d'envoi dans ce témoin");
    });
    expect(await row(invitationId)).toMatchObject({ emailStatus: "failed", emailLastError: INVITATION_EXPIRED_UNSENT });
  });
});
