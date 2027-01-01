// T107a : invitations des commerçants par e-mail (moteur).
// Heure de la base figée (règle T38 : indépendante de la vraie date, donc
// aussi verte avec TEST_AVANCE_JOURS=366) ; la période de 72 h traverse le
// passage à l'heure d'été (dimanche 29 mars 2026 à Paris) : 72 vraies heures.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { auditLog, clients, invitations, restaurants, screens, serviceState, users } from "@/server/db/schema";
import { everything, requestHeadersFrom, type AuthFixture, createAuthFixture } from "./auth-test-helpers";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { reglerHorlogeBase } from "./horloge-test-helpers";
import { INVITATION_EMAIL_OFF } from "./email-availability";
import { createInvitationService, type InvitationService } from "./invitations";
import { hashInvitationToken, invitationLink, openInvitationToken } from "./invitation-token";
import { storePasswordHash } from "./password-storage";
import { hashPassword } from "./passwords";
import { clientsRepository } from "./repositories/clients";
import { restaurantsRepository } from "./repositories/restaurants";
import { screensRepository } from "./repositories/screens";
import { usersRepository } from "./repositories/users";
import {
  createInvitationSender,
  INVITATION_CLAIM_STALE_MS,
  INVITATION_EXPIRED_UNSENT,
  INVITATION_MAX_ATTEMPTS,
  INVITATION_SEND_TIMEOUT_MS,
  INVITATION_UNREADABLE,
} from "@/worker/invitations";
import type { AlertMail, AlertMailer } from "@/worker/notify";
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
/** L'équipe Tevee « dans l'espace » du client A (bandeau) : les invitations se gèrent hors espace. */
const adminInSpace = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null, actingAsClientId: f.ids.A });
const clientA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });

/** Refus attendu : type d'erreur exact et, si donnée, clé du message. */
async function refused(promise: Promise<unknown>, type: abstract new (...args: never[]) => Error, key?: string) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(type);
  if (key !== undefined) expect((error as { messageRef?: { key: string } }).messageRef?.key).toBe(key);
}
/**
 * T107b1 : la lecture du réglage SMTP précède la création ; l'horloge de test
 * avance d'une microseconde par requête dans la même milliseconde, la création
 * est donc datée de quelques microsecondes après `baseNow`. Ramener
 * `created_at` et `expires_at` à la milliseconde (72 h d'écart gardées) permet
 * de lire EXACTEMENT à l'expiration et de prouver `expires_at <= now()`.
 */
async function datesALaMilliseconde(id: string) {
  await f.handle.db
    .update(invitations)
    .set({
      createdAt: sql`date_trunc('milliseconds', ${invitations.createdAt})` as never,
      expiresAt: sql`date_trunc('milliseconds', ${invitations.expiresAt})` as never,
    })
    .where(eq(invitations.id, id));
  const row = await invitationRow(id);
  expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(72 * HOUR);
}
async function invitationRow(id: string) {
  const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, id));
  return row!;
}

