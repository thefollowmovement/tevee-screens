// T199 — page « Équipe Tevee » : changement d'adresse d'un membre dont
// l'invitation a expiré (message juste, puis « Renvoyer l'invitation » sur sa
// carte) et dates dites « heure de Paris », FR + EN. De bout en bout : page →
// action → moteur → garde → better-auth → PGlite.
// Dates : délais des invitations relatifs à l'heure de la base ; dates
// affichées posées explicitement (2026, déjà passées, règle T38).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translateAdmin } from "@/i18n/admin";
import { createAuthFixture, EMAILS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { emailChangeLines } from "../clients/adresse-email";
import type { EmailChangeFormState } from "../gestion-actions";
import type { TeamMemberFormState, TeamResendState } from "./actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown, revalidated: [] as string[] }));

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
  usePathname: () => "/admin/equipe",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => void state.revalidated.push(p),
  refresh: () => undefined,
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
let ip = 0;
let n = 0;
const nextIp = () => `192.0.2.${((ip += 1) % 250) + 1}`;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t199-"));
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
  state.revalidated = [];
  await db.delete(sessions);
  await db.delete(emailChangeNotices);
  await db.delete(invitations);
  await db.delete(auditLog);
  await db.delete(users).where(sql`${users.id} not in (${f.ids.admin}, ${f.ids.userA}, ${f.ids.userB})`);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr" });
  await db.update(users).set({ email: EMAILS.admin }).where(eq(users.id, f.ids.admin));
  await db.update(users).set({ email: EMAILS.a }).where(eq(users.id, f.ids.userA));
  await smtp(true);
});

