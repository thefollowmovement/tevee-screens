// T151b — « Modifier l'adresse e-mail » depuis l'administration (interface) :
// action serveur (qui a le droit, adresse prise / invalide / inchangée, compte
// désactivé, son propre compte avec le mot de passe actuel, invité dont
// l'invitation attend ou a expiré, envoi d'e-mails réglé ou non, FR + EN),
// fiche du client (un bouton par compte) et « Mon compte » sur /admin. De bout
// en bout : page → action → moteur T151a → garde → session better-auth → PGlite.
// Aucune date fixe : les délais sont relatifs à l'heure de la base.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { buildEmailChangeEmail } from "@/worker/email-change-email";
import type { EmailChangeFormState, InviteFormState, ResendFormState } from "../gestion-actions";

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
  usePathname: () => "/admin",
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
const nextIp = () => `203.0.113.${((ip += 1) % 250) + 1}`;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t151b-"));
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
  await db.update(users).set({ email: EMAILS.b }).where(eq(users.id, f.ids.userB));
  await smtp(true);
});
afterEach(() => vi.restoreAllMocks());

async function smtp(enabled: boolean) {
  await f.handle.db.delete(serviceState);
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: enabled });
}
async function as(who: "anonyme" | "admin" | "a" | "admin dans l'espace de A") {
  if (who === "anonyme") return void (state.headers = new Headers());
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
const actions = () => import("../gestion-actions");
const change = async (values: Record<string, string>) => {
  const { modifierAdresseEmail } = await actions();
  return act<EmailChangeFormState>(() => modifierAdresseEmail({ status: "idle" }, form(values)));
};
const resend = async (values: Record<string, string>) => {
  const { renvoyerInvitation } = await actions();
  return act<ResendFormState>(() => renvoyerInvitation({ status: "idle" }, form(values)));
};
async function emailOf(userId: string) {
  const [row] = await f.handle.db.select({ email: users.email, active: users.active }).from(users).where(eq(users.id, userId));
  return row!;
}
async function sessionCount(userId: string) {
  return (await f.handle.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId))).length;
}
const changeAudits = async () => (await f.handle.db.select().from(auditLog)).filter((l) => l.action === "user.email_change");
const signIn = (email: string, password: string) => f.service.signIn({ email, password, ip: nextIp() });
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

async function clientPage(id: string): Promise<string> {
  const { default: Page } = await import("./[id]/page");
  return decode(
    renderToStaticMarkup((await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never)) as ReactElement),
  );
}
async function adminHome(): Promise<string> {
  const { default: Page } = await import("../page");
  return decode(renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement));
}
const render = async (run: () => Promise<string>) => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
};

/** Invite (envoi réglé) une personne chez A : compte sans mot de passe, invitation en attente. */
async function invited() {
  const address = `invite-${(n += 1)}@comptoir.example.com`;
  const { inviterUtilisateur } = await actions();
  const result = await act<InviteFormState>(() =>
    inviterUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, nom: "Camille Invitée", email: address })),
  );
  if (typeof result === "string" || result.status !== "invited") throw new Error(`refusé : ${JSON.stringify(result)}`);
  const [user] = await f.handle.db.select().from(users).where(eq(users.email, address));
  return user!;
}
async function expire(userId: string) {
  await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.userId, userId));
}
async function openInvitations(userId: string) {
  return f.handle.db
    .select()
    .from(invitations)
    .where(and(eq(invitations.userId, userId), isNull(invitations.replacedAt), isNull(invitations.usedAt)));
}

const CHANGED_A = {
  status: "changed",
  userId: "",
  name: "Gérant A",
  email: "nouveau.gerant@comptoir.example.com",
  active: true,
  own: false,
  invitation: null,
  needsInvitation: false,
  notices: "queued",
} as const;