beforeEach(async () => {
  logs.length = 0;
  f = await createAuthFixture();
  baseNow = START;
  reglerHorlogeBase(f.handle.db, () => baseNow);
  service = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  // T107b1 : createInvitation exige un SMTP réglé (vu par le worker).
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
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

function sender(mailer: ReturnType<typeof fakeMailer>["mailer"] | AlertMailer, secret = SECRET) {
  return createInvitationSender({ config: smtpConfig, mailer, appUrl: APP, secret });
}
const workerDeps = () => ({ db: f.handle.db, logger, now: () => new Date(baseNow) });

/** Crée une invitation et récupère le jeton par l'e-mail envoyé (seul endroit où il existe). */
async function inviteAndSend(email = "nouveau@comptoir.example.com", locale?: "fr" | "en") {
  const { user, invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email, name: "Nouvelle Gérante", ...(locale ? { locale } : {}) });
  const m = fakeMailer();
  await sender(m.mailer).run(workerDeps());
  const mail = m.sent.at(-1)!;
  const token = /\/invitation[#/]([A-Za-z0-9_-]{43})/.exec(mail.text)![1]!;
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
    await refused(service.createInvitation(clientA(), { clientId: f.ids.A, email: "x@example.com", name: "X" }), AccessDeniedError);
    await refused(
      service.createInvitation(admin(), { clientId: f.ids.A, email: "gerant@martin.example.com", name: "X" }),
      ValidationError,
      "admin.error.emailTaken",
    );
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    await refused(
      service.createInvitation(admin(), { clientId: f.ids.B, email: "y@martin.example.com", name: "Y" }),
      ValidationError,
      "admin.error.clientInactiveUser",
    );
    expect(await f.handle.db.select().from(users).where(eq(users.email, "y@martin.example.com"))).toHaveLength(0);
    expect(await f.handle.db.select().from(invitations)).toHaveLength(0);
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
    await f.handle.db.delete(serviceState);
    expect((await service.emailAvailability(admin())).canSend).toBe(false);
    await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: false, emailDisabledReason: "ALERT_SMTP_URL manquant(s)" });
    expect(await service.emailAvailability(admin())).toEqual({ canSend: false, reason: "off", message: INVITATION_EMAIL_OFF });
    expect(INVITATION_EMAIL_OFF).toContain("\u00a0:");
    await f.handle.db.update(serviceState).set({ emailEnabled: true });
    expect(await service.emailAvailability(admin())).toEqual({ canSend: true });
    await refused(service.emailAvailability(clientA()), AccessDeniedError);
  });

  it("état inconnu tant que le worker n'a rien noté (pas de ligne service_state)", async () => {
    await f.handle.db.delete(serviceState);
    expect(await f.handle.db.select().from(serviceState)).toHaveLength(0);
    expect(await service.emailAvailability(admin())).toMatchObject({ canSend: false, reason: "unknown" });
  });

  it("l'équipe Tevee « dans l'espace » d'un client : création, renvoi et état de l'envoi refusés", async () => {
    await refused(service.createInvitation(adminInSpace(), { clientId: f.ids.A, email: "z@comptoir.example.com", name: "Z" }), AccessDeniedError);
    await refused(service.resendInvitation(adminInSpace(), { clientId: f.ids.A, userId: f.ids.userA }), AccessDeniedError);
    await refused(service.emailAvailability(adminInSpace()), AccessDeniedError);
    expect(await f.handle.db.select().from(invitations)).toHaveLength(0);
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

  it("erreur SMTP qui renvoie le lien : coupe à 500 caractères à chaque position du jeton, aucun fragment enregistré ni journalisé", async () => {
    // « Error: » (7) + bourrage + lien (adresse + « /invitation# » = 33) : la
    // limite de 500 tombe à la position `cut` du jeton (0 à 43).
    const before = "Error: ".length + `${APP}/invitation#`.length;
    const cuts = Array.from({ length: 44 }, (_, cut) => cut);
    const padFor = new Map<string, number>();
    for (const cut of cuts) {
      const email = `coupe${cut}@comptoir.example.com`;
      padFor.set(email, 500 - before - cut);
      await service.createInvitation(admin(), { clientId: f.ids.A, email, name: `Coupe ${cut}` });
    }
    const tokens: string[] = [];
    const mailer: AlertMailer = {
      async send(mail: AlertMail) {
        const link = /http:\/\/localhost:3000\/invitation[#/]([A-Za-z0-9_-]{43})/.exec(mail.text)!;
        tokens.push(link[1]!);
        throw new Error(`${"r".repeat(padFor.get(mail.to[0]!)!)}${link[0]} (fin du message du serveur)`);
      },
    };
    const s = sender(mailer);
    for (let n = 0; n < Math.ceil(cuts.length / 5); n++) await s.run(workerDeps());
    expect(tokens).toHaveLength(cuts.length);
    const rows = await f.handle.db.select({ e: invitations.emailLastError }).from(invitations);
    const state = await f.handle.db.select().from(serviceState);
    const written = [logs.join("\n"), JSON.stringify(rows.map((r) => r.e)), JSON.stringify(state)].join("\n");
    // Le lien est bien remplacé (et non le message entier perdu).
    expect(rows).toHaveLength(cuts.length);
    for (const r of rows) expect(r.e).toMatch(/^Error: r+… \(fin du message du serveur\)$/);
    for (const token of tokens) {
      for (let i = 0; i + 6 <= token.length; i++) expect(written).not.toContain(token.slice(i, i + 6));
    }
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

  // Avec PGlite (une seule connexion), les deux transactions passent en pratique
  // l'une après l'autre : ce test vérifie l'usage unique, pas l'absence
  // d'interblocage (assurée par l'ordre des verrous, voir acceptInvitation).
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
    const { token, invitationId } = await inviteAndSend();
    await datesALaMilliseconde(invitationId);
    expect(await service.acceptInvitation({ token, password: "court", confirm: "court" })).toMatchObject({ ok: false, reason: "password", field: "new" });
    expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: "autre" })).toMatchObject({ ok: false, reason: "password", field: "confirm" });
    baseNow = START + 72 * HOUR - 1000;
    expect((await service.readLink(token)).state).toBe("valide");
    // Lu exactement à l'expiration (première requête de cette milliseconde : `now()` = `expires_at`) : expirée.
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
    await refused(service.resendInvitation(admin(), { clientId: f.ids.B, userId: first.user.id }), NotFoundError);
    // Compte client : refusé.
    await refused(service.resendInvitation(clientA(), { clientId: f.ids.A, userId: first.user.id }), AccessDeniedError);
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(1);
    const token2 = /\/invitation[#/]([A-Za-z0-9_-]{43})/.exec(m.sent[0]!.text)![1]!;
    expect(token2).not.toBe(first.token);
    expect((await service.acceptInvitation({ token: token2, password: PASSWORD, confirm: PASSWORD })).ok).toBe(true);
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: first.user.id }), ValidationError, "admin.error.invitationAccepted");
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

