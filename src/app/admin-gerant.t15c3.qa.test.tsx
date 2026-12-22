// T15c3 — tests QA (cas limites) de l'interface « comptes gérant » de l'équipe
// Tevee : formulaires forgés (cases en double, caractère nul, très longue
// liste, choix bizarre), restaurant supprimé ou renommé entre l'affichage et
// l'envoi, noms avec du HTML, compte désactivé, création refusée sans trace.
// Même montage que `admin-gerant.t15c3.test.tsx` : seuls `next/headers`,
// `next/navigation` et `next/cache` sont simulés ; garde + base PGlite réelles.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { accounts, auditLog, restaurants, sessions, userRestaurants, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown, revalidated: [] as string[] }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {
  constructor() {
    super("404");
  }
}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound();
  },
  usePathname: () => "/admin/clients",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => {
    state.revalidated.push(p);
  },
  refresh: () => undefined,
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
const ids = { bastille: "", montmartre: "", martin: "" };

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});

beforeEach(async () => {
  state.headers = new Headers();
  state.revalidated = [];
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(userRestaurants);
  await db.update(users).set({ limitedToRestaurants: false, active: true });
  for (const u of await db.select().from(users)) {
    if (![f.ids.admin, f.ids.userA, f.ids.userB].includes(u.id)) {
      await db.delete(accounts).where(eq(accounts.userId, u.id));
      await db.delete(users).where(eq(users.id, u.id));
    }
  }
  await db.delete(restaurants);
  const resto = async (clientId: string, name: string) =>
    (await db.insert(restaurants).values({ clientId, name }).returning())[0]!.id;
  ids.bastille = await resto(f.ids.A, "Bastille");
  ids.montmartre = await resto(f.ids.A, "Montmartre");
  ids.martin = await resto(f.ids.B, "Boulangerie Martin");
});

// --- Outils -------------------------------------------------------------------

async function as(who: "admin" | "a") {
  state.headers = await f.login(who);
}

async function attempt<T>(run: () => Promise<T> | T): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

/** Page du client, HTML brut (sans décodage des entités). */
async function rawClientPage(clientId: string): Promise<string> {
  const Page = (await import("@/app/admin/clients/[id]/page")).default;
  const result = await attempt(async () => Page({ params: Promise.resolve({ id: clientId }), searchParams: Promise.resolve({}) } as never));
  if (typeof result === "string") return result;
  return renderToStaticMarkup(result as ReactElement);
}

function form(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    for (const item of Array.isArray(v) ? v : [v]) fd.append(k, item);
  }
  return fd;
}

const idle = { status: "idle" } as const;
const actions = () => import("@/app/admin/gestion-actions");
const db = () => f.handle.db;

async function accessOf(userId: string) {
  const [user] = await db().select().from(users).where(eq(users.id, userId));
  const rows = await db().select().from(userRestaurants).where(eq(userRestaurants.userId, userId));
  return { limited: user!.limitedToRestaurants, restaurantIds: rows.map((r) => r.restaurantId).sort() };
}
async function limit(userId: string, clientId: string, restaurantIds: string[]) {
  await db().update(users).set({ limitedToRestaurants: true }).where(eq(users.id, userId));
  for (const restaurantId of restaurantIds) await db().insert(userRestaurants).values({ userId, restaurantId, clientId });
}
const audits = (action: string) => db().select().from(auditLog).where(eq(auditLog.action, action));
const newUser = async (email: string) => (await db().select().from(users).where(eq(users.email, email)))[0];

const RESTAURANT_NOT_FOUND = { status: "error", message: "Ce restaurant est introuvable. Rechargez la page." };
const USER_NOT_FOUND = { status: "error", message: "Ce compte est introuvable. Rechargez la page." };
const FAKE_UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// --- reglerRestaurantsUtilisateur : formulaires forgés ------------------------------

