// T107a : invitations des commerçants par e-mail (moteur).
// Heure de la base figée (règle T38 : indépendante de la vraie date, donc
// aussi verte avec TEST_AVANCE_JOURS=366) ; la période de 72 h traverse le
// passage à l'heure d'été (dimanche 29 mars 2026 à Paris) : 72 vraies heures.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { auditLog, invitations, restaurants, serviceState, users } from "@/server/db/schema";
import { everything, requestHeadersFrom, type AuthFixture, createAuthFixture } from "./auth-test-helpers";
import { reglerHorlogeBase } from "./horloge-test-helpers";
import { createInvitationService, INVITATION_EMAIL_OFF, type InvitationService } from "./invitations";
import { hashInvitationToken, invitationLink, openInvitationToken } from "./invitation-token";
import { clientsRepository } from "./repositories/clients";
import { usersRepository } from "./repositories/users";
import { createInvitationSender, INVITATION_UNREADABLE } from "@/worker/invitations";
import type { AlertMail } from "@/worker/notify";
import { readAlertEmailConfig } from "@/server/alerts/email-config";

const SECRET = "secret-de-test-invitations-t107a-0123456789";
const APP = "http://localhost:3000";
/** Samedi 28 mars 2026, 12:00 à Paris (heure d'hiver) : la nuit suivante, passage à l'heure d'été. */
const START = Date.UTC(2026, 2, 28, 11, 0, 0);
const HOUR = 3_600_000;
const PASSWORD = "mon-nouveau-mot-de-passe";

let f: AuthFixture;
let service: InvitationService;
let baseNow: number;
const logs: string[] = [];
const logger = {
  info: (m: string) => void logs.push(m),
  warn: (m: string) => void logs.push(m),
  error: (m: string) => void logs.push(m),
};
const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });

beforeEach(async () => {
  logs.length = 0;
  f = await createAuthFixture();
  baseNow = START;
  reglerHorlogeBase(f.handle.db, () => baseNow);
  service = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
});
afterEach(async () => {
  await f.close();
});

/** Faux SMTP : garde les e-mails, ou échoue sur commande. */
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

function sender(mailer: ReturnType<typeof fakeMailer>["mailer"], secret = SECRET) {
  return createInvitationSender({ config: smtpConfig, mailer, appUrl: APP, secret });
}
const workerDeps = () => ({ db: f.handle.db, logger, now: () => new Date(baseNow) });

/** Crée une invitation et récupère le jeton par l'e-mail envoyé (seul endroit où il existe). */
async function inviteAndSend(email = "nouveau@comptoir.example.com", locale?: "fr" | "en") {
  const { user, invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email, name: "Nouvelle Gérante", ...(locale ? { locale } : {}) });
  const m = fakeMailer();
  await sender(m.mailer).run(workerDeps());
  const mail = m.sent.at(-1)!;
  const token = /\/invitation\/([A-Za-z0-9_-]{43})/.exec(mail.text)![1]!;
  return { user, invitationId, token, mail };
}

async function auditText() {
  return JSON.stringify(await f.handle.db.select().from(auditLog));
}

describe("créer une invitation", () => {
  it("crée le compte sans mot de passe utilisable, stocke seulement l'empreinte et ne rend pas le lien", async () => {
    const result = await service.createInvitation(admin(), { clientId: f.ids.A, email: "  Nouveau@Comptoir.example.com ", name: "Nouvelle Gérante" });
    expect(Object.keys(result).sort()).toEqual(["invitationId", "user"]);
    expect(result.user.email).toBe("nouveau@comptoir.example.com");
    const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, result.invitationId));
    expect(row!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.emailStatus).toBe("pending");
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBe(72 * HOUR);
    // Connexion impossible avant l'acceptation, avec n'importe quel mot de passe.
    const login = await f.service.signIn({ email: "nouveau@comptoir.example.com", password: "", ip: "203.0.113.20" });
    expect(login.ok).toBe(false);
    const login2 = await f.service.signIn({ email: "nouveau@comptoir.example.com", password: PASSWORD, ip: "203.0.113.21" });
    expect(login2.ok).toBe(false);
    expect(await auditText()).toContain("invitation.create");
  });

  it("refusée pour un compte client, une adresse prise ou un client désactivé ; accès limité aux restaurants comme avant", async () => {
    await expect(
      service.createInvitation({ userId: f.ids.userA, role: "client", clientId: f.ids.A }, { clientId: f.ids.A, email: "x@example.com", name: "X" }),
    ).rejects.toThrow();
    await expect(service.createInvitation(admin(), { clientId: f.ids.A, email: "gerant@martin.example.com", name: "X" })).rejects.toThrow();
    const [restaurant] = await f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.A));
    const limited = await service.createInvitation(admin(), {
      clientId: f.ids.A,
      email: "limite@comptoir.example.com",
      name: "Limité",
      restaurantIds: [restaurant!.id],
    });
    expect(limited.user.limitedToRestaurants).toBe(true);
  });

  it("dit à l'admin si l'envoi est possible (SMTP réglé ou non)", async () => {
    expect((await service.emailAvailability(admin())).canSend).toBe(false);
    await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: false, emailDisabledReason: "ALERT_SMTP_URL manquant(s)" });
    expect(await service.emailAvailability(admin())).toEqual({ canSend: false, reason: "off", message: INVITATION_EMAIL_OFF });
    expect(INVITATION_EMAIL_OFF).toContain("\u00a0:");
    await f.handle.db.update(serviceState).set({ emailEnabled: true });
    expect(await service.emailAvailability(admin())).toEqual({ canSend: true });
    await expect(service.emailAvailability({ userId: f.ids.userA, role: "client", clientId: f.ids.A })).rejects.toThrow();
  });
});

