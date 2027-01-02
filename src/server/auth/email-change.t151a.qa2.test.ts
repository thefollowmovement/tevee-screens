// QA T151a, tour 2 — la règle d'adresse de la connexion appliquée PARTOUT
// (création avec mot de passe initial, invitation, changement d'adresse),
// l'invité sans mot de passe (quels e-mails partent, que disent-ils), la
// colonne `has_password` de la migration 0030. Aucune date fixe : tout est
// relatif à l'horloge de la base ou à Date.now (compatible TEST_AVANCE_JOURS).
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, isNull, sql } from "drizzle-orm";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { auditLog, emailChangeNotices, invitations, serviceState, users } from "@/server/db/schema";
import { buildEmailChangeEmail } from "@/worker/email-change-email";
import { createEmailChangeNoticeSender } from "@/worker/email-change-notices";
import { createInvitationSender } from "@/worker/invitations";
import type { AlertMail } from "@/worker/notify";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { createEmailChangeService, type EmailChangeService } from "./email-change";
import { isLoginEmail } from "./email-format";
import { ValidationError } from "./errors";
import { openInvitationToken } from "./invitation-token";
import { createInvitationService, type InvitationService } from "./invitations";
import { LoginRateLimiter } from "./login-rate-limit";
import { parseUserEmail } from "./session";

const SECRET = "secret-de-test-qa2-changement-adresse-t151a-0123456789";
const APP = "https://ecrans.example.com";
const IP = "203.0.113.80";
const NEW_PASSWORD = "Un-mot-de-passe-choisi-2026!";

let f: AuthFixture;
let service: EmailChangeService;
let invitationsService: InvitationService;
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });

async function smtp(enabled: boolean | null) {
  await f.handle.db
    .insert(serviceState)
    .values({ id: 1, emailEnabled: enabled })
    .onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: enabled } });
}
async function refusedKey(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ValidationError);
  return (error as { messageRef?: { key: string } }).messageRef?.key;
}
const emailOf = async (userId: string) =>
  (await f.handle.db.select({ email: users.email }).from(users).where(eq(users.id, userId)))[0]!.email;
const usersCount = async () => (await f.handle.db.select({ id: users.id }).from(users)).length;
const notices = () => f.handle.db.select().from(emailChangeNotices).orderBy(emailChangeNotices.createdAt, emailChangeNotices.kind);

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
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice-qa2@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
const workerDeps = () => ({ db: f.handle.db, logger, now: () => new Date() });
/** Fait passer les deux files d'envoi (invitations et informations) et rend tout ce qui est parti. */
async function runWorkers(): Promise<AlertMail[]> {
  const mail = fakeMailer();
  await createInvitationSender({ config: smtpConfig, mailer: mail.mailer, appUrl: APP, secret: SECRET }).run(workerDeps());
  await createEmailChangeNoticeSender({ config: smtpConfig, mailer: mail.mailer }).run(workerDeps());
  return mail.sent;
}
async function invite(email = "invite@comptoir.example.com") {
  const { user, invitationId } = await invitationsService.createInvitation(admin(), { clientId: f.ids.A, email, name: "Camille Invitée" });
  return { user, invitationId };
}
async function tokenOf(id: string) {
  const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, id));
  return openInvitationToken(SECRET, id, row!.linkCiphertext!)!;
}

beforeEach(async () => {
  f = await createAuthFixture();
  service = createEmailChangeService({ db: f.handle.db, auth: f.auth, secret: SECRET, passwordLimiter: new LoginRateLimiter() });
  invitationsService = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await smtp(true);
});
afterEach(async () => {
  await f.close();
});