describe("QA T15c3 — reglerRestaurantsUtilisateur, formulaire forgé", () => {
  it("cases en double : une seule ligne par restaurant, journal sans doublon", async () => {
    await as("admin");
    const a = await actions();
    const result = await a.reglerRestaurantsUtilisateur(
      idle,
      form({
        clientId: f.ids.A,
        userId: f.ids.userA,
        acces: "limite",
        restaurantIds: [ids.bastille, ids.bastille, ids.montmartre, ids.bastille],
      }),
    );
    expect(result).toEqual({ status: "ok", message: "Accès de Gérant A enregistré\u00a0: limité à Bastille, Montmartre." });
    expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.bastille, ids.montmartre].sort() });
    const [line] = await audits("user.restaurants");
    expect((line!.details as { restaurantIds: string[] }).restaurantIds.sort()).toEqual([ids.bastille, ids.montmartre].sort());
  });

  it("caractère nul dans un restaurant, le compte ou le client : introuvable, rien ne change", async () => {
    await limit(f.ids.userA, f.ids.A, [ids.montmartre]);
    await as("admin");
    const a = await actions();
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.bastille, `${ids.bastille}\0`] }),
      ),
    ).toEqual(RESTAURANT_NOT_FOUND);
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: f.ids.A, userId: `${f.ids.userA}\0`, acces: "limite", restaurantIds: [ids.bastille] }),
      ),
    ).toEqual(USER_NOT_FOUND);
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: `${f.ids.A}\0`, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.bastille] }),
      ),
    ).toEqual(USER_NOT_FOUND);
    expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.montmartre] });
    expect(await audits("user.restaurants")).toHaveLength(0);
  });

  it("identifiant vide parmi des cases cochées : ignoré ; seulement des vides → « Cochez au moins un restaurant. »", async () => {
    await as("admin");
    const a = await actions();
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: ["", "", ""] }),
      ),
    ).toEqual({ status: "error", message: "Cochez au moins un restaurant." });
    expect(await accessOf(f.ids.userA)).toEqual({ limited: false, restaurantIds: [] });
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: ["", ids.bastille] }),
      ),
    ).toMatchObject({ status: "ok" });
    expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.bastille] });
  });

  it("très longue liste : 3 000 identifiants forgés + un bon → introuvable sans plantage ; 3 000 fois Bastille → une seule ligne", async () => {
    await as("admin");
    const a = await actions();
    const forged = Array.from({ length: 3000 }, (_, i) => FAKE_UUID(i));
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.bastille, ...forged] }),
      ),
    ).toEqual(RESTAURANT_NOT_FOUND);
    expect(await accessOf(f.ids.userA)).toEqual({ limited: false, restaurantIds: [] });
    expect(await audits("user.restaurants")).toHaveLength(0);

    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: Array(3000).fill(ids.bastille) as string[] }),
      ),
    ).toMatchObject({ status: "ok" });
    expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.bastille] });
  });

  it("identifiant de restaurant démesuré (10 000 caractères) : introuvable, rien ne change", async () => {
    await as("admin");
    const a = await actions();
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: ["x".repeat(10_000)] }),
      ),
    ).toEqual(RESTAURANT_NOT_FOUND);
    expect(await accessOf(f.ids.userA)).toEqual({ limited: false, restaurantIds: [] });
  });

  it.each([["LIMITE"], ["limite "], [" tous"], ["limite\0"], ["true"], ["1"], [""]])(
    "valeur d'accès bizarre %j : « Choisissez l'accès du compte. », rien ne change",
    async (acces) => {
      await limit(f.ids.userA, f.ids.A, [ids.montmartre]);
      await as("admin");
      const a = await actions();
      expect(
        await a.reglerRestaurantsUtilisateur(
          idle,
          form({ clientId: f.ids.A, userId: f.ids.userA, acces, restaurantIds: [ids.bastille] }),
        ),
      ).toEqual({ status: "error", message: "Choisissez l'accès du compte." });
      expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.montmartre] });
      expect(await audits("user.restaurants")).toHaveLength(0);
    },
  );

  it("« tous » avec des cases forgées d'un autre client : cases ignorées, aucune ligne vers l'autre client", async () => {
    await limit(f.ids.userA, f.ids.A, [ids.montmartre]);
    await as("admin");
    const a = await actions();
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: f.ids.A, userId: f.ids.userA, acces: "tous", restaurantIds: [ids.martin, FAKE_UUID(1)] }),
      ),
    ).toEqual({ status: "ok", message: "Accès de Gérant A enregistré\u00a0: tous les restaurants." });
    expect(await accessOf(f.ids.userA)).toEqual({ limited: false, restaurantIds: [] });
    expect(await db().select().from(userRestaurants)).toEqual([]);
  });

  it("le gérant lui-même tente d'élargir son propre accès : refusé (404), rien ne change", async () => {
    await limit(f.ids.userA, f.ids.A, [ids.bastille]);
    await as("a");
    const a = await actions();
    expect(
      await attempt(() =>
        a.reglerRestaurantsUtilisateur(idle, form({ clientId: f.ids.A, userId: f.ids.userA, acces: "tous" })),
      ),
    ).toBe("404");
    expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.bastille] });
  });
});

