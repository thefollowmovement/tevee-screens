// T107b1 — QA tour 2 (moteur) : mot de passe initial et invitations ouvertes
// (envoi en cours, renvois successifs, compte désactivé, isolation entre
// clients), renvoi refusé sans SMTP (ordre des contrôles, SMTP qui se coupe
// entre deux renvois), essai raté réel du worker avec un message très long qui
// contient le lien (masqué, coupé, affiché comme « nouvel essai prévu »).
// Heure de la base figée (règle T38).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { auditLog, invitations, serviceState, users } from "@/server/db/schema";
import { createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { reglerHorlogeBase } from "./horloge-test-helpers";
import { createInvitationService, type InvitationService } from "./invitations";
import { hashInvitationToken } from "./invitation-token";
import { createInvitationSender, INVITATION_MAX_ATTEMPTS } from "@/worker/invitations";
import type { AlertMail, AlertMailer } from "@/worker/notify";
import { readAlertEmailConfig } from "@/server/alerts/email-config";

const SECRET = "secret-qa2-invitations-t107b1-0123456789abcdef";
const APP = "http://localhost:3000";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Mardi 10 novembre 2026, 09:00 à Paris. */
const START = Date.UTC(2026, 10, 10, 8, 0, 0);
const PASSWORD = "un-mot-de-passe-solide-qa2";
const TOKEN_IN_TEXT = /\/invitation[#/]([A-Za-z0-9_-]{43})/;

let f: AuthFixture;
let service: InvitationService;
let baseNow: number;
let n = 0;
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
const adminInA = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: f.ids.A });
const clientA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });

const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  f = await createAuthFixture();
  baseNow = START;
  reglerHorlogeBase(f.handle.db, () => baseNow);
  service = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await smtp(true);
});
afterEach(async () => {
  await f.close();
  vi.restoreAllMocks();
});

async function smtp(enabled: boolean | null) {
  await f.handle.db.delete(serviceState);
  if (enabled !== null) await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: enabled });
}
function fakeMailer(onSend?: (mail: AlertMail) => Promise<void> | void) {
  const sent: AlertMail[] = [];
  const mailer: AlertMailer = {
    async send(mail: AlertMail) {
      if (onSend) await onSend(mail);
      sent.push(mail);
      return { rejected: [] };
    },
  };
  return { sent, mailer };
}
const sender = (mailer: AlertMailer) => createInvitationSender({ config: smtpConfig, mailer, appUrl: APP, secret: SECRET });
const workerDeps = () => ({ db: f.handle.db, logger, now: () => new Date(baseNow) });
const tokenOf = (mail: AlertMail) => TOKEN_IN_TEXT.exec(mail.text)![1]!;
const invite = (clientId = f.ids.A) =>
  service.createInvitation(admin(), { clientId, email: `qa2-${(n += 1)}@comptoir.example.com`, name: `Invitée ${n}` });
const rowsOf = (userId: string) => f.handle.db.select().from(invitations).where(eq(invitations.userId, userId));
const statesOf = async (clientId: string, userId: string) =>
  (await service.listInvitations(admin(), clientId)).filter((i) => i.userId === userId).map((i) => i.state);
const resetPassword = (clientId: string, userId: string) => f.service.resetClientUserPassword(admin(), { clientId, userId });
async function refused(promise: Promise<unknown>, type: abstract new (...args: never[]) => Error, key?: string) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(type);
  if (key !== undefined) expect((error as { messageRef?: { key: string } }).messageRef?.key).toBe(key);
}

