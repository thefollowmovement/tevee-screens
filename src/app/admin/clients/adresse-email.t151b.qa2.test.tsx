// T151b — QA tour 2 : le message de réussite de « Modifier l'adresse e-mail »
// confronté à ce qui se passe VRAIMENT, pour toutes les combinaisons :
// compte avec mot de passe (gérant, ou créé avec un mot de passe initial et
// jamais invité), invitation en attente, invitation expirée, son propre compte
// × envoi d'e-mails réglé ou non × compte ou client désactivé, en français et
// en anglais. Chaîne réelle : action serveur → moteur T151a → PGlite, puis les
// deux files d'envoi du worker (faux serveur d'e-mails) et la fiche du client.
// Vérifié : jamais « part / goes » si rien ne part (ni pendant que l'envoi
// n'est pas réglé, ni quand le worker ignore l'invitation), la mention
// « pas réglé » une seule fois, aucune phrase contradictoire, et chaque bouton
// conseillé présent sur la fiche (ou la raison de son absence visible).
// Aucune date fixe : les délais sont relatifs à l'heure de la base.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminTranslator } from "@/i18n/admin";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createAuthFixture, EMAILS, PASSWORDS, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { resolveSecret } from "@/server/auth/config";
import { auditLog, clients, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { createEmailChangeNoticeSender } from "@/worker/email-change-notices";
import { createInvitationSender } from "@/worker/invitations";
import type { AlertMail } from "@/worker/notify";
import type { EmailChangeFormState, InviteFormState, UserFormState } from "../gestion-actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound("404");
  },
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
let ip = 0;
let n = 0;
const nextIp = () => `198.51.100.${((ip += 1) % 250) + 1}`;
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t151b-qa2-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
beforeEach(async () => {
  const { db } = f.handle;
  state.headers = new Headers();
  await db.delete(sessions);
  await db.delete(emailChangeNotices);
  await db.delete(invitations);
  await db.delete(auditLog);
  await db.delete(users).where(sql`${users.id} not in (${f.ids.admin}, ${f.ids.userA}, ${f.ids.userB})`);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr" });
  await db.update(users).set({ email: EMAILS.admin, name: "Admin Tevee" }).where(eq(users.id, f.ids.admin));
  await db.update(users).set({ email: EMAILS.a, name: "Gérant A" }).where(eq(users.id, f.ids.userA));
  await db.update(users).set({ email: EMAILS.b, name: "Gérant B" }).where(eq(users.id, f.ids.userB));
  await smtp(true);
});
afterEach(() => vi.restoreAllMocks());

async function smtp(enabled: boolean) {
  await f.handle.db.delete(serviceState);
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: enabled });
}
async function act<T>(run: () => Promise<T>): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
};
const actions = () => import("../gestion-actions");
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

async function clientPage(id: string): Promise<string> {
  const { default: Page } = await import("./[id]/page");
  return decode(
    renderToStaticMarkup((await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never)) as ReactElement),
  );
}

/** Texte visible de la ligne du compte `email` sur la fiche (jusqu'au compte suivant ou au formulaire « Nouvel utilisateur »). */
function rowOf(html: string, email: string): string {
  const parts = html.split('data-testid="utilisateur"');
  const row = parts.find((p) => p.includes(email));
  if (!row) throw new Error(`compte ${email} absent de la fiche`);
  const end = row.indexOf('id="nouvel-utilisateur"');
  return visible(end === -1 ? row : row.slice(0, end));
}

/** Invite une personne chez A (envoi réglé) : compte sans mot de passe, invitation en attente. */
async function invited() {
  const address = `qa2-invite-${(n += 1)}@example.com`;
  const { inviterUtilisateur } = await actions();
  const result = await act<InviteFormState>(() =>
    inviterUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, nom: "Camille Invitée", email: address })),
  );
  if (typeof result === "string" || result.status !== "invited") throw new Error(`invitation refusée : ${JSON.stringify(result)}`);
  const [user] = await f.handle.db.select().from(users).where(eq(users.email, address));
  return user!;
}
/** Compte créé avec un mot de passe initial (jamais invité, jamais connecté). */
async function createdWithPassword() {
  const address = `qa2-cree-${(n += 1)}@example.com`;
  const { creerUtilisateur } = await actions();
  const result = await act<UserFormState>(() => creerUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, nom: "Dominique Créée", email: address })));
  if (typeof result === "string" || result.status !== "created") throw new Error(`création refusée : ${JSON.stringify(result)}`);
  const [user] = await f.handle.db.select().from(users).where(eq(users.email, address));
  return user!;
}

