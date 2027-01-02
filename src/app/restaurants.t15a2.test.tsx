// T15a2 : pages des restaurants (équipe Tevee et commerçant), de bout en bout :
// page / action serveur → garde → session better-auth → base PGlite. Seuls
// `next/headers`, `next/navigation` et `next/cache` sont simulés. Rien n'est
// envoyé aux écrans : aucune tâche n'est créée par un réglage de restaurant.
import { and, eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { createDataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { CLOSING_TIME_INVALID, RESTAURANT_NAME_TAKEN, RESTAURANT_REQUIRED } from "@/server/auth";
import { auditLog, jobs, restaurants, screens, sessions } from "@/server/db/schema";
import { OTHER_TAB_ERROR } from "@/server/auth/next";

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
  usePathname: () => "/reglages",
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
/** A (Le Comptoir) : Bastille et Montmartre. B (Boulangerie Martin) : un seul. */
const ids = { bastille: "", montmartre: "", martin: "", vitrine: "", terrasse: "", four: "", libre: "" };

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
  await db.delete(jobs);
  await db.delete(screens);
  await db.delete(restaurants);
  const [bastille] = await db
    .insert(restaurants)
    .values({ clientId: f.ids.A, name: "Bastille", closingTime: "23:30" })
    .returning();
  const [montmartre] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning();
  const [martin] = await db.insert(restaurants).values({ clientId: f.ids.B, name: "Boulangerie Martin" }).returning();
  const screen = (values: typeof screens.$inferInsert) => db.insert(screens).values(values).returning().then((r) => r[0]!);
  const vitrine = await screen({ clientId: f.ids.A, restaurantId: bastille!.id, name: "Vitrine", xiboDisplayId: 1 });
  const terrasse = await screen({ clientId: f.ids.A, restaurantId: montmartre!.id, name: "Terrasse", xiboDisplayId: 2 });
  const four = await screen({ clientId: f.ids.B, name: "Four à pain", xiboDisplayId: 3 });
  const libre = await screen({ clientId: null, name: "Écran détecté", xiboDisplayId: 4 });
  Object.assign(ids, {
    bastille: bastille!.id,
    montmartre: montmartre!.id,
    martin: martin!.id,
    vitrine: vitrine.id,
    terrasse: terrasse.id,
    four: four.id,
    libre: libre.id,
  });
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

async function render(run: () => unknown): Promise<string> {
  const result = await attempt(async () => run());
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}

/** Texte visible (balises retirées). */
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}

const idle = { status: "idle" } as const;
const admin = () => import("@/app/admin/gestion-actions");
const client = () => import("@/app/(client)/reglages/actions");
const withId = (id: string) => ({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) });
const db = () => f.handle.db;
const restaurantRow = async (id: string) => (await db().select().from(restaurants).where(eq(restaurants.id, id)))[0]!;
const screenRow = async (id: string) => (await db().select().from(screens).where(eq(screens.id, id)))[0]!;

// --- Équipe Tevee : page d'un client --------------------------------------------

describe("page d'un client (équipe Tevee) : section Restaurants", () => {
  it("liste les restaurants avec leur nombre d'écrans et leur heure de fermeture, et propose d'en ajouter", async () => {
    await as("admin");
    const Page = (await import("@/app/admin/clients/[id]/page")).default;
    const html = await render(() => Page(withId(f.ids.A) as never));
    expect(html).toContain("Restaurants (2)");
    const rows = html.split('data-testid="restaurant"').slice(1);
    expect(rows).toHaveLength(2);
    expect(visible(rows[0]!)).toContain("Bastille");
    expect(visible(rows[0]!)).toContain("1 écran · ferme à 23:30");
    expect(visible(rows[1]!)).toContain("Montmartre");
    expect(visible(rows[1]!)).toContain("heure de fermeture pas encore indiquée");
    expect(html).toContain('aria-label="Ajouter un restaurant à Le Comptoir"');
    expect(html).toContain('type="time"');
    // Plusieurs restaurants : celui de chaque écran est visible et changeable.
    expect(html).toContain("Restaurant\u00a0: Bastille");
    expect(html).toContain("Restaurant\u00a0: Montmartre");
    expect(html).toContain('aria-label="Changer de restaurant\u00a0: Vitrine"');
  });

  it("client à un seul restaurant : pas de restaurant par écran ni de changement de restaurant", async () => {
    await as("admin");
    const Page = (await import("@/app/admin/clients/[id]/page")).default;
    const html = await render(() => Page(withId(f.ids.B) as never));
    expect(html).toContain("Restaurants (1)");
    expect(html).not.toContain('data-testid="restaurant-ecran"');
    expect(html).not.toContain("Changer de restaurant");
  });

  it("une fermeture avant 06:00 est expliquée (dans la nuit, après minuit)", async () => {
    await db().update(restaurants).set({ closingTime: "01:30" }).where(eq(restaurants.id, ids.montmartre));
    await as("admin");
    const Page = (await import("@/app/admin/clients/[id]/page")).default;
    expect(await render(() => Page(withId(f.ids.A) as never))).toContain("ferme à 01:30 (dans la nuit, après minuit)");
  });
});

