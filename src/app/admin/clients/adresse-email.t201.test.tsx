// T201 — « Modifier l'adresse e-mail », de bout en bout (page → action → moteur →
// garde → PGlite) :
// - le moteur distingue « invitation expirée » et « aucune invitation » (`neverInvited`) ;
// - la fiche d'un client et la page Équipe disent au formulaire si le compte a un mot de passe ;
// - après un changement sur une invitation expirée, un seul « Renvoyer l'invitation »
//   pour ce compte (celui de la fiche), encore là après un second changement ;
// - compte ou client désactivé : la fiche cache bien ces boutons (d'où « réactivez d'abord ») ;
// - isolation : un compte client ou un admin dans l'espace d'un client ne lit ni ne change rien.
// Aucune date fixe : les délais sont relatifs à l'heure de la base.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import { createAuthFixture, EMAILS, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { AccessDeniedError } from "@/server/auth/errors";
import { auditLog, clients, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import type { EmailChangeFormState, InviteFormState, ResendFormState } from "../gestion-actions";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  buttons: [] as Array<{ user: { id: string }; hasPassword?: boolean; own?: boolean }>,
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
// Le vrai bouton, dont on note les propriétés reçues de la page (fiche et page Équipe).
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

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t201-"));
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
const actions = () => import("../gestion-actions");
const change = async (userId: string, email: string) => {
  const { modifierAdresseEmail } = await actions();
  return act<EmailChangeFormState>(() => modifierAdresseEmail({ status: "idle" }, form({ userId, email })));
};
const resend = async (userId: string) => {
  const { renvoyerInvitation } = await actions();
  return act<ResendFormState>(() => renvoyerInvitation({ status: "idle" }, form({ clientId: f.ids.A, userId })));
};
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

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
/** Texte visible de la ligne d'un compte sur la fiche (jusqu'au formulaire « Nouvel utilisateur »). */
function rowOf(html: string, email: string): string {
  const row = html.split('data-testid="utilisateur"').find((p) => p.includes(email));
  if (!row) throw new Error(`compte ${email} absent de la fiche`);
  const end = row.indexOf('id="nouvel-utilisateur"');
  return visible(end === -1 ? row : row.slice(0, end));
}
const count = (text: string, part: string) => text.split(part).length - 1;

/** Invite une personne chez A (envoi réglé) : compte sans mot de passe, invitation en attente. */
async function invited() {
  const address = `t201-invite-${(n += 1)}@comptoir.example.com`;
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
/** Compte sans mot de passe et sans aucune invitation (base retouchée : le cas « jamais invité »). */
async function neverInvited() {
  const user = await invited();
  await f.handle.db.delete(invitations).where(eq(invitations.userId, user.id));
  return user;
}
const address = () => `t201-nouvelle-${(n += 1)}@example.com`;

describe("T201 — moteur et action : « invitation expirée » ≠ « aucune invitation »", () => {
  it("jamais invité : needsInvitation et neverInvited ; rien d'autre ne change dans la réponse", async () => {
    await as("admin");
    const user = await neverInvited();
    const email = address();
    expect(await change(user.id, email)).toEqual({
      status: "changed",
      userId: user.id,
      name: "Camille Invitée",
      email,
      active: true,
      own: false,
      invitation: null,
      needsInvitation: true,
      neverInvited: true,
      notices: "queued",
    });
    // Toujours pas d'invitation : le changement n'en crée pas.
    expect(await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id))).toEqual([]);
  });

  it("invitation expirée, encore valable, compte avec mot de passe : pas de neverInvited (réponse identique à avant T201)", async () => {
    await as("admin");
    const expired = await invited();
    await expire(expired.id);
    const a = await change(expired.id, address());
    expect(a).toMatchObject({ needsInvitation: true, invitation: null });
    expect(a).not.toHaveProperty("neverInvited");
    const pending = await invited();
    const b = await change(pending.id, address());
    expect(b).toMatchObject({ needsInvitation: false, invitation: { emailSending: true } });
    expect(b).not.toHaveProperty("neverInvited");
    const c = await change(f.ids.userA, address());
    expect(c).toMatchObject({ needsInvitation: false, invitation: null });
    expect(c).not.toHaveProperty("neverInvited");
  });

  it("invitation expirée puis adresse changée deux fois : toujours « expirée » (l'invitation d'origine compte), jamais « jamais invité »", async () => {
    await as("admin");
    const user = await invited();
    await expire(user.id);
    for (let i = 0; i < 2; i += 1) {
      const result = await change(user.id, address());
      expect(result).toMatchObject({ needsInvitation: true });
      expect(result).not.toHaveProperty("neverInvited");
    }
  });

  it("moteur : neverInvited vrai aussi pour un membre de l'équipe sans invitation (le message de l'équipe, lui, ne change pas)", async () => {
    const { getEmailChangeService, getTeamService } = await import("@/server/auth/next");
    const admin = { userId: f.ids.admin, role: "admin" as const, clientId: null };
    const { user } = await getTeamService().inviteMember(admin, { name: "Nina Équipe", email: address() });
    await f.handle.db.delete(invitations).where(eq(invitations.userId, user.id));
    expect(await getEmailChangeService().changeEmail(admin, { userId: user.id, email: address() })).toMatchObject({
      needsInvitation: true,
      neverInvited: true,
    });
  });
});

