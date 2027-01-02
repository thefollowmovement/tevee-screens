// QA T52 — action et fiche du client avec de vraies sessions : compte gérant,
// admin désactivé, formulaires forgés, noms hostiles, un bouton par utilisateur
// actif, aucun cookie posé, journal de l'équipe Tevee lisible et sans mot de passe.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
// @ts-expect-error -- jsdom sans types installés ; sert seulement à lire le HTML produit.
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { accounts, auditLog, clients, restaurants, sessions, users } from "@/server/db/schema";
import type { UserFormState } from "../gestion-actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown, cookies: [] as unknown[] }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({
    get: () => undefined,
    set: (...args: unknown[]) => void state.cookies.push(args),
    delete: (...args: unknown[]) => void state.cookies.push(args),
  }),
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
const nextIp = () => `203.0.113.${(ip += 1) % 250}`;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(() => f.close());
beforeEach(async () => {
  const { db } = f.handle;
  state.headers = new Headers();
  state.cookies.length = 0;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr" });
  await db.update(users).set({ name: "Gérant A" }).where(eq(users.id, f.ids.userA));
  await storePasswordHash(db, f.ids.userA, await hashPassword(f.auth, PASSWORDS.a));
});

async function reset(data: FormData): Promise<UserFormState | string> {
  const { renouvelerMotDePasse } = await import("../gestion-actions");
  try {
    return await renouvelerMotDePasse({ status: "idle" }, data);
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
/** Formulaire avec des champs répétés ou des fichiers, dans l'ordre donné. */
function form(...entries: [string, string | File][]): FormData {
  const data = new FormData();
  for (const [name, value] of entries) data.append(name, value);
  return data;
}
const target = () => form(["clientId", f.ids.A], ["userId", f.ids.userA]);
const passwords = () => f.handle.db.select({ u: accounts.userId, p: accounts.password }).from(accounts).orderBy(accounts.userId);
const resets = async () => (await f.handle.db.select().from(auditLog)).filter((l) => l.action === "user.password_reset");
async function render(load: () => Promise<{ default: unknown }>, params: object = {}): Promise<{ html: string; document: Document }> {
  const { default: Page } = (await load()) as { default: (props: never) => Promise<ReactElement> };
  const html = renderToStaticMarkup(await Page({ params: Promise.resolve(params), searchParams: Promise.resolve({}) } as never));
  return { html, document: new JSDOM(html).window.document };
}
const clientPage = (id = f.ids.A) => render(() => import("./[id]/page"), { id });

describe("QA T52 — action : qui a le droit", () => {
  it("compte gérant et gérant d'un autre client : 404 ; admin désactivé entre-temps : connexion ; rien ne change", async () => {
    const { db } = f.handle;
    const [restaurant] = await db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.A));
    const manager = await f.service.createClientUser(
      { userId: f.ids.admin, role: "admin", clientId: null },
      { clientId: f.ids.A, email: "limite@example.com", name: "Limité", restaurantIds: [restaurant!.id] },
    );
    const signedIn = await f.service.signIn({ email: "limite@example.com", password: manager.initialPassword, ip: nextIp() });
    if (!signedIn.ok) throw new Error("connexion refusée");
    const before = await passwords();
    state.headers = requestHeadersFrom(signedIn.headers);
    expect(await reset(target())).toBe("404");
    expect(await reset(form(["clientId", f.ids.A], ["userId", manager.user.id]))).toBe("404");
    state.headers = await f.login("b", nextIp());
    expect(await reset(target())).toBe("404");
    expect(await reset(form())).toBe("404");
    state.headers = await f.login("admin", nextIp());
    await db.update(users).set({ active: false }).where(eq(users.id, f.ids.admin));
    expect(await reset(target())).toBe("/connexion");
    expect(await passwords()).toEqual(before);
    expect(await resets()).toEqual([]);
    await db.delete(users).where(eq(users.id, manager.user.id));
  });

  it("formulaire forgé (fichier, très long, vide) : message simple ; champ répété : le premier compte, jamais deux comptes changés", async () => {
    state.headers = await f.login("admin", nextIp());
    const before = await passwords();
    const { A, B, userA, userB } = f.ids;
    const file = new File([userA], "utilisateur.txt");
    for (const data of [
      form(["clientId", A], ["userId", ""]),
      form(["clientId", ""], ["userId", userA]),
      form(["clientId", A], ["userId", file]),
      form(["clientId", A], ["userId", "x".repeat(50_000)]),
      form(["clientId", A], ["userId[]", userA]),
      form(["clientId", A], ["userId", `${userA},${userB}`]),
      form(["clientId", A], ["userId", userB], ["userId", userA]),
      form(["clientId", B], ["clientId", A], ["userId", userA]),
    ]) {
      expect(await reset(data)).toEqual({ status: "error", message: "Ce compte est introuvable. Rechargez la page." });
    }
    expect(await passwords()).toEqual(before);
    expect(await reset(form(["clientId", A], ["userId", userA], ["userId", userB]))).toMatchObject({ status: "created", email: EMAILS.a });
    const after = await passwords();
    expect(after.filter((row) => row.u !== userA)).toEqual(before.filter((row) => row.u !== userA));
    expect(await resets()).toHaveLength(1);
  });

  it("réussite : aucun cookie posé, l'admin reste connecté ; le journal affiché dit qui et quoi, sans mot de passe ni empreinte", async () => {
    const { db } = f.handle;
    state.headers = await f.login("admin", nextIp());
    const result = await reset(target());
    if (typeof result === "string" || result.status !== "created") throw new Error("refusé");
    expect(state.cookies).toEqual([]);
    expect((await f.service.getSession(state.headers))?.user.id).toBe(f.ids.admin);
    const hash = (await passwords()).find((row) => row.u === f.ids.userA)!.p!;
    for (const [locale, label] of [
      ["fr", "Mot de passe changé"],
      ["en", "Password changed"],
    ] as const) {
      await db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
      const { html, document } = await render(() => import("../journal/page"));
      const line = [...document.querySelectorAll("main li, main tr, li, tr")].find((el) => el.textContent?.includes(label));
      expect(line?.textContent, locale).toContain(EMAILS.a);
      expect(html).not.toContain(result.initialPassword);
      expect(html).not.toContain(hash);
    }
  });
});

