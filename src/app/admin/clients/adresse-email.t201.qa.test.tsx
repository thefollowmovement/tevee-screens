// T201 — QA : « Modifier l'adresse e-mail » confronté à ce que la fiche montre et
// à ce que le worker envoie VRAIMENT, pour toutes les combinaisons :
// compte avec mot de passe / invitation en attente / invitation expirée / jamais
// invité × compte, client, les deux ou rien de désactivé × envoi d'e-mails réglé
// ou non, en français et en anglais (action serveur → moteur → PGlite → fiche
// → worker). Chaque bouton conseillé est sur la fiche ; s'il est conseillé
// « après réactivation », il n'y est pas encore, et il y est une fois le compte
// ou le client réactivé avec les vrais boutons de la fiche. Puis le parcours
// complet : invitation expirée, adresse changée deux fois, renvoi depuis la
// fiche, lien reçu à la dernière adresse, acceptation, connexion.
// Aucune date fixe : les délais sont relatifs à l'heure de la base.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminTranslator } from "@/i18n/admin";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createDataAccess } from "@/server/auth";
import { createAuthFixture, EMAILS, requestHeadersFrom, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { resolveSecret } from "@/server/auth/config";
import { AccessDeniedError } from "@/server/auth/errors";
import { accounts, auditLog, clients, emailChangeNotices, invitations, restaurants, serviceState, sessions, userRestaurants, users } from "@/server/db/schema";
import { createEmailChangeNoticeSender } from "@/worker/email-change-notices";
import { createInvitationSender } from "@/worker/invitations";
import type { AlertMail } from "@/worker/notify";
import type { EmailChangeFormState, InviteFormState, ResendFormState, UserFormState } from "../gestion-actions";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  buttons: [] as unknown[],
}));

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
// Le vrai bouton, dont on garde les propriétés reçues de la page (ce qui part au navigateur).
vi.mock("./adresse-email", async (importOriginal) => {
  const original = await importOriginal<typeof import("./adresse-email")>();
  return {
    ...original,
    ChangeEmailButton: (props: Parameters<typeof original.ChangeEmailButton>[0]) => {
      state.buttons.push(props);
      return original.ChangeEmailButton(props);
    },
  };
});

let f: AuthFixture;
let storageDir: string;
let ip = 0;
let n = 0;
const nextIp = () => `198.51.100.${((ip += 1) % 250) + 1}`;
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const CHOSEN = "Un-mot-de-passe-choisi-QA-t201!";

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t201-qa-"));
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
  state.buttons = [];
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
  state.headers = await f.login("admin", nextIp());
});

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
const count = (text: string, part: string) => text.split(part).length - 1;

async function clientPage(): Promise<string> {
  const { default: Page } = await import("./[id]/page");
  return decode(
    renderToStaticMarkup((await Page({ params: Promise.resolve({ id: f.ids.A }), searchParams: Promise.resolve({}) } as never)) as ReactElement),
  );
}
async function teamPage(): Promise<string> {
  const { default: Page } = await import("../equipe/page");
  return decode(renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement));
}
/** Texte visible de la ligne du compte `email` sur la fiche (jusqu'au compte suivant ou à la fin de la liste). */
function rowOf(html: string, email: string): string {
  const row = html.split('data-testid="utilisateur"').find((p) => p.includes(email));
  if (!row) throw new Error(`compte ${email} absent de la fiche`);
  const ends = ['id="nouvel-utilisateur"', "</ul></section>"].map((e) => row.indexOf(e)).filter((i) => i !== -1);
  return visible(ends.length === 0 ? row : row.slice(0, Math.min(...ends)));
}