describe("T151b — action « Modifier l'adresse e-mail » : compte d'un client", () => {
  it("réussite : adresse nettoyée, enregistrée, sessions de la personne fermées, connexion avec la nouvelle seulement, fiche à jour", async () => {
    await f.login("a", nextIp());
    expect(await sessionCount(f.ids.userA)).toBe(1);
    await as("admin");
    const result = await change({ userId: f.ids.userA, email: "  Nouveau.Gerant@Comptoir.Example.com " });
    expect(result).toEqual({ ...CHANGED_A, userId: f.ids.userA });
    expect(await emailOf(f.ids.userA)).toEqual({ email: "nouveau.gerant@comptoir.example.com", active: true });
    expect(await sessionCount(f.ids.userA)).toBe(0);
    expect(state.revalidated).toEqual([`/admin/clients/${f.ids.A}`]);
    expect((await signIn("nouveau.gerant@comptoir.example.com", PASSWORDS.a)).ok).toBe(true);
    expect((await signIn(EMAILS.a, PASSWORDS.a)).ok).toBe(false);
    // Session de l'admin intacte ; la fiche montre la nouvelle adresse.
    const html = await clientPage(f.ids.A);
    expect(html).toContain("nouveau.gerant@comptoir.example.com");
    // L'ancienne adresse n'est plus nulle part (« gerant@… » seul, pas dans « nouveau.gerant@… »).
    expect(html).not.toMatch(/(?<![.\w])gerant@comptoir\.example\.com/);
    expect(await changeAudits()).toHaveLength(1);
  });

  it("envoi d'e-mails pas réglé : le changement passe, la réponse le dit (aucune information en file)", async () => {
    await smtp(false);
    await as("admin");
    expect(await change({ userId: f.ids.userA, email: "nouveau.gerant@comptoir.example.com" })).toEqual({
      ...CHANGED_A,
      userId: f.ids.userA,
      notices: "emailOff",
    });
    expect(await f.handle.db.select().from(emailChangeNotices)).toEqual([]);
  });

  it("refus clairs, reliés au champ de l'adresse, rien ne change : prise (autre casse, autre client ou admin), invalide, inchangée, introuvable", async () => {
    await as("admin");
    const cases: [Record<string, string>, string][] = [
      [{ userId: f.ids.userA, email: EMAILS.b.toUpperCase() }, "Cette adresse e-mail est déjà utilisée par un autre compte."],
      [{ userId: f.ids.userA, email: ` ${EMAILS.admin.replace("admin", "ADMIN")} ` }, "Cette adresse e-mail est déjà utilisée par un autre compte."],
      [{ userId: f.ids.userA, email: "pas-une-adresse" }, "Cette adresse e-mail n'est pas valide\u00a0: vérifiez-la, puis réessayez."],
      [{ userId: f.ids.userA, email: "" }, "Cette adresse e-mail n'est pas valide\u00a0: vérifiez-la, puis réessayez."],
      [{ userId: f.ids.userA, email: ` ${EMAILS.a.toUpperCase()} ` }, "C'est déjà l'adresse e-mail de ce compte\u00a0: rien n'a été changé."],
      [{ userId: "00000000-0000-4000-8000-000000000000", email: "x@example.com" }, "Ce compte est introuvable. Rechargez la page."],
      [{ email: "x@example.com" }, "Ce compte est introuvable. Rechargez la page."],
    ];
    for (const [values, message] of cases) {
      expect(await change(values), JSON.stringify(values)).toEqual({ status: "error", message, field: "email" });
    }
    expect(await emailOf(f.ids.userA)).toEqual({ email: EMAILS.a, active: true });
    expect(await changeAudits()).toEqual([]);
  });

  it("compte désactivé : changement permis, il reste désactivé (la réponse le dit)", async () => {
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    await as("admin");
    expect(await change({ userId: f.ids.userA, email: "nouveau.gerant@comptoir.example.com" })).toEqual({
      ...CHANGED_A,
      userId: f.ids.userA,
      active: false,
    });
    expect(await emailOf(f.ids.userA)).toEqual({ email: "nouveau.gerant@comptoir.example.com", active: false });
  });

  it.each([
    ["anonyme", "/connexion"],
    ["a", "404"],
    ["admin dans l'espace de A", "404"],
  ] as const)("%s : refusé (%s), aucun compte ne change (ni celui de A, ni celui d'un autre client, ni le sien)", async (who, outcome) => {
    await as(who);
    for (const values of [
      { userId: f.ids.userA, email: "pirate@example.com" } as Record<string, string>,
      { userId: f.ids.userB, email: "pirate2@example.com" },
      { userId: f.ids.admin, email: "pirate3@example.com", motDePasseActuel: PASSWORDS.admin },
      { userId: f.ids.userA, email: "pirate4@example.com", motDePasseActuel: PASSWORDS.a },
    ]) {
      expect(await change(values)).toBe(outcome);
    }
    expect(await emailOf(f.ids.userA)).toEqual({ email: EMAILS.a, active: true });
    expect(await emailOf(f.ids.userB)).toEqual({ email: EMAILS.b, active: true });
    expect(await emailOf(f.ids.admin)).toEqual({ email: EMAILS.admin, active: true });
    expect(await changeAudits()).toEqual([]);
  });

  it("admin en anglais : refus en anglais", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await as("admin");
    expect(await change({ userId: f.ids.userA, email: EMAILS.b.toUpperCase() })).toEqual({
      status: "error",
      message: "This email address is already used by another account.",
      field: "email",
    });
  });
});