describe("creerRestaurant (équipe Tevee)", () => {
  it("crée le restaurant ; doublon, nom vide ou trop long : message de la garde, saisie conservée", async () => {
    await as("admin");
    const a = await admin();
    expect(await a.creerRestaurant(idle, form({ clientId: f.ids.B, nom: "  Croix-Rousse " }))).toEqual({
      status: "ok",
      message: "Restaurant « Croix-Rousse » ajouté.",
    });
    const own = await db().select().from(restaurants).where(eq(restaurants.clientId, f.ids.B));
    expect(own.map((r) => r.name).sort()).toEqual(["Boulangerie Martin", "Croix-Rousse"]);
    expect(state.revalidated).toContain(`/admin/clients/${f.ids.B}`);

    expect(await a.creerRestaurant(idle, form({ clientId: f.ids.A, nom: "bastille" }))).toEqual({
      status: "error",
      message: RESTAURANT_NAME_TAKEN,
      values: { nom: "bastille" },
    });
    expect(await a.creerRestaurant(idle, form({ clientId: f.ids.A, nom: "   " }))).toMatchObject({
      status: "error",
      message: "Le nom du restaurant doit faire entre 1 et 100 caractères.",
    });
    expect(await a.creerRestaurant(idle, form({ clientId: f.ids.A, nom: "x".repeat(101) }))).toMatchObject({
      status: "error",
      message: "Le nom du restaurant doit faire entre 1 et 100 caractères.",
    });
    expect(await a.creerRestaurant(idle, form({ clientId: "inconnu", nom: "Nouveau" }))).toMatchObject({
      status: "error",
      message: "Ce client est introuvable ou désactivé. Rechargez la page.",
    });
    expect(await db().select().from(restaurants).where(eq(restaurants.clientId, f.ids.A))).toHaveLength(2);
  });
});

describe("modifierRestaurant (équipe Tevee)", () => {
  it("renomme et règle l'heure ; heure invalide : rien n'est enregistré ; « Effacer l'heure » la vide", async () => {
    await as("admin");
    const a = await admin();
    expect(
      await a.modifierRestaurant(idle, form({ restaurantId: ids.montmartre, nom: "Montmartre — Abbesses", fermeture: "01:30" })),
    ).toEqual({ status: "ok", message: "Restaurant « Montmartre — Abbesses » enregistré." });
    expect(await restaurantRow(ids.montmartre)).toMatchObject({ name: "Montmartre — Abbesses", closingTime: "01:30" });

    expect(
      await a.modifierRestaurant(idle, form({ restaurantId: ids.montmartre, nom: "Autre nom", fermeture: "25:00" })),
    ).toEqual({ status: "error", message: CLOSING_TIME_INVALID, values: { nom: "Autre nom", fermeture: "25:00", ouvert24h: false } });
    expect(await restaurantRow(ids.montmartre)).toMatchObject({ name: "Montmartre — Abbesses", closingTime: "01:30" });

    expect(
      await a.modifierRestaurant(idle, form({ restaurantId: ids.montmartre, nom: "Bastille", fermeture: "" })),
    ).toMatchObject({ status: "error", message: RESTAURANT_NAME_TAKEN });
    expect(await restaurantRow(ids.montmartre)).toMatchObject({ closingTime: "01:30" });

    expect(
      await a.modifierRestaurant(
        idle,
        form({ restaurantId: ids.montmartre, nom: "Montmartre — Abbesses", fermeture: "01:30", effacer: "1" }),
      ),
    ).toMatchObject({ status: "ok" });
    expect((await restaurantRow(ids.montmartre)).closingTime).toBeNull();
  });
});