async function change(userId: string, email: string) {
  const { modifierAdresseEmail } = await actions();
  return act<EmailChangeFormState>(() => modifierAdresseEmail({ status: "idle" }, form({ userId, email })));
}
async function changed(userId: string, email: string) {
  const result = await change(userId, email);
  if (typeof result === "string" || result.status !== "changed") throw new Error(`changement refusé : ${JSON.stringify(result)}`);
  return result;
}
async function resend(userId: string) {
  const { renvoyerInvitation } = await actions();
  return act<ResendFormState>(() => renvoyerInvitation({ status: "idle" }, form({ clientId: f.ids.A, userId })));
}
/** Invite une personne chez A (envoi réglé) : compte sans mot de passe, invitation en attente. */
async function invited() {
  const address = `t201-qa-invite-${(n += 1)}@example.com`;
  const { inviterUtilisateur } = await actions();
  const result = await act<InviteFormState>(() =>
    inviterUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, nom: "Camille Invitée", email: address })),
  );
  if (typeof result === "string" || result.status !== "invited") throw new Error(`invitation refusée : ${JSON.stringify(result)}`);
  const [user] = await f.handle.db.select().from(users).where(eq(users.email, address));
  return user!;
}
/** Compte créé avec un mot de passe initial. */
async function createdWithPassword() {
  const address = `t201-qa-cree-${(n += 1)}@example.com`;
  const { creerUtilisateur } = await actions();
  const result = await act<UserFormState>(() => creerUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, nom: "Dominique Créée", email: address })));
  if (typeof result === "string" || result.status !== "created") throw new Error(`création refusée : ${JSON.stringify(result)}`);
  const [user] = await f.handle.db.select().from(users).where(eq(users.email, address));
  return user!;
}
async function expire(userId: string) {
  await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.userId, userId));
}
const newAddress = () => `t201-qa-nouvelle-${(n += 1)}@example.com`;

