// T107a — tests QA (cas limites) des invitations par e-mail : jetons mal
// formés, renvois successifs, expiration exacte (72 h - 1 ms / 72 h, aussi au
// passage à l'heure d'hiver fin octobre), mot de passe refusé puis accepté,
// tentative d'obtenir un compte admin, adresses en majuscules, jeton absent
// de tout journal / audit / erreur enregistrée, chiffrement du lien, e-mail
// HTML échappé, texte FR/EN sans jargon, lien construit avec l'adresse publique.
// Heure de la base figée (règle T38) : vert aussi avec TEST_AVANCE_JOURS=366.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { auditLog, clients, invitations, restaurants, serviceState, users } from "@/server/db/schema";
import { createAuthFixture, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { reglerHorlogeBase } from "./horloge-test-helpers";
import { createInvitationService, type InvitationService } from "./invitations";
import {
  generateInvitationToken,
  hashInvitationToken,
  invitationLink,
  isInvitationTokenShape,
  openInvitationToken,
  sealInvitationToken,
} from "./invitation-token";
import { createInvitationSender, INVITATION_UNREADABLE } from "@/worker/invitations";
import { buildInvitationEmail } from "@/worker/invitation-email";
import { safeEmailError, type AlertMail, type AlertMailer } from "@/worker/notify";
import { readAlertEmailConfig } from "@/server/alerts/email-config";

const SECRET = "secret-qa-invitations-t107a-0123456789abcdef";
const APP = "http://localhost:3000";
const HOUR = 3_600_000;
/** Samedi 24 octobre 2026, 12:00 à Paris (heure d'été) : la nuit suivante, passage à l'heure d'hiver. */
const START_OCT = Date.UTC(2026, 9, 24, 10, 0, 0);
/** Mardi 10 novembre 2026, 09:00 à Paris : période sans changement d'heure. */
const START = Date.UTC(2026, 10, 10, 8, 0, 0);
const PASSWORD = "un-mot-de-passe-solide-qa";
const TOKEN_IN_TEXT = /\/invitation[#/]([A-Za-z0-9_-]{43})/;

let f: AuthFixture;
let service: InvitationService;
let baseNow: number;
const logs: string[] = [];
const logger = {
  info: (m: string) => void logs.push(m),
  warn: (m: string) => void logs.push(m),
  error: (m: string) => void logs.push(m),
};
const consoleLines: string[] = [];
const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
const clientA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });

const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});

beforeEach(async () => {
  logs.length = 0;
  consoleLines.length = 0;
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message} ${a.stack ?? ""}` : String(a))).join(" "));
    });
  }
  f = await createAuthFixture();
  baseNow = START;
  reglerHorlogeBase(f.handle.db, () => baseNow);
  service = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  // T107b1 : createInvitation exige un SMTP réglé (vu par le worker).
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
});
afterEach(async () => {
  await f.close();
  vi.restoreAllMocks();
});

function fakeMailer() {
  const sent: AlertMail[] = [];
  const state = { fail: null as ((mail: AlertMail) => Error) | null };
  return {
    sent,
    state,
    mailer: {
      async send(mail: AlertMail) {
        if (state.fail) throw state.fail(mail);
        sent.push(mail);
        return { rejected: [] };
      },
    },
  };
}
function sender(mailer: AlertMailer, options: { secret?: string; appUrl?: string } = {}) {
  return createInvitationSender({ config: smtpConfig, mailer, appUrl: options.appUrl ?? APP, secret: options.secret ?? SECRET });
}
const workerDeps = () => ({ db: f.handle.db, logger, now: () => new Date(baseNow) });
const tokenOf = (mail: AlertMail) => TOKEN_IN_TEXT.exec(mail.text)![1]!;

async function invite(email = "invite@comptoir.example.com", name = "Nouvelle Gérante", locale?: "fr" | "en") {
  return service.createInvitation(admin(), { clientId: f.ids.A, email, name, ...(locale ? { locale } : {}) });
}
async function inviteAndSend(email?: string, name?: string, locale?: "fr" | "en") {
  const created = await invite(email, name, locale);
  const m = fakeMailer();
  await sender(m.mailer).run(workerDeps());
  const mail = m.sent.at(-1)!;
  return { ...created, mail, token: tokenOf(mail) };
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
}
async function row(id: string) {
  const [r] = await f.handle.db.select().from(invitations).where(eq(invitations.id, id));
  return r!;
}
/** Tout ce qui est écrit hors de l'e-mail : journal du worker, console, audit, erreurs enregistrées. */
async function everythingWritten(): Promise<string> {
  const audit = await f.handle.db.select().from(auditLog);
  const inv = await f.handle.db
    .select({ e: invitations.emailLastError, c: invitations.linkCiphertext })
    .from(invitations);
  const state = await f.handle.db.select().from(serviceState);
  return [logs.join("\n"), consoleLines.join("\n"), JSON.stringify(audit), JSON.stringify(inv.map((r) => r.e)), JSON.stringify(state)].join("\n");
}
async function rejects(promise: Promise<unknown>, type: abstract new (...args: never[]) => Error, key?: string) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(type);
  if (key !== undefined) expect((error as { messageRef?: { key: string } }).messageRef?.key).toBe(key);
  return error as Error;
}

describe("jetons mal formés : toujours « inconnue », sans rien écrire", () => {
  it("longueur, caractères, vide, très long, %, espaces, majuscules, non-textes", async () => {
    const { token } = await inviteAndSend();
    const swapped = token.replace(/[a-zA-Z]/, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));
    const forms: unknown[] = [
      "",
      " ",
      token.slice(0, 42),
      `${token}A`,
      `${token}\n`,
      `\n${token}`,
      ` ${token}`,
      `${token} `,
      token.toUpperCase(),
      token.toLowerCase(),
      swapped,
      `${token.slice(0, 40)}%2F`,
      `${token.slice(0, 41)}%`,
      `${token.slice(0, 42)}=`,
      `${token.slice(0, 42)}+`,
      `${token.slice(0, 42)}/`,
      `${token.slice(0, 42)}é`,
      encodeURIComponent(`${token.slice(0, 40)}<>"`),
      "x".repeat(1_000_000),
      `${token}${"y".repeat(10_000)}`,
      hashInvitationToken(token),
      null,
      undefined,
      43,
      [token],
      { toString: () => token },
      new String(token),
    ];
    for (const form of forms) {
      if (form === token) continue;
      expect(await service.readLink(form), String(form).slice(0, 60)).toEqual({ state: "inconnue" });
      expect(await service.acceptInvitation({ token: form, password: PASSWORD, confirm: PASSWORD }), String(form).slice(0, 60)).toEqual({
        ok: false,
        reason: "inconnue",
      });
    }
    // Rien n'a été consommé : le vrai lien marche encore.
    expect((await service.readLink(token)).state).toBe("valide");
    expect(isInvitationTokenShape(generateInvitationToken())).toBe(true);
  });

  it("un jeton bien formé mais inconnu : même réponse qu'un lien d'un compte désactivé (aucune énumération)", async () => {
    const { token, user } = await inviteAndSend();
    const unknown = generateInvitationToken();
    const forUnknown = await service.readLink(unknown);
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
    const forDisabled = await service.readLink(token);
    expect(forUnknown).toEqual({ state: "inconnue" });
    expect(forDisabled).toEqual(forUnknown);
    expect(JSON.stringify(forDisabled)).not.toContain("invite@");
  });
});

