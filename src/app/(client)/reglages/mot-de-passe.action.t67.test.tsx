// T67, partie B : page des réglages et action « Changer mon mot de passe » :
// qui voit le formulaire, refus, et aucun mot de passe dans une réponse.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { accounts, sessions, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`→ ${url}`);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/reglages",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const NEW = "nouveau-mot-de-passe-7";
let f: AuthFixture;
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(() => f.close());
beforeEach(async () => {
  const { db } = f.handle;
  await db.delete(sessions);
  await db.update(users).set({ active: true, locale: "fr", limitedToRestaurants: false });
  await storePasswordHash(db, f.ids.userA, await hashPassword(f.auth, PASSWORDS.a));
  state.headers = await f.login("a");
});

async function asAdminInA() {
  state.headers = await f.login("admin");
  const { getAuthService } = await import("@/server/auth/next");
  await getAuthService().openClientSpace((await getAuthService().getSession(state.headers))!, f.ids.A);
}
async function page() {
  const Page = (await import("./page")).default;
  return renderToStaticMarkup((await Page()) as ReactElement);
}
async function submit(current: string, values: Record<string, string> = {}) {
  const { changerMotDePasse } = await import("./actions");
  const fd = new FormData();
  const all = { espaceClientId: f.ids.A, motDePasseActuel: current, nouveauMotDePasse: NEW, confirmation: NEW, ...values };
  for (const [k, v] of Object.entries(all)) fd.set(k, v);
  return changerMotDePasse({ status: "idle" }, fd).catch((e: Error) => e.message);
}
const passwordRows = () =>
  f.handle.db.select({ u: accounts.userId, p: accounts.password }).from(accounts).orderBy(accounts.userId);

it("formulaire visible pour le commerçant et le gérant limité, en français et en anglais", async () => {
  expect(await page()).toContain("Changer mon mot de passe");
  await f.handle.db.update(users).set({ limitedToRestaurants: true, locale: "en" }).where(eq(users.id, f.ids.userA));
  const html = await page();
  expect(html).toContain('data-testid="reglage-mot-de-passe"');
  expect(html).toContain("Change my password");
  expect(html).not.toMatch(/mot de passe/i);
});

it("équipe Tevee dans l'espace d'un client : pas de formulaire, et l'action refuse", async () => {
  await asAdminInA();
  const html = await page();
  expect(html).toContain('data-testid="reglage-langue"');
  expect(html).not.toContain("mot-de-passe");
  const before = await passwordRows();
  expect(await submit(PASSWORDS.admin)).toEqual({
    status: "error",
    field: null,
    message: "Vous n'avez pas accès à cette action.",
  });
  expect(await passwordRows()).toEqual(before);
});

it("refus puis succès : aucun mot de passe dans les réponses ; un identifiant forgé est ignoré", async () => {
  const others = async () => (await passwordRows()).filter((r) => r.u !== f.ids.userA);
  const before = await others();
  const wrong = await submit("pas-le-bon-mot-de-passe");
  expect(wrong).toMatchObject({ status: "error", field: "current" });
  expect(JSON.stringify(wrong)).not.toContain("pas-le-bon");
  expect(await submit(PASSWORDS.a, { userId: f.ids.userB, id: f.ids.userB, email: EMAILS.b })).toEqual({
    status: "ok",
    message: "Mot de passe changé. Vos autres appareils ont été déconnectés.",
  });
  expect(await others()).toEqual(before);
  const signIn = (password: string) => f.service.signIn({ email: EMAILS.a, password, ip: "203.0.113.77" });
  expect((await signIn(PASSWORDS.a)).ok).toBe(false);
  expect((await signIn(NEW)).ok).toBe(true);
});

it("autre espace dans un autre onglet, compte désactivé ou pas connecté : refusé, rien ne change", async () => {
  const before = await passwordRows();
  expect(await submit(PASSWORDS.a, { espaceClientId: f.ids.B })).toMatchObject({ status: "error", field: null });
  await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
  expect(await submit(PASSWORDS.a)).toBe("→ /connexion");
  state.headers = new Headers();
  expect(await submit(PASSWORDS.a)).toBe("→ /connexion");
  expect(await passwordRows()).toEqual(before);
});