const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice-t201qa@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
/** Fait passer les deux files du worker (invitations, e-mails d'information) ; rend ce qui est parti. */
async function runWorkers(): Promise<AlertMail[]> {
  const sent: AlertMail[] = [];
  const mailer = {
    async send(mail: AlertMail) {
      sent.push(mail);
      return { rejected: [] };
    },
  };
  const deps = { db: f.handle.db, logger, now: () => new Date() };
  const secret = resolveSecret(process.env.BETTER_AUTH_SECRET);
  for (let i = 0; i < 3; i += 1) {
    await createInvitationSender({ config: smtpConfig, mailer, appUrl: "https://ecrans.example.com", secret }).run(deps);
    await createEmailChangeNoticeSender({ config: smtpConfig, mailer }).run(deps);
  }
  return sent;
}
const recipients = (mails: AlertMail[]) => mails.flatMap((m) => m.to.map((to) => to.toLowerCase()));
/** Jeton du lien d'invitation d'un e-mail parti (le lien porte le jeton après `#`). */
function tokenIn(mail: AlertMail): string {
  const match = /\/invitation#([A-Za-z0-9_-]+)/.exec(mail.text);
  if (!match) throw new Error(`aucun lien d'invitation dans l'e-mail vers ${mail.to.join(", ")}`);
  return match[1]!;
}
const invitationMailsTo = (mails: AlertMail[], to: string) =>
  mails.filter((m) => m.to.map((x) => x.toLowerCase()).includes(to) && /\/invitation#/.test(m.text));

const TXT = {
  fr: {
    notSetUp: "L'envoi d'e-mails n'est pas réglé",
    stays: "Le compte reste désactivé",
    noLongerValid: "n'est plus valable",
    never: "n'a jamais reçu d'invitation",
    prepared: "a été préparée",
    alsoOld: "part aussi à l'ancienne adresse",
    oldRightAway: "L'e-mail d'information à l'ancienne adresse, lui, part tout de suite.",
    heldUntil: "ne partira que si",
    afterReactivation: /réactivez d'abord|après la réactivation/,
    resend: "Renvoyer l'invitation",
    newPassword: "Nouveau mot de passe initial",
    reactivateAccount: "«\u00a0Réactiver\u00a0»",
    reactivateClient: "«\u00a0Réactiver le client\u00a0»",
    accountButton: "Réactiver",
    clientButton: "Réactiver le client",
    passwordUnchanged: "mot de passe ne change pas",
  },
  en: {
    notSetUp: "Email sending is not set up",
    stays: "The account stays deactivated",
    noLongerValid: "no longer valid",
    never: "has never received an invitation",
    prepared: "has been prepared",
    alsoOld: "also goes to the old address",
    oldRightAway: "The information email to the old address, however, goes out right away.",
    heldUntil: "will only be sent if",
    afterReactivation: /first reactivate|after reactivation/,
    resend: "Send the invitation again",
    newPassword: "New initial password",
    reactivateAccount: "(“Reactivate”)",
    reactivateClient: "(“Reactivate client”)",
    accountButton: "Reactivate",
    clientButton: "Reactivate client",
    passwordUnchanged: "password does not change",
  },
} as const;

type Kind = "password" | "pending" | "expired" | "never";
type Off = "none" | "account" | "client" | "both";
type Case = { kind: Kind; mail: boolean; off: Off };
const cases: Case[] = [];
for (const kind of ["password", "pending", "expired", "never"] as const)
  for (const mail of [true, false]) for (const off of ["none", "account", "client", "both"] as const) cases.push({ kind, mail, off });

/** Prépare le compte du cas ; rend son identifiant et son adresse. */
async function setUp(c: Case) {
  let user: typeof users.$inferSelect;
  if (c.kind === "password") user = await createdWithPassword();
  else {
    user = await invited();
    if (c.kind === "expired") await expire(user.id);
    if (c.kind === "never") await f.handle.db.delete(invitations).where(eq(invitations.userId, user.id));
  }
  // L'invitation de départ a déjà été prise par le worker : seul ce qui suit le changement compte.
  await runWorkers();
  if (c.off === "account" || c.off === "both") await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
  if (c.off === "client" || c.off === "both") await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
  await smtp(c.mail);
  return user;
}
/** Réactive avec les vrais boutons de la fiche, dans l'ordre que donne le message (le client d'abord). */
async function reactivate(c: Case, userId: string) {
  const { reactiverClient, reactiverUtilisateur } = await actions();
  if (c.off === "client" || c.off === "both") expect(await act(() => reactiverClient(form({ clientId: f.ids.A })))).toMatch(/client=reactive/);
  if (c.off === "account" || c.off === "both") {
    expect(await act(() => reactiverUtilisateur(form({ clientId: f.ids.A, userId })))).toMatch(/utilisateur=reactive/);
  }
}

describe("T201 QA — ce que dit le message, ce que montre la fiche, ce qui part (toutes les combinaisons, FR et EN)", () => {
  it.each(cases)("$kind, envoi réglé=$mail, désactivé=$off", async (c) => {
    const user = await setUp(c);
    const email = newAddress();
    const result = await changed(user.id, email);
    const sentNow = c.mail ? await runWorkers() : [];
    const { emailChangeLines } = await import("./adresse-email");
    const lines = emailChangeLines(result);
    const accountOff = c.off === "account" || c.off === "both";

    // Compte avec mot de passe : exactement les phrases d'avant T201.
    if (c.kind === "password") {
      expect(lines).toEqual([
        "admin.emailChange.signedOut",
        ...(accountOff ? ["admin.emailChange.stillDeactivated"] : []),
        c.mail ? "admin.emailChange.noticesQueued" : "admin.emailChange.noticesOffTell",
      ]);
    }

    // L'aide du formulaire suit le mot de passe du compte.
    state.buttons = [];
    const before: Record<"fr" | "en", string> = { fr: "", en: "" };
    const page: Record<"fr" | "en", string> = { fr: "", en: "" };
    for (const locale of ["fr", "en"] as const) {
      await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
      const html = await clientPage();
      before[locale] = rowOf(html, email);
      page[locale] = visible(html);
    }
    const props = state.buttons.find((b) => (b as { user: { id: string } }).user.id === user.id) as { hasPassword?: boolean } | undefined;
    expect(props?.hasPassword, "hasPassword reçu par le formulaire").toBe(c.kind === "password");

    for (const locale of ["fr", "en"] as const) {
      const T = TXT[locale];
      const t = adminTranslator(locale);
      const text = lines.map((k) => t(k)).join(" ");
      const label = `${JSON.stringify(c)} ${locale} : ${text}`;

      expect(count(text, T.notSetUp), label).toBe(c.mail ? 0 : 1);
      expect(count(text, T.stays), label).toBe(accountOff ? 1 : 0);
      // (4) jamais invité : ni « plus valable » ni renvoi conseillé.
      expect(text.includes(T.never), label).toBe(c.kind === "never");
      if (c.kind === "never") {
        expect(text, label).not.toContain(T.noLongerValid);
        expect(text, label).not.toContain(T.resend);
      }
      expect(text.includes(T.noLongerValid), label).toBe(c.kind === "expired");
      // (5) jamais « aussi » après « a été préparée ».
      if (text.includes(T.prepared)) expect(text, label).not.toContain(T.alsoOld);
      // « lui, part tout de suite » : le worker l'envoie vraiment à l'ancienne adresse.
      if (text.includes(T.oldRightAway)) expect(recipients(sentNow), label).toContain(user.email.toLowerCase());
      // Invitation retenue : rien ne part à la nouvelle adresse tant que rien n'est réactivé.
      if (text.includes(T.heldUntil)) expect(recipients(sentNow), label).not.toContain(email);
      // Réactivation conseillée : le bouton cité est bien sur la fiche.
      const clientOff = c.off === "client" || c.off === "both";
      if (text.includes(T.reactivateAccount)) {
        expect(accountOff, label).toBe(true);
        expect(before[locale], label).toContain(T.accountButton);
      }
      if (text.includes(T.reactivateClient)) {
        expect(clientOff, label).toBe(true);
        expect(page[locale], label).toContain(T.clientButton);
      }
      // (2) chaque bouton conseillé : absent tant qu'il faut d'abord réactiver, présent sinon.
      const conditional = T.afterReactivation.test(text);
      if (c.off !== "none") {
        // Désactivé : aucun conseil de bouton sans « d'abord réactiver ».
        if (text.includes(T.resend) || text.includes(T.newPassword)) expect(conditional, label).toBe(true);
      } else expect(conditional, label).toBe(false);
      for (const button of [T.resend, T.newPassword]) {
        if (!text.includes(button)) continue;
        expect(count(before[locale], button), `${label} — fiche : ${before[locale]}`).toBe(conditional ? 0 : 1);
      }
    }

    if (c.off === "none") return;
    // Après la réactivation demandée : les boutons conseillés apparaissent, et l'invitation retenue part.
    await reactivate(c, user.id);
    const sentAfter = c.mail ? await runWorkers() : [];
    for (const locale of ["fr", "en"] as const) {
      const T = TXT[locale];
      const t = adminTranslator(locale);
      const text = lines.map((k) => t(k)).join(" ");
      await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
      const after = rowOf(await clientPage(), email);
      const label = `${JSON.stringify(c)} ${locale} après réactivation : ${text}`;
      for (const button of [T.resend, T.newPassword]) {
        if (text.includes(button)) expect(count(after, button), `${label} — fiche : ${after}`).toBe(1);
      }
      if (c.mail && text.includes(T.heldUntil)) expect(invitationMailsTo(sentAfter, email), label).toHaveLength(1);
    }
  });
});

describe("T201 QA — parcours : invitation expirée, adresse changée, renvoi depuis la fiche, connexion", () => {
  it("adresse changée deux fois, un seul « Renvoyer », le lien arrive à la dernière adresse seulement, acceptation puis connexion", async () => {
    const user = await invited();
    const original = invitationMailsTo(await runWorkers(), user.email);
    expect(original).toHaveLength(1);
    const originalToken = tokenIn(original[0]!);
    await expire(user.id);
    const first = newAddress();
    const second = newAddress();
    expect(await changed(user.id, first)).toMatchObject({ needsInvitation: true, invitation: null });
    expect(await changed(user.id, second)).toMatchObject({ needsInvitation: true, invitation: null });
    const notices = await runWorkers();
    expect(invitationMailsTo(notices, first), "aucune invitation ne part sans renvoi").toEqual([]);
    expect(invitationMailsTo(notices, second)).toEqual([]);

    const row = rowOf(await clientPage(), second);
    expect(count(row, "Renvoyer l'invitation"), row).toBe(1);
    expect(await resend(user.id)).toMatchObject({ status: "resent" });
    const sent = await runWorkers();
    expect(invitationMailsTo(sent, first)).toEqual([]);
    expect(invitationMailsTo(sent, user.email.toLowerCase())).toEqual([]);
    const mails = invitationMailsTo(sent, second);
    expect(mails).toHaveLength(1);

    const { getInvitationService } = await import("@/server/auth/next");
    // L'ancien lien (expiré) ne marche pas.
    expect((await getInvitationService().acceptInvitation({ token: originalToken, password: CHOSEN, confirm: CHOSEN })).ok).toBe(false);
    const accepted = await getInvitationService().acceptInvitation({ token: tokenIn(mails[0]!), password: CHOSEN, confirm: CHOSEN });
    expect(accepted).toMatchObject({ ok: true, userId: user.id, email: second });
    expect((await f.service.signIn({ email: second, password: CHOSEN, ip: nextIp() })).ok).toBe(true);
    for (const old of [first, user.email]) expect((await f.service.signIn({ email: old, password: CHOSEN, ip: nextIp() })).ok, old).toBe(false);

    // Accepté : la fiche le sait (aide « avec mot de passe »), et plus aucun « Renvoyer ».
    state.buttons = [];
    const after = rowOf(await clientPage(), second);
    expect(after).not.toContain("Renvoyer l'invitation");
    expect(state.buttons.find((b) => (b as { user: { id: string } }).user.id === user.id)).toMatchObject({ hasPassword: true });
  });

  it("compte désactivé : changement, réactivation, renvoi, acceptation et connexion à la nouvelle adresse (en anglais)", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    state.headers = await f.login("admin", nextIp());
    const user = await invited();
    await runWorkers();
    await expire(user.id);
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
    const email = newAddress();
    const result = await changed(user.id, email);
    const { emailChangeLines } = await import("./adresse-email");
    expect(emailChangeLines(result)).toContain("admin.emailChange.resendAfterReactivationAccount");
    expect(await resend(user.id)).toMatchObject({ status: "error" });
    const { reactiverUtilisateur } = await actions();
    await act(() => reactiverUtilisateur(form({ clientId: f.ids.A, userId: user.id })));
    expect(count(rowOf(await clientPage(), email), "Send the invitation again")).toBe(1);
    expect(await resend(user.id)).toMatchObject({ status: "resent" });
    const mails = invitationMailsTo(await runWorkers(), email);
    expect(mails).toHaveLength(1);
    const { getInvitationService } = await import("@/server/auth/next");
    expect((await getInvitationService().acceptInvitation({ token: tokenIn(mails[0]!), password: CHOSEN, confirm: CHOSEN })).ok).toBe(true);
    expect((await f.service.signIn({ email, password: CHOSEN, ip: nextIp() })).ok).toBe(true);
  });

  it("jamais invité : le renvoi est bien refusé (d'où « Nouveau mot de passe initial »), et ce bouton permet la connexion à la nouvelle adresse", async () => {
    const user = await invited();
    await f.handle.db.delete(invitations).where(eq(invitations.userId, user.id));
    const email = newAddress();
    expect(await changed(user.id, email)).toMatchObject({ neverInvited: true });
    expect(await resend(user.id)).toMatchObject({ status: "error", message: expect.stringMatching(/^Aucune invitation pour ce compte/) });
    const { renouvelerMotDePasse } = await actions();
    const reset = await act<UserFormState>(() => renouvelerMotDePasse({ status: "idle" }, form({ clientId: f.ids.A, userId: user.id })));
    if (typeof reset === "string" || reset.status !== "created") throw new Error(JSON.stringify(reset));
    expect(reset.email).toBe(email);
    expect((await f.service.signIn({ email, password: reset.initialPassword, ip: nextIp() })).ok).toBe(true);
  });

  it("invitation encore valable changée puis expirée, changée à nouveau : « expirée » (pas « jamais invité »), renvoi vers la dernière adresse", async () => {
    const user = await invited();
    const first = newAddress();
    expect(await changed(user.id, first)).toMatchObject({ needsInvitation: false, invitation: { emailSending: true } });
    await runWorkers();
    await expire(user.id);
    const second = newAddress();
    const result = await changed(user.id, second);
    expect(result).toMatchObject({ needsInvitation: true });
    expect(result).not.toHaveProperty("neverInvited");
    expect(count(rowOf(await clientPage(), second), "Renvoyer l'invitation")).toBe(1);
    expect(await resend(user.id)).toMatchObject({ status: "resent" });
    expect(invitationMailsTo(await runWorkers(), second)).toHaveLength(1);
  });
});