describe("renvois successifs", () => {
  it("remplacée puis renvoyée deux fois : seuls le dernier lien et le dernier e-mail valent", async () => {
    const first = await inviteAndSend();
    const r2 = await service.resendInvitation(admin(), { clientId: f.ids.A, userId: first.user.id });
    const m2 = fakeMailer();
    await sender(m2.mailer).run(workerDeps());
    const token2 = tokenOf(m2.sent[0]!);
    const r3 = await service.resendInvitation(admin(), { clientId: f.ids.A, userId: first.user.id });
    const m3 = fakeMailer();
    await sender(m3.mailer).run(workerDeps());
    await sender(m3.mailer).run(workerDeps());
    expect(m3.sent).toHaveLength(1);
    const token3 = tokenOf(m3.sent[0]!);
    expect(new Set([first.token, token2, token3]).size).toBe(3);
    expect(await service.readLink(first.token)).toEqual({ state: "remplacee" });
    expect(await service.readLink(token2)).toEqual({ state: "remplacee" });
    expect((await service.readLink(token3)).state).toBe("valide");
    expect(await service.acceptInvitation({ token: token2, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    expect(await service.acceptInvitation({ token: first.token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
    // Une seule invitation active (ni remplacée ni utilisée) pour ce compte.
    const all = await f.handle.db.select().from(invitations).where(eq(invitations.userId, first.user.id));
    expect(all).toHaveLength(3);
    expect(all.filter((r) => r.replacedAt === null).map((r) => r.id)).toEqual([r3.invitationId]);
    expect((await row(r2.invitationId)).linkCiphertext).toBeNull();
    expect((await service.acceptInvitation({ token: token3, password: PASSWORD, confirm: PASSWORD })).ok).toBe(true);
    // Après acceptation : les anciens liens restent « remplacee », le dernier « utilisee ».
    expect(await service.readLink(token2)).toEqual({ state: "remplacee" });
    expect(await service.readLink(token3)).toEqual({ state: "utilisee" });
  });

  it("deux renvois simultanés : un seul lien reste valable", async () => {
    const { user } = await invite();
    await Promise.all([
      service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }),
      service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }),
    ]);
    const all = await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id));
    expect(all).toHaveLength(3);
    expect(all.filter((r) => r.replacedAt === null)).toHaveLength(1);
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(1);
  });

  it("acceptation et renvoi en même temps : jamais les deux à la fois", async () => {
    const first = await inviteAndSend();
    const [accepted, resent] = await Promise.allSettled([
      service.acceptInvitation({ token: first.token, password: PASSWORD, confirm: PASSWORD }),
      service.resendInvitation(admin(), { clientId: f.ids.A, userId: first.user.id }),
    ]);
    const acceptOk = accepted.status === "fulfilled" && accepted.value.ok;
    const resendOk = resent.status === "fulfilled";
    expect(acceptOk !== resendOk).toBe(true);
  });

  it("renvoi d'une invitation expirée sans avoir été envoyée : nouveau lien qui part", async () => {
    const { user, invitationId } = await invite();
    baseNow = START + 73 * HOUR;
    const m = fakeMailer();
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(0);
    expect((await row(invitationId)).emailStatus).toBe("failed");
    const again = await service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id });
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(1);
    expect((await row(again.invitationId)).tokenHash).toBe(hashInvitationToken(tokenOf(m.sent[0]!)));
    expect((await service.readLink(tokenOf(m.sent[0]!))).state).toBe("valide");
  });

  it("isolation du renvoi : compte d'un autre client, compte admin, compte inconnu → introuvable", async () => {
    const { user } = await invite();
    await rejects(service.resendInvitation(admin(), { clientId: f.ids.B, userId: user.id }), NotFoundError);
    await rejects(service.resendInvitation(admin(), { clientId: f.ids.A, userId: f.ids.userB }), NotFoundError);
    await rejects(service.resendInvitation(admin(), { clientId: f.ids.A, userId: f.ids.admin }), NotFoundError);
    await rejects(service.resendInvitation(admin(), { clientId: f.ids.A, userId: "00000000-0000-4000-8000-000000000000" }), NotFoundError);
    await rejects(service.resendInvitation(clientA(), { clientId: f.ids.A, userId: user.id }), AccessDeniedError);
    for (const bad of [{}, { clientId: f.ids.A }, { clientId: "", userId: "" }, { clientId: 1, userId: [user.id] }]) {
      await expect(service.resendInvitation(admin(), bad as { clientId: unknown; userId: unknown })).rejects.toBeInstanceOf(Error);
    }
    expect(await f.handle.db.select().from(invitations)).toHaveLength(1);
  });
});

