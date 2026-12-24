// T15c3 : interface de l'équipe Tevee pour les comptes gérant, de bout en bout :
// page / action serveur → garde → session better-auth → base PGlite. Seuls
// `next/headers`, `next/navigation` et `next/cache` sont simulés.
// Client A (Le Comptoir) : Bastille et Montmartre. Client B (Boulangerie
// Martin) : un seul restaurant.
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RESTAURANT_CHOICE_REQUIRED } from "@/server/auth";
import { createAuthFixture, requestHeadersFrom, type AuthFixture } from "@/server/auth/auth-test-helpers";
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
  await db.update(users).set({ limitedToRestaurants: false });
  // Comptes créés par un test précédent.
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

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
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

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

async function renderClientPage(clientId: string): Promise<string> {
  const Page = (await import("@/app/admin/clients/[id]/page")).default;
  const result = await attempt(async () => Page({ params: Promise.resolve({ id: clientId }), searchParams: Promise.resolve({}) } as never));
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}

/** Texte visible (balises retirées). */
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/[^\S\u00a0]+/g, " ").trim();

/** Balise `<input>` de ce nom et de cette valeur (ordre des attributs indifférent). */
function input(html: string, name: string, value: string): string {
  const tag = (html.match(/<input [^>]*>/g) ?? []).find((t) => t.includes(`name="${name}"`) && t.includes(`value="${value}"`));
  if (!tag) throw new Error(`pas de case ${name}=${value}`);
  return tag;
}
const checked = (tag: string) => tag.includes('checked=""');