const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice-qa2@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
/** Fait passer les deux files du worker (invitations, e-mails d'information) ; rend les destinataires de ce qui est parti. */
async function runWorkers(): Promise<string[]> {
  const sent: AlertMail[] = [];
  const mailer = {
    async send(mail: AlertMail) {
      sent.push(mail);
      return { rejected: [] };
    },
  };
  const deps = { db: f.handle.db, logger, now: () => new Date() };
  const secret = resolveSecret(process.env.BETTER_AUTH_SECRET);
  // Plusieurs passages : chaque passage n'en prend que quelques-unes.
  for (let i = 0; i < 3; i += 1) {
    await createInvitationSender({ config: smtpConfig, mailer, appUrl: "https://ecrans.example.com", secret }).run(deps);
    await createEmailChangeNoticeSender({ config: smtpConfig, mailer }).run(deps);
  }
  return sent.flatMap((m) => m.to.map((to) => to.toLowerCase()));
}

const TXT = {
  fr: {
    notSetUp: "L'envoi d'e-mails n'est pas réglé",
    goes: /\bpart\b/,
    invitationGoes: /invitation part vers la nouvelle adresse/,
    noticeBoth: /e-mail d'information part à l'ancienne et à la nouvelle adresse/,
    noticeOld: /e-mail d'information part aussi à l'ancienne adresse/,
    waits72: /attend et ne partira que s'il est réglé dans les 72\u00a0heures/,
    needsNew: /doit recevoir une nouvelle invitation/,
    newPassword: "Nouveau mot de passe initial",
    resend: "Renvoyer l'invitation",
    // T201 : aussi en tête de la phrase d'une invitation retenue (« Le compte reste désactivé\u00a0: … »).
    stays: "Le compte reste désactivé",
    clientOff: "Client désactivé",
    signedOut: /a été déconnectée/,
    passwordUnchanged: /Son mot de passe ne change pas/,
    own: /Vous restez connecté ici/,
    button: "Modifier l'adresse e-mail",
  },
  en: {
    notSetUp: "Email sending is not set up",
    goes: /\bgoes\b/,
    invitationGoes: /invitation goes to the new address/,
    noticeBoth: /information email goes to the old and the new address/,
    noticeOld: /information email also goes to the old address/,
    waits72: /waiting and will only go out if sending is set up within 72 hours/,
    needsNew: /need a new invitation/,
    newPassword: "New initial password",
    resend: "Send the invitation again",
    stays: "The account stays deactivated",
    clientOff: "Deactivated client",
    signedOut: /has been signed out/,
    passwordUnchanged: /Their password does not change/,
    own: /You stay signed in here/,
    button: "Change email address",
  },
} as const;

type Kind = "password" | "neverInvited" | "pending" | "expired" | "own";
type Off = "none" | "account" | "client";
type Case = { kind: Kind; mail: boolean; off: Off };
const cases: Case[] = [];
for (const kind of ["password", "neverInvited", "pending", "expired", "own"] as const)
  for (const mail of [true, false])
    for (const off of ["none", "account", "client"] as const) if (!(kind === "own" && off !== "none")) cases.push({ kind, mail, off });