// --- Équipe Tevee : attribution et changement de restaurant -----------------------

describe("attribution d'un écran avec son restaurant", () => {
  it("le menu propose « Client — Restaurant » par client à plusieurs restaurants et le client seul tel quel", async () => {
    await as("admin");
    const Page = (await import("@/app/admin/ecrans/[id]/page")).default;
    const html = await render(() => Page(withId(ids.libre) as never));
    expect(html).toContain("Client et restaurant");
    expect(html).toContain('<optgroup label="Le Comptoir">');
    expect(html).toContain(`<option value="${f.ids.A}:${ids.bastille}">Le Comptoir — Bastille</option>`);
    expect(html).toContain(`<option value="${f.ids.A}:${ids.montmartre}">Le Comptoir — Montmartre</option>`);
    expect(html).toContain(`<option value="${f.ids.B}">Boulangerie Martin</option>`);
  });

  it("restaurant choisi : l'écran y est rangé ; client à un seul restaurant : pris d'office", async () => {
    await as("admin");
    const a = await admin();
    const expected = { attenduClientId: "", attenduTacheId: "" };
    expect(
      await attempt(() =>
        a.attribuerEcran(idle, form({ screenId: ids.libre, clientId: `${f.ids.A}:${ids.montmartre}`, nom: "Bar", ...expected })),
      ),
    ).toBe(`→ /admin/ecrans/${ids.libre}?demande=attribution`);
    expect(await screenRow(ids.libre)).toMatchObject({ clientId: f.ids.A, restaurantId: ids.montmartre, name: "Bar" });

    await db().update(screens).set({ clientId: null }).where(eq(screens.id, ids.libre));
    await db().delete(jobs);
    expect(
      await attempt(() => a.attribuerEcran(idle, form({ screenId: ids.libre, clientId: f.ids.B, nom: "Caisse", ...expected }))),
    ).toBe(`→ /admin/ecrans/${ids.libre}?demande=attribution`);
    expect(await screenRow(ids.libre)).toMatchObject({ clientId: f.ids.B, restaurantId: ids.martin });
  });

  it("client à plusieurs restaurants sans choix : « Choisissez un restaurant. » ; restaurant d'un autre client : introuvable", async () => {
    await as("admin");
    const a = await admin();
    const base = { screenId: ids.libre, nom: "Bar", attenduClientId: "", attenduTacheId: "" };
    expect(await a.attribuerEcran(idle, form({ ...base, clientId: f.ids.A }))).toEqual({
      status: "error",
      message: RESTAURANT_REQUIRED,
    });
    // Formulaire forgé : client A, restaurant de B.
    expect(await a.attribuerEcran(idle, form({ ...base, clientId: `${f.ids.A}:${ids.martin}` }))).toEqual({
      status: "error",
      message: "Ce restaurant est introuvable. Rechargez la page.",
    });
    expect(await a.attribuerEcran(idle, form({ ...base, clientId: `${f.ids.A}:inconnu` }))).toMatchObject({
      status: "error",
      message: "Ce restaurant est introuvable. Rechargez la page.",
    });
    expect(await screenRow(ids.libre)).toMatchObject({ clientId: null, restaurantId: null });
    expect(await db().select().from(jobs)).toEqual([]);
  });
});