async function smtp(enabled: boolean) {
  await f.handle.db.delete(serviceState);
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: enabled });
}
async function as(who: "admin" | "a" | "admin dans l'espace de A") {
  state.headers = await f.login(who === "a" ? "a" : "admin", nextIp());
  if (who !== "admin dans l'espace de A") return;
  const { getAuthService } = await import("@/server/auth/next");
  await getAuthService().openClientSpace((await getAuthService().getSession(state.headers))!, f.ids.A);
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
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
/** Texte affiché, balises retirées (les espaces de la page restent telles quelles). */
const shown = (html: string) => html.replace(/<[^>]+>/g, "");

async function page(): Promise<string> {
  const { default: Page } = await import("./page");
  try {
    return decode(renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
function cardOf(html: string, userId: string): string {
  const start = html.indexOf(`data-membre="${userId}"`);
  expect(start, `carte de ${userId}`).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</li>", start));
}
async function userByEmail(email: string) {
  const [row] = await f.handle.db.select().from(users).where(eq(users.email, email));
  return row;
}
const address = () => `t199-${(n += 1)}@tevee.example.com`;

/** Membre invité par l'action de la page ; invitation expirée si demandé. */
async function invitedMember({ expired }: { expired: boolean }) {
  await as("admin");
  const email = address();
  const { inviterMembre } = await import("./actions");
  const result = await act<TeamMemberFormState>(() => inviterMembre({ status: "idle" }, form({ nom: "Nina Équipe", email })));
  expect(result).toMatchObject({ status: "invited" });
  const user = (await userByEmail(email))!;
  if (expired) await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.userId, user.id));
  return user;
}
async function changeEmail(userId: string, email: string) {
  const { modifierAdresseEmail } = await import("../gestion-actions");
  return act<EmailChangeFormState>(() => modifierAdresseEmail({ status: "idle" }, form({ userId, email })));
}
async function changed(userId: string, email: string) {
  const result = await changeEmail(userId, email);
  if (typeof result === "string" || result.status !== "changed") throw new Error(JSON.stringify(result));
  return result;
}
const resend = async (userId: string) => {
  const { renvoyerInvitationMembre } = await import("./actions");
  return act<TeamResendState>(() => renvoyerInvitationMembre({ status: "idle" }, form({ userId })));
};
/** Phrases du message de réussite sur la page « Équipe Tevee », dans une langue. */
const linesOf = (result: Extract<EmailChangeFormState, { status: "changed" }>, locale: "fr" | "en") =>
  emailChangeLines(result, { team: true }).map((key) => translateAdmin(locale, key));

const NEEDS_FR =
  "Cette personne n'a pas encore choisi de mot de passe et son invitation n'est plus valable\u00a0: elle doit recevoir une nouvelle invitation pour se connecter.";
const NEEDS_EN =
  "This person has not chosen a password yet and their invitation is no longer valid: they need a new invitation to sign in.";
const HINT_FR = "Pour la lui envoyer, utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette page.";
const HINT_EN = "To send it, use the “Send the invitation again” button on their account, on this page.";

describe("T199 — membre invité, invitation expirée, adresse changée", () => {
  it("envoi réglé : « nouvelle invitation » + comment la renvoyer (FR et EN), jamais « déconnectée » ; la carte montre « Renvoyer l'invitation », qui marche", async () => {
    const member = await invitedMember({ expired: true });
    const result = await changed(member.id, "nina.nouvelle@tevee.example.com");
    expect(result).toMatchObject({ needsInvitation: true, invitation: null, active: true, own: false, notices: "queued" });
    expect(state.revalidated).toContain("/admin/equipe");
    expect(linesOf(result, "fr")).toEqual([NEEDS_FR, HINT_FR, "Un e-mail d'information part à l'ancienne et à la nouvelle adresse."]);
    expect(linesOf(result, "en")).toEqual([NEEDS_EN, HINT_EN, "An information email goes to the old and the new address."]);
    for (const locale of ["fr", "en"] as const) {
      const all = linesOf(result, locale).join(" ");
      expect(all).not.toMatch(/déconnectée|signed out|Nouveau mot de passe initial|New initial password/);
    }

    // Page rafraîchie : nouvelle adresse, invitation expirée, bouton de renvoi sur sa carte.
    const card = cardOf(await page(), member.id);
    expect(card).toContain("nina.nouvelle@tevee.example.com");
    expect(card).toContain('data-etat="expiree"');
    expect(card).toContain("Renvoyer l'invitation");
    expect(await resend(member.id)).toEqual({
      status: "resent",
      message: "Nouvelle invitation créée\u00a0: l'ancien lien ne marche plus, le nouvel e-mail part dans la minute.",
    });
    expect(cardOf(await page(), member.id)).toContain('data-etat="en_attente"');
  });

  it("envoi d'e-mails non réglé : texte propre à l'équipe (pas de « Nouveau mot de passe initial », qui n'existe pas ici), pas de renvoi sur la carte", async () => {
    const member = await invitedMember({ expired: true });
    await smtp(false);
    const result = await changed(member.id, "nina.off@tevee.example.com");
    expect(result).toMatchObject({ needsInvitation: true, notices: "emailOff" });
    expect(linesOf(result, "fr")).toEqual([
      NEEDS_FR,
      "L'envoi d'e-mails n'est pas réglé\u00a0: aucun e-mail n'est parti et aucune invitation ne peut partir. Une fois l'envoi d'e-mails réglé, utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette page. Prévenez-la vous-même de sa nouvelle adresse.",
    ]);
    expect(linesOf(result, "en")).toEqual([
      NEEDS_EN,
      "Email sending is not set up: no email was sent and no invitation can go out. Once email sending is set up, use the “Send the invitation again” button on their account, on this page. Tell them about their new address yourself.",
    ]);
    const html = await page();
    // Pas de bouton « Nouveau mot de passe initial » sur la page Équipe : le texte n'en parle pas.
    expect(html).not.toContain("Nouveau mot de passe initial");
    const card = cardOf(html, member.id);
    expect(card).not.toContain(">Renvoyer l'invitation");
    expect(card).toContain("Renvoi de l'invitation impossible tant que l'envoi d'e-mails n'est pas réglé.");
    // Une fois l'envoi réglé : le bouton revient.
    await smtp(true);
    expect(cardOf(await page(), member.id)).toContain("Renvoyer l'invitation");
  });

  it("compte désactivé : il le reste ; le texte dit de le réactiver d'abord (envoi réglé ou non)", async () => {
    const member = await invitedMember({ expired: true });
    const { desactiverMembre, reactiverMembre } = await import("./actions");
    await act(() => desactiverMembre(form({ userId: member.id })));
    const result = await changed(member.id, "nina.desactivee@tevee.example.com");
    expect(result).toMatchObject({ needsInvitation: true, active: false });
    expect(linesOf(result, "fr")).toEqual([
      NEEDS_FR,
      "Le compte reste désactivé.",
      "Pour la lui envoyer, réactivez d'abord son compte («\u00a0Réactiver\u00a0»), puis utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette page.",
      "Un e-mail d'information part à l'ancienne et à la nouvelle adresse.",
    ]);
    expect(linesOf(result, "en")).toEqual([
      NEEDS_EN,
      "The account stays deactivated.",
      "To send it, first reactivate their account (“Reactivate”), then use the “Send the invitation again” button on their account, on this page.",
      "An information email goes to the old and the new address.",
    ]);
    const card = cardOf(await page(), member.id);
    expect(card).toContain("Réactiver");
    expect(card).not.toContain("Renvoyer l'invitation");

    await smtp(false);
    const off = await changed(member.id, "nina.desactivee2@tevee.example.com");
    expect(linesOf(off, "fr")).toEqual([
      NEEDS_FR,
      "Le compte reste désactivé.",
      "L'envoi d'e-mails n'est pas réglé\u00a0: aucun e-mail n'est parti et aucune invitation ne peut partir. Une fois l'envoi d'e-mails réglé, réactivez son compte («\u00a0Réactiver\u00a0»), puis utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette page. Prévenez-la vous-même de sa nouvelle adresse.",
    ]);
    expect(linesOf(off, "en")).toEqual([
      NEEDS_EN,
      "The account stays deactivated.",
      "Email sending is not set up: no email was sent and no invitation can go out. Once email sending is set up, reactivate their account (“Reactivate”), then use the “Send the invitation again” button on their account, on this page. Tell them about their new address yourself.",
    ]);

    // Réactivé, envoi réglé : le bouton apparaît et le renvoi marche.
    await smtp(true);
    await act(() => reactiverMembre(form({ userId: member.id })));
    expect(cardOf(await page(), member.id)).toContain("Renvoyer l'invitation");
    expect(await resend(member.id)).toMatchObject({ status: "resent" });
  });
});

describe("T199 — rien ne change dans les autres cas", () => {
  it("invitation encore valable : elle repart vers la nouvelle adresse (mêmes phrases qu'avant)", async () => {
    const member = await invitedMember({ expired: false });
    const result = await changed(member.id, "nina.bis@tevee.example.com");
    expect(result).toMatchObject({ needsInvitation: false, invitation: { emailSending: true } });
    expect(emailChangeLines(result, { team: true })).toEqual(emailChangeLines(result));
    expect(linesOf(result, "fr")[0]).toBe(
      "Elle n'avait pas encore accepté son invitation\u00a0: une nouvelle invitation part vers la nouvelle adresse, l'ancien lien ne marche plus.",
    );
    expect(cardOf(await page(), member.id)).toContain('data-etat="en_attente"');
  });

  it("membre avec mot de passe : déconnecté comme avant", async () => {
    await as("admin");
    const email = address();
    const { creerMembre } = await import("./actions");
    await act(() => creerMembre({ status: "idle" }, form({ nom: "Bob Équipe", email })));
    const bob = (await userByEmail(email))!;
    const result = await changed(bob.id, "bob.nouveau@tevee.example.com");
    expect(result).toMatchObject({ needsInvitation: false, invitation: null });
    expect(emailChangeLines(result, { team: true })).toEqual(emailChangeLines(result));
    expect(linesOf(result, "fr")[0]).toBe(
      "Cette personne a été déconnectée\u00a0: elle doit se reconnecter avec la nouvelle adresse. Son mot de passe ne change pas.",
    );
  });

  it("commerçant (fiche du client, sans `team`) : invitation expirée → mêmes phrases qu'avant T199 (plus, depuis T201, le renvoi au bouton de la fiche)", async () => {
    await as("admin");
    const { inviterUtilisateur } = await import("../gestion-actions");
    const email = `t199-commercant-${(n += 1)}@comptoir.example.com`;
    await act(() => inviterUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, nom: "Invité", email })));
    const guest = (await userByEmail(email))!;
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.userId, guest.id));
    const result = await changed(guest.id, `t199-commercant-${(n += 1)}@comptoir.example.com`);
    expect(emailChangeLines(result)).toEqual(["admin.emailChange.needsInvitation", "admin.emailChange.resendHint", "admin.emailChange.noticesQueued"]);
    await smtp(false);
    const off = await changed(guest.id, `t199-commercant-${(n += 1)}@comptoir.example.com`);
    expect(emailChangeLines(off)).toEqual(["admin.emailChange.needsInvitation", "admin.emailChange.needsInvitationEmailOff"]);
  });
});