describe("envoi par le worker", () => {
  it("envoie un e-mail FR texte + HTML à l'invité, avec le lien, puis efface le lien chiffré", async () => {
    const { invitationId, token, mail } = await inviteAndSend();
    expect(mail.to).toEqual(["nouveau@comptoir.example.com"]);
    expect(mail.from).toBe("tevee-screens@example.com");
    expect(mail.subject).toBe("Votre accès à Tevee Screens");
    expect(mail.text).toContain(invitationLink(APP, token));
    expect(mail.text).toContain("72\u00a0heures");
    expect(mail.text).toContain("Le Comptoir");
    expect(mail.html).toContain("#FF488B");
    expect(mail.html).toContain("#0D060B");
    expect(`${mail.text}${mail.html}`).not.toMatch(/xibo|layout|playlist|display group|campaign/i);
    const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId));
    expect(row!.emailStatus).toBe("sent");
    expect(row!.linkCiphertext).toBeNull();
    expect(row!.tokenHash).toBe(hashInvitationToken(token));
  });

  it("e-mail en anglais pour un compte en anglais", async () => {
    const { mail } = await inviteAndSend("en@comptoir.example.com", "en");
    expect(mail.subject).toBe("Your Tevee Screens access");
    expect(mail.text).toContain("72 hours");
  });

  it("échec SMTP : nouvel essai plus tard, état lisible, jeton absent des journaux et de l'erreur", async () => {
    const { invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "n@comptoir.example.com", name: "N" });
    const [sealedRow] = await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId));
    const token = openInvitationToken(SECRET, invitationId, sealedRow!.linkCiphertext!)!;
    const m = fakeMailer();
    // Un serveur qui renverrait le lien dans son erreur.
    m.state.fail = new Error(`refusé : ${invitationLink(APP, token)}`);
    const s = sender(m.mailer);
    await s.run(workerDeps());
    let [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId));
    expect(row!.emailStatus).toBe("pending");
    expect(row!.emailAttempts).toBe(1);
    expect(row!.emailNextAttemptAt.getTime()).toBe(START + 60_000);
    expect(row!.emailLastError).not.toContain(token);
    // Avant le délai : rien ; après : envoyé.
    m.state.fail = null;
    await s.run(workerDeps());
    expect(m.sent).toHaveLength(0);
    baseNow += 61_000;
    await s.run(workerDeps());
    expect(m.sent).toHaveLength(1);
    [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId));
    expect(row!.emailStatus).toBe("sent");
    expect(logs.join("\n")).not.toContain(token);
    expect(await auditText()).not.toContain(token);
    expect(await auditText()).not.toContain(hashInvitationToken(token));
  });

  it("secret différent dans le worker : échec net, sans nouvel essai ni jeton au journal", async () => {
    const { invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "n@comptoir.example.com", name: "N" });
    const m = fakeMailer();
    await sender(m.mailer, "un-autre-secret-de-test-0123456789-abcdef").run(workerDeps());
    const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, invitationId));
    expect(m.sent).toHaveLength(0);
    expect(row!.emailStatus).toBe("failed");
    expect(row!.emailLastError).toBe(INVITATION_UNREADABLE);
    expect(row!.linkCiphertext).toBeNull();
  });
});