describe("changerRestaurantEcran (équipe Tevee)", () => {
  it("range l'écran dans un autre restaurant du même client, sans tâche ni préparation", async () => {
    await as("admin");
    const a = await admin();
    expect(await a.changerRestaurantEcran(idle, form({ screenId: ids.vitrine, restaurantId: ids.montmartre }))).toEqual({
      status: "ok",
      message: "Écran « Vitrine » rangé dans « Montmartre ».",
    });
    expect(await screenRow(ids.vitrine)).toMatchObject({ clientId: f.ids.A, restaurantId: ids.montmartre });
    expect(await db().select().from(jobs)).toEqual([]);
    const audit = await db().select().from(auditLog).where(eq(auditLog.action, "screen.restaurant"));
    expect(audit).toHaveLength(1);
  });

  it("restaurant d'un autre client, écran inconnu ou non attribué : refusé, rien ne change", async () => {
    await as("admin");
    const a = await admin();
    expect(await a.changerRestaurantEcran(idle, form({ screenId: ids.vitrine, restaurantId: ids.martin }))).toEqual({
      status: "error",
      message: "Ce restaurant est introuvable. Rechargez la page.",
    });
    expect(await a.changerRestaurantEcran(idle, form({ screenId: "inconnu", restaurantId: ids.montmartre }))).toEqual({
      status: "error",
      message: "Cet écran est introuvable. Rechargez la page.",
    });
    expect(await a.changerRestaurantEcran(idle, form({ screenId: ids.libre, restaurantId: ids.montmartre }))).toEqual({
      status: "error",
      message: "Cet écran n'est attribué à aucun client\u00a0: attribuez-le d'abord.",
    });
    expect(await a.changerRestaurantEcran(idle, form({ screenId: ids.vitrine, restaurantId: "" }))).toEqual({
      status: "error",
      message: RESTAURANT_REQUIRED,
    });
    expect(await screenRow(ids.vitrine)).toMatchObject({ restaurantId: ids.bastille });
  });
});

describe("isolation : les actions de l'équipe Tevee sont refusées aux commerçants et à l'admin dans un espace", () => {
  for (const who of ["a", "b", "espace A"] as const) {
    it(`${who} : création, réglage et changement de restaurant → 404, rien ne change`, async () => {
      if (who === "espace A") await asAdminIn(f.ids.A);
      else await as(who);
      const a = await admin();
      expect(await attempt(() => a.creerRestaurant(idle, form({ clientId: f.ids.A, nom: "Pirate" })))).toBe("404");
      expect(
        await attempt(() => a.modifierRestaurant(idle, form({ restaurantId: ids.bastille, nom: "Pirate", fermeture: "" }))),
      ).toBe("404");
      expect(
        await attempt(() => a.changerRestaurantEcran(idle, form({ screenId: ids.vitrine, restaurantId: ids.montmartre }))),
      ).toBe("404");
      expect(await db().select().from(restaurants).where(eq(restaurants.name, "Pirate"))).toEqual([]);
      expect(await restaurantRow(ids.bastille)).toMatchObject({ name: "Bastille", closingTime: "23:30" });
      expect(await screenRow(ids.vitrine)).toMatchObject({ restaurantId: ids.bastille });
    });
  }

  it("non connecté → /connexion", async () => {
    await as("anonyme");
    const a = await admin();
    expect(await attempt(() => a.creerRestaurant(idle, form({ clientId: f.ids.A, nom: "Pirate" })))).toBe("→ /connexion");
    const c = await client();
    expect(await attempt(() => c.enregistrerRestaurant(idle, form({ restaurantId: ids.bastille, fermeture: "" })))).toBe(
      "→ /connexion",
    );
  });
});

// --- Commerçant : page de réglage -------------------------------------------------

describe("page /reglages (commerçant)", () => {
  async function page(): Promise<string> {
    const Page = (await import("@/app/(client)/reglages/page")).default;
    return render(() => Page());
  }

  it("plusieurs restaurants : « Mes restaurants », nom, heure et nombre d'écrans de chacun (seulement les siens)", async () => {
    await as("a");
    const html = await page();
    expect(html).toContain("Mes restaurants</h1>");
    const rows = html.split('data-testid="restaurant"').slice(1);
    expect(rows).toHaveLength(2);
    expect(visible(rows[0]!)).toContain("Bastille");
    expect(visible(rows[0]!)).toContain("1 écran · Ferme à 23:30");
    expect(visible(rows[1]!)).toContain("Heure de fermeture pas encore indiquée");
    expect(html.match(/name="nom"/g)).toHaveLength(2);
    expect(html.match(/type="time"/g)).toHaveLength(2);
    expect(html).toContain(`name="espaceClientId" value="${f.ids.A}"`);
    expect(html).not.toContain("Boulangerie Martin");
    expect(html).not.toContain(ids.martin);
    expect(html).toContain("Jusqu'à la fermeture");
    expect(html).toContain("01:30 = dans la nuit, après minuit");
  });

  it("un seul restaurant : seulement l'heure de fermeture, sans le mot « restaurant » ni renommage", async () => {
    await as("b");
    const html = await page();
    expect(html).toContain("Heure de fermeture de votre commerce</h1>");
    expect(visible(html).toLowerCase()).not.toContain("restaurant");
    expect(html).not.toContain('name="nom"');
    expect(html.match(/type="time"/g)).toHaveLength(1);
    expect(html).not.toContain("Le Comptoir");
  });

  it("admin dans l'espace d'un client : voit les restaurants de ce client seulement", async () => {
    await asAdminIn(f.ids.B);
    const html = await page();
    expect(html).toContain("Heure de fermeture de votre commerce");
    expect(html).not.toContain("Bastille");
  });

  it("admin hors espace : renvoyé vers l'admin ; non connecté : connexion", async () => {
    await as("admin");
    expect(await page()).toMatch(/^→ \/admin/);
    await as("anonyme");
    expect(await page()).toMatch(/^→ \/connexion/);
  });
});