describe("T151b — son propre compte (mot de passe actuel)", () => {
  it("mot de passe absent ou faux : refus relié au champ du mot de passe, rien ne change", async () => {
    await as("admin");
    expect(await change({ userId: f.ids.admin, email: "moi@tevee.example.com" })).toEqual({
      status: "error",
      message: "Pour changer l'adresse e-mail de votre propre compte, indiquez votre mot de passe actuel.",
      field: "password",
    });
    expect(await change({ userId: f.ids.admin, email: "moi@tevee.example.com", motDePasseActuel: "pas-le-bon-mot-de-passe" })).toEqual({
      status: "error",
      message: "Ce n'est pas votre mot de passe actuel\u00a0: l'adresse e-mail n'a pas été changée.",
      field: "password",
    });
    expect(await emailOf(f.ids.admin)).toEqual({ email: EMAILS.admin, active: true });
    expect(await changeAudits()).toEqual([]);
  });

  it("bon mot de passe : adresse changée, la session en cours reste ouverte, les autres sont fermées", async () => {
    const other = await f.login("admin", nextIp());
    await as("admin");
    const { getAuthService } = await import("@/server/auth/next");
    const current = (await getAuthService().getSession(state.headers))!;
    const result = await change({ userId: f.ids.admin, email: "Moi@Tevee.Example.com", motDePasseActuel: PASSWORDS.admin });
    expect(result).toEqual({
      status: "changed",
      userId: f.ids.admin,
      name: "Admin Tevee",
      email: "moi@tevee.example.com",
      active: true,
          own: true,
      invitation: null,
      needsInvitation: false,
      notices: "queued",
    });
    expect(state.revalidated).toEqual(["/admin", "/admin/equipe"]);
    expect((await getAuthService().getSession(state.headers))?.sessionId).toBe(current.sessionId);
    expect(await getAuthService().getSession(other)).toBeNull();
    expect(await sessionCount(f.ids.admin)).toBe(1);
    expect((await signIn("moi@tevee.example.com", PASSWORDS.admin)).ok).toBe(true);
    expect((await signIn(EMAILS.admin, PASSWORDS.admin)).ok).toBe(false);
    // « Mon compte » montre la nouvelle adresse.
    expect(visible(await adminHome())).toContain("Vous vous connectez avec l'adresse moi@tevee.example.com.");
  });

  it("depuis la fiche d'un client, un champ forgé ne contourne rien : sans mot de passe, son propre compte reste refusé", async () => {
    await as("admin");
    expect(await change({ userId: f.ids.admin, email: "forge@tevee.example.com", motDePasseActuel: "" })).toMatchObject({
      status: "error",
      field: "password",
    });
    expect(await emailOf(f.ids.admin)).toEqual({ email: EMAILS.admin, active: true });
  });
});