// Adresses que la connexion refuse : aucune porte d'entrée ne doit les enregistrer.
const REFUSED: [string, string][] = [
  ["accent dans le nom", "élodie@comptoir.example.com"],
  ["accent dans le domaine", "elodie@café.example.com"],
  ["U+200B collé", "elodie@comptoir.example.com\u200b"],
  ["U+200B au milieu", "elo\u200bdie@comptoir.example.com"],
  ["deux points de suite", "elodie..martin@comptoir.example.com"],
  ["point au début", ".elodie@comptoir.example.com"],
  ["point juste avant @", "elodie.@comptoir.example.com"],
  ["extension d'une lettre", "elodie@comptoir.example.c"],
  ["extension en chiffres", "elodie@comptoir.example.123"],
  ["sans extension", "elodie@localhost"],
  ["chevrons", "<elodie@comptoir.example.com>"],
  ["nom affiché + chevrons", "Élodie <elodie@comptoir.example.com>"],
  ["deux @", "elodie@@comptoir.example.com"],
  ["guillemets", '"elodie martin"@comptoir.example.com'],
  ["adresse IP entre crochets", "elodie@[192.0.2.1]"],
  ["tiret au début du domaine", "elodie@-comptoir.example.com"],
  ["souligné dans le domaine", "elodie@comp_toir.example.com"],
  ["point-virgule (deux adresses)", "elodie@comptoir.example.com;pirate@example.com"],
  ["virgule (deux adresses)", "elodie@comptoir.example.com,pirate@example.com"],
  ["esperluette", "elodie&co@comptoir.example.com"],
  ["vide après nettoyage", "   "],
];
// Adresses banales : acceptées partout, et la connexion marche avec elles.
const ACCEPTED: [string, string, string][] = [
  ["point, plus, sous-domaines", "prenom.nom+tag@sous.domaine.example.com", "prenom.nom+tag@sous.domaine.example.com"],
  ["majuscules et espaces autour", "  Prenom.NOM+Tag@Sous.Domaine.EXAMPLE.com ", "prenom.nom+tag@sous.domaine.example.com"],
  ["apostrophe, souligné, tiret", "o'brien_le-gerant@mon-comptoir.example.fr", "o'brien_le-gerant@mon-comptoir.example.fr"],
  ["domaine accentué écrit en punycode", "contact@xn--caf-dma.example.fr", "contact@xn--caf-dma.example.fr"],
  ["longue extension", "contact@comptoir.boutique", "contact@comptoir.boutique"],
];

describe("QA T151a tour 2 — adresse refusée à la connexion : refusée partout", () => {
  it.each(REFUSED)("%s : la connexion la refuse, et parseUserEmail aussi", (_label, email) => {
    const cleaned = email.trim().toLowerCase();
    expect(isLoginEmail(cleaned)).toBe(false);
    expect(() => parseUserEmail(email)).toThrow(ValidationError);
  });

  it.each(REFUSED)("%s : création avec mot de passe initial refusée, aucun compte créé", async (_label, email) => {
    const before = await usersCount();
    expect(await refusedKey(f.service.createClientUser(admin(), { clientId: f.ids.A, email, name: "Nouveau" }))).toBe("admin.error.emailInvalid");
    expect(await usersCount()).toBe(before);
  });

  it.each(REFUSED)("%s : invitation refusée, ni compte ni invitation", async (_label, email) => {
    const before = await usersCount();
    expect(await refusedKey(invitationsService.createInvitation(admin(), { clientId: f.ids.A, email, name: "Invité" }))).toBe(
      "admin.error.emailInvalid",
    );
    expect(await usersCount()).toBe(before);
    expect(await f.handle.db.select().from(invitations)).toEqual([]);
  });

  it.each(REFUSED)("%s : changement d'adresse refusé, rien d'écrit", async (_label, email) => {
    expect(await refusedKey(service.changeEmail(admin(), { userId: f.ids.userA, email }))).toBe("admin.error.emailInvalid");
    expect(await emailOf(f.ids.userA)).toBe(EMAILS.a);
    expect(await notices()).toEqual([]);
    expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.email_change"))).toEqual([]);
  });
});

describe("QA T151a tour 2 — adresse banale : acceptée partout, connexion possible", () => {
  it.each(ACCEPTED)("%s : création avec mot de passe initial, puis connexion", async (_label, typed, stored) => {
    const { user, initialPassword } = await f.service.createClientUser(admin(), { clientId: f.ids.A, email: typed, name: "Nouveau" });
    expect(user.email).toBe(stored);
    expect((await f.service.signIn({ email: stored, password: initialPassword, ip: IP })).ok).toBe(true);
  });

  it.each(ACCEPTED)("%s : invitation, lien accepté, puis connexion", async (_label, typed, stored) => {
    const { user, invitationId } = await invitationsService.createInvitation(admin(), { clientId: f.ids.A, email: typed, name: "Invité" });
    expect(user.email).toBe(stored);
    const accepted = await invitationsService.acceptInvitation({ token: await tokenOf(invitationId), password: NEW_PASSWORD, confirm: NEW_PASSWORD });
    expect(accepted.ok).toBe(true);
    expect((await f.service.signIn({ email: stored, password: NEW_PASSWORD, ip: IP })).ok).toBe(true);
  });

  it.each(ACCEPTED)("%s : changement d'adresse, puis connexion avec le même mot de passe", async (_label, typed, stored) => {
    const result = await service.changeEmail(admin(), { userId: f.ids.userA, email: typed });
    expect(result.user.email).toBe(stored);
    expect((await f.service.signIn({ email: stored, password: PASSWORDS.a, ip: IP })).ok).toBe(true);
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.81" })).ok).toBe(false);
  });
});