describe("enregistrerRestaurant (commerçant)", () => {
  it("renomme et règle l'heure de son restaurant, avec confirmation ; aucune tâche créée", async () => {
    await as("a");
    const c = await client();
    expect(
      await c.enregistrerRestaurant(
        idle,
        form({ espaceClientId: f.ids.A, restaurantId: ids.montmartre, nom: "Abbesses", fermeture: "01:30" }),
      ),
    ).toEqual({ status: "ok", message: "Enregistré\u00a0: fermeture à 01:30." });
    expect(await restaurantRow(ids.montmartre)).toMatchObject({ name: "Abbesses", closingTime: "01:30" });
    expect(state.revalidated).toEqual(expect.arrayContaining(["/reglages", "/ecrans"]));
    expect(await db().select().from(jobs)).toEqual([]);
  });

  it("heure vidée : pas indiquée ; « Effacer l'heure » aussi", async () => {
    await as("a");
    const c = await client();
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.A, restaurantId: ids.bastille, nom: "Bastille", fermeture: "" })),
    ).toEqual({ status: "ok", message: "Enregistré\u00a0: heure de fermeture effacée." });
    expect((await restaurantRow(ids.bastille)).closingTime).toBeNull();
    await db().update(restaurants).set({ closingTime: "22:00" }).where(eq(restaurants.id, ids.bastille));
    expect(
      await c.enregistrerRestaurant(
        idle,
        form({ espaceClientId: f.ids.A, restaurantId: ids.bastille, nom: "Bastille", fermeture: "22:00", effacer: "1" }),
      ),
    ).toMatchObject({ status: "ok" });
    expect((await restaurantRow(ids.bastille)).closingTime).toBeNull();
  });

  it("T51 : aucune heure avant → jamais « effacée » ; 24 h/24 décoché avec une heure gardée puis vidée → « effacée »", async () => {
    await as("a");
    const c = await client();
    const save = (extra: Record<string, string> = {}) =>
      c.enregistrerRestaurant(
        idle,
        form({ espaceClientId: f.ids.A, restaurantId: ids.bastille, nom: "Bastille", fermeture: "", ...extra }),
      );
    const notSet = { status: "ok", message: "Enregistré. Heure de fermeture pas encore indiquée." };
    await db().update(restaurants).set({ closingTime: null }).where(eq(restaurants.id, ids.bastille));
    expect(await save()).toEqual(notSet);
    expect(await save({ effacer: "1" })).toEqual(notSet);
    await db().update(restaurants).set({ closingTime: "22:00", openAllDay: true }).where(eq(restaurants.id, ids.bastille));
    expect(await save()).toEqual({ status: "ok", message: "Enregistré\u00a0: heure de fermeture effacée." });
    expect(await restaurantRow(ids.bastille)).toMatchObject({ closingTime: null, openAllDay: false });
  });

  it("T51 : restaurant d'un autre client, heure vidée → « introuvable », son heure n'est ni dite ni changée", async () => {
    await as("a");
    const c = await client();
    await db().update(restaurants).set({ closingTime: "19:00" }).where(eq(restaurants.id, ids.martin));
    const result = await c.enregistrerRestaurant(
      idle,
      form({ espaceClientId: f.ids.A, restaurantId: ids.martin, fermeture: "" }),
    );
    expect(result).toMatchObject({ status: "error", message: translate("fr", "error.itemNotFound") });
    expect(JSON.stringify(result)).not.toContain("19:00");
    expect((await restaurantRow(ids.martin)).closingTime).toBe("19:00");
  });

  it("format invalide ou nom déjà pris : message de la garde, saisie renvoyée, rien d'enregistré", async () => {
    await as("a");
    const c = await client();
    for (const fermeture of ["7h30", "24:00", "7:30", "22:30:00"]) {
      expect(
        await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.A, restaurantId: ids.bastille, nom: "Nouveau", fermeture })),
      ).toEqual({ status: "error", message: CLOSING_TIME_INVALID, values: { nom: "Nouveau", fermeture, ouvert24h: false } });
    }
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.A, restaurantId: ids.bastille, nom: " MONTMARTRE ", fermeture: "" })),
    ).toMatchObject({ status: "error", message: RESTAURANT_NAME_TAKEN });
    expect(await restaurantRow(ids.bastille)).toMatchObject({ name: "Bastille", closingTime: "23:30" });
  });

  it("commerce à un seul restaurant : sans champ « nom », le nom ne change pas", async () => {
    await as("b");
    const c = await client();
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.B, restaurantId: ids.martin, fermeture: "19:00" })),
    ).toMatchObject({ status: "ok" });
    expect(await restaurantRow(ids.martin)).toMatchObject({ name: "Boulangerie Martin", closingTime: "19:00" });
  });

  it("isolation : le restaurant d'un autre client est introuvable (ni renommé ni réglé)", async () => {
    await as("b");
    const c = await client();
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.B, restaurantId: ids.bastille, nom: "Pirate", fermeture: "03:00" })),
    ).toMatchObject({ status: "error", message: "Élément introuvable. Rechargez la page." });
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.B, restaurantId: ids.bastille, fermeture: "03:00" })),
    ).toMatchObject({ status: "error", message: "Élément introuvable. Rechargez la page." });
    expect(await restaurantRow(ids.bastille)).toMatchObject({ name: "Bastille", closingTime: "23:30" });
    // Lecture : la garde ne lui montre pas les restaurants de A.
    const { getAuthService } = await import("@/server/auth/next");
    const session = (await getAuthService().getSession(state.headers))!;
    const data = createDataAccess(db());
    await expect(data.restaurants.get(session.ctx, ids.bastille)).rejects.toThrow("Restaurant introuvable.");
    expect((await data.restaurants.list(session.ctx)).map((r) => r.id)).toEqual([ids.martin]);
  });

  it("isolation : l'admin dans l'espace de A ne touche pas aux restaurants de B, mais règle ceux de A", async () => {
    await asAdminIn(f.ids.A);
    const c = await client();
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.A, restaurantId: ids.martin, fermeture: "03:00" })),
    ).toMatchObject({ status: "error", message: "Élément introuvable. Rechargez la page." });
    expect((await restaurantRow(ids.martin)).closingTime).toBeNull();
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.A, restaurantId: ids.montmartre, nom: "Montmartre", fermeture: "02:00" })),
    ).toMatchObject({ status: "ok" });
    // Le journal garde l'admin réel.
    const [line] = await db()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "restaurant.closing_time"), eq(auditLog.targetId, ids.montmartre)));
    expect(line).toMatchObject({ clientId: f.ids.A, actorUserId: f.ids.admin });
  });

  it("autre onglet (espace changé) : refusé, rien d'enregistré", async () => {
    await as("a");
    const c = await client();
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.B, restaurantId: ids.bastille, nom: "Bastille", fermeture: "" })),
    ).toEqual({ status: "error", message: OTHER_TAB_ERROR });
    expect(await c.enregistrerRestaurant(idle, form({ restaurantId: ids.bastille, nom: "Bastille", fermeture: "" }))).toEqual({
      status: "error",
      message: OTHER_TAB_ERROR,
    });
    expect((await restaurantRow(ids.bastille)).closingTime).toBe("23:30");
  });

  it("admin hors espace : renvoyé vers l'admin", async () => {
    await as("admin");
    const c = await client();
    expect(await attempt(() => c.enregistrerRestaurant(idle, form({ restaurantId: ids.bastille, fermeture: "" })))).toBe(
      "→ /admin",
    );
  });
});

