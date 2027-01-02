// T67 (QA), partie B : « Changer mon mot de passe » rejoué par la vraie action,
// avec de vraies connexions : mots de passe accentués ou avec espaces, formulaire
// falsifié, désactivation ou remise à zéro PENDANT la demande, limite d'essais,
// journal de l'équipe Tevee.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { accounts, auditLog, clients, sessions, users } from "@/server/db/schema";

// Horloge décalable : le compteur d'essais de l'application garde `Date.now` à sa création.
const state = vi.hoisted(() => {
  const s = { headers: new Headers(), handle: undefined as unknown, shift: 0 };
  const realNow = Date.now;
  Date.now = () => realNow() + s.shift;
  return s;
});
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
const DONE = { status: "ok", message: "Mot de passe changé. Vos autres appareils ont été déconnectés." };
const WRONG = { status: "error", field: "current", message: "Ce n'est pas votre mot de passe actuel. Rien n'a été changé." };
let f: AuthFixture;
let ip = 0;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(() => f.close());
beforeEach(async () => {
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr", limitedToRestaurants: false });
  await setPassword(PASSWORDS.a);
  state.headers = await f.login("a");
});
afterEach(async () => {
  vi.restoreAllMocks();
  // Le compteur d'essais vit dans le processus : le test suivant commence 16 minutes plus tard.
  state.shift += 16 * 60_000;
  await f.handle.db.update(users).set({ active: true });
  await f.handle.db.update(clients).set({ active: true });
});

/** Mot de passe du gérant A posé directement (ferme ses sessions). */
const setPassword = async (p: string) => storePasswordHash(f.handle.db, f.ids.userA, await hashPassword(f.auth, p));
const signIn = (password: unknown, email: string = EMAILS.a) =>
  f.service.signIn({ email, password, ip: `198.51.100.${(ip += 1) % 250}` });
async function send(fd: FormData) {
  const { changerMotDePasse } = await import("./actions");
  return changerMotDePasse({ status: "idle" }, fd).catch((e: Error) => e.message);
}
function form(current: string | null, next: string | null = NEW, confirm: string | null = next, espace: string | null = f.ids.A) {
  const fd = new FormData();
  const all = { espaceClientId: espace, motDePasseActuel: current, nouveauMotDePasse: next, confirmation: confirm };
  for (const [k, v] of Object.entries(all)) if (v !== null) fd.set(k, v);
  return fd;
}
async function snapshot() {
  const { db } = f.handle;
  return {
    accounts: await db.select({ u: accounts.userId, p: accounts.password }).from(accounts).orderBy(accounts.userId),
    audit: (await db.select().from(auditLog)).length,
  };
}
const service = async () => (await import("@/server/auth/next")).getAuthService();

describe("le nouveau mot de passe marche vraiment à la connexion", () => {
  it.each([
    ["espaces au début et à la fin", "  phrase de passe longue  "],
    ["accents et emoji", "crème-brûlée-🍮-été"],
    ["128 caractères", "aBc9".repeat(32)],
    ["12 caractères", "aBc9dEf8gHi7"],
  ])("%s", async (_what, password) => {
    expect(await send(form(PASSWORDS.a, password))).toEqual(DONE);
    expect((await signIn(PASSWORDS.a)).ok).toBe(false);
    expect((await signIn(password)).ok).toBe(true);
    // Clavier d'un autre appareil : accents composés autrement.
    expect((await signIn(password.normalize("NFD"))).ok).toBe(true);
    expect((await signIn(password.trim())).ok).toBe(password.trim() === password);
  });

  it("le même mot de passe écrit autrement (accents décomposés) est refusé comme identique", async () => {
    await setPassword("crème-brûlée-été");
    state.headers = requestHeadersFrom(((await signIn("crème-brûlée-été")) as { headers: Headers }).headers);
    const before = await snapshot();
    expect(await send(form("crème-brûlée-été", "crème-brûlée-été".normalize("NFD")))).toMatchObject({ field: "new" });
    expect(await snapshot()).toEqual(before);
  });

  it("deux changements à la suite, avec la même session", async () => {
    expect(await send(form(PASSWORDS.a))).toEqual(DONE);
    expect(await send(form(NEW, "encore-un-autre-mdp"))).toEqual(DONE);
    expect((await signIn(NEW)).ok).toBe(false);
    expect((await signIn("encore-un-autre-mdp")).ok).toBe(true);
    expect((await snapshot()).audit).toBe(2);
  });
});