describe("renvoyer : refus et ordre des opérations", () => {
  it("renvoi puis acceptation de l'ancien lien → « remplacee » ; le nouveau lien marche", async () => {
    const first = await inviteAndSend();
    await service.resendInvitation(admin(), { clientId: f.ids.A, userId: first.user.id });
    expect(await service.acceptInvitation({ token: first.token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    const login = await f.service.signIn({ email: "nouveau@comptoir.example.com", password: PASSWORD, ip: "203.0.113.40" });
    expect(login.ok).toBe(false);
  });

  it("acceptation puis renvoi → refus « déjà acceptée », rien de créé", async () => {
    const first = await inviteAndSend();
    expect((await service.acceptInvitation({ token: first.token, password: PASSWORD, confirm: PASSWORD })).ok).toBe(true);
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: first.user.id }), ValidationError, "admin.error.invitationAccepted");
    expect(await f.handle.db.select().from(invitations).where(eq(invitations.userId, first.user.id))).toHaveLength(1);
  });

  it("refusé quand l'admin a déjà donné un mot de passe initial", async () => {
    const { user } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "n@comptoir.example.com", name: "N" });
    await storePasswordHash(f.handle.db, user.id, await hashPassword(f.auth, "mot-de-passe-initial-donne"));
    // T111 : message dédié (et non plus « déjà acceptée »).
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }), ValidationError, "admin.error.invitationClosedByPassword");
  });

  it("refusé pour un compte désactivé ou un commerce désactivé", async () => {
    const { user } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "n@comptoir.example.com", name: "N" });
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }), ValidationError, "admin.error.invitationUserInactive");
    await f.handle.db.update(users).set({ active: true }).where(eq(users.id, user.id));
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }), ValidationError, "admin.error.clientInactiveUser");
    expect(await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id))).toHaveLength(1);
  });

  it("un e-mail encore en attente au moment d'un renvoi ne part jamais", async () => {
    const { user, invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "n@comptoir.example.com", name: "N" });
    const again = await service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id });
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(1);
    const token = /\/invitation[#/]([A-Za-z0-9_-]{43})/.exec(m.sent[0]!.text)![1]!;
    expect((await invitationRow(again.invitationId)).tokenHash).toBe(hashInvitationToken(token));
    const old = await invitationRow(invitationId);
    expect(old.linkCiphertext).toBeNull();
    expect(old.emailAttempts).toBe(0);
  });
});