/** Ligne « utilisateur » de la page qui contient cette adresse. */
function userRow(html: string, email: string): string {
  const row = html.split('data-testid="utilisateur"').slice(1).find((r) => r.includes(email));
  if (!row) throw new Error(`pas de ligne pour ${email}`);
  return row.split("</li>")[0]!;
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

// --- Page du client : accès de chaque compte --------------------------------------

describe("page d'un client (équipe Tevee) : accès de chaque compte", () => {
  it("affiche l'accès en clair : tous, limité à des restaurants, limité à aucun", async () => {
    await as("admin");
    let html = await renderClientPage(f.ids.A);
    expect(visible(userRow(html, "gerant@comptoir.example.com"))).toContain("Tous les restaurants");

    await limit(f.ids.userA, f.ids.A, [ids.montmartre, ids.bastille]);
    html = await renderClientPage(f.ids.A);
    // Noms triés, séparés par une virgule.
    expect(visible(userRow(html, "gerant@comptoir.example.com"))).toContain("Limité à\u00a0: Bastille, Montmartre");

    await db().delete(userRestaurants);
    html = await renderClientPage(f.ids.A);
    expect(visible(userRow(html, "gerant@comptoir.example.com"))).toContain("Limité à\u00a0: aucun restaurant");
  });

  it("formulaire par compte : choix tous / seulement ces restaurants, une case par restaurant, état actuel pré-coché", async () => {
    await limit(f.ids.userA, f.ids.A, [ids.bastille]);
    await as("admin");
    const row = userRow(await renderClientPage(f.ids.A), "gerant@comptoir.example.com");
    expect(row).toContain("<summary");
    expect(visible(row)).toContain("Restaurants de ce compte");
    expect(row).toContain('aria-label="Restaurants de Gérant A"');
    expect(row).toMatch(/<fieldset[^>]*><legend[^>]*>Accès de Gérant A<\/legend>/);
    expect(input(row, "acces", "tous")).toContain('type="radio"');
    expect(checked(input(row, "acces", "tous"))).toBe(false);
    expect(checked(input(row, "acces", "limite"))).toBe(true);
    expect(input(row, "restaurantIds", ids.bastille)).toContain('type="checkbox"');
    expect(checked(input(row, "restaurantIds", ids.bastille))).toBe(true);
    expect(checked(input(row, "restaurantIds", ids.montmartre))).toBe(false);
    expect(visible(row)).toContain("Accès à tous les restaurants");
    expect(visible(row)).toContain("Seulement ces restaurants\u00a0:");
    expect(row).toContain("Enregistrer l'accès");
    // Aucun restaurant d'un autre client.
    expect(row).not.toContain(ids.martin);
    expect(row).not.toContain("Boulangerie Martin");
  });

  it("formulaire « Nouvel utilisateur » : choix de l'accès (tous par défaut) pour un client à plusieurs restaurants", async () => {
    await as("admin");
    const html = await renderClientPage(f.ids.A);
    const nouveau = html.split('aria-label="Nouvel utilisateur pour Le Comptoir"')[1]!.split("</form>")[0]!;
    expect(nouveau).toMatch(/<legend[^>]*>Accès du compte<\/legend>/);
    expect(checked(input(nouveau, "acces", "tous"))).toBe(true);
    expect(checked(input(nouveau, "acces", "limite"))).toBe(false);
    expect(checked(input(nouveau, "restaurantIds", ids.bastille))).toBe(false);
    expect(checked(input(nouveau, "restaurantIds", ids.montmartre))).toBe(false);
  });

  it("client à un seul restaurant : aucun choix ni mot « restaurant » dans les formulaires des comptes", async () => {
    await as("admin");
    const html = await renderClientPage(f.ids.B);
    const row = userRow(html, "gerant@martin.example.com");
    expect(row).not.toMatch(/restaurant/i);
    expect(row).not.toContain('name="acces"');
    const nouveau = html.split('aria-label="Nouvel utilisateur pour Boulangerie Martin"')[1]!.split("</form>")[0]!;
    expect(nouveau).not.toMatch(/restaurant/i);
    expect(nouveau).not.toContain('name="acces"');
  });

  it("client à un seul restaurant, compte déjà limité : affiché, et peut être remis à l'accès complet", async () => {
    await limit(f.ids.userB, f.ids.B, [ids.martin]);
    await as("admin");
    const row = userRow(await renderClientPage(f.ids.B), "gerant@martin.example.com");
    expect(visible(row)).toContain("Limité à\u00a0: Boulangerie Martin");
    const formHtml = row.slice(row.indexOf('aria-label="Accès de Gérant B"'));
    expect(input(formHtml, "acces", "tous")).toContain('type="hidden"');
    expect(visible(formHtml)).toContain("Rétablir l'accès complet");
    expect(visible(formHtml.split("</form>")[0]!)).not.toMatch(/restaurant/i);

    const a = await actions();
    expect(
      await a.reglerRestaurantsUtilisateur(idle, form({ clientId: f.ids.B, userId: f.ids.userB, acces: "tous" })),
    ).toEqual({ status: "ok", message: "Accès de Gérant B enregistré\u00a0: accès complet." });
    expect(await accessOf(f.ids.userB)).toEqual({ limited: false, restaurantIds: [] });
    const after = userRow(await renderClientPage(f.ids.B), "gerant@martin.example.com");
    expect(after).not.toMatch(/restaurant|Limité/i);
  });
});

// --- Action « régler les restaurants d'un compte » ----------------------------------

describe("reglerRestaurantsUtilisateur (équipe Tevee)", () => {
  it("limite à Bastille, puis à Bastille + Montmartre, puis remet à tous ; journal et revalidation", async () => {
    await as("admin");
    const a = await actions();
    const base = { clientId: f.ids.A, userId: f.ids.userA };
    expect(await a.reglerRestaurantsUtilisateur(idle, form({ ...base, acces: "limite", restaurantIds: [ids.bastille] }))).toEqual({
      status: "ok",
      message: "Accès de Gérant A enregistré\u00a0: limité à Bastille.",
    });
    expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.bastille] });
    expect(state.revalidated).toContain(`/admin/clients/${f.ids.A}`);

    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        form({ ...base, acces: "limite", restaurantIds: [ids.montmartre, ids.bastille, ids.bastille] }),
      ),
    ).toMatchObject({ status: "ok", message: "Accès de Gérant A enregistré\u00a0: limité à Bastille, Montmartre." });
    expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.bastille, ids.montmartre].sort() });

    // « Tous » : les cases encore envoyées sont ignorées.
    expect(
      await a.reglerRestaurantsUtilisateur(idle, form({ ...base, acces: "tous", restaurantIds: [ids.bastille] })),
    ).toEqual({ status: "ok", message: "Accès de Gérant A enregistré\u00a0: tous les restaurants." });
    expect(await accessOf(f.ids.userA)).toEqual({ limited: false, restaurantIds: [] });
    expect(await audits("user.restaurants")).toHaveLength(3);
  });

  it("« Seulement ces restaurants » sans case : « Cochez au moins un restaurant. », rien ne change", async () => {
    await limit(f.ids.userA, f.ids.A, [ids.bastille]);
    await as("admin");
    const a = await actions();
    for (const restaurantIds of [[], [""]]) {
      expect(
        await a.reglerRestaurantsUtilisateur(idle, form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds })),
      ).toEqual({ status: "error", message: RESTAURANT_CHOICE_REQUIRED });
    }
    expect(RESTAURANT_CHOICE_REQUIRED).toBe("Cochez au moins un restaurant.");
    expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.bastille] });
    expect(await audits("user.restaurants")).toHaveLength(0);
  });

  it("choix d'accès absent ou inconnu : refusé, rien ne change", async () => {
    await as("admin");
    const a = await actions();
    for (const extra of [{}, { acces: "admin" }] as Record<string, string>[]) {
      expect(
        await a.reglerRestaurantsUtilisateur(idle, form({ clientId: f.ids.A, userId: f.ids.userA, restaurantIds: [ids.bastille], ...extra })),
      ).toEqual({ status: "error", message: "Choisissez l'accès du compte." });
    }
    expect(await accessOf(f.ids.userA)).toEqual({ limited: false, restaurantIds: [] });
  });

  describe("isolation", () => {
    it("restaurant d'un autre client (seul ou mélangé à un bon) : introuvable, rien ne change", async () => {
      await limit(f.ids.userA, f.ids.A, [ids.montmartre]);
      await as("admin");
      const a = await actions();
      for (const restaurantIds of [[ids.martin], [ids.bastille, ids.martin]]) {
        expect(
          await a.reglerRestaurantsUtilisateur(idle, form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds })),
        ).toEqual({ status: "error", message: "Ce restaurant est introuvable. Rechargez la page." });
      }
      expect(await accessOf(f.ids.userA)).toEqual({ limited: true, restaurantIds: [ids.montmartre] });
      expect(await audits("user.restaurants")).toHaveLength(0);
    });

    it("identifiants forgés (inconnu, mal formé) : introuvable, rien ne change", async () => {
      await as("admin");
      const a = await actions();
      const forged = ["00000000-0000-4000-8000-000000000000", "'; DROP TABLE users; --", "../x"];
      for (const restaurantId of forged) {
        expect(
          await a.reglerRestaurantsUtilisateur(
            idle,
            form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.bastille, restaurantId] }),
          ),
        ).toEqual({ status: "error", message: "Ce restaurant est introuvable. Rechargez la page." });
      }
      for (const userId of [...forged, "", f.ids.admin]) {
        expect(
          await a.reglerRestaurantsUtilisateur(idle, form({ clientId: f.ids.A, userId, acces: "limite", restaurantIds: [ids.bastille] })),
        ).toEqual({ status: "error", message: "Ce compte est introuvable. Rechargez la page." });
      }
      expect(await accessOf(f.ids.userA)).toEqual({ limited: false, restaurantIds: [] });
      expect(await audits("user.restaurants")).toHaveLength(0);
    });

    it("compte d'un autre client que celui de la page : introuvable, même avec ses propres restaurants", async () => {
      await as("admin");
      const a = await actions();
      // Compte de B envoyé depuis la page de A, avec un restaurant de A puis de B.
      for (const restaurantId of [ids.bastille, ids.martin]) {
        expect(
          await a.reglerRestaurantsUtilisateur(
            idle,
            form({ clientId: f.ids.A, userId: f.ids.userB, acces: "limite", restaurantIds: [restaurantId] }),
          ),
        ).toEqual({ status: "error", message: "Ce compte est introuvable. Rechargez la page." });
      }
      expect(await accessOf(f.ids.userB)).toEqual({ limited: false, restaurantIds: [] });
      expect(state.revalidated).toEqual([]);
    });

    it("compte non admin (gérant A, gérant B), admin dans l'espace d'un client, anonyme : refusé avant toute lecture", async () => {
      const a = await actions();
      const fd = () => form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.bastille] });
      for (const who of ["a", "b"] as const) {
        await as(who);
        expect(await attempt(() => a.reglerRestaurantsUtilisateur(idle, fd()))).toBe("404");
      }
      await asAdminIn(f.ids.A);
      expect(await attempt(() => a.reglerRestaurantsUtilisateur(idle, fd()))).toBe("404");
      await as("anonyme");
      expect(await attempt(() => a.reglerRestaurantsUtilisateur(idle, fd()))).toBe("→ /connexion");
      expect(await accessOf(f.ids.userA)).toEqual({ limited: false, restaurantIds: [] });
      expect(await audits("user.restaurants")).toHaveLength(0);
    });
  });
});