describe("T107b1 QA2 — mot de passe initial et invitations ouvertes", () => {
  it("mot de passe initial donné PENDANT l'envoi de l'e-mail : le lien reçu ne marche pas, la fiche dit « annulée »", async () => {
    const { user, invitationId } = await invite();
    let initialPassword = "";
    const m = fakeMailer(async () => {
      initialPassword = (await resetPassword(f.ids.A, user.id)).initialPassword;
    });
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(1);
    const token = tokenOf(m.sent[0]!);
    const [row] = await rowsOf(user.id);
    expect(row!.replacedAt).not.toBeNull();
    expect(row!.linkCiphertext).toBeNull();
    expect(await service.readLink(token)).toEqual({ state: "remplacee" });
    expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    expect(await statesOf(f.ids.A, user.id)).toEqual(["annulee"]);
    expect((await f.service.signIn({ email: user.email, password: initialPassword, ip: "203.0.113.81" })).ok).toBe(true);
    expect((await f.service.signIn({ email: user.email, password: PASSWORD, ip: "203.0.113.82" })).ok).toBe(false);
    expect(invitationId).toBe(row!.id);
  });

  it("deux renvois puis mot de passe initial : « annulée » puis « remplacée » ×2, aucun lien chiffré, rien ne part, renvoi refusé", async () => {
    const { user } = await invite();
    await service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id });
    await service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id });
    await resetPassword(f.ids.A, user.id);
    const rows = await rowsOf(user.id);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.replacedAt !== null && r.linkCiphertext === null && r.usedAt === null)).toBe(true);
    expect(await statesOf(f.ids.A, user.id)).toEqual(["annulee", "remplacee", "remplacee"]);
    const m = fakeMailer();
    expect(await sender(m.mailer).run(workerDeps())).toEqual({ sent: 0, failed: 0 });
    expect(m.sent).toEqual([]);
    const audit = (await f.handle.db.select().from(auditLog)).map((l) => l.action);
    // T111 : message dédié (et non plus « déjà acceptée »).
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }), ValidationError, "admin.error.invitationClosedByPassword");
    expect((await f.handle.db.select().from(auditLog)).map((l) => l.action)).toEqual(audit);
    expect(await rowsOf(user.id)).toHaveLength(3);
  });

  it("invitation en échec ou expirée non envoyée, puis mot de passe initial : « annulée », le worker n'y touche plus", async () => {
    const failed = await invite();
    await f.handle.db.update(invitations).set({ emailStatus: "failed", emailLastError: "Error: 550" }).where(eq(invitations.id, failed.invitationId));
    const expired = await invite();
    baseNow = START + 73 * HOUR;
    await resetPassword(f.ids.A, failed.user.id);
    await resetPassword(f.ids.A, expired.user.id);
    expect(await statesOf(f.ids.A, failed.user.id)).toEqual(["annulee"]);
    expect(await statesOf(f.ids.A, expired.user.id)).toEqual(["annulee"]);
    const summary = (await service.listInvitations(admin(), f.ids.A)).find((i) => i.id === failed.invitationId)!;
    expect(summary.error).toBeNull();
    expect(summary.stale).toBe(false);
    const before = await rowsOf(expired.user.id);
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toEqual([]);
    // Le balayage « lien expiré avant l'envoi » ne la repasse pas en échec.
    expect(await rowsOf(expired.user.id)).toEqual(before);
    expect(await statesOf(f.ids.A, expired.user.id)).toEqual(["annulee"]);
  });

  it("mot de passe initial refusé (compte désactivé) : l'invitation reste ouverte, tout ou rien", async () => {
    const { user, invitationId } = await invite();
    const [before] = await rowsOf(user.id);
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
    await refused(resetPassword(f.ids.A, user.id), ValidationError, "admin.error.userInactivePassword");
    const [after] = await rowsOf(user.id);
    expect(after).toEqual(before);
    expect(after!.linkCiphertext).not.toBeNull();
    // Réactivé : l'e-mail part encore.
    await f.handle.db.update(users).set({ active: true }).where(eq(users.id, user.id));
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(1);
    expect(await statesOf(f.ids.A, user.id)).toEqual(["envoyee"]);
    expect(invitationId).toBe(after!.id);
  });
});