describe("QA T52 — fiche du client", () => {
  it("un bouton par utilisateur actif, avec SES identifiants ; aucun pour le compte désactivé", async () => {
    const { db } = f.handle;
    const [off, other] = await db
      .insert(users)
      .values([
        { email: "parti@example.com", name: "Parti", role: "client", clientId: f.ids.A, active: false },
        { email: "gerant@comptoir2.example.com", name: "Gérant A", role: "client", clientId: f.ids.A },
      ])
      .returning();
    state.headers = await f.login("admin", nextIp());
    const { document } = await clientPage();
    const rows = [...document.querySelectorAll('[data-testid="utilisateur"]')];
    expect(rows).toHaveLength(3);
    const ids = [];
    for (const row of rows) {
      const dialog = [...row.querySelectorAll("dialog")].find((d) => d.textContent?.includes("Nouveau mot de passe pour"));
      const button = [...row.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Nouveau mot de passe initial"));
      if (row.textContent?.includes("parti@example.com")) {
        expect(dialog).toBeUndefined();
        expect(button).toBeUndefined();
        continue;
      }
      expect(button?.getAttribute("type")).toBe("button");
      expect(dialog?.hasAttribute("open")).toBe(false);
      const value = (name: string) => dialog?.querySelector(`input[name="${name}"]`)?.getAttribute("value");
      expect(value("clientId")).toBe(f.ids.A);
      const id = value("userId");
      ids.push(id);
      // Deux personnes du même nom : l'e-mail dans la fenêtre dit laquelle.
      expect(dialog?.textContent).toContain(id === f.ids.userA ? EMAILS.a : "gerant@comptoir2.example.com");
    }
    expect(ids.sort()).toEqual([f.ids.userA, other!.id].sort());
    for (const id of [off!.id, other!.id]) await db.delete(users).where(eq(users.id, id));
  });

  it.each(["fr", "en"] as const)("noms hostiles affichés tels quels (%s), sans balise ni remplacement", async (locale) => {
    const { db } = f.handle;
    state.headers = await f.login("admin", nextIp());
    await db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
    const title = (name: string) => (locale === "fr" ? `Nouveau mot de passe pour ${name}\u00a0?` : `New password for ${name}?`);
    for (const name of [
      `<img src=x onerror="alert(1)">`,
      "</dialog><script>alert(1)</script>",
      "{email} {name}",
      "$& $1 $$",
      "Zoé 👩\u200d🍳🥐 & Cie \"L'Œuf\"",
      "مطعم",
    ]) {
      await db.update(users).set({ name }).where(eq(users.id, f.ids.userA));
      const { document } = await clientPage();
      const titles = [...document.querySelectorAll("dialog h2")].map((h) => h.textContent);
      expect(titles).toContain(title(name));
      expect(document.querySelector("img[src=x]")).toBeNull();
      expect([...document.querySelectorAll("script")].filter((s) => s.textContent === "alert(1)")).toEqual([]);
      expect(await reset(target())).toMatchObject({ status: "created", name });
    }
  });
});