describe("expiration exacte", () => {
  it("72 h - 1 ms : encore valable et acceptable", async () => {
    const { token, invitationId } = await inviteAndSend();
    const r = await row(invitationId);
    baseNow = r.expiresAt.getTime() - 1;
    expect((await service.readLink(token)).state).toBe("valide");
    expect((await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).ok).toBe(true);
  });

  it("72 h tout juste : expirée (lecture et acceptation), et compte toujours sans mot de passe", async () => {
    const { token, invitationId } = await inviteAndSend();
    await datesALaMilliseconde(invitationId);
    const r = await row(invitationId);
    expect(r.expiresAt.getTime() - r.createdAt.getTime()).toBe(72 * HOUR);
    // Lu exactement à l'expiration (première requête de cette milliseconde : `now()` = `expires_at`).
    baseNow = r.expiresAt.getTime();
    expect(await service.readLink(token)).toEqual({ state: "expiree" });
    expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "expiree" });
    const login = await f.service.signIn({ email: "invite@comptoir.example.com", password: PASSWORD, ip: "203.0.113.70" });
    expect(login.ok).toBe(false);
  });

  it("passage à l'heure d'hiver (nuit du 24 au 25 octobre 2026) : 72 vraies heures, pas 71 ni 73", async () => {
    baseNow = START_OCT;
    const { token, invitationId } = await inviteAndSend();
    await datesALaMilliseconde(invitationId);
    const r = await row(invitationId);
    expect(r.createdAt.getTime()).toBe(START_OCT);
    expect(r.expiresAt.getTime()).toBe(START_OCT + 72 * HOUR);
    // À Paris : samedi 12:00 (été) → mardi 11:00 (hiver) — 72 vraies heures.
    const paris = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", weekday: "long", hour: "2-digit", minute: "2-digit" });
    expect(paris.format(r.expiresAt)).toBe("mardi 11:00");
    baseNow = START_OCT + 71 * HOUR;
    expect((await service.readLink(token)).state).toBe("valide");
    baseNow = START_OCT + 72 * HOUR - 1;
    expect((await service.readLink(token)).state).toBe("valide");
    // Lu exactement à l'expiration : expirée.
    baseNow = START_OCT + 72 * HOUR;
    expect((await service.readLink(token)).state).toBe("expiree");
  });
});

describe("acceptation", () => {
  it("mot de passe refusé (trop court, trop simple, confirmation, non texte) puis bon mot de passe : le lien reste utilisable", async () => {
    const { token, invitationId, user } = await inviteAndSend();
    const tries: Array<{ password: unknown; confirm: unknown; field: "new" | "confirm" }> = [
      { password: "", confirm: "", field: "new" },
      { password: "court", confirm: "court", field: "new" },
      { password: "a".repeat(200), confirm: "a".repeat(200), field: "new" },
      { password: "x".repeat(10_000), confirm: "x".repeat(10_000), field: "new" },
      { password: undefined, confirm: undefined, field: "new" },
      { password: 123456789012, confirm: 123456789012, field: "new" },
      { password: PASSWORD, confirm: `${PASSWORD} `, field: "confirm" },
      { password: PASSWORD, confirm: undefined, field: "confirm" },
    ];
    for (const attempt of tries) {
      const result = await service.acceptInvitation({ token, password: attempt.password, confirm: attempt.confirm });
      expect(result).toMatchObject({ ok: false, reason: "password", field: attempt.field });
      expect((result as { message: string }).message.length).toBeGreaterThan(0);
      expect(JSON.stringify(result)).not.toContain(token);
    }
    expect((await row(invitationId)).usedAt).toBeNull();
    expect((await service.readLink(token)).state).toBe("valide");
    // Message en anglais si demandé.
    const en = await service.acceptInvitation({ token, password: "court", confirm: "court", locale: "en" });
    expect(en).toMatchObject({ ok: false, reason: "password" });
    const ok = await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD });
    expect(ok).toEqual({ ok: true, userId: user.id, email: "invite@comptoir.example.com" });
  });

  it("deuxième acceptation après succès : refusée, le premier mot de passe reste le bon", async () => {
    const { token } = await inviteAndSend();
    expect((await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).ok).toBe(true);
    const other = "un-autre-mot-de-passe-qa";
    expect(await service.acceptInvitation({ token, password: other, confirm: other })).toEqual({ ok: false, reason: "utilisee" });
    expect((await f.service.signIn({ email: "invite@comptoir.example.com", password: other, ip: "203.0.113.71" })).ok).toBe(false);
    expect((await f.service.signIn({ email: "invite@comptoir.example.com", password: PASSWORD, ip: "203.0.113.72" })).ok).toBe(true);
    const accepts = (await f.handle.db.select().from(auditLog)).filter((a) => a.action === "invitation.accept");
    expect(accepts).toHaveLength(1);
  });

  it("le client désactivé après l'envoi : refus, aucun mot de passe posé", async () => {
    const { token, invitationId } = await inviteAndSend();
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toEqual({ ok: false, reason: "inconnue" });
    expect((await row(invitationId)).usedAt).toBeNull();
    await f.handle.db.update(clients).set({ active: true }).where(eq(clients.id, f.ids.A));
    expect((await f.service.signIn({ email: "invite@comptoir.example.com", password: PASSWORD, ip: "203.0.113.73" })).ok).toBe(false);
  });
});