// --- Commerçant : « Mes écrans » ---------------------------------------------------

describe("« Mes écrans » et les restaurants", () => {
  async function mesEcrans(): Promise<string> {
    const Page = (await import("@/app/(client)/ecrans/page")).default;
    return render(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never));
  }

  it("plusieurs restaurants : chaque carte rangée sous le nom de son restaurant et un lien « Mes restaurants »", async () => {
    await as("a");
    const html = await mesEcrans();
    const cards = html.split('data-testid="carte-ecran"').slice(1);
    expect(cards).toHaveLength(2);
    // T15b2 : le nom du restaurant est le titre de la section (plus sur la carte).
    const sections = html.split('data-testid="section-restaurant"').slice(1);
    const bySection = new Map(sections.map((s) => [/<h2[^>]*><span[^>]*>([^<]*)<\/span>/.exec(s)?.[1], s]));
    expect(bySection.get("Bastille")).toMatch(/<h3[^>]*>Vitrine<\/h3>/);
    expect(bySection.get("Bastille")).not.toContain("Terrasse");
    expect(bySection.get("Montmartre")).toMatch(/<h3[^>]*>Terrasse<\/h3>/);
    expect(html).toMatch(/href="\/reglages"[^>]*>Mes restaurants et heures de fermeture</);
  });

  it("un seul restaurant : rien ne change sur les cartes, lien « Heure de fermeture »", async () => {
    await as("b");
    const html = await mesEcrans();
    expect(html).not.toContain('data-testid="restaurant-carte"');
    expect(visible(html).toLowerCase()).not.toContain("restaurant");
    expect(html).toMatch(/href="\/reglages"[^>]*>Heure de fermeture</);
  });
});