// --- Restaurant modifié entre l'affichage et l'envoi --------------------------------

describe("QA T15c3 — restaurant supprimé ou renommé entre l'affichage et l'envoi", () => {
  it("restaurant supprimé après l'affichage de la page : introuvable, rien ne change", async () => {
    await limit(f.ids.userA, f.ids.A, [ids.bastille]);
    await as("admin");
    const html = await rawClientPage(f.ids.A);
    expect(html).toContain(`value="${ids.montmartre}"`);
    await db().delete(restaurants).where(eq(restaurants.id, ids.montmartre));
    const a = await actions();
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.bastille, ids.montmartre] }),
      ),
    ).toEqual(RESTAURANT_NOT_FOUND);
    expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.bastille] });
  });

  it("restaurant renommé après l'affichage : enregistré, la confirmation donne le nouveau nom", async () => {
    await as("admin");
    await rawClientPage(f.ids.A);
    await db().update(restaurants).set({ name: "Bastille Nord" }).where(eq(restaurants.id, ids.bastille));
    const a = await actions();
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.bastille] }),
      ),
    ).toEqual({ status: "ok", message: "Accès de Gérant A enregistré\u00a0: limité à Bastille Nord." });
  });

  it("le seul restaurant d'un gérant est supprimé : la page dit « Limité à : aucun restaurant » (jamais « tous »)", async () => {
    // Restaurant sans écran : la suppression en base retire aussi la ligne d'accès (cascade).
    await limit(f.ids.userA, f.ids.A, [ids.montmartre]);
    await db().delete(restaurants).where(eq(restaurants.id, ids.montmartre));
    // Il faut encore deux restaurants pour que le client ait le choix.
    await db().insert(restaurants).values({ clientId: f.ids.A, name: "Opéra" });
    await as("admin");
    const html = await rawClientPage(f.ids.A);
    const row = html.split('data-testid="utilisateur"').slice(1).find((r) => r.includes("gerant@comptoir.example.com")) ?? "";
    expect(row.replace(/<[^>]+>/g, " ")).toContain("Limité à\u00a0: aucun restaurant");
    expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [] });
  });
});

// --- Noms de restaurants avec caractères spéciaux / HTML ----------------------------

describe("QA T15c3 — noms de restaurants avec du HTML et des caractères spéciaux", () => {
  const evil = `<img src=x onerror=alert(1)> & "Bastille" l'été`;

  it("la page échappe le nom (aucune balise injectée) et la confirmation le reprend tel quel", async () => {
    await db().update(restaurants).set({ name: evil }).where(eq(restaurants.id, ids.bastille));
    await limit(f.ids.userA, f.ids.A, [ids.bastille]);
    await as("admin");
    const html = await rawClientPage(f.ids.A);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    const a = await actions();
    const result = await a.reglerRestaurantsUtilisateur(
      idle,
      form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.bastille, ids.montmartre] }),
    );
    expect(result).toMatchObject({ status: "ok" });
    expect((result as { message: string }).message).toContain(evil);
  });
});

// --- Compte désactivé ----------------------------------------------------------------

describe("QA T15c3 — compte désactivé", () => {
  it("régler l'accès d'un compte désactivé ne le réactive pas", async () => {
    await db().update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    await as("admin");
    const a = await actions();
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.bastille] }),
      ),
    ).toMatchObject({ status: "ok" });
    const [u] = await db().select().from(users).where(eq(users.id, f.ids.userA));
    expect(u!.active).toBe(false);
    expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.bastille] });
  });
});