describe("T151b — compte invité (sans mot de passe)", () => {
  it("invitation en attente, envoi réglé : une nouvelle invitation part vers la nouvelle adresse", async () => {
    await as("admin");
    const user = await invited();
    const result = await change({ userId: user.id, email: "camille@comptoir.example.com" });
    expect(result).toMatchObject({ status: "changed", invitation: { emailSending: true }, needsInvitation: false, notices: "queued" });
    const open = await openInvitations(user.id);
    expect(open).toHaveLength(1);
  });

  it("invitation en attente, envoi PAS réglé : la réponse dit que l'invitation attend", async () => {
    await as("admin");
    const user = await invited();
    await smtp(false);
    expect(await change({ userId: user.id, email: "camille@comptoir.example.com" })).toMatchObject({
      status: "changed",
      invitation: { emailSending: false },
      needsInvitation: false,
      notices: "emailOff",
    });
  });

  it("invitation expirée, envoi réglé : changement permis, « il faut une nouvelle invitation » ; le renvoi part vers la nouvelle adresse", async () => {
    await as("admin");
    const user = await invited();
    await expire(user.id);
    const result = await change({ userId: user.id, email: "camille@comptoir.example.com" });
    expect(result).toMatchObject({ status: "changed", invitation: null, needsInvitation: true, notices: "queued" });
    expect(await openInvitations(user.id).then((rows) => rows.filter((r) => r.expiresAt > new Date()))).toEqual([]);
    // L'information à la nouvelle adresse est celle d'un compte sans mot de passe.
    const rows = await f.handle.db.select().from(emailChangeNotices).where(eq(emailChangeNotices.userId, user.id));
    expect(rows.map((r) => [r.kind, r.hasPassword]).sort()).toEqual([
      ["new", false],
      ["old", false],
    ]);
    // « Renvoyer l'invitation » (action T107b1 existante) : nouvelle invitation, vers la nouvelle adresse.
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toMatchObject({ status: "resent" });
    const open = (await openInvitations(user.id)).filter((r) => r.expiresAt > new Date());
    expect(open).toHaveLength(1);
    expect((await emailOf(user.id)).email).toBe("camille@comptoir.example.com");
  });

  it("invitation expirée, envoi PAS réglé : la réponse le dit (pas de renvoi possible)", async () => {
    await as("admin");
    const user = await invited();
    await expire(user.id);
    await smtp(false);
    expect(await change({ userId: user.id, email: "camille@comptoir.example.com" })).toMatchObject({
      status: "changed",
      invitation: null,
      needsInvitation: true,
      notices: "emailOff",
    });
  });

  it("invitation acceptée : compte ordinaire (pas de nouvelle invitation demandée)", async () => {
    await as("admin");
    const user = await invited();
    await f.handle.db.update(invitations).set({ usedAt: sql`now()` }).where(eq(invitations.userId, user.id));
    const { hashPassword, storePasswordHash } = await import("@/server/auth/passwords");
    await storePasswordHash(f.handle.db, user.id, await hashPassword(f.auth, "mot-de-passe-choisi-solide"));
    expect(await change({ userId: user.id, email: "camille@comptoir.example.com" })).toMatchObject({
      status: "changed",
      invitation: null,
      needsInvitation: false,
    });
  });
});