// --- Reprises T15a1 ---------------------------------------------------------------

describe("reprises T15a1", () => {
  it("screens.create pour un client à plusieurs restaurants : « Choisissez un restaurant. » ; un seul : pris d'office", async () => {
    await as("admin");
    const { getAuthService } = await import("@/server/auth/next");
    const session = (await getAuthService().getSession(state.headers))!;
    const data = createDataAccess(db());
    await expect(data.screens.create(session.ctx, { clientId: f.ids.A, name: "Nouveau", xiboDisplayId: 50 })).rejects.toThrow(
      RESTAURANT_REQUIRED,
    );
    const created = await data.screens.create(session.ctx, { clientId: f.ids.B, name: "Nouveau", xiboDisplayId: 51 });
    expect(created.restaurantId).toBe(ids.martin);
    const free = await data.screens.create(session.ctx, { clientId: null, name: "Libre", xiboDisplayId: 52 });
    expect(free.restaurantId).toBeNull();
    expect(
      (await db().select({ n: sql<number>`count(*)::int` }).from(screens).where(eq(screens.xiboDisplayId, 50)))[0]!.n,
    ).toBe(0);
  });
});

// --- T15d : « Ouvert 24 h/24 » ---------------------------------------------------

describe("T15d — « Ouvert 24 h/24 » dans les réglages", () => {
  async function reglages(): Promise<string> {
    const Page = (await import("@/app/(client)/reglages/page")).default;
    return render(() => Page());
  }
  /** La case « Ouvert 24 h/24 » : vrai `<input type="checkbox">` dans un `<label>` d'au moins 44 px. */
  function checkboxes(html: string): string[] {
    return [...html.matchAll(/<label[^>]*min-h-11[^>]*><input[^>]*type="checkbox"[^>]*name="ouvert24h"[^>]*\/?>Ouvert 24 h\/24/g)].map(
      (m) => m[0],
    );
  }

  it("commerçant à plusieurs restaurants : une case par restaurant ; cochée → résumé « Ouvert 24 h/24 », heure masquée mais gardée", async () => {
    await db().update(restaurants).set({ openAllDay: true }).where(eq(restaurants.id, ids.bastille));
    await as("a");
    const html = await reglages();
    expect(checkboxes(html)).toHaveLength(2);
    const rows = html.split('data-testid="restaurant"').slice(1);
    expect(visible(rows[0]!)).toContain("1 écran · Ouvert 24 h/24");
    expect(visible(rows[0]!)).not.toContain("Ferme à 23:30");
    expect(rows[0]!).toMatch(/<input[^>]*type="checkbox"[^>]*checked/);
    // Heure masquée mais toujours dans le formulaire (gardée), pas de bouton « Effacer l'heure ».
    expect(rows[0]!).toMatch(/<label[^>]*hidden[^>]*>Heure de fermeture<input[^>]*value="23:30"/);
    expect(rows[0]!).not.toContain("Effacer l'heure");
    expect(rows[1]!).not.toMatch(/<input[^>]*type="checkbox"[^>]*checked/);
  });

  it("commerce à un seul restaurant : la case est là, jamais le mot « restaurant »", async () => {
    await db().update(restaurants).set({ openAllDay: true }).where(eq(restaurants.id, ids.martin));
    await as("b");
    const html = await reglages();
    expect(checkboxes(html)).toHaveLength(1);
    expect(visible(html)).toContain("Ouvert 24 h/24");
    expect(visible(html).toLowerCase()).not.toContain("restaurant");
  });

  it("fermeture à 06:00 : annoncée « le lendemain matin »", async () => {
    await db().update(restaurants).set({ closingTime: "06:00" }).where(eq(restaurants.id, ids.bastille));
    await as("a");
    expect(visible(await reglages())).toContain("Ferme à 06:00 (le lendemain matin)");
    await as("admin");
    const Page = (await import("@/app/admin/clients/[id]/page")).default;
    expect(visible(await render(() => Page(withId(f.ids.A) as never)))).toContain("ferme à 06:00 (le lendemain matin)");
  });

  it("enregistrerRestaurant : cocher garde l'heure ; décocher la remet en service ; confirmation sans « restaurant »", async () => {
    await as("a");
    const c = await client();
    expect(
      await c.enregistrerRestaurant(
        idle,
        form({ espaceClientId: f.ids.A, restaurantId: ids.bastille, nom: "Bastille", fermeture: "23:30", ouvert24h: "1" }),
      ),
    ).toEqual({ status: "ok", message: "Enregistré\u00a0: ouvert 24 h/24." });
    expect(await restaurantRow(ids.bastille)).toMatchObject({ openAllDay: true, closingTime: "23:30" });
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.A, restaurantId: ids.bastille, nom: "Bastille", fermeture: "23:30" })),
    ).toEqual({ status: "ok", message: "Enregistré\u00a0: fermeture à 23:30." });
    expect(await restaurantRow(ids.bastille)).toMatchObject({ openAllDay: false, closingTime: "23:30" });
  });

  it("isolation : B ne coche pas un restaurant de A ; l'admin dans l'espace de A règle ceux de A", async () => {
    await as("b");
    const c = await client();
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.B, restaurantId: ids.bastille, fermeture: "", ouvert24h: "1" })),
    ).toMatchObject({ status: "error", message: "Élément introuvable. Rechargez la page." });
    expect((await restaurantRow(ids.bastille)).openAllDay).toBe(false);
    await asAdminIn(f.ids.A);
    expect(
      await c.enregistrerRestaurant(
        idle,
        form({ espaceClientId: f.ids.A, restaurantId: ids.montmartre, nom: "Montmartre", fermeture: "", ouvert24h: "1" }),
      ),
    ).toMatchObject({ status: "ok" });
    expect((await restaurantRow(ids.montmartre)).openAllDay).toBe(true);
    expect((await restaurantRow(ids.martin)).openAllDay).toBe(false);
  });

  it("modifierRestaurant (équipe Tevee) : coche et décoche ; page du client : « ouvert 24 h/24 »", async () => {
    await as("admin");
    const a = await admin();
    expect(
      await a.modifierRestaurant(idle, form({ restaurantId: ids.martin, nom: "Boulangerie Martin", fermeture: "", ouvert24h: "1" })),
    ).toEqual({ status: "ok", message: "Restaurant « Boulangerie Martin » enregistré." });
    expect((await restaurantRow(ids.martin)).openAllDay).toBe(true);
    const Page = (await import("@/app/admin/clients/[id]/page")).default;
    const html = await render(() => Page(withId(f.ids.B) as never));
    expect(visible(html)).toContain("ouvert 24 h/24");
    expect(checkboxes(html)).toHaveLength(1);
    await a.modifierRestaurant(idle, form({ restaurantId: ids.martin, nom: "Boulangerie Martin", fermeture: "19:00" }));
    expect(await restaurantRow(ids.martin)).toMatchObject({ openAllDay: false, closingTime: "19:00" });
  });
});