describe("T201 — les pages disent au formulaire si le compte a un mot de passe", () => {
  it("fiche d'un client : vrai pour un compte avec mot de passe, faux pour un invité (en attente, expiré ou jamais invité)", async () => {
    await as("admin");
    const pending = await invited();
    const expired = await invited();
    await expire(expired.id);
    const never = await neverInvited();
    await clientPage();
    const byUser = new Map(state.buttons.map((b) => [b.user.id, b.hasPassword]));
    expect(byUser.get(f.ids.userA)).toBe(true);
    expect(byUser.get(pending.id)).toBe(false);
    expect(byUser.get(expired.id)).toBe(false);
    expect(byUser.get(never.id)).toBe(false);
  });

  it("page Équipe : vrai pour l'admin connecté, faux pour un membre invité", async () => {
    await as("admin");
    const { getTeamService } = await import("@/server/auth/next");
    const { user } = await getTeamService().inviteMember(
      { userId: f.ids.admin, role: "admin", clientId: null },
      { name: "Nina Équipe", email: address() },
    );
    await teamPage();
    const byUser = new Map(state.buttons.map((b) => [b.user.id, b.hasPassword]));
    expect(byUser.get(f.ids.admin)).toBe(true);
    expect(byUser.get(user.id)).toBe(false);
  });
});

describe("T201 — un seul « Renvoyer l'invitation » pour ce compte sur la fiche", () => {
  it("invitation expirée, adresse changée deux fois : la fiche garde UN bouton de renvoi (le sien), qui marche vers la dernière adresse", async () => {
    await as("admin");
    const user = await invited();
    await expire(user.id);
    const first = address();
    expect(await change(user.id, first)).toMatchObject({ status: "changed", needsInvitation: true });
    let row = rowOf(await clientPage(), first);
    expect(count(row, "Renvoyer l'invitation"), row).toBe(1);
    const second = address();
    expect(await change(user.id, second)).toMatchObject({ status: "changed", needsInvitation: true });
    row = rowOf(await clientPage(), second);
    expect(count(row, "Renvoyer l'invitation"), row).toBe(1);
    expect(await resend(user.id)).toMatchObject({ status: "resent" });
    const [latest] = await f.handle.db
      .select({ email: users.email })
      .from(invitations)
      .innerJoin(users, eq(users.id, invitations.userId))
      .where(sql`${invitations.userId} = ${user.id} and ${invitations.replacedAt} is null and ${invitations.expiresAt} > now()`);
    expect(latest?.email).toBe(second);
    // Renvoyée : le bouton reste (une autre adresse, un autre renvoi restent possibles).
    expect(count(rowOf(await clientPage(), second), "Renvoyer l'invitation")).toBe(1);
  });

  it("compte désactivé, ou client désactivé : la fiche ne montre ni « Renvoyer l'invitation » ni « Nouveau mot de passe initial » pour ce compte (d'où « réactivez d'abord »)", async () => {
    await as("admin");
    const user = await invited();
    await expire(user.id);
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
    const email = address();
    expect(await change(user.id, email)).toMatchObject({ status: "changed", active: false, needsInvitation: true });
    let row = rowOf(await clientPage(), email);
    expect(row).not.toContain("Renvoyer l'invitation");
    expect(row).not.toContain("Nouveau mot de passe initial");
    await f.handle.db.update(users).set({ active: true }).where(eq(users.id, user.id));
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    row = rowOf(await clientPage(), email);
    expect(row).not.toContain("Renvoyer l'invitation");
    expect(row).not.toContain("Nouveau mot de passe initial");
  });

  it("jamais invité : pas de « Renvoyer l'invitation » (il n'y a rien à renvoyer), « Nouveau mot de passe initial » bien là", async () => {
    await as("admin");
    const user = await neverInvited();
    const email = address();
    expect(await change(user.id, email)).toMatchObject({ status: "changed", neverInvited: true });
    const row = rowOf(await clientPage(), email);
    expect(row).not.toContain("Renvoyer l'invitation");
    expect(row).toContain("Nouveau mot de passe initial");
  });
});

describe("T201 — isolation", () => {
  it.each(["a", "admin dans l'espace de A"] as const)(
    "%s : changer l'adresse d'un compte jamais invité est refusé (404), rien ne change",
    async (who) => {
      await as("admin");
      const user = await neverInvited();
      await as(who);
      expect(await change(user.id, "pirate@example.com")).toBe("404");
      const [row] = await f.handle.db.select({ email: users.email }).from(users).where(eq(users.id, user.id));
      expect(row?.email).toBe(user.email);
      expect((await f.handle.db.select().from(auditLog)).filter((l) => l.action === "user.email_change")).toEqual([]);
    },
  );

  it("qui a un mot de passe (lecture de la garde) : refusé à un compte client, à un gérant et à un admin dans l'espace d'un client", async () => {
    const repo = createDataAccess(f.handle.db).users;
    const refused = [
      { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A },
      { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A, restaurantIds: [] as string[] },
      { userId: f.ids.userB, role: "client" as const, clientId: f.ids.B },
      { userId: f.ids.admin, role: "admin" as const, clientId: null, actingAsClientId: f.ids.A },
    ];
    for (const ctx of refused) {
      await expect(repo.withPasswordOf(ctx, f.ids.A), JSON.stringify(ctx)).rejects.toBeInstanceOf(AccessDeniedError);
    }
    // Admin hors espace : seulement les comptes de CE client.
    const a = await repo.withPasswordOf({ userId: f.ids.admin, role: "admin", clientId: null }, f.ids.A);
    expect(a.has(f.ids.userA)).toBe(true);
    expect(a.has(f.ids.userB)).toBe(false);
    expect(a.has(f.ids.admin)).toBe(false);
  });
});