describe("T107b1 QA2 — isolation entre clients (annulée, refus du renvoi)", () => {
  it("mot de passe initial d'un invité de A : les invitations d'un invité de B ne bougent pas, et B ne montre rien de A", async () => {
    const a = await invite(f.ids.A);
    const b = await invite(f.ids.B);
    const [bBefore] = await rowsOf(b.user.id);
    await resetPassword(f.ids.A, a.user.id);
    expect(await rowsOf(b.user.id)).toEqual([bBefore]);
    const listB = await service.listInvitations(admin(), f.ids.B);
    expect(listB.map((i) => i.id)).toEqual([b.invitationId]);
    expect(listB.map((i) => i.state)).toEqual(["en_attente"]);
    const listA = await service.listInvitations(admin(), f.ids.A);
    expect(listA.map((i) => i.id)).toEqual([a.invitationId]);
    expect(listA.map((i) => i.state)).toEqual(["annulee"]);
  });

  it("mot de passe initial d'un invité de A demandé avec clientId = B : introuvable, invitation de A intacte", async () => {
    const a = await invite(f.ids.A);
    const [before] = await rowsOf(a.user.id);
    await refused(resetPassword(f.ids.B, a.user.id), NotFoundError);
    expect(await rowsOf(a.user.id)).toEqual([before]);
    expect(await statesOf(f.ids.A, a.user.id)).toEqual(["en_attente"]);
  });

  it("client A ou admin dans l'espace de A : liste des invitations et renvoi refusés (accès, pas le message SMTP), même sans SMTP", async () => {
    const b = await invite(f.ids.B);
    await smtp(false);
    for (const ctx of [clientA(), adminInA()]) {
      await refused(service.listInvitations(ctx, f.ids.B), AccessDeniedError);
      await refused(service.listInvitations(ctx, f.ids.A), AccessDeniedError);
      await refused(service.resendInvitation(ctx, { clientId: f.ids.B, userId: b.user.id }), AccessDeniedError);
      await refused(service.emailAvailability(ctx), AccessDeniedError);
    }
    expect(await rowsOf(b.user.id)).toHaveLength(1);
  });

  // T159 : les contrôles d'état passent avant celui de l'envoi d'e-mails : le
  // compte de B n'est pas trouvé chez A (avant : « e-mail non réglé »).
  it("SMTP coupé : renvoi d'un compte de B passé avec clientId = A refusé, rien n'est écrit (ni chez A ni chez B)", async () => {
    const b = await invite(f.ids.B);
    await smtp(false);
    const all = await f.handle.db.select().from(invitations);
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: b.user.id }), NotFoundError);
    expect(await f.handle.db.select().from(invitations)).toEqual(all);
  });
});

describe("T107b1 QA2 — SMTP qui passe de réglé à coupé entre deux renvois", () => {
  it("renvoi accepté, SMTP coupé, second renvoi refusé : la NOUVELLE invitation reste valable et part quand le SMTP revient", async () => {
    const { user, invitationId: first } = await invite();
    const { invitationId: second } = await service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id });
    await smtp(false);
    const before = await rowsOf(user.id);
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }), ValidationError, "admin.error.invitationEmailOff");
    await smtp(null);
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }), ValidationError, "admin.error.invitationEmailUnknown");
    expect(await rowsOf(user.id)).toEqual(before);
    expect(await statesOf(f.ids.A, user.id)).toEqual(["en_attente", "remplacee"]);
    await smtp(true);
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(1);
    const token = tokenOf(m.sent[0]!);
    const [secondRow] = (await rowsOf(user.id)).filter((r) => r.id === second);
    expect(secondRow!.tokenHash).toBe(hashInvitationToken(token));
    expect((await service.readLink(token)).state).toBe("valide");
    expect((await rowsOf(user.id)).find((r) => r.id === first)!.linkCiphertext).toBeNull();
  });
});

