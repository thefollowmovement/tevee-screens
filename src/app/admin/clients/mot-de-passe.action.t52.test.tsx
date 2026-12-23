// T52 — action « Nouveau mot de passe initial » et fiche du client : qui a le
// droit, formulaire forgé, langue, boutons présents ou absents, et mot de passe
// jamais écrit dans une sortie du serveur.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { accounts, auditLog, clients, sessions, users } from "@/server/db/schema";
import type { UserFormState } from "../gestion-actions";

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
let ip = 0;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});
beforeEach(async () => {
  const { db } = f.handle;
  state.headers = new Headers();
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr" });
  await storePasswordHash(db, f.ids.userA, await hashPassword(f.auth, PASSWORDS.a));
});
afterEach(() => vi.restoreAllMocks());

async function as(who: "anonyme" | "admin" | "a" | "admin dans l'espace de A") {
  if (who === "anonyme") return void (state.headers = new Headers());
  state.headers = await f.login(who === "a" ? "a" : "admin", `203.0.113.${(ip += 1) % 250}`);
  if (who !== "admin dans l'espace de A") return;
  const { getAuthService } = await import("@/server/auth/next");
  await getAuthService().openClientSpace((await getAuthService().getSession(state.headers))!, f.ids.A);
}
async function act(run: () => Promise<UserFormState>): Promise<UserFormState | string> {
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
const reset = async (values: Record<string, string>) => {
  const { renouvelerMotDePasse } = await actions();
  return act(() => renouvelerMotDePasse({ status: "idle" }, form(values)));
};
const secrets = async () => ({
  accounts: await f.handle.db.select({ u: accounts.userId, p: accounts.password }).from(accounts).orderBy(accounts.userId),
  audit: (await f.handle.db.select().from(auditLog)).filter((l) => l.action === "user.password_reset").length,
});
const signIn = (email: string, password: string) =>
  f.service.signIn({ email, password, ip: `203.0.113.${(ip += 1) % 250}` });
async function page(id: string): Promise<string> {
  const { default: Page } = await import("./[id]/page");
  return renderToStaticMarkup(
    (await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never)) as ReactElement,
  );
}

describe("T52 — action « Nouveau mot de passe initial »", () => {
  it.each([
    ["anonyme", "/connexion"],
    ["a", "404"],
    ["admin dans l'espace de A", "404"],
  ] as const)("%s : refusé (%s), rien ne change", async (who, outcome) => {
    await as(who);
    const before = await secrets();
    expect(await reset({ clientId: f.ids.A, userId: f.ids.userA })).toBe(outcome);
    expect(await secrets()).toEqual(before);
  });

  it("équipe Tevee : le mot de passe rendu est celui qui marche, il n'est écrit dans aucune sortie du serveur", async () => {
    await as("admin");
    const lines: unknown[][] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args));
    }
    const result = await reset({ clientId: f.ids.A, userId: f.ids.userA });
    if (typeof result === "string" || result.status !== "created") throw new Error("refusé");
    expect(result).toEqual({ status: "created", email: EMAILS.a, name: "Gérant A", initialPassword: expect.any(String) });
    expect(JSON.stringify(lines)).not.toContain(result.initialPassword);
    expect(await signIn(EMAILS.a, PASSWORDS.a)).toMatchObject({ ok: false });
    expect(await signIn(EMAILS.a, result.initialPassword)).toMatchObject({ ok: true });
    // La fiche, relue ensuite, ne le montre plus.
    expect(await page(f.ids.A)).not.toContain(result.initialPassword);
  });

  it("autre client, compte de l'équipe Tevee, champs absents : introuvable ; désactivé : refus clair, dans la langue de l'admin", async () => {
    await as("admin");
    const before = await secrets();
    const unknown = { status: "error", message: "Ce compte est introuvable. Rechargez la page." };
    for (const values of [
      { clientId: f.ids.A, userId: f.ids.userB },
      { clientId: f.ids.B, userId: f.ids.userA },
      { clientId: f.ids.A, userId: f.ids.admin },
      { userId: f.ids.userA },
      {},
    ] as Record<string, string>[]) {
      expect(await reset(values)).toEqual(unknown);
    }
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    const target = { clientId: f.ids.A, userId: f.ids.userA };
    expect(await reset(target)).toEqual({
      status: "error",
      message: "Cet utilisateur est désactivé. Réactivez d'abord son compte, puis changez le mot de passe.",
    });
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    expect(await reset(target)).toEqual({
      status: "error",
      message: "This user is deactivated. Reactivate the account first, then change the password.",
    });
    expect(await secrets()).toEqual(before);
  });
});

describe("T52 — fiche du client", () => {
  it("bouton pour un utilisateur actif ; absent s'il est désactivé, ou si le client l'est", async () => {
    await as("admin");
    const html = await page(f.ids.A);
    expect(html).toContain("Nouveau mot de passe initial");
    expect(html).toContain("Nouveau mot de passe pour Gérant A\u00a0?");
    expect(html).not.toContain("Nouveau mot de passe pour Gérant B\u00a0?");
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    expect(await page(f.ids.A)).not.toContain("Nouveau mot de passe initial");
    await f.handle.db.update(users).set({ active: true });
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await page(f.ids.A)).not.toContain("Nouveau mot de passe initial");
  });
});