describe("formulaire falsifié", () => {
  it("champs absents, fichiers à la place du texte, espace absent : refus lisible, rien ne change", async () => {
    const before = await snapshot();
    const file = new File(["x"], "x.txt");
    expect(await send(form(null))).toMatchObject({ status: "error", field: "current" });
    expect(await send(form(PASSWORDS.a, null, null))).toMatchObject({ status: "error", field: "new" });
    expect(await send(form(PASSWORDS.a, NEW, null))).toMatchObject({ status: "error", field: "confirm" });
    expect(await send(form(PASSWORDS.a, NEW, NEW, null))).toMatchObject({ status: "error", field: null });
    for (const name of ["motDePasseActuel", "nouveauMotDePasse", "confirmation", "espaceClientId"]) {
      const fd = form(PASSWORDS.a);
      fd.set(name, file);
      expect(await send(fd), name).toMatchObject({ status: "error" });
    }
    expect(await send(form("x".repeat(500_000)))).toEqual(WRONG);
    expect(await send(form(PASSWORDS.a, "y1Z-".repeat(100_000)))).toMatchObject({ field: "new" });
    expect(await snapshot()).toEqual(before);
    expect(await send(form(PASSWORDS.a))).toEqual(DONE);
  });

  it("équipe Tevee hors espace : renvoyée vers l'admin ; dans l'espace, avec le mot de passe du client : refusée", async () => {
    const before = (await snapshot()).accounts;
    state.headers = await f.login("admin");
    expect(await send(form(PASSWORDS.admin))).toBe("→ /admin");
    const s = await service();
    await s.openClientSpace((await s.getSession(state.headers))!, f.ids.A);
    for (const current of [PASSWORDS.a, PASSWORDS.admin]) {
      expect(await send(form(current))).toEqual({ status: "error", field: null, message: "Vous n'avez pas accès à cette action." });
    }
    expect((await snapshot()).accounts).toEqual(before);
    expect((await signIn(PASSWORDS.admin, EMAILS.admin)).ok).toBe(true);
  });
});

describe("changement de situation PENDANT la demande (mot de passe déjà vérifié)", () => {
  /** Fait `what` juste avant la transaction qui enregistre. */
  function justBeforeSaving(what: () => Promise<unknown>) {
    const { db } = f.handle;
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce((async (...args: Parameters<typeof transaction>) => {
      await what();
      return transaction(...args);
    }) as typeof db.transaction);
  }

  it.each([
    ["compte désactivé", () => f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA))],
    ["client désactivé", () => f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A))],
    ["session fermée depuis un autre appareil", () => f.handle.db.delete(sessions).where(eq(sessions.userId, f.ids.userA))],
  ])("%s : refusé, rien ne change", async (_what, act) => {
    const before = await snapshot();
    justBeforeSaving(act);
    expect(await send(form(PASSWORDS.a))).toBe("→ /connexion");
    expect(await snapshot()).toEqual(before);
  });

  it("mot de passe redonné par l'équipe Tevee au même instant : le sien gagne, l'ancien ne revient pas", async () => {
    const admin = { userId: f.ids.admin, role: "admin" as const, clientId: null };
    let given = "";
    justBeforeSaving(async () => {
      given = (await f.service.resetClientUserPassword(admin, { clientId: f.ids.A, userId: f.ids.userA })).initialPassword;
    });
    expect(await send(form(PASSWORDS.a))).toBe("→ /connexion");
    expect((await signIn(given)).ok).toBe(true);
    expect((await signIn(NEW)).ok).toBe(false);
    expect((await signIn(PASSWORDS.a)).ok).toBe(false);
  });
});

describe("limite d'essais", () => {
  it("4 erreurs puis le bon : accepté, compteur remis à zéro ; 5 erreurs : bloqué, en anglais aussi, jusqu'à 15 minutes", async () => {
    for (let i = 0; i < 4; i++) expect(await send(form(`mauvais-numero-${i}`))).toEqual(WRONG);
    expect(await send(form(PASSWORDS.a))).toEqual(DONE);

    const start = Date.now();
    const shift = state.shift;
    for (let i = 0; i < 5; i++) expect(await send(form(`mauvais-encore-${i}`, "encore-un-autre-mdp"))).toEqual(WRONG);
    const blocked = { status: "error", field: null, message: "Trop de tentatives. Réessayez dans 15 minutes." };
    expect(await send(form(NEW, "encore-un-autre-mdp"))).toEqual(blocked);
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    expect(await send(form(NEW, "encore-un-autre-mdp"))).toMatchObject({ message: "Too many attempts. Try again in 15 minutes." });
    // La connexion, elle, marche toujours.
    expect((await signIn(NEW)).ok).toBe(true);
    state.shift += 14 * 60_000 - (Date.now() - start) + 30_000;
    expect(await send(form(NEW, "encore-un-autre-mdp"))).toMatchObject({ message: "Too many attempts. Try again in 1 minute." });
    state.shift = shift + 15 * 60_000 + 10_000;
    expect(await send(form(NEW, "encore-un-autre-mdp"))).toMatchObject({ status: "ok", message: expect.stringMatching(/^Password changed/) });
  });

  it("juste après un changement, la reconnaissance du double appui ne sert pas à deviner le mot de passe sans limite", async () => {
    expect(await send(form(PASSWORDS.a))).toEqual(DONE);
    for (let i = 0; i < 5; i++) expect(await send(form("peu-importe", `devine-le-nouveau-${i}`))).toEqual(WRONG);
    expect(await send(form("peu-importe", NEW))).toMatchObject({ status: "error", field: null });
  });
});

it("journal de l'équipe Tevee : une ligne claire, en français et en anglais, sans mot de passe ni empreinte", async () => {
  await send(form(PASSWORDS.a));
  const hash = (await snapshot()).accounts.find((a) => a.u === f.ids.userA)!.p!;
  state.headers = await f.login("admin");
  const Page = (await import("@/app/admin/journal/page")).default;
  const html = async () => renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement);
  const fr = await html();
  expect(fr).toContain("Mot de passe changé par la personne elle-même");
  expect(fr).toContain(EMAILS.a);
  await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
  expect(await html()).toContain("Password changed by the person themselves");
  for (const secret of [NEW, PASSWORDS.a, hash]) expect(fr).not.toContain(secret);
});