describe("T199 — isolation", () => {
  it.each(["a", "admin dans l'espace de A"] as const)("%s : changement d'adresse d'un membre invité refusé (introuvable), rien ne change", async (who) => {
    const member = await invitedMember({ expired: true });
    await as(who);
    expect(await changeEmail(member.id, "pirate@example.com")).toBe("404");
    expect(await resend(member.id)).toBe("404");
    expect((await userByEmail(member.email))?.id).toBe(member.id);
    expect(await userByEmail("pirate@example.com")).toBeUndefined();
  });
});

describe("T199 — dates de la page « heure de Paris », autour des changements d'heure", () => {
  // Dernier dimanche de mars 2026 (29) et d'octobre 2026 (25), Europe/Paris.
  const CASES = [
    { iso: "2026-03-29T00:30:00.000Z", fr: "29/03/2026 01:30 (heure de Paris)", en: "Mar 29, 2026, 1:30\u00a0AM (Paris time)" },
    { iso: "2026-03-29T01:30:00.000Z", fr: "29/03/2026 03:30 (heure de Paris)", en: "Mar 29, 2026, 3:30\u00a0AM (Paris time)" },
    { iso: "2026-10-25T00:30:00.000Z", fr: "25/10/2026 02:30 (heure d'été, heure de Paris)", en: "Oct 25, 2026, 2:30\u00a0AM (summer time, Paris time)" },
    { iso: "2026-10-25T01:30:00.000Z", fr: "25/10/2026 02:30 (heure d'hiver, heure de Paris)", en: "Oct 25, 2026, 2:30\u00a0AM (winter time, Paris time)" },
    { iso: "2026-07-14T10:05:00.000Z", fr: "14/07/2026 12:05 (heure de Paris)", en: "Jul 14, 2026, 12:05\u00a0PM (Paris time)" },
  ];

  it.each(CASES)("dernière connexion et invitation créées à $iso : FR « $fr », EN « $en »", async ({ iso, fr, en }) => {
    const member = await invitedMember({ expired: false });
    await f.handle.db.update(invitations).set({ createdAt: new Date(iso) }).where(eq(invitations.userId, member.id));
    // Dernière connexion de l'admin connecté : la session la plus récente encore en base.
    await f.handle.db.update(sessions).set({ createdAt: new Date(iso) }).where(eq(sessions.userId, f.ids.admin));
    for (const [locale, expected] of [["fr", fr], ["en", en]] as const) {
      await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
      const html = await page();
      const own = cardOf(html, f.ids.admin);
      expect(shown(own)).toContain(`${locale === "fr" ? "Dernière connexion" : "Last sign-in"}${expected}`);
      expect(own).toContain(`<time dateTime="${iso}">`);
      const invited = cardOf(html, member.id);
      expect(shown(invited)).toContain(`${locale === "fr" ? "créée le" : "created on"} ${expected}`);
      expect(invited).toContain(`<time dateTime="${iso}">`);
      // « heure d'été / d'hiver » dite une seule fois par date, jamais deux parenthèses de suite.
      expect(shown(own) + shown(invited)).not.toMatch(/\) ?\(/);
    }
  });

  it("aucune connexion connue : texte inchangé, sans « heure de Paris »", async () => {
    const member = await invitedMember({ expired: false });
    const card = shown(cardOf(await page(), member.id));
    expect(card).toContain("Aucune connexion connue");
    expect(card).not.toContain("Aucune connexion connue (heure de Paris)");
  });
});