describe("l'invité ne devient jamais admin", () => {
  it("champ « role: admin » glissé dans la création : ignoré, compte client du bon commerce", async () => {
    const forged = { clientId: f.ids.A, email: "pirate@comptoir.example.com", name: "Pirate", role: "admin", clientIdOverride: null };
    const { user } = await service.createInvitation(admin(), forged as Parameters<InvitationService["createInvitation"]>[1]);
    expect(user.role).toBe("client");
    expect(user.clientId).toBe(f.ids.A);
    const [stored] = await f.handle.db.select().from(users).where(eq(users.id, user.id));
    expect(stored!.role).toBe("client");
  });

  it("sans commerce (clientId vide / null) : refusé, rien de créé", async () => {
    for (const clientId of [null, "", undefined, 0, f.ids.A.toUpperCase().replace(/[0-9]/g, "z")]) {
      await expect(service.createInvitation(admin(), { clientId, email: "sans@comptoir.example.com", name: "Sans" })).rejects.toBeInstanceOf(Error);
    }
    expect(await f.handle.db.select().from(users).where(eq(users.email, "sans@comptoir.example.com"))).toHaveLength(0);
    expect(await f.handle.db.select().from(invitations)).toHaveLength(0);
  });

  it("après acceptation : session client de son commerce, et aucune action d'équipe Tevee possible", async () => {
    const { token } = await inviteAndSend();
    await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD });
    const signIn = await f.service.signIn({ email: "invite@comptoir.example.com", password: PASSWORD, ip: "203.0.113.74" });
    expect(signIn.ok).toBe(true);
    const session = await f.service.getSession(requestHeadersFrom((signIn as { headers: Headers }).headers));
    expect(session!.ctx).toMatchObject({ role: "client", clientId: f.ids.A });
    await rejects(service.createInvitation(session!.ctx, { clientId: f.ids.A, email: "autre@comptoir.example.com", name: "Autre" }), AccessDeniedError);
    await rejects(service.createInvitation(session!.ctx, { clientId: f.ids.B, email: "autre@martin.example.com", name: "Autre" }), AccessDeniedError);
    await rejects(service.emailAvailability(session!.ctx), AccessDeniedError);
  });
});

describe("saisie de la création", () => {
  it("adresse en majuscules / avec espaces : normalisée et doublon détecté (y compris avec un compte existant)", async () => {
    const { user } = await invite("  Marie.Dupont@Comptoir.Example.COM  ");
    expect(user.email).toBe("marie.dupont@comptoir.example.com");
    await rejects(invite("MARIE.DUPONT@COMPTOIR.EXAMPLE.COM"), ValidationError, "admin.error.emailTaken");
    await rejects(invite("\tmarie.dupont@comptoir.example.com "), ValidationError, "admin.error.emailTaken");
    await rejects(invite("  GERANT@Martin.example.com"), ValidationError, "admin.error.emailTaken");
    await rejects(invite("Admin@Tevee.Example.com"), ValidationError, "admin.error.emailTaken");
    expect(await f.handle.db.select().from(invitations)).toHaveLength(1);
  });

  it("entrées vides ou invalides : refusées avec la bonne clé, rien de créé", async () => {
    await rejects(invite("", "Nom"), ValidationError, "admin.error.emailInvalid");
    await rejects(invite("pas-une-adresse", "Nom"), ValidationError, "admin.error.emailInvalid");
    await rejects(invite("a b@comptoir.example.com", "Nom"), ValidationError, "admin.error.emailInvalid");
    await rejects(invite("ok@comptoir.example.com", ""), ValidationError, "admin.error.userNameLength");
    await rejects(invite("ok@comptoir.example.com", "    "), ValidationError, "admin.error.userNameLength");
    await rejects(invite("ok@comptoir.example.com", "n".repeat(101)), ValidationError, "admin.error.userNameLength");
    await rejects(invite("ok@comptoir.example.com", "Nom\r\nBcc: x@example.com"), ValidationError, "admin.error.userNameInvalid");
    await rejects(
      service.createInvitation(admin(), { clientId: f.ids.A, email: "ok@comptoir.example.com", name: "Nom", locale: "EN" }),
      ValidationError,
    );
    await rejects(
      service.createInvitation(admin(), { clientId: f.ids.A, email: "ok@comptoir.example.com", name: "Nom", restaurantIds: [] }),
      ValidationError,
      "admin.error.checkRestaurant",
    );
    await rejects(
      service.createInvitation(admin(), { clientId: f.ids.A, email: "ok@comptoir.example.com", name: "Nom", restaurantIds: "r1" }),
      ValidationError,
    );
    expect(await f.handle.db.select().from(users).where(eq(users.email, "ok@comptoir.example.com"))).toHaveLength(0);
    expect(await f.handle.db.select().from(invitations)).toHaveLength(0);
  });

  it("restaurant d'un autre client : refusé, ni compte ni invitation", async () => {
    const [restaurantB] = await f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.B));
    await expect(
      service.createInvitation(admin(), { clientId: f.ids.A, email: "croise@comptoir.example.com", name: "Croisé", restaurantIds: [restaurantB!.id] }),
    ).rejects.toBeInstanceOf(Error);
    expect(await f.handle.db.select().from(users).where(eq(users.email, "croise@comptoir.example.com"))).toHaveLength(0);
    expect(await f.handle.db.select().from(invitations)).toHaveLength(0);
  });
});