describe("T201 QA — rien de secret ne part au navigateur", () => {
  it("fiche et page Équipe : ni empreinte de mot de passe ni lien dans le HTML ou les propriétés du formulaire", async () => {
    const pending = await invited();
    const withPassword = await createdWithPassword();
    const { getTeamService } = await import("@/server/auth/next");
    await getTeamService().inviteMember({ userId: f.ids.admin, role: "admin", clientId: null }, { name: "Nina Équipe", email: newAddress() });
    const hashes = (await f.handle.db.select({ password: accounts.password }).from(accounts)).map((r) => r.password).filter((p): p is string => !!p);
    expect(hashes.length).toBeGreaterThanOrEqual(4);
    state.buttons = [];
    const html = (await clientPage()) + (await teamPage());
    const props = JSON.stringify(state.buttons);
    for (const hash of hashes) {
      for (const part of [hash, ...hash.split(":").filter((p) => p.length >= 16)]) {
        expect(html.includes(part)).toBe(false);
        expect(props.includes(part)).toBe(false);
      }
    }
    expect(html).not.toMatch(/\/invitation#/);
    // Seulement des booléens : aucune autre donnée du compte.
    for (const b of state.buttons as Array<Record<string, unknown>>) {
      expect(typeof b.hasPassword === "boolean" || b.hasPassword === undefined).toBe(true);
      expect(Object.keys(b.user as object).sort()).toEqual(["id", "name"]);
    }
    const byUser = new Map((state.buttons as Array<{ user: { id: string }; hasPassword?: boolean }>).map((b) => [b.user.id, b.hasPassword]));
    expect(byUser.get(pending.id)).toBe(false);
    expect(byUser.get(withPassword.id)).toBe(true);
  });

  it("withPasswordOf : un ensemble d'identifiants seulement, jamais l'empreinte", async () => {
    const repo = createDataAccess(f.handle.db).users;
    const set = await repo.withPasswordOf({ userId: f.ids.admin, role: "admin", clientId: null }, f.ids.A);
    expect(set).toBeInstanceOf(Set);
    expect([...set]).toEqual([f.ids.userA]);
  });
});

describe("T201 QA — l'aide suit le vrai mot de passe", () => {
  it("invité, puis « Nouveau mot de passe initial » : l'aide repasse à « mot de passe ne change pas »", async () => {
    const user = await invited();
    state.buttons = [];
    await clientPage();
    expect(state.buttons.find((b) => (b as { user: { id: string } }).user.id === user.id)).toMatchObject({ hasPassword: false });
    const { renouvelerMotDePasse } = await actions();
    await act(() => renouvelerMotDePasse({ status: "idle" }, form({ clientId: f.ids.A, userId: user.id })));
    state.buttons = [];
    await clientPage();
    expect(state.buttons.find((b) => (b as { user: { id: string } }).user.id === user.id)).toMatchObject({ hasPassword: true });
  });

  it("ligne `accounts` d'un autre fournisseur (pas « credential ») avec un mot de passe : compte sans mot de passe pour la fiche, comme pour le moteur", async () => {
    const user = await invited();
    await f.handle.db.insert(accounts).values({
      id: `qa-autre-${user.id}`,
      accountId: user.id,
      providerId: "google",
      userId: user.id,
      password: "empreinte-factice",
    } as typeof accounts.$inferInsert);
    const repo = createDataAccess(f.handle.db).users;
    expect((await repo.withPasswordOf({ userId: f.ids.admin, role: "admin", clientId: null }, f.ids.A)).has(user.id)).toBe(false);
    const email = newAddress();
    expect(await changed(user.id, email)).toMatchObject({ invitation: { emailSending: true } });
  });

  it("ligne « credential » sans mot de passe (base retouchée) : compte sans mot de passe pour la fiche, comme pour le moteur", async () => {
    const user = await invited();
    await f.handle.db.insert(accounts).values({ accountId: user.id, providerId: "credential", userId: user.id, password: null });
    state.buttons = [];
    await clientPage();
    expect(state.buttons.find((b) => (b as { user: { id: string } }).user.id === user.id)).toMatchObject({ hasPassword: false });
    expect(await changed(user.id, newAddress())).toMatchObject({ invitation: { emailSending: true } });
  });

  it("page Équipe : membre invité → false ; une fois son invitation acceptée → true", async () => {
    const { getTeamService, getInvitationService } = await import("@/server/auth/next");
    const address = newAddress();
    const { user } = await getTeamService().inviteMember({ userId: f.ids.admin, role: "admin", clientId: null }, { name: "Nina Équipe", email: address });
    state.buttons = [];
    await teamPage();
    expect(state.buttons.find((b) => (b as { user: { id: string } }).user.id === user.id)).toMatchObject({ hasPassword: false, teamMember: true });
    const mails = invitationMailsTo(await runWorkers(), address);
    expect(mails).toHaveLength(1);
    expect((await getInvitationService().acceptInvitation({ token: tokenIn(mails[0]!), password: CHOSEN, confirm: CHOSEN })).ok).toBe(true);
    state.buttons = [];
    await teamPage();
    expect(state.buttons.find((b) => (b as { user: { id: string } }).user.id === user.id)).toMatchObject({ hasPassword: true });
  });
});

describe("T201 QA — isolation", () => {
  /** Gérant limité à un restaurant de A (T15c3). */
  async function restaurantManager() {
    const user = await createdWithPassword();
    const [r] = await f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.A));
    await f.handle.db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, user.id));
    await f.handle.db.insert(userRestaurants).values({ userId: user.id, restaurantId: r!.id, clientId: f.ids.A });
    return user;
  }

  it("gérant limité, client B, client A, admin dans l'espace de A : changer l'adresse d'un invité de A ou renvoyer son invitation est refusé, rien ne change", async () => {
    const target = await invited();
    await expire(target.id);
    const manager = await restaurantManager();
    const reset = await act<UserFormState>(async () => (await actions()).renouvelerMotDePasse({ status: "idle" }, form({ clientId: f.ids.A, userId: manager.id })));
    if (typeof reset === "string" || reset.status !== "created") throw new Error(JSON.stringify(reset));
    const signIn = async (email: string, password: string) => {
      const r = await f.service.signIn({ email, password, ip: nextIp() });
      if (!r.ok) throw new Error(r.message);
      return requestHeadersFrom(r.headers);
    };
    const who: Array<[string, () => Promise<Headers>]> = [
      ["gérant limité de A", () => signIn(reset.email, reset.initialPassword)],
      ["client B", () => f.login("b", nextIp())],
      ["client A", () => f.login("a", nextIp())],
      [
        "admin dans l'espace de A",
        async () => {
          const h = await f.login("admin", nextIp());
          const { getAuthService } = await import("@/server/auth/next");
          await getAuthService().openClientSpace((await getAuthService().getSession(h))!, f.ids.A);
          return h;
        },
      ],
    ];
    for (const [label, login] of who) {
      state.headers = await login();
      const attempt = await change(target.id, "pirate@example.com");
      expect(typeof attempt === "string" ? attempt : attempt.status, label).not.toBe("changed");
      const resent = await resend(target.id);
      expect(typeof resent === "string" ? resent : resent.status, label).not.toBe("resent");
      const [row] = await f.handle.db.select({ email: users.email }).from(users).where(eq(users.id, target.id));
      expect(row?.email, label).toBe(target.email);
      const open = await f.handle.db
        .select()
        .from(invitations)
        .where(and(eq(invitations.userId, target.id), isNull(invitations.replacedAt), sql`${invitations.expiresAt} > now()`));
      expect(open, label).toEqual([]);
    }
    expect((await f.handle.db.select().from(auditLog)).filter((l) => l.action === "user.email_change")).toEqual([]);
  });

  it("withPasswordOf : admin hors espace, client B demandé → seulement les comptes de B ; identifiant vide refusé, piégé sans effet", async () => {
    const repo = createDataAccess(f.handle.db).users;
    const admin = { userId: f.ids.admin, role: "admin" as const, clientId: null };
    expect([...(await repo.withPasswordOf(admin, f.ids.B))]).toEqual([f.ids.userB]);
    await expect(repo.withPasswordOf(admin, ""), "vide").rejects.toThrow();
    // Texte piégé : requête paramétrée, aucun compte (ni de A, ni de B).
    for (const bad of ["x' or '1'='1", "../B", `${f.ids.A}' or 'a'='a`, "%"]) {
      expect([...(await repo.withPasswordOf(admin, bad))], bad).toEqual([]);
    }
    expect([...(await repo.withPasswordOf(admin, "00000000-0000-4000-8000-000000000000"))]).toEqual([]);
    const gerant = { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A, restaurantIds: [] as string[] };
    await expect(repo.withPasswordOf(gerant, f.ids.A)).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("la fiche de A ouverte par un compte client ou un admin dans l'espace de A : refusée, aucun formulaire d'adresse rendu", async () => {
    state.headers = await f.login("a", nextIp());
    state.buttons = [];
    expect(await act(() => clientPage())).toBe("404");
    state.headers = await f.login("admin", nextIp());
    const { getAuthService } = await import("@/server/auth/next");
    await getAuthService().openClientSpace((await getAuthService().getSession(state.headers))!, f.ids.A);
    expect(await act(() => clientPage())).toBe("/ecrans");
    expect(state.buttons).toEqual([]);
  });
});