describe("T151b — e-mail d'information à la nouvelle adresse d'un compte sans mot de passe", () => {
  it("ne dit plus « c'est avec elle que vous vous connectez » : il faut d'abord une nouvelle invitation (FR, EN)", () => {
    const fr = buildEmailChangeEmail({ locale: "fr", kind: "new", name: "Camille", email: "camille@example.com", hasPassword: false });
    expect(fr.text).toContain(
      "L'équipe Tevee a enregistré cette adresse (camille@example.com) pour votre compte Tevee Screens. Votre compte n'est pas encore activé\u00a0: pour vous connecter, il vous faut une nouvelle invitation de l'équipe Tevee.",
    );
    expect(fr.text + fr.html).not.toMatch(/désormais avec elle|mot de passe|https?:|href=/i);
    expect(fr.html).toContain("pour vous connecter, il vous faut une nouvelle invitation");
    const en = buildEmailChangeEmail({ locale: "en", kind: "new", name: "Camille", email: "camille@example.com", hasPassword: false });
    expect(en.text).toContain(
      "The Tevee team has saved this address (camille@example.com) for your Tevee Screens account. Your account is not activated yet: to sign in, you need a new invitation from the Tevee team.",
    );
    expect(en.text + en.html).not.toMatch(/from now on|password|https?:|href=/i);
  });

  it("témoins inchangés : compte avec mot de passe, et e-mail à l'ancienne adresse", () => {
    const withPassword = buildEmailChangeEmail({ locale: "fr", kind: "new", name: "A", email: "a@example.com" });
    expect(withPassword.text).toContain("c'est désormais avec elle que vous vous connectez.");
    expect(withPassword.text).toContain("Le mot de passe du compte ne change pas.");
    const old = buildEmailChangeEmail({ locale: "fr", kind: "old", name: "A", email: "a@example.com", hasPassword: false });
    expect(old.text).toContain("Cette adresse-ci ne sert plus pour vous connecter.");
    expect(old.text).not.toContain("nouvelle invitation");
  });
});

describe("T151b — pages", () => {
  it("fiche d'un client : un bouton « Modifier l'adresse e-mail » par compte, désactivé compris, nommé pour les lecteurs d'écran", async () => {
    await as("admin");
    const second = await f.service.createClientUser({ userId: f.ids.admin, role: "admin", clientId: null }, {
      clientId: f.ids.A,
      email: "second@comptoir.example.com",
      name: "Second Compte",
    });
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, second.user.id));
    const html = await clientPage(f.ids.A);
    const buttons = [...html.matchAll(/Modifier l'adresse e-mail<span class="sr-only">([^<]*)<\/span>/g)].map((m) => m[1]);
    expect(buttons.sort()).toEqual(["\u00a0: Gérant A", "\u00a0: Second Compte"]);
    expect(html).not.toContain("Gérant B");
    // Rien n'est montré du formulaire tant qu'il n'est pas ouvert (ni champ, ni mot de passe).
    expect(html).not.toContain('name="motDePasseActuel"');
    expect(html).toContain('aria-expanded="false"');
  });

  it("fiche d'un client en anglais", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await as("admin");
    const html = await clientPage(f.ids.A);
    expect(html).toContain("Change email address");
    expect(html).not.toContain("Modifier l'adresse e-mail");
  });

  it("/admin : section « Mon compte » avec l'adresse de l'admin et le bouton (FR, EN)", async () => {
    await as("admin");
    const html = await adminHome();
    expect(html).toContain('data-testid="mon-compte"');
    expect(visible(html)).toContain(`Mon compte Vous vous connectez avec l'adresse ${EMAILS.admin}. Modifier l'adresse e-mail`);
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    const english = visible(await adminHome());
    expect(english).toContain(`My account You sign in with the address ${EMAILS.admin}. Change email address`);
  });

  it.each([
    ["anonyme", "→ /connexion"],
    ["a", "404"],
    ["admin dans l'espace de A", "→ /ecrans"],
  ] as const)("%s : ni la fiche ni « Mon compte » (%s)", async (who, outcome) => {
    await as(who);
    expect(await render(() => clientPage(f.ids.A))).toBe(outcome);
    expect(await render(() => adminHome())).toBe(outcome);
  });
});