describe("QA T151a tour 2 — invité sans mot de passe", () => {
  it("invitation ouverte, envoi réglé : l'invitation part à la nouvelle adresse, l'ancienne reçoit une information sans mot de passe, la nouvelle aucune information", async () => {
    const { user } = await invite();
    // L'invitation d'origine part d'abord (vers l'ancienne adresse), comme en vrai.
    const first = await runWorkers();
    expect(first.map((m) => m.to[0])).toEqual(["invite@comptoir.example.com"]);

    const result = await service.changeEmail(admin(), { userId: user.id, email: "Camille.Bonne@Comptoir.Example.com" });
    expect(result.notices).toBe("queued");
    expect(result.invitation).toMatchObject({ emailSending: true });
    const rows = await notices();
    expect(rows.map((r) => ({ kind: r.kind, to: r.toEmail, hasPassword: r.hasPassword }))).toEqual([
      { kind: "old", to: "invite@comptoir.example.com", hasPassword: false },
    ]);
    // Le lien est lu avant l'envoi (le worker efface sa copie chiffrée une fois parti).
    const newToken = await tokenOf(result.invitation!.id);

    const sent = await runWorkers();
    expect(sent.map((m) => m.to[0]).sort()).toEqual(["camille.bonne@comptoir.example.com", "invite@comptoir.example.com"]);
    const toNew = sent.filter((m) => m.to[0] === "camille.bonne@comptoir.example.com");
    expect(toNew).toHaveLength(1);
    expect(toNew[0]!.text).toContain(`${APP}/`);
    const toOld = sent.find((m) => m.to[0] === "invite@comptoir.example.com")!;
    expect(toOld.text + toOld.html).not.toMatch(/mot de passe/i);
    expect(toOld.text + toOld.html).not.toContain("camille.bonne");
    expect(toOld.text + toOld.html).not.toMatch(/https?:|href=/i);
    // Le nouveau lien marche, l'ancien non ; connexion avec la nouvelle adresse et le mot de passe choisi.
    const accepted = await invitationsService.acceptInvitation({
      token: newToken,
      password: NEW_PASSWORD,
      confirm: NEW_PASSWORD,
    });
    expect(accepted.ok).toBe(true);
    expect((await f.service.signIn({ email: "camille.bonne@comptoir.example.com", password: NEW_PASSWORD, ip: IP })).ok).toBe(true);
    expect((await f.service.signIn({ email: "invite@comptoir.example.com", password: NEW_PASSWORD, ip: "203.0.113.82" })).ok).toBe(false);
  });

  it("invité dont le compte est en anglais : information à l'ancienne adresse en anglais, sans « password »", async () => {
    const { user } = await invite();
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, user.id));
    await runWorkers();
    await service.changeEmail(admin(), { userId: user.id, email: "camille@comptoir.example.com" });
    const sent = await runWorkers();
    const toOld = sent.find((m) => m.to[0] === "invite@comptoir.example.com")!;
    expect(toOld.html).toContain('lang="en"');
    expect(toOld.text + toOld.html).not.toMatch(/password/i);
    expect(toOld.text + toOld.html).not.toContain("camille@comptoir");
  });

  it("invitation ouverte, envoi PAS réglé : aucune information en file, l'invitation attend en file, l'ancien lien est fermé", async () => {
    const { user, invitationId } = await invite();
    const oldToken = await tokenOf(invitationId);
    await smtp(false);
    const result = await service.changeEmail(admin(), { userId: user.id, email: "camille@comptoir.example.com" });
    expect(result.notices).toBe("emailOff");
    expect(result.invitation).toMatchObject({ emailSending: false });
    expect(await notices()).toEqual([]);
    expect(await invitationsService.readLink(oldToken)).toEqual({ state: "remplacee" });
    const open = await f.handle.db
      .select()
      .from(invitations)
      .where(and(eq(invitations.userId, user.id), isNull(invitations.replacedAt)));
    expect(open).toHaveLength(1);
    expect(open[0]!.emailStatus).toBe("pending");
  });

  it("invitation expirée (pas de mot de passe) : pas de nouvelle invitation, les deux informations ne parlent pas de mot de passe", async () => {
    const { user } = await invite();
    await runWorkers();
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.userId, user.id));
    const result = await service.changeEmail(admin(), { userId: user.id, email: "camille@comptoir.example.com" });
    expect(result.invitation).toBeNull();
    const rows = await notices();
    expect(rows.map((r) => [r.kind, r.hasPassword])).toEqual([
      ["new", false],
      ["old", false],
    ]);
    const sent = await runWorkers();
    expect(sent).toHaveLength(2);
    for (const m of sent) {
      expect(m.text + m.html).not.toMatch(/mot de passe/i);
      expect(m.text + m.html).not.toMatch(/https?:|href=/i);
    }
  });

  it("compte avec mot de passe initial (jamais invité) : deux informations, toutes deux parlent du mot de passe", async () => {
    const { user } = await f.service.createClientUser(admin(), { clientId: f.ids.A, email: "initial@comptoir.example.com", name: "Initial" });
    await service.changeEmail(admin(), { userId: user.id, email: "initial2@comptoir.example.com" });
    expect((await notices()).map((r) => [r.kind, r.hasPassword])).toEqual([
      ["new", true],
      ["old", true],
    ]);
    const sent = await runWorkers();
    expect(sent).toHaveLength(2);
    for (const m of sent) expect(m.text).toContain("Le mot de passe du compte ne change pas.");
  });

  it("invité qui a accepté son invitation : compte ordinaire, deux informations avec le mot de passe, aucune invitation", async () => {
    const { user, invitationId } = await invite();
    expect(
      (await invitationsService.acceptInvitation({ token: await tokenOf(invitationId), password: NEW_PASSWORD, confirm: NEW_PASSWORD })).ok,
    ).toBe(true);
    const result = await service.changeEmail(admin(), { userId: user.id, email: "camille@comptoir.example.com" });
    expect(result.invitation).toBeNull();
    expect((await notices()).map((r) => [r.kind, r.hasPassword])).toEqual([
      ["new", true],
      ["old", true],
    ]);
    expect((await f.service.signIn({ email: "camille@comptoir.example.com", password: NEW_PASSWORD, ip: IP })).ok).toBe(true);
  });

  it("e-mail construit sans `hasPassword` (anciennes lignes) : parle du mot de passe, comme avant", () => {
    for (const kind of ["old", "new"] as const) {
      expect(buildEmailChangeEmail({ locale: "fr", kind, name: "A", email: "a@example.com" }).text).toContain("Le mot de passe du compte ne change pas.");
      expect(buildEmailChangeEmail({ locale: "en", kind, name: "A", email: "a@example.com" }).text).toContain("Your password has not changed.");
      const without = buildEmailChangeEmail({ locale: "fr", kind, name: "A", email: "a@example.com", hasPassword: false });
      expect(without.text).not.toMatch(/mot de passe/i);
      expect(without.text).not.toMatch(/\n\n\n/);
      expect(without.html).not.toMatch(/mot de passe/i);
    }
  });
});