describe("le jeton n'est écrit nulle part hors de l'e-mail", () => {
  it("parcours complet (création, échecs SMTP qui renvoient le lien, envoi, refus, acceptation) : ni jeton ni empreinte", async () => {
    const { invitationId, user } = await invite();
    const m = fakeMailer();
    // Le serveur SMTP renvoie le lien entier dans son erreur, sous plusieurs formes.
    m.state.fail = (mail) => new Error(`550 refusé : ${TOKEN_IN_TEXT.exec(mail.text)![0]} ; corps=${mail.text.slice(0, 300)}`);
    const s = sender(m.mailer);
    await s.run(workerDeps());
    baseNow += 61_000;
    m.state.fail = (mail) => Object.assign(new Error("échec"), { response: mail.text, name: `SMTPError ${tokenOf({ ...mail })}` });
    await s.run(workerDeps());
    baseNow += 3 * 60_000;
    m.state.fail = null;
    await s.run(workerDeps());
    const token = tokenOf(m.sent[0]!);
    await service.acceptInvitation({ token, password: "court", confirm: "court" });
    await service.acceptInvitation({ token, password: PASSWORD, confirm: "autre" });
    expect((await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).ok).toBe(true);
    await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD });
    await rejects(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }), ValidationError);
    const written = await everythingWritten();
    expect(written).not.toContain(token);
    expect(written).not.toContain(hashInvitationToken(token));
    // Ni un long morceau du jeton.
    for (let i = 0; i + 12 <= token.length; i++) expect(written).not.toContain(token.slice(i, i + 12));
    expect((await row(invitationId)).emailStatus).toBe("sent");
    expect((await row(invitationId)).linkCiphertext).toBeNull();
  });

  it("aucun texte chiffré ni empreinte dans l'audit (create, resend, accept)", async () => {
    const first = await inviteAndSend();
    const r1 = await row(first.invitationId);
    await service.resendInvitation(admin(), { clientId: f.ids.A, userId: first.user.id });
    // En base : l'empreinte SHA-256 seulement, aucune colonne ne porte le jeton en clair.
    expect(r1.tokenHash).toBe(hashInvitationToken(first.token));
    expect(r1.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(r1)).not.toContain(first.token);
    const audit = JSON.stringify(await f.handle.db.select().from(auditLog));
    expect(audit).not.toContain(r1.tokenHash);
    const all = await f.handle.db.select().from(invitations);
    for (const r of all) {
      expect(audit).not.toContain(r.tokenHash);
      if (r.linkCiphertext) expect(audit).not.toContain(r.linkCiphertext);
    }
  });

  // Défaut trouvé par la QA du tour 2, corrigé au tour 3 (75a1147) : le
  // message d'erreur SMTP était coupé à 500 caractères AVANT que le jeton ne
  // soit retiré ; si le lien tombait à l'endroit de la coupe, un long morceau
  // du jeton (jusqu'à 42 des 43 caractères) était écrit dans
  // `invitations.email_last_error`, `service_state.email_last_error` (/admin)
  // et le journal du worker. Désormais le lien, le jeton, le texte chiffré et
  // l'empreinte sont passés à `safeEmailError` (`extraSecrets`) et masqués
  // avant la coupe. Ce test garde la non-régression (cas limites du tour 3 :
  // bloc « masquage du lien avant la coupe » plus bas).
  it("erreur SMTP longue qui renvoie le lien à la limite de coupe : aucun morceau du jeton enregistré", async () => {
    const pads = Array.from({ length: 10 }, (_, i) => 440 + i * 6);
    const padFor = new Map<string, number>();
    for (const [i, pad] of pads.entries()) {
      const email = `coupe${i}@comptoir.example.com`;
      padFor.set(email, pad);
      await invite(email, `Coupe ${i}`);
    }
    const tokens: string[] = [];
    const m = fakeMailer();
    m.state.fail = (mail) => {
      const link = TOKEN_IN_TEXT.exec(mail.text)!;
      tokens.push(link[1]!);
      return new Error(`${"r".repeat(padFor.get(mail.to[0]!)!)}${APP}${link[0]}`);
    };
    const s = sender(m.mailer);
    await s.run(workerDeps());
    await s.run(workerDeps());
    expect(tokens).toHaveLength(10);
    const written = await everythingWritten();
    for (const token of tokens) {
      for (let i = 0; i + 16 <= token.length; i++) expect(written).not.toContain(token.slice(i, i + 16));
    }
  });
});

// ---------------------------------------------------------------------------
// Tour 3 (QA) : masquage du lien et du jeton AVANT la coupe à 500 caractères.
// ---------------------------------------------------------------------------

/** Préfixe « Error: » ajouté par le texte d'une `Error`. */
const ERR = "Error: ".length;
const MAX = 500;
/** Premier morceau de `size` caractères du jeton présent dans `text`, sinon null. */
function fragmentIn(text: string, token: string, size = 6): string | null {
  for (let i = 0; i + size <= token.length; i++) if (text.includes(token.slice(i, i + size))) return token.slice(i, i + size);
  return null;
}
function expectNoFragment(where: string, text: string, tokens: readonly string[], size = 6) {
  for (const token of tokens) expect(fragmentIn(text, token, size), `${where} contient un morceau du jeton`).toBeNull();
}
/** Jeton factice bien formé (43 caractères base64url) et les secrets que le worker passe à `safeEmailError`. */
function fakeSecrets() {
  const token = generateInvitationToken();
  const link = invitationLink(APP, token);
  const sealed = sealInvitationToken(SECRET, "inv-qa", token);
  const hash = hashInvitationToken(token);
  return { token, link, sealed, hash, extras: [link, token, sealed, hash] as const };
}
/** Tout ce que le worker a écrit pour les invitations : erreurs en base, état /admin, journal. */
async function placesWritten() {
  const rows = await f.handle.db.select({ e: invitations.emailLastError }).from(invitations);
  const [state] = await f.handle.db.select().from(serviceState);
  return { rows: rows.map((r) => r.e ?? ""), state: state?.emailLastError ?? "", logs: logs.join("\n") };
}
function expectNothingLeaked(places: Awaited<ReturnType<typeof placesWritten>>, tokens: readonly string[]) {
  expectNoFragment("invitations.email_last_error", places.rows.join("\n"), tokens);
  expectNoFragment("service_state.email_last_error", places.state, tokens);
  expectNoFragment("journal du worker", places.logs, tokens);
  expectNoFragment("console", consoleLines.join("\n"), tokens);
}