describe("lien d'un commerce désactivé", () => {
  it("readLink → « inconnue » quand le client est désactivé", async () => {
    const { token } = await inviteAndSend();
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await service.readLink(token)).toEqual({ state: "inconnue" });
    expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "inconnue" });
  });
});

describe("envoi par le worker : comptes désactivés, expiration, abandon, prises", () => {
  it("compte désactivé : aucun e-mail ; reparti s'il est réactivé avant l'expiration", async () => {
    const { user, invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "n@comptoir.example.com", name: "N" });
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(0);
    expect(await invitationRow(invitationId)).toMatchObject({ emailStatus: "pending", emailAttempts: 0 });
    await f.handle.db.update(users).set({ active: true }).where(eq(users.id, user.id));
    await sender(m.mailer).run(workerDeps());
    expect(m.sent.map((mail) => mail.to)).toEqual([["n@comptoir.example.com"]]);
  });

  it("commerce désactivé : aucun e-mail", async () => {
    const { invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "n@comptoir.example.com", name: "N" });
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(0);
    expect((await invitationRow(invitationId)).emailStatus).toBe("pending");
  });

  it("SMTP en échec jusqu'après 72 h : « échec », lien chiffré effacé, message clair", async () => {
    const { invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "n@comptoir.example.com", name: "N" });
    const m = fakeMailer();
    m.state.fail = new Error("connexion refusée");
    const s = sender(m.mailer);
    await s.run(workerDeps());
    expect((await invitationRow(invitationId)).emailStatus).toBe("pending");
    baseNow = START + 72 * HOUR + 1000;
    await s.run(workerDeps());
    const row = await invitationRow(invitationId);
    expect(row).toMatchObject({ emailStatus: "failed", linkCiphertext: null, emailClaimedAt: null, emailLastError: INVITATION_EXPIRED_UNSENT });
    expect(INVITATION_EXPIRED_UNSENT).toContain("\u00a0;");
    expect(m.sent).toHaveLength(0);
  });

  it("worker sans SMTP réglé : le lien expiré passe aussi en « échec » ; une prise en cours non périmée n'est pas touchée", async () => {
    const off = createInvitationSender({ config: readAlertEmailConfig({}), mailer: null, appUrl: "", secret: "" });
    const first = await service.createInvitation(admin(), { clientId: f.ids.A, email: "n@comptoir.example.com", name: "N" });
    const second = await service.createInvitation(admin(), { clientId: f.ids.A, email: "m@comptoir.example.com", name: "M" });
    await off.run(workerDeps());
    expect((await invitationRow(first.invitationId)).emailStatus).toBe("pending");
    baseNow = START + 73 * HOUR;
    // Une prise d'il y a 1 min (envoi en cours ailleurs) : son issue sera écrite par celui qui l'a prise.
    await f.handle.db
      .update(invitations)
      .set({ emailStatus: "sending", emailClaimedAt: new Date(baseNow - 60_000) })
      .where(eq(invitations.id, second.invitationId));
    await off.run(workerDeps());
    expect(await invitationRow(first.invitationId)).toMatchObject({ emailStatus: "failed", linkCiphertext: null, emailLastError: INVITATION_EXPIRED_UNSENT });
    expect((await invitationRow(second.invitationId)).emailStatus).toBe("sending");
    // Prise périmée : balayée à son tour.
    baseNow += INVITATION_CLAIM_STALE_MS;
    await off.run(workerDeps());
    expect(await invitationRow(second.invitationId)).toMatchObject({ emailStatus: "failed", linkCiphertext: null });
  });

  it(`abandon après ${INVITATION_MAX_ATTEMPTS} essais : « échec », lien chiffré effacé`, async () => {
    const { invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "n@comptoir.example.com", name: "N" });
    const m = fakeMailer();
    m.state.fail = new Error("boîte pleine");
    const s = sender(m.mailer);
    for (let i = 1; i < INVITATION_MAX_ATTEMPTS; i++) {
      await s.run(workerDeps());
      expect(await invitationRow(invitationId)).toMatchObject({ emailStatus: "pending", emailAttempts: i });
      baseNow += 2 * HOUR;
    }
    await s.run(workerDeps());
    const row = await invitationRow(invitationId);
    expect(row).toMatchObject({ emailStatus: "failed", emailAttempts: INVITATION_MAX_ATTEMPTS, linkCiphertext: null });
    expect(row.expiresAt.getTime()).toBeGreaterThan(baseNow);
    await s.run(workerDeps());
    expect((await invitationRow(invitationId)).emailAttempts).toBe(INVITATION_MAX_ATTEMPTS);
  });

  it("une invitation prise à la fois : deux workers en parallèle, chaque e-mail part une seule fois", async () => {
    await service.createInvitation(admin(), { clientId: f.ids.A, email: "un@comptoir.example.com", name: "Un" });
    await service.createInvitation(admin(), { clientId: f.ids.A, email: "deux@comptoir.example.com", name: "Deux" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slowSent: AlertMail[] = [];
    const slow: AlertMailer = {
      async send(mail) {
        slowSent.push(mail);
        await gate;
        return { rejected: [] };
      },
    };
    const running = sender(slow).run(workerDeps());
    await vi.waitFor(() => expect(slowSent).toHaveLength(1));
    // Le premier worker n'a pris que l'invitation qu'il envoie : l'autre attend toujours.
    const statuses = (await f.handle.db.select().from(invitations)).map((r) => r.emailStatus).sort();
    expect(statuses).toEqual(["pending", "sending"]);
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(1);
    release();
    await running;
    expect(slowSent).toHaveLength(1);
    expect([...slowSent, ...m.sent].map((mail) => mail.to[0]).sort()).toEqual(["deux@comptoir.example.com", "un@comptoir.example.com"]);
    expect((await f.handle.db.select().from(invitations)).every((r) => r.emailStatus === "sent")).toBe(true);
  });

  it("le délai de reprise d'une prise dépasse nettement le délai d'un envoi", () => {
    expect(INVITATION_SEND_TIMEOUT_MS * 2).toBeLessThanOrEqual(INVITATION_CLAIM_STALE_MS);
    expect(() =>
      createInvitationSender({ config: smtpConfig, mailer: fakeMailer().mailer, appUrl: APP, secret: SECRET, sendTimeoutMs: INVITATION_CLAIM_STALE_MS }),
    ).toThrow();
  });
});