describe("QA T151a tour 2 — migration 0030", () => {
  it("colonne has_password : booléen, obligatoire, vrai par défaut (ligne écrite sans elle)", async () => {
    const columns = (await f.handle.db.execute(
      sql`SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'email_change_notices' AND column_name = 'has_password'`,
    )) as unknown as { rows: { data_type: string; is_nullable: string; column_default: string | null }[] };
    expect(columns.rows).toEqual([{ data_type: "boolean", is_nullable: "NO", column_default: "true" }]);
    await f.handle.db.execute(
      sql`INSERT INTO email_change_notices (id, user_id, kind, to_email) VALUES (${crypto.randomUUID()}, ${f.ids.userA}, 'old', 'x@example.com')`,
    );
    expect((await notices()).map((r) => r.hasPassword)).toEqual([true]);
  });

  it("le fichier SQL, l'instantané et le journal des migrations sont d'accord", () => {
    const root = process.cwd();
    const sqlText = readFileSync(path.join(root, "drizzle", "0030_adresse_email_changee.sql"), "utf8");
    expect(sqlText).toContain('"has_password" boolean DEFAULT true NOT NULL');
    const snapshot = JSON.parse(readFileSync(path.join(root, "drizzle", "meta", "0030_snapshot.json"), "utf8")) as {
      tables: Record<string, { columns: Record<string, { type: string; notNull: boolean; default?: unknown }> }>;
    };
    expect(snapshot.tables["public.email_change_notices"]!.columns.has_password).toMatchObject({ type: "boolean", notNull: true, default: true });
    const journal = JSON.parse(readFileSync(path.join(root, "drizzle", "meta", "_journal.json"), "utf8")) as { entries: { idx: number; tag: string }[] };
    // T152a : d'autres migrations ont suivi ; celle-ci garde sa place (30).
    expect(journal.entries.find((e) => e.idx === 30)).toMatchObject({ idx: 30, tag: "0030_adresse_email_changee" });
  });
});