// --- Création d'un gérant en une fois ----------------------------------------------

describe("creerUtilisateur avec l'accès (équipe Tevee)", () => {
  const newUser = async (email: string) => (await db().select().from(users).where(eq(users.email, email)))[0];

  it("crée un gérant limité à Bastille en une fois : mot de passe affiché, accès en clair, deux lignes de journal", async () => {
    await as("admin");
    const a = await actions();
    const result = await a.creerUtilisateur(
      idle,
      form({ clientId: f.ids.A, nom: "Léa", email: "lea@comptoir.example.com", acces: "limite", restaurantIds: [ids.bastille] }),
    );
    expect(result).toMatchObject({ status: "created", email: "lea@comptoir.example.com", name: "Léa", access: "Limité à\u00a0: Bastille" });
    const created = (await newUser("lea@comptoir.example.com"))!;
    expect(await accessOf(created.id)).toEqual({ limited: true, restaurantIds: [ids.bastille] });
    expect((await audits("user.create")).map((r) => r.targetId)).toEqual([created.id]);
    const [restriction] = await audits("user.restaurants");
    expect(restriction).toMatchObject({ targetId: created.id, clientId: f.ids.A });
    expect(restriction!.details).toMatchObject({ limited: true, restaurantIds: [ids.bastille] });
    // Le mot de passe n'est nulle part dans le journal.
    const initialPassword = (result as { initialPassword: string }).initialPassword;
    expect(JSON.stringify(await db().select().from(auditLog))).not.toContain(initialPassword);

    // Le gérant se connecte avec le mot de passe affiché : il ne voit que Bastille.
    const signIn = await f.service.signIn({ email: "lea@comptoir.example.com", password: initialPassword, ip: "203.0.113.40" });
    expect(signIn.ok).toBe(true);
    const session = await f.service.getSession(requestHeadersFrom((signIn as { headers: Headers }).headers));
    expect(session!.ctx.restaurantIds).toEqual([ids.bastille]);
  });

  it("« Accès à tous les restaurants » (ou aucun choix) : compte non limité, pas de ligne « restaurants »", async () => {
    await as("admin");
    const a = await actions();
    const r1 = await a.creerUtilisateur(
      idle,
      form({ clientId: f.ids.A, nom: "Tom", email: "tom@comptoir.example.com", acces: "tous", restaurantIds: [ids.bastille] }),
    );
    expect(r1).toMatchObject({ status: "created" });
    expect(r1).not.toHaveProperty("access");
    const r2 = await a.creerUtilisateur(idle, form({ clientId: f.ids.B, nom: "Mia", email: "mia@martin.example.com" }));
    expect(r2).toMatchObject({ status: "created" });
    for (const email of ["tom@comptoir.example.com", "mia@martin.example.com"]) {
      expect(await accessOf((await newUser(email))!.id)).toEqual({ limited: false, restaurantIds: [] });
    }
    expect(await audits("user.restaurants")).toHaveLength(0);
  });

  it("« Seulement ces restaurants » sans case : refusé, aucun compte créé", async () => {
    await as("admin");
    const a = await actions();
    expect(
      await a.creerUtilisateur(idle, form({ clientId: f.ids.A, nom: "Zoé", email: "zoe@comptoir.example.com", acces: "limite" })),
    ).toEqual({ status: "error", message: "Cochez au moins un restaurant." });
    expect(await newUser("zoe@comptoir.example.com")).toBeUndefined();
  });

  it("atomique : restaurant d'un autre client (mélangé à un bon) ou forgé → introuvable, aucun compte créé", async () => {
    await as("admin");
    const a = await actions();
    for (const bad of [ids.martin, "00000000-0000-4000-8000-000000000000"]) {
      expect(
        await a.creerUtilisateur(
          idle,
          form({ clientId: f.ids.A, nom: "Max", email: "max@comptoir.example.com", acces: "limite", restaurantIds: [ids.bastille, bad] }),
        ),
      ).toEqual({ status: "error", message: "Ce restaurant est introuvable. Rechargez la page." });
    }
    expect(await newUser("max@comptoir.example.com")).toBeUndefined();
    expect(await audits("user.create")).toHaveLength(0);
    expect(await audits("user.restaurants")).toHaveLength(0);
    expect(await db().select().from(userRestaurants)).toEqual([]);
  });

  it("atomique : la restriction échoue après l'insertion du compte, dans la même transaction → rien n'est créé", async () => {
    await as("admin");
    const { getAuthService } = await import("@/server/auth/next");
    const session = (await getAuthService().getSession(state.headers))!;
    // Le service est appelé directement : un restaurant de B fait échouer la 2e étape dans la transaction.
    await expect(
      getAuthService().createClientUser(session.ctx, {
        clientId: f.ids.A,
        email: "eve@comptoir.example.com",
        name: "Ève",
        restaurantIds: [ids.martin],
      }),
    ).rejects.toMatchObject({ name: "NotFoundError", what: "restaurant" });
    expect(await newUser("eve@comptoir.example.com")).toBeUndefined();
    expect(
      await db().select().from(accounts).innerJoin(users, eq(users.id, accounts.userId)).where(eq(users.email, "eve@comptoir.example.com")),
    ).toEqual([]);
    await expect(
      getAuthService().createClientUser(session.ctx, { clientId: f.ids.A, email: "eve@comptoir.example.com", name: "Ève", restaurantIds: "x" }),
    ).rejects.toMatchObject({ name: "ValidationError" });
    await expect(
      getAuthService().createClientUser(session.ctx, { clientId: f.ids.A, email: "eve@comptoir.example.com", name: "Ève", restaurantIds: [] }),
    ).rejects.toMatchObject({ name: "ValidationError", message: RESTAURANT_CHOICE_REQUIRED });
    expect(await newUser("eve@comptoir.example.com")).toBeUndefined();
  });

  it("compte non admin ou admin dans l'espace d'un client : création refusée, aucun compte", async () => {
    const a = await actions();
    const fd = () =>
      form({ clientId: f.ids.A, nom: "Intrus", email: "intrus@comptoir.example.com", acces: "limite", restaurantIds: [ids.bastille] });
    await as("a");
    expect(await attempt(() => a.creerUtilisateur(idle, fd()))).toBe("404");
    await asAdminIn(f.ids.A);
    expect(await attempt(() => a.creerUtilisateur(idle, fd()))).toBe("404");
    expect(await newUser("intrus@comptoir.example.com")).toBeUndefined();
  });

  it("la page n'affiche pas le mot de passe initial (seulement la réponse de l'action)", async () => {
    await as("admin");
    const a = await actions();
    const result = (await a.creerUtilisateur(
      idle,
      form({ clientId: f.ids.A, nom: "Léo", email: "leo@comptoir.example.com", acces: "limite", restaurantIds: [ids.montmartre] }),
    )) as { initialPassword: string };
    const html = await renderClientPage(f.ids.A);
    expect(html).not.toContain(result.initialPassword);
    expect(visible(userRow(html, "leo@comptoir.example.com"))).toContain("Limité à\u00a0: Montmartre");
    const [row] = await db()
      .select()
      .from(userRestaurants)
      .innerJoin(users, eq(users.id, userRestaurants.userId))
      .where(and(eq(users.email, "leo@comptoir.example.com"), eq(userRestaurants.clientId, f.ids.A)));
    expect(row!.user_restaurants.restaurantId).toBe(ids.montmartre);
  });
});