describe("T151b QA2 — le message dit ce qui se passe vraiment (toutes les combinaisons, FR et EN)", () => {
  it.each(cases)("$kind, envoi réglé=$mail, désactivé=$off", async (c) => {
    state.headers = await f.login("admin", nextIp());
    let userId: string = f.ids.userA;
    let oldEmail: string = EMAILS.a;
    if (c.kind === "pending" || c.kind === "expired") {
      const guest = await invited();
      userId = guest.id;
      oldEmail = guest.email;
      if (c.kind === "expired") {
        await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.userId, userId));
      }
    }
    if (c.kind === "neverInvited") {
      const created = await createdWithPassword();
      userId = created.id;
      oldEmail = created.email;
    }
    if (c.kind === "own") {
      userId = f.ids.admin;
      oldEmail = EMAILS.admin;
    }
    // Invitation de départ déjà « partie » (le worker l'a prise) : seul ce qui suit le changement compte.
    if (c.mail) await runWorkers();
    if (c.off === "account") await f.handle.db.update(users).set({ active: false }).where(eq(users.id, userId));
    if (c.off === "client") await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    await smtp(c.mail);
    const newEmail = `qa2-nouvelle-${(n += 1)}@example.com`;
    const { modifierAdresseEmail } = await actions();
    const result = await act<EmailChangeFormState>(() =>
      modifierAdresseEmail(
        { status: "idle" },
        form({ userId, email: newEmail, ...(c.kind === "own" ? { motDePasseActuel: PASSWORDS.admin } : {}) }),
      ),
    );
    if (typeof result === "string" || result.status !== "changed") throw new Error(`changement refusé : ${JSON.stringify(result)}`);

    // Ce qui part vraiment (envoi réglé seulement : sinon rien n'est mis en file pour partir).
    const sentTo = c.mail ? await runWorkers() : [];
    const validInvitation = await f.handle.db
      .select({ expiresAt: invitations.expiresAt, left: sql<number>`extract(epoch from ${invitations.expiresAt} - now())` })
      .from(invitations)
      .where(and(eq(invitations.userId, userId), isNull(invitations.usedAt), isNull(invitations.replacedAt), sql`${invitations.expiresAt} > now()`));

    const { emailChangeLines } = await import("./adresse-email");
    const lines = emailChangeLines(result);
    for (const locale of ["fr", "en"] as const) {
      const T = TXT[locale];
      const label = `${JSON.stringify(c)} ${locale}`;
      const t = adminTranslator(locale);
      const text = lines.map((k) => t(k)).join(" ");

      // Envoi pas réglé : rien ne « part », et la mention n'apparaît qu'une fois.
      if (!c.mail) expect(text, label).not.toMatch(T.goes);
      expect(text.split(T.notSetUp).length - 1, label).toBe(c.mail ? 0 : 1);
      // « part / goes » : le worker l'envoie vraiment.
      if (T.invitationGoes.test(text)) expect(sentTo, `${label} : invitation annoncée, rien n'est parti vers ${newEmail}`).toContain(newEmail);
      if (T.noticeBoth.test(text)) {
        expect(sentTo, label).toContain(oldEmail.toLowerCase());
        expect(sentTo, label).toContain(newEmail);
      }
      if (T.noticeOld.test(text)) expect(sentTo, label).toContain(oldEmail.toLowerCase());
      // « attend 72 heures » : une invitation valable existe, qui expire dans environ 72 heures.
      if (T.waits72.test(text)) {
        expect(validInvitation, label).toHaveLength(1);
        expect(Number(validInvitation[0]!.left), label).toBeGreaterThan(71 * 3600);
        expect(Number(validInvitation[0]!.left), label).toBeLessThan(73 * 3600);
      }
      // Aucune phrase contradictoire.
      const noPassword = c.kind === "pending" || c.kind === "expired";
      if (noPassword) {
        expect(text, label).not.toMatch(T.signedOut);
        expect(text, label).not.toMatch(T.passwordUnchanged);
      }
      expect(T.needsNew.test(text), label).toBe(c.kind === "expired");
      expect(T.own.test(text), label).toBe(c.kind === "own");
      expect(text.includes(T.stays), label).toBe(c.off === "account");
      if (T.invitationGoes.test(text)) expect(text, label).not.toMatch(/préparée|prepared|attend|waiting/);

      if (c.kind === "own") continue;
      // Boutons conseillés : présents sur la fiche du compte, ou raison de leur absence visible.
      await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
      const html = await clientPage(f.ids.A);
      const row = rowOf(html, newEmail);
      expect(row, `${label} : la fiche n'est pas dans la bonne langue`).toContain(T.button);
      const explained = (c.off === "account" && text.includes(T.stays)) || (c.off === "client" && visible(html).includes(T.clientOff));
      if (text.includes(T.newPassword)) expect(row.includes(T.newPassword) || explained, `${label} : « ${T.newPassword} » conseillé mais absent`).toBe(true);
      if (T.needsNew.test(text)) {
        const way = row.includes(T.resend) || (!c.mail && row.includes(T.newPassword));
        expect(way || explained, `${label} : nouvelle invitation demandée, aucun moyen sur la fiche`).toBe(true);
      }
      await f.handle.db.update(users).set({ locale: "fr" }).where(eq(users.id, f.ids.admin));
    }
  });
});