describe("lire et accepter un lien", () => {
  it("valide → accepté une fois ; ensuite « utilisee » ; connexion uniquement dans l'espace de son client", async () => {
    const { token, user } = await inviteAndSend();
    expect(await service.readLink(token)).toEqual({ state: "valide", name: "Nouvelle Gérante", email: "nouveau@comptoir.example.com", locale: "fr" });
    const result = await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD });
    expect(result).toEqual({ ok: true, userId: user.id, email: "nouveau@comptoir.example.com" });
    expect(await service.readLink(token)).toEqual({ state: "utilisee" });
    expect(await service.acceptInvitation({ token, password: "encore-un-autre-mdp", confirm: "encore-un-autre-mdp" })).toEqual({ ok: false, reason: "utilisee" });
    // Ouverture de la session par la future page : signIn avec le mot de passe choisi.
    const signIn = await f.service.signIn({ email: "nouveau@comptoir.example.com", password: PASSWORD, ip: "203.0.113.30" });
    expect(signIn.ok).toBe(true);
    const session = await f.service.getSession(requestHeadersFrom((signIn as { headers: Headers }).headers));
    expect(session!.ctx).toMatchObject({ role: "client", clientId: f.ids.A });
    // Isolation : rien de l'autre client.
    const visibleUsers = await usersRepository(f.handle.db).list(session!.ctx);
    expect(visibleUsers.every((u) => u.clientId === f.ids.A)).toBe(true);
    const visibleClients = await clientsRepository(f.handle.db).list(session!.ctx);
    expect(visibleClients.map((c) => c.id)).toEqual([f.ids.A]);
    expect(visibleUsers.map((u) => u.id)).not.toContain(f.ids.userB);
    const audit = await auditText();
    expect(audit).toContain("invitation.accept");
    expect(audit).not.toContain(token);
  });

  it("deux acceptations simultanées : une seule réussit", async () => {
    const { token } = await inviteAndSend();
    const results = await Promise.all([
      service.acceptInvitation({ token, password: "premier-mot-de-passe", confirm: "premier-mot-de-passe" }),
      service.acceptInvitation({ token, password: "second-mot-de-passe", confirm: "second-mot-de-passe" }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "utilisee" }]);
    const accepts = (await f.handle.db.select().from(auditLog)).filter((a) => a.action === "invitation.accept");
    expect(accepts).toHaveLength(1);
  });

  it("expire après 72 h (passage à l'heure d'été compris) ; mot de passe trop faible refusé ; jeton inconnu", async () => {
    const { token } = await inviteAndSend();
    expect(await service.acceptInvitation({ token, password: "court", confirm: "court" })).toMatchObject({ ok: false, reason: "password", field: "new" });
    expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: "autre" })).toMatchObject({ ok: false, reason: "password", field: "confirm" });
    baseNow = START + 72 * HOUR - 1000;
    expect((await service.readLink(token)).state).toBe("valide");
    baseNow = START + 72 * HOUR;
    expect(await service.readLink(token)).toEqual({ state: "expiree" });
    expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "expiree" });
    expect(await service.readLink("A".repeat(43))).toEqual({ state: "inconnue" });
    expect(await service.readLink("pas-un-jeton")).toEqual({ state: "inconnue" });
    expect(await service.readLink(undefined)).toEqual({ state: "inconnue" });
  });
});

describe("renvoyer", () => {
  it("nouveau lien, l'ancien remplacé ; refusé après acceptation et pour un autre client", async () => {
    const first = await inviteAndSend();
    const again = await service.resendInvitation(admin(), { clientId: f.ids.A, userId: first.user.id });
    expect(again.invitationId).not.toBe(first.invitationId);
    expect(await service.readLink(first.token)).toEqual({ state: "remplacee" });
    expect(await service.acceptInvitation({ token: first.token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    // Mauvais client : introuvable.
    await expect(service.resendInvitation(admin(), { clientId: f.ids.B, userId: first.user.id })).rejects.toThrow();
    // Compte client : refusé.
    await expect(service.resendInvitation({ userId: f.ids.userA, role: "client", clientId: f.ids.A }, { clientId: f.ids.A, userId: first.user.id })).rejects.toThrow();
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(1);
    const token2 = /\/invitation\/([A-Za-z0-9_-]{43})/.exec(m.sent[0]!.text)![1]!;
    expect(token2).not.toBe(first.token);
    expect((await service.acceptInvitation({ token: token2, password: PASSWORD, confirm: PASSWORD })).ok).toBe(true);
    await expect(service.resendInvitation(admin(), { clientId: f.ids.A, userId: first.user.id })).rejects.toThrow(/déjà été acceptée/);
    const audit = await auditText();
    expect(audit).toContain("invitation.resend");
    expect(audit).not.toContain(first.token);
    expect(audit).not.toContain(token2);
    expect(everything(logs)).not.toContain(token2);
  });

  it("un compte désactivé ne peut plus accepter", async () => {
    const { token, user } = await inviteAndSend();
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
    expect(await service.readLink(token)).toEqual({ state: "inconnue" });
    expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "inconnue" });
  });
});