describe("T107b1 QA2 — 72 h tout juste dans la liste de l'admin (vraie égalité)", () => {
  it("1 ms avant l'expiration : « envoyée » ; exactement à l'expiration : « expirée » (rouge si `<=` devient `<`)", async () => {
    const { invitationId } = await invite();
    await f.handle.db
      .update(invitations)
      .set({
        emailStatus: "sent",
        createdAt: sql`date_trunc('milliseconds', ${invitations.createdAt})` as never,
        expiresAt: sql`date_trunc('milliseconds', ${invitations.expiresAt})` as never,
      })
      .where(eq(invitations.id, invitationId));
    const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId));
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBe(72 * HOUR);
    const stateAt = async (at: number) => {
      // Une milliseconde neuve : la liste est la première requête, `now()` vaut exactement `at`.
      baseNow = at;
      return (await service.listInvitations(admin(), f.ids.A)).find((i) => i.id === invitationId)!.state;
    };
    expect(await stateAt(row!.expiresAt.getTime() - 1)).toBe("envoyee");
    expect(await stateAt(row!.expiresAt.getTime())).toBe("expiree");
  });
});

describe("T107b1 QA2 — essai raté réel du worker, message très long avec le lien", () => {
  it("raison masquée (ni lien, ni jeton, ni empreinte), 500 caractères au plus, « en attente » sans alerte ; puis échec définitif", async () => {
    const { user, invitationId } = await invite();
    let link = "";
    let token = "";
    const failing: AlertMailer = {
      async send(mail: AlertMail) {
        token = tokenOf(mail);
        link = `${APP}/invitation#${token}`;
        throw new Error(`451 refus temporaire pour ${link} jeton=${token} <b>gras</b> ${"x".repeat(3000)}`);
      },
    };
    await sender(failing).run(workerDeps());
    // 15 min 30 s plus tard : plus de 15 min d'attente, mais un essai raté est connu
    // et son nouvel essai (prévu 1 min après) n'a que 14 min 30 s de retard. T111 :
    // avec 20 min (19 min de retard), l'alerte revient désormais (voir plus bas).
    baseNow = START + 15 * MINUTE + 30_000;
    let [summary] = (await service.listInvitations(admin(), f.ids.A)).filter((i) => i.id === invitationId);
    expect(summary!.state).toBe("en_attente");
    expect(summary!.error).not.toBeNull();
    expect(summary!.error!.length).toBeLessThanOrEqual(500);
    expect(summary!.error).toContain("451 refus temporaire");
    for (const secret of [link, token, hashInvitationToken(token), "/invitation#"]) expect(summary!.error).not.toContain(secret);
    expect(summary!.stale).toBe(false);
    // Essais suivants jusqu'au dernier : « échec », raison toujours masquée.
    for (let i = 1; i < INVITATION_MAX_ATTEMPTS; i++) {
      baseNow += 2 * HOUR;
      await sender(failing).run(workerDeps());
    }
    [summary] = (await service.listInvitations(admin(), f.ids.A)).filter((i) => i.id === invitationId);
    expect(summary!.state).toBe("echec");
    expect(summary!.error!.length).toBeLessThanOrEqual(500);
    for (const secret of [link, token, hashInvitationToken(token), "/invitation#"]) expect(summary!.error).not.toContain(secret);
    expect((await rowsOf(user.id))[0]!.linkCiphertext).toBeNull();
  });

  // Constaté au tour 2, corrigé par T111. Une invitation « en attente » avec un essai raté
  // n'avait plus jamais l'alerte « en attente depuis longtemps », même quand son prochain
  // essai était passé depuis des heures (programme de fond arrêté après l'échec). L'admin
  // lisait alors « nouvel essai prévu » indéfiniment. Attendu : alerte quand le prochain
  // essai prévu est dépassé de plus de INVITATION_STALE_MINUTES.
  it("essai raté puis programme de fond arrêté (prochain essai dépassé de 2 h) : l'attente longue est signalée", async () => {
    const { invitationId } = await invite();
    const failing: AlertMailer = {
      send: () => Promise.reject(new Error("421 réessayez plus tard")),
    };
    await sender(failing).run(workerDeps());
    // Le prochain essai était prévu 1 min plus tard ; personne n'est repassé depuis 2 h.
    baseNow = START + 2 * HOUR + MINUTE;
    const [summary] = (await service.listInvitations(admin(), f.ids.A)).filter((i) => i.id === invitationId);
    expect(summary!.state).toBe("en_attente");
    expect(summary!.stale).toBe(true);
  });
});