describe("isolation : l'invité ne voit que son client", () => {
  it("restaurants et écrans du client B invisibles ou refusés", async () => {
    const { token } = await inviteAndSend();
    await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD });
    const signIn = await f.service.signIn({ email: "nouveau@comptoir.example.com", password: PASSWORD, ip: "203.0.113.50" });
    const session = await f.service.getSession(requestHeadersFrom((signIn as { headers: Headers }).headers));
    const ctx = session!.ctx;
    const [restaurantB] = await f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.B));
    const [screenB] = await f.handle.db
      .insert(screens)
      .values({ clientId: f.ids.B, restaurantId: restaurantB!.id, name: "Vitrine Martin", xiboDisplayId: 91071 })
      .returning();
    const visibleRestaurants = await restaurantsRepository(f.handle.db).list(ctx);
    expect(visibleRestaurants.length).toBeGreaterThan(0);
    expect(visibleRestaurants.every((r) => r.clientId === f.ids.A)).toBe(true);
    await refused(restaurantsRepository(f.handle.db).get(ctx, restaurantB!.id), NotFoundError);
    expect((await screensRepository(f.handle.db).list(ctx)).map((s) => s.id)).not.toContain(screenB!.id);
    await refused(screensRepository(f.handle.db).get(ctx, screenB!.id), NotFoundError);
  });
});