// --- Création d'un gérant : refus sans trace ----------------------------------------

describe("QA T15c3 — creerUtilisateur, refus sans compte, sans journal, sans mot de passe", () => {
  async function expectNothingCreated(email: string) {
    expect(await newUser(email)).toBeUndefined();
    expect(await audits("user.create")).toHaveLength(0);
    expect(await audits("user.restaurants")).toHaveLength(0);
    expect(await db().select().from(userRestaurants)).toEqual([]);
  }

  it("client à un seul restaurant + formulaire forgé avec un restaurant de l'autre client : introuvable, rien n'est créé", async () => {
    await as("admin");
    const a = await actions();
    const result = await a.creerUtilisateur(
      idle,
      form({ clientId: f.ids.B, nom: "Forgé", email: "forge@martin.example.com", acces: "limite", restaurantIds: [ids.bastille] }),
    );
    expect(result).toEqual(RESTAURANT_NOT_FOUND);
    expect(result).not.toHaveProperty("initialPassword");
    await expectNothingCreated("forge@martin.example.com");
  });

  it("caractère nul dans un restaurant : introuvable, rien n'est créé", async () => {
    await as("admin");
    const a = await actions();
    expect(
      await a.creerUtilisateur(
        idle,
        form({ clientId: f.ids.A, nom: "Nul", email: "nul@comptoir.example.com", acces: "limite", restaurantIds: [`${ids.bastille}\0`] }),
      ),
    ).toEqual(RESTAURANT_NOT_FOUND);
    await expectNothingCreated("nul@comptoir.example.com");
  });

  it("valeur d'accès bizarre : refusée, rien n'est créé", async () => {
    await as("admin");
    const a = await actions();
    for (const acces of ["LIMITE", "", "tous\0"]) {
      expect(
        await a.creerUtilisateur(
          idle,
          form({ clientId: f.ids.A, nom: "Bizarre", email: "bizarre@comptoir.example.com", acces, restaurantIds: [ids.bastille] }),
        ),
      ).toEqual({ status: "error", message: "Choisissez l'accès du compte." });
    }
    await expectNothingCreated("bizarre@comptoir.example.com");
  });

  it("e-mail déjà pris + accès limité : refusé, aucune ligne « restaurants », l'autre compte n'est pas limité", async () => {
    await as("admin");
    const a = await actions();
    const result = await a.creerUtilisateur(
      idle,
      form({ clientId: f.ids.A, nom: "Doublon", email: "gerant@martin.example.com", acces: "limite", restaurantIds: [ids.bastille] }),
    );
    expect(result).toMatchObject({ status: "error" });
    expect(result).not.toHaveProperty("initialPassword");
    expect(await audits("user.restaurants")).toHaveLength(0);
    expect(await accessOf(f.ids.userB)).toEqual({ limited: false, restaurantIds: [] });
    expect(await db().select().from(userRestaurants)).toEqual([]);
  });

  it("restaurant supprimé entre l'affichage du formulaire et la création : introuvable, rien n'est créé", async () => {
    await as("admin");
    await rawClientPage(f.ids.A);
    await db().delete(restaurants).where(eq(restaurants.id, ids.montmartre));
    const a = await actions();
    expect(
      await a.creerUtilisateur(
        idle,
        form({ clientId: f.ids.A, nom: "Tard", email: "tard@comptoir.example.com", acces: "limite", restaurantIds: [ids.montmartre] }),
      ),
    ).toEqual(RESTAURANT_NOT_FOUND);
    await expectNothingCreated("tard@comptoir.example.com");
  });

  it("cases en double à la création : une ligne par restaurant", async () => {
    await as("admin");
    const a = await actions();
    expect(
      await a.creerUtilisateur(
        idle,
        form({
          clientId: f.ids.A,
          nom: "Double",
          email: "double@comptoir.example.com",
          acces: "limite",
          restaurantIds: [ids.bastille, ids.bastille],
        }),
      ),
    ).toMatchObject({ status: "created", access: "Limité à\u00a0: Bastille" });
    const created = (await newUser("double@comptoir.example.com"))!;
    expect(await accessOf(created.id)).toEqual({ limited: true, restaurantIds: [ids.bastille] });
  });
});