describe("masquage du lien avant la coupe (tour 3)", () => {
  it("jeton seul (sans l'adresse) à chaque position de la coupe, 0 à 43 : remplacé en entier par « … »", () => {
    for (let cut = 0; cut <= 43; cut++) {
      const { token, extras } = fakeSecrets();
      const pad = "r".repeat(MAX - ERR - cut);
      const out = safeEmailError(new Error(`${pad}${token} fin`), smtpConfig, extras);
      expect(out).toBe(`Error: ${pad}… fin`.slice(0, MAX));
      expect(fragmentIn(out, token, 4)).toBeNull();
    }
  });

  it("lien encodé en pourcentages ou en entités HTML, placé à la coupe : le jeton n'apparaît jamais, même en partie", () => {
    const encodings: ((link: string) => string)[] = [
      (l) => encodeURIComponent(l),
      (l) => encodeURI(l),
      (l) => l.replace(/\//g, "&#x2F;").replace(/:/g, "&#58;"),
      (l) => `&lt;a href=&quot;${l}&quot;&gt;Choisir mon mot de passe&lt;/a&gt;`,
      (l) => `<a href="${l}">`,
      (l) => encodeURIComponent(encodeURIComponent(l)),
    ];
    for (const encode of encodings) {
      for (let cut = 0; cut <= 43; cut += 3) {
        const { token, link, extras } = fakeSecrets();
        const encoded = encode(link);
        const at = encoded.indexOf(token);
        expect(at).toBeGreaterThan(0);
        const pad = "r".repeat(Math.max(0, MAX - ERR - at - cut));
        const out = safeEmailError(new Error(`${pad}${encoded} suite du message`), smtpConfig, extras);
        expect(fragmentIn(out, token, 4), `${encode.toString()} / coupe ${cut}`).toBeNull();
        expect(out.length).toBeLessThanOrEqual(MAX);
      }
    }
    // Forme exacte : seul le jeton est remplacé, le reste de l'adresse encodée reste lisible.
    const { link, extras } = fakeSecrets();
    expect(safeEmailError(new Error(`550 ${encodeURIComponent(link)}`), smtpConfig, extras)).toBe(
      `Error: 550 ${encodeURIComponent(`${APP}/invitation#`)}…`,
    );
  });

  it("lien et jeton répétés plusieurs fois : TOUTES les occurrences masquées, y compris celle à la coupe", () => {
    const { token, link, extras } = fakeSecrets();
    expect(safeEmailError(new Error(`a ${link} b ${link} c ${token} d ${link}${token}`), smtpConfig, extras)).toBe(
      "Error: a … b … c … d ……",
    );
    for (let cut = 0; cut <= 43; cut++) {
      const s = fakeSecrets();
      const head = `${s.link} ${s.token} ${s.link} `;
      const pad = "r".repeat(MAX - ERR - head.length - `${APP}/invitation#`.length - cut);
      const out = safeEmailError(new Error(`${head}${pad}${s.link} ${s.link} ${s.token}`), smtpConfig, s.extras);
      expect(out.startsWith("Error: … … … r")).toBe(true);
      expect(fragmentIn(out, s.token, 4), `coupe ${cut}`).toBeNull();
    }
  });

  it("erreur de plus de 10 000 caractères (lien au début, à la coupe, au milieu et à la fin) : 500 caractères au plus, aucun morceau", () => {
    for (let cut = 0; cut <= 43; cut += 7) {
      const { token, link, extras } = fakeSecrets();
      const before = `${APP}/invitation#`.length;
      const msg = `${link} ${"x".repeat(MAX - ERR - 1 - link.length - 1 - before - cut)} ${link}${"y".repeat(9_000)}${link}${"z".repeat(3_000)}${token}`;
      expect(msg.length).toBeGreaterThan(10_000);
      const started = Date.now();
      const out = safeEmailError(new Error(msg), smtpConfig, extras);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(out.length).toBeLessThanOrEqual(MAX);
      expect(out.startsWith("Error: … x")).toBe(true);
      expect(fragmentIn(out, token, 4), `coupe ${cut}`).toBeNull();
    }
  });

  it("texte chiffré et empreinte du jeton masqués aussi ; moitié d'emoji glissée dans le jeton : jeton retrouvé et masqué", () => {
    const { token, sealed, hash, extras } = fakeSecrets();
    expect(safeEmailError(new Error(`h=${hash} s=${sealed}`), smtpConfig, extras)).toBe("Error: h=… s=…");
    const cutInHalf = `${token.slice(0, 20)}\ud800${token.slice(20)}`;
    const out = safeEmailError(new Error(`550 ${cutInHalf} fin`), smtpConfig, extras);
    expect(out).toBe("Error: 550 … fin");
    expect(safeEmailError(`${token.slice(0, 20)}\\ud800${token.slice(20)}`, smtpConfig, extras)).toBe("…");
  });

  it("`extraSecrets` avec une chaîne vide : ignorée (pas de « … » entre chaque caractère, pas de boucle), même sortie que sans", () => {
    const errors: unknown[] = [
      new Error("550 boîte inconnue"),
      "chaîne levée",
      "",
      new Error(""),
      new Error("x".repeat(12_000)),
    ];
    for (const config of [smtpConfig, readAlertEmailConfig({})]) {
      for (const e of errors) {
        const reference = safeEmailError(e, config);
        expect(safeEmailError(e, config, [""])).toBe(reference);
        expect(safeEmailError(e, config, ["", "", ""])).toBe(reference);
        expect(safeEmailError(e, config, ["", "absent-du-texte", ""])).toBe(reference);
        expect(safeEmailError(e, config, [])).toBe(reference);
      }
    }
    expect(safeEmailError(new Error("abc"), smtpConfig, ["", "b"])).toBe("Error: a…c");
  });

  it("alertes et e-mail d'essai (sans secret supplémentaire) : même sortie qu'avant le tour 3", () => {
    // Valeurs relevées avec `safeEmailError` du commit ed21a9c (avant le correctif) : identiques.
    const disabled = readAlertEmailConfig({});
    const cases: [unknown, string, string][] = [
      [new Error("535 auth échouée pour utilisateur:motdepasse-factice"), "Error: 535 auth échouée pour ***:***", "Error: 535 auth échouée pour utilisateur:motdepasse-factice"],
      [
        new Error("connexion\u00a0\u00a0refusée\n\tpar smtp://utilisateur:motdepasse-factice@smtp.example.com:587"),
        "Error: connexion refusée par ***",
        "Error: connexion refusée par smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
      ],
      ["chaîne levée \ud83d\ude00 \ud800 fin", "chaîne levée \ud83d\ude00 \\ud800 fin", "chaîne levée \ud83d\ude00 \\ud800 fin"],
      [{ code: "EENVELOPE", response: "550 boîte inconnue" }, "[object Object]", "[object Object]"],
      [Object.assign(new Error("échec"), { response: "550 corps refusé", responseCode: 550 }), "Error: échec", "Error: échec"],
      [null, "null", "null"],
      [undefined, "undefined", "undefined"],
      [42, "42", "42"],
    ];
    for (const [error, enabled, off] of cases) {
      expect(safeEmailError(error, smtpConfig)).toBe(enabled);
      expect(safeEmailError(error, disabled)).toBe(off);
    }
    // Un texte qui ressemble à « … » ou à un lien d'invitation n'est pas touché sans secret supplémentaire.
    const { link } = fakeSecrets();
    expect(safeEmailError(new Error(`voir ${link} …`), smtpConfig)).toBe(`Error: voir ${link} …`);
  });

  it("worker : chaque forme piégée, une invitation à la fois — rien dans email_last_error, service_state ni le journal", async () => {
    const before = `${APP}/invitation#`.length;
    const builds: ((link: string, token: string) => unknown)[] = [
      // Jeton seul à la coupe.
      (_l, t) => new Error(`${"r".repeat(MAX - ERR - 20)}${t} fin`),
      // Lien encodé en pourcentages, jeton à la coupe.
      (l) => new Error(`${"r".repeat(MAX - ERR - encodeURIComponent(l).indexOf(l.slice(before)) - 25)}${encodeURIComponent(l)}`),
      // Entités HTML, jeton à la coupe.
      (l, t) => {
        const html = `&lt;a href=&quot;${l.replace(/\//g, "&#x2F;")}&quot;&gt;`;
        return new Error(`${"r".repeat(MAX - ERR - html.indexOf(t) - 20)}${html}`);
      },
      // Lien répété, une occurrence à la coupe.
      (l) => new Error(`${l} ${l} ${"r".repeat(MAX - ERR - 2 * l.length - 2 - before - 10)}${l} ${l} ${l}`),
      // Plus de 10 000 caractères.
      (l, t) => new Error(`${"r".repeat(MAX - ERR - before - 30)}${l}${"y".repeat(10_000)}${l}${t}`),
      // Valeur levée qui n'est pas une `Error`.
      (l, t) => `${"r".repeat(MAX - before - 5)}${l} jeton=${t}`,
      // Erreur avec un nom et une cause piégés.
      (l, t) => Object.assign(new Error(`${"r".repeat(MAX - ERR - 40)}${t}`, { cause: new Error(l) }), { name: `SMTPError ${t}` }),
    ];
    const tokens: string[] = [];
    for (const [i, build] of builds.entries()) {
      const { invitationId } = await invite(`piege${i}@comptoir.example.com`, `Piège ${i}`);
      const mailer: AlertMailer = {
        send(mail: AlertMail) {
          const m = TOKEN_IN_TEXT.exec(mail.text)!;
          tokens.push(m[1]!);
          return Promise.reject(build(`${APP}${m[0]}`, m[1]!) as Error);
        },
      };
      await sender(mailer).run(workerDeps());
      expect(tokens).toHaveLength(i + 1);
      const places = await placesWritten();
      // Erreur bien enregistrée (pas effacée), mais sans le jeton, à chaque endroit.
      expect((await row(invitationId)).emailLastError).toContain("…");
      expect(places.state).toBe((await row(invitationId)).emailLastError);
      expectNothingLeaked(places, tokens);
    }
  });

  it("worker : exception levée tout de suite par le mailer, délai dépassé, puis refus tardif qui contient le lien", async () => {
    const tokens: string[] = [];
    const grab = (mail: AlertMail) => {
      const m = TOKEN_IN_TEXT.exec(mail.text)!;
      tokens.push(m[1]!);
      return `${APP}${m[0]}`;
    };
    // 1. Exception levée sans promesse (mailer synchrone).
    const first = await invite("sync@comptoir.example.com", "Sync");
    const syncMailer: AlertMailer = {
      send(mail: AlertMail): Promise<{ rejected: string[] } | void> {
        throw new Error(`${"r".repeat(MAX - ERR - `${APP}/invitation#`.length - 20)}${grab(mail)}`);
      },
    };
    await sender(syncMailer).run(workerDeps());
    expect((await row(first.invitationId)).emailStatus).toBe("pending");
    expect((await row(first.invitationId)).emailLastError).toMatch(/^Error: r+…$/);
    // 2. Délai dépassé : le mailer ne répond qu'après la coupure, en renvoyant le lien.
    baseNow += 61_000;
    let late: Promise<void> | null = null;
    const slowMailer: AlertMailer = {
      send(mail: AlertMail) {
        const link = grab(mail);
        return new Promise((_, reject) => {
          late = new Promise((done) =>
            setTimeout(() => {
              reject(new Error(`trop tard ${link}`));
              done();
            }, 80),
          );
        });
      },
    };
    const slow = createInvitationSender({ config: smtpConfig, mailer: slowMailer, appUrl: APP, secret: SECRET, sendTimeoutMs: 20 });
    await slow.run(workerDeps());
    expect(late).not.toBeNull();
    await late;
    await new Promise((r) => setTimeout(r, 20));
    const r1 = await row(first.invitationId);
    expect(r1.emailLastError).toBe("Error: délai d'envoi dépassé (0 s)");
    expect(r1.emailAttempts).toBe(2);
    const places = await placesWritten();
    expect(places.state).toBe("Error: délai d'envoi dépassé (0 s)");
    expect(places.logs).not.toContain("trop tard");
    expectNothingLeaked(places, tokens);
    expect(tokens).toHaveLength(2);
  });
});

describe("chiffrement du lien", () => {
  it("secret différent, autre invitation, texte abîmé : illisible (null), sans lever ni rien révéler", () => {
    const token = generateInvitationToken();
    const sealed = sealInvitationToken(SECRET, "inv-1", token);
    expect(sealed).not.toContain(token);
    expect(openInvitationToken(SECRET, "inv-1", sealed)).toBe(token);
    expect(openInvitationToken(`${SECRET}x`, "inv-1", sealed)).toBeNull();
    expect(openInvitationToken("", "inv-1", sealed)).toBeNull();
    expect(openInvitationToken(SECRET, "inv-2", sealed)).toBeNull();
    const parts = sealed.split(".");
    const flip = (s: string) => (s[0] === "A" ? `B${s.slice(1)}` : `A${s.slice(1)}`);
    for (const broken of [
      "",
      "v1",
      "v2." + parts.slice(1).join("."),
      [parts[0], parts[1], parts[2]].join("."),
      [parts[0], flip(parts[1]!), parts[2], parts[3]].join("."),
      [parts[0], parts[1], flip(parts[2]!), parts[3]].join("."),
      [parts[0], parts[1], parts[2], flip(parts[3]!)].join("."),
      [parts[0], parts[1], "", parts[3]].join("."),
      `${sealed}.x`,
    ]) {
      expect(openInvitationToken(SECRET, "inv-1", broken)).toBeNull();
    }
    // Deux chiffrements du même jeton diffèrent (vecteur aléatoire).
    expect(sealInvitationToken(SECRET, "inv-1", token)).not.toBe(sealed);
  });

  it("worker avec un autre secret : échec net enregistré, aucun e-mail, aucun morceau de texte chiffré au journal", async () => {
    const { invitationId } = await invite();
    const sealed = (await row(invitationId)).linkCiphertext!;
    const m = fakeMailer();
    await sender(m.mailer, { secret: "un-tout-autre-secret-qa-0123456789abcdef" }).run(workerDeps());
    expect(m.sent).toHaveLength(0);
    const r = await row(invitationId);
    expect(r).toMatchObject({ emailStatus: "failed", emailLastError: INVITATION_UNREADABLE, linkCiphertext: null });
    const written = await everythingWritten();
    expect(written).not.toContain(sealed);
    expect(written).toContain(INVITATION_UNREADABLE);
    // Le bon secret ensuite ne peut plus rien : le lien chiffré est effacé (l'admin renvoie).
    await sender(m.mailer).run(workerDeps());
    expect(m.sent).toHaveLength(0);
  });
});

describe("e-mail", () => {
  const nasty = `<script>alert("x")</script> & 'Cie' "Le Bon" <b>gras</b>`;

  it("HTML : noms avec <script>, &, guillemets échappés ; texte brut sans balise transformée", () => {
    for (const locale of ["fr", "en"] as const) {
      const mail = buildInvitationEmail({ locale, name: nasty, clientName: nasty, link: `${APP}/invitation/${"A".repeat(43)}` });
      expect(mail.html).not.toContain("<script");
      expect(mail.html).not.toContain("<b>gras");
      expect(mail.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;Cie&#39; &quot;Le Bon&quot;");
      expect(mail.html).not.toMatch(/&(?!amp;|lt;|gt;|quot;|#39;)[^\s]/);
      // Texte brut : le nom tel quel (pas d'entités HTML dans un e-mail texte).
      expect(mail.text).toContain(nasty);
      expect(mail.text).not.toContain("&amp;");
      expect(mail.subject).not.toContain(nasty);
    }
  });

  it("e-mail réel : nom du commerce piégé (mis directement en base) bien échappé, retours à la ligne retirés", async () => {
    await f.handle.db.update(clients).set({ name: `Chez "Lulu" & <i>Fils</i>\r\nBcc: x@example.com` }).where(eq(clients.id, f.ids.A));
    const { mail } = await inviteAndSend("lulu@comptoir.example.com", "Lulu & <Co>");
    expect(mail.html).toContain("Chez &quot;Lulu&quot; &amp; &lt;i&gt;Fils&lt;/i&gt; Bcc: x@example.com");
    expect(mail.html).toContain("Lulu &amp; &lt;Co&gt;");
    expect(mail.html).not.toContain("<i>Fils");
    expect(mail.text).not.toContain("\r");
    expect(mail.text).toContain(`Chez "Lulu" & <i>Fils</i> Bcc: x@example.com`);
    expect(mail.to).toEqual(["lulu@comptoir.example.com"]);
  });

  it("FR et EN sans jargon technique, aux couleurs Tevee, lien de l'adresse publique une seule fois dans le texte", async () => {
    const fr = await inviteAndSend("fr@comptoir.example.com", "Fr");
    const en = await inviteAndSend("en@comptoir.example.com", "En", "en");
    for (const { mail, token } of [fr, en]) {
      const link = invitationLink(APP, token);
      expect(link).toBe(`http://localhost:3000/invitation#${token}`);
      expect(mail.text.split(link)).toHaveLength(2);
      expect(mail.text.split(token)).toHaveLength(2);
      // HTML : le bouton et le lien visible, rien d'autre.
      expect(mail.html!.split(token)).toHaveLength(4);
      expect(mail.html).toContain(`href="${link}"`);
      expect(`${mail.subject}\n${mail.text}\n${mail.html}`).not.toMatch(/xibo|layout|playlist|display ?group|campaign|campagne xibo|cms|token|jeton|api/i);
      for (const color of ["#0D060B", "#23131E", "#FF488B", "#FBF4E8", "#F8F3F5"]) expect(mail.html).toContain(color);
      expect(mail.html).toContain("Albert Sans");
    }
    expect(fr.mail.html).toContain('lang="fr"');
    expect(en.mail.html).toContain('lang="en"');
    expect(fr.mail.text).toContain("Bonjour Fr,");
    expect(en.mail.text).toContain("Hello En,");
    expect(en.mail.text).not.toMatch(/Bonjour|mot de passe|équipe/);
    expect(fr.mail.text).not.toMatch(/Hello|password|team/);
  });

  it("adresse publique avec barre finale ou sous-chemin : pas de « // », jamais l'adresse de Xibo", async () => {
    await invite("slash@comptoir.example.com", "Slash");
    const m1 = fakeMailer();
    await sender(m1.mailer, { appUrl: "http://localhost:3000///" }).run(workerDeps());
    const t1 = tokenOf(m1.sent[0]!);
    expect(m1.sent[0]!.text).toContain(`http://localhost:3000/invitation#${t1}`);
    expect(m1.sent[0]!.text).not.toContain("3000//");
    await invite("sous@comptoir.example.com", "Sous");
    const m2 = fakeMailer();
    await sender(m2.mailer, { appUrl: "https://ecrans.example.com/tevee/" }).run(workerDeps());
    const t2 = tokenOf(m2.sent[0]!);
    expect(m2.sent[0]!.text).toContain(`https://ecrans.example.com/tevee/invitation#${t2}`);
    expect(m2.sent[0]!.text.match(/https?:\/\//g)).toHaveLength(1);
  });
});