// --- Tour 2 : mot de passe jamais perdu, client à un seul restaurant ---------------

describe("tour 2 : création d'un gérant et libellés", () => {
  const newUser = async (email: string) => (await db().select().from(users).where(eq(users.email, email)))[0];

  it("les noms des restaurants sont lus AVANT la création : si la lecture échoue, aucun compte n'existe (aucun mot de passe perdu)", async () => {
    await as("admin");
    const a = await actions();
    const { getDataAccess } = await import("@/server/auth");
    const spy = vi.spyOn(getDataAccess().restaurants, "list").mockRejectedValueOnce(new Error("lecture impossible"));
    try {
      await expect(
        a.creerUtilisateur(
          idle,
          form({ clientId: f.ids.A, nom: "Ana", email: "ana@comptoir.example.com", acces: "limite", restaurantIds: [ids.bastille] }),
        ),
      ).rejects.toThrow(/^Création d'un compte impossible\u00a0: Error \(src\/app\/admin-gerant\.t15c3\.test\.tsx:\d+\)\.$/);
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
    expect(await newUser("ana@comptoir.example.com")).toBeUndefined();
    expect(await audits("user.create")).toHaveLength(0);

    // Lecture rétablie : le compte est créé et le mot de passe rendu, avec l'accès en clair.
    const result = await a.creerUtilisateur(
      idle,
      form({ clientId: f.ids.A, nom: "Ana", email: "ana@comptoir.example.com", acces: "limite", restaurantIds: [ids.bastille] }),
    );
    expect(result).toMatchObject({ status: "created", access: "Limité à\u00a0: Bastille" });
    expect((result as { initialPassword: string }).initialPassword.length).toBeGreaterThan(0);
  });

  it("client à un seul restaurant, compte limité à aucun restaurant : « Accès limité : aucun écran », jamais le mot « restaurant »", async () => {
    await db().update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userB));
    await as("admin");
    const row = userRow(await renderClientPage(f.ids.B), "gerant@martin.example.com");
    expect(visible(row)).toContain("Accès limité\u00a0: aucun écran");
    expect(row).not.toMatch(/restaurant/i);
    expect(visible(row)).toContain("Rétablir l'accès complet");

    // Client à plusieurs restaurants : le libellé nomme toujours les restaurants.
    await db().update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    const rowA = userRow(await renderClientPage(f.ids.A), "gerant@comptoir.example.com");
    expect(visible(rowA)).toContain("Limité à\u00a0: aucun restaurant");
  });
});