describe("T107b1 — renvoi sans envoi d'e-mails réglé", () => {
  it.each([
    ["réglé « non »", false, "admin.error.invitationEmailOff"],
    ["pas encore vu par le programme de fond", null, "admin.error.invitationEmailUnknown"],
  ] as const)("%s : refusé avant toute écriture, l'ancien lien reste valable", async (_label, enabled, key) => {
    const { user, invitationId, token } = await inviteAndSend();
    const pending = await service.createInvitation(admin(), { clientId: f.ids.A, email: "pas-encore-parti@comptoir.example.com", name: "En attente" });
    const before = await invitationRow(pending.invitationId);
    expect(before.linkCiphertext).not.toBeNull();
    await f.handle.db.delete(serviceState);
    if (enabled !== null) await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: enabled });
    const rowsBefore = await f.handle.db.select().from(invitations);
    const auditBefore = await auditText();
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }), ValidationError, key);
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: pending.user.id }), ValidationError, key);
    // Aucune ligne créée ni modifiée ; le lien envoyé marche toujours, celui en attente part encore.
    expect(await f.handle.db.select().from(invitations)).toEqual(rowsBefore);
    expect(await auditText()).toBe(auditBefore);
    const sent = await invitationRow(invitationId);
    expect(sent.replacedAt).toBeNull();
    const waiting = await invitationRow(pending.invitationId);
    expect(waiting.replacedAt).toBeNull();
    expect(waiting.linkCiphertext).toBe(before.linkCiphertext);
    expect((await service.readLink(token)).state).toBe("valide");
    // SMTP de nouveau réglé : le renvoi marche.
    await f.handle.db.delete(serviceState);
    await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
    expect((await service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id })).invitationId).not.toBe(invitationId);
    expect((await service.readLink(token)).state).toBe("remplacee");
  });
});

describe("T107b1 — mot de passe initial donné à un invité", () => {
  it("le lien déjà envoyé ne marche plus et ne remplace pas le mot de passe donné", async () => {
    const { user, invitationId, token } = await inviteAndSend();
    const { initialPassword } = await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: user.id });
    const row = await invitationRow(invitationId);
    expect(row.replacedAt).not.toBeNull();
    expect(row.usedAt).toBeNull();
    expect(await service.readLink(token)).toEqual({ state: "remplacee" });
    expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    expect((await f.service.signIn({ email: "nouveau@comptoir.example.com", password: initialPassword, ip: "203.0.113.71" })).ok).toBe(true);
    expect((await f.service.signIn({ email: "nouveau@comptoir.example.com", password: PASSWORD, ip: "203.0.113.72" })).ok).toBe(false);
    // T111 : message dédié (et non plus « déjà acceptée »).
    await refused(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }), ValidationError, "admin.error.invitationClosedByPassword");
  });

  it("l'e-mail pas encore parti ne part plus (lien chiffré effacé)", async () => {
    const { user, invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "pas-parti@comptoir.example.com", name: "Pas Parti" });
    await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: user.id });
    const row = await invitationRow(invitationId);
    expect(row.replacedAt).not.toBeNull();
    expect(row.linkCiphertext).toBeNull();
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toEqual([]);
  });

  it("une invitation déjà acceptée n'est pas touchée ; les invitations d'un autre compte non plus", async () => {
    const accepted = await inviteAndSend();
    await service.acceptInvitation({ token: accepted.token, password: PASSWORD, confirm: PASSWORD });
    const other = await service.createInvitation(admin(), { clientId: f.ids.A, email: "autre@comptoir.example.com", name: "Autre" });
    const otherBefore = await invitationRow(other.invitationId);
    await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: accepted.user.id });
    const acceptedRow = await invitationRow(accepted.invitationId);
    expect(acceptedRow.usedAt).not.toBeNull();
    expect(acceptedRow.replacedAt).toBeNull();
    expect(await invitationRow(other.invitationId)).toEqual(otherBefore);
  });
});
