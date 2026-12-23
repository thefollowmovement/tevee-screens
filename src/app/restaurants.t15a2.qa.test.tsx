// T15a2 — tests QA (cas limites) des pages et actions des restaurants :
// isolation avec formulaires forgés, identifiants mélangés ou absurdes, heures
// limites, noms limites, client à un seul restaurant (aucun mot « restaurant »),
// client désactivé, changement de restaurant sans tâche Xibo.
// Même banc que restaurants.t15a2.test.tsx : page / action serveur → garde →
// session better-auth → base PGlite ; seuls next/headers, next/navigation et
// next/cache sont simulés. Aucun appel Xibo (rien ne doit en créer).
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { CLOSING_TIME_INVALID, RESTAURANT_NAME_TAKEN, RESTAURANT_REQUIRED } from "@/server/auth";
import { auditLog, clients, jobs, restaurants, screens, sessions } from "@/server/db/schema";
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
/** A (Le Comptoir) : Bastille (23:30) et Montmartre. B (Boulangerie Martin) : un seul. */
const ids = { bastille: "", montmartre: "", martin: "", vitrine: "", terrasse: "", four: "", libre: "" };
const UNKNOWN_UUID = "00000000-0000-4000-8000-000000000000";
const GENERIC_NOT_FOUND = "Élément introuvable. Rechargez la page.";
const RESTAURANT_NOT_FOUND = "Ce restaurant est introuvable. Rechargez la page.";
const CLIENT_NOT_FOUND = "Ce client est introuvable ou désactivé. Rechargez la page.";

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
  await db.update(clients).set({ active: true });
  const [bastille] = await db
    .insert(restaurants)
    .values({ clientId: f.ids.A, name: "Bastille", closingTime: "23:30" })
    .returning();
  const [montmartre] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning();
  const [martin] = await db.insert(restaurants).values({ clientId: f.ids.B, name: "Boulangerie Martin" }).returning();
  const screen = (values: typeof screens.$inferInsert) => db.insert(screens).values(values).returning().then((r) => r[0]!);
  const vitrine = await screen({ clientId: f.ids.A, restaurantId: bastille!.id, name: "Vitrine", xiboDisplayId: 1 });
  const terrasse = await screen({ clientId: f.ids.A, restaurantId: montmartre!.id, name: "Terrasse", xiboDisplayId: 2 });
  const four = await screen({ clientId: f.ids.B, restaurantId: martin!.id, name: "Four à pain", xiboDisplayId: 3 });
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
const allRestaurants = async () =>
  (await db().select().from(restaurants)).map((r) => `${r.clientId}|${r.name}|${r.closingTime ?? ""}`).sort();
async function reglages(): Promise<string> {
  const Page = (await import("@/app/(client)/reglages/page")).default;
  return render(() => Page());
}
async function mesEcrans(): Promise<string> {
  const Page = (await import("@/app/(client)/ecrans/page")).default;
  return render(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never));
}

// --- Isolation : commerçant -----------------------------------------------------

describe("QA isolation : enregistrerRestaurant avec des identifiants forgés", () => {
  it("commerçant B : restaurant de A, id inexistant, vide, très long, caractères de contrôle → introuvable, rien ne change", async () => {
    await as("b");
    const c = await client();
    const before = await allRestaurants();
    const forged = [ids.bastille, ids.montmartre, UNKNOWN_UUID, "", "   ", "x".repeat(5000), "abc\u0000def", `${ids.bastille}\n`];
    for (const restaurantId of forged) {
      const result = await c.enregistrerRestaurant(
        idle,
        form({ restaurantId, nom: "Piraté", fermeture: "02:00", espaceClientId: f.ids.B }),
      );
      expect(result, `restaurantId=${JSON.stringify(restaurantId.slice(0, 40))}`).toMatchObject({
        status: "error",
        message: GENERIC_NOT_FOUND,
      });
      // Le message d'un commerce seul ne parle jamais de « restaurant ».
      expect((result as { message: string }).message.toLowerCase()).not.toContain("restaurant");
    }
    expect(await allRestaurants()).toEqual(before);
    expect(await db().select().from(auditLog)).toEqual([]);
    expect(await db().select().from(jobs)).toEqual([]);
  });

  it("commerçant B qui forge espaceClientId = A (ou l'omet) : refusé comme autre onglet, rien ne change", async () => {
    await as("b");
    const c = await client();
    const before = await allRestaurants();
    for (const espace of [f.ids.A, "", undefined]) {
      const values: Record<string, string> = { restaurantId: ids.bastille, nom: "Piraté", fermeture: "02:00" };
      if (espace !== undefined) values.espaceClientId = espace;
      expect(await c.enregistrerRestaurant(idle, form(values))).toEqual({ status: "error", message: OTHER_TAB_ERROR });
    }
    // Même avec SON restaurant mais l'espace de A : refusé.
    expect(
      await c.enregistrerRestaurant(idle, form({ restaurantId: ids.martin, fermeture: "21:00", espaceClientId: f.ids.A })),
    ).toEqual({ status: "error", message: OTHER_TAB_ERROR });
    expect(await allRestaurants()).toEqual(before);
  });

  it("admin dans l'espace de B : restaurants de A introuvables, même avec espaceClientId = B ; espaceClientId = A → autre onglet", async () => {
    await asAdminIn(f.ids.B);
    const c = await client();
    const before = await allRestaurants();
    for (const restaurantId of [ids.bastille, ids.montmartre]) {
      expect(
        await c.enregistrerRestaurant(idle, form({ restaurantId, nom: "Piraté", fermeture: "", espaceClientId: f.ids.B })),
      ).toMatchObject({ status: "error", message: GENERIC_NOT_FOUND });
      expect(
        await c.enregistrerRestaurant(idle, form({ restaurantId, nom: "Piraté", fermeture: "", espaceClientId: f.ids.A })),
      ).toEqual({ status: "error", message: OTHER_TAB_ERROR });
    }
    expect(await allRestaurants()).toEqual(before);
  });

  it("client désactivé : le commerçant est renvoyé à la connexion, rien n'est enregistré ; l'admin dans l'espace perd l'espace", async () => {
    await as("a");
    await db().update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    const c = await client();
    expect(
      await attempt(() =>
        c.enregistrerRestaurant(idle, form({ restaurantId: ids.bastille, fermeture: "01:00", espaceClientId: f.ids.A })),
      ),
    ).toMatch(/^→ \/connexion/);
    expect(await reglages()).toMatch(/^→ \/connexion/);
    expect(await restaurantRow(ids.bastille)).toMatchObject({ closingTime: "23:30" });

    await db().update(clients).set({ active: true }).where(eq(clients.id, f.ids.A));
    await asAdminIn(f.ids.A);
    await db().update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    const result = await attempt(() =>
      c.enregistrerRestaurant(idle, form({ restaurantId: ids.bastille, fermeture: "01:00", espaceClientId: f.ids.A })),
    );
    expect(typeof result === "string" ? result : (result as { status: string }).status).not.toBe("ok");
    expect(await restaurantRow(ids.bastille)).toMatchObject({ closingTime: "23:30" });
  });
});

// --- Heures limites -------------------------------------------------------------

describe("QA heures de fermeture limites (commerçant)", () => {
  const valid: [string, string][] = [
    ["00:00", "00:00"],
    ["05:59", "05:59"],
    ["06:00", "06:00"],
    ["23:59", "23:59"],
    ["  22:30  ", "22:30"],
  ];
  for (const [input, stored] of valid) {
    it(`« ${input} » acceptée et enregistrée « ${stored} »`, async () => {
      await as("a");
      const c = await client();
      const result = await c.enregistrerRestaurant(
        idle,
        form({ restaurantId: ids.montmartre, nom: "Montmartre", fermeture: input, espaceClientId: f.ids.A }),
      );
      expect(result).toEqual({ status: "ok", message: `Enregistré\u00a0: fermeture à ${stored}.` });
      expect(await restaurantRow(ids.montmartre)).toMatchObject({ closingTime: stored });
    });
  }

  const invalid = ["24:00", "7:5", "7:05", "07:5", "25:00", "23:60", "22h30", "22:30:00", "２２:３０", "-1:00", "midi", "22:30\u0000"];
  for (const input of invalid) {
    it(`« ${JSON.stringify(input)} » refusée avec le message de la garde, saisie conservée, rien d'enregistré`, async () => {
      await as("a");
      const c = await client();
      const result = await c.enregistrerRestaurant(
        idle,
        form({ restaurantId: ids.bastille, nom: "Bastille", fermeture: input, espaceClientId: f.ids.A }),
      );
      expect(result).toEqual({
        status: "error",
        message: CLOSING_TIME_INVALID,
        values: { nom: "Bastille", fermeture: input, ouvert24h: false },
      });
      expect(await restaurantRow(ids.bastille)).toMatchObject({ name: "Bastille", closingTime: "23:30" });
      expect(await db().select().from(auditLog)).toEqual([]);
    });
  }

  it("vide ou seulement des espaces : « vide » efface, espaces seuls refusés (pas d'effacement silencieux)", async () => {
    await as("a");
    const c = await client();
    expect(
      await c.enregistrerRestaurant(idle, form({ restaurantId: ids.bastille, nom: "Bastille", fermeture: "", espaceClientId: f.ids.A })),
    ).toEqual({ status: "ok", message: "Enregistré\u00a0: heure de fermeture effacée." });
    expect(await restaurantRow(ids.bastille)).toMatchObject({ closingTime: null });
    await db().update(restaurants).set({ closingTime: "23:30" }).where(eq(restaurants.id, ids.bastille));
    const spaces = await c.enregistrerRestaurant(
      idle,
      form({ restaurantId: ids.bastille, nom: "Bastille", fermeture: "   ", espaceClientId: f.ids.A }),
    );
    expect(spaces).toMatchObject({ status: "error", message: CLOSING_TIME_INVALID });
    expect(await restaurantRow(ids.bastille)).toMatchObject({ closingTime: "23:30" });
  });

  it("page : 00:00 et 05:59 annoncées « dans la nuit, après minuit », 06:00 et 23:59 non", async () => {
    await as("admin");
    const ClientPage = (await import("@/app/admin/clients/[id]/page")).default;
    for (const [time, night] of [
      ["00:00", true],
      ["05:59", true],
      ["06:00", false],
      ["23:59", false],
    ] as const) {
      await db().update(restaurants).set({ closingTime: time }).where(eq(restaurants.id, ids.montmartre));
      await as("a");
      const html = visible(await reglages());
      const line = new RegExp(`Ferme à ${time}( \\(dans la nuit, après minuit\\))?`).exec(html);
      expect(line, time).not.toBeNull();
      expect(Boolean(line![1]), time).toBe(night);
      await as("admin");
      const adminHtml = visible(await render(() => ClientPage(withId(f.ids.A) as never)));
      expect(adminHtml.includes(`ferme à ${time} (dans la nuit, après minuit)`), `admin ${time}`).toBe(night);
    }
  });
});

// --- Noms limites ---------------------------------------------------------------

describe("QA noms de restaurant limites", () => {
  it("doublon casse/espaces au renommage (commerçant) : refusé, et l'heure saisie n'est PAS enregistrée à moitié", async () => {
    await as("a");
    const c = await client();
    for (const nom of ["bastille", "  BASTILLE  ", "Bastille", "\tbastille\t"]) {
      const result = await c.enregistrerRestaurant(
        idle,
        form({ restaurantId: ids.montmartre, nom, fermeture: "02:00", espaceClientId: f.ids.A }),
      );
      expect(result, JSON.stringify(nom)).toEqual({
        status: "error",
        message: RESTAURANT_NAME_TAKEN,
        values: { nom, fermeture: "02:00", ouvert24h: false },
      });
    }
    expect(await restaurantRow(ids.montmartre)).toMatchObject({ name: "Montmartre", closingTime: null });
  });

  it("renommer son propre restaurant en changeant seulement la casse est permis", async () => {
    await as("a");
    const c = await client();
    expect(
      await c.enregistrerRestaurant(idle, form({ restaurantId: ids.bastille, nom: "BASTILLE", fermeture: "23:30", espaceClientId: f.ids.A })),
    ).toMatchObject({ status: "ok" });
    expect(await restaurantRow(ids.bastille)).toMatchObject({ name: "BASTILLE" });
  });

  it("le même nom qu'un restaurant d'un AUTRE client est permis (doublon par client seulement)", async () => {
    await as("a");
    const c = await client();
    expect(
      await c.enregistrerRestaurant(
        idle,
        form({ restaurantId: ids.montmartre, nom: "boulangerie martin", fermeture: "", espaceClientId: f.ids.A }),
      ),
    ).toMatchObject({ status: "ok" });
  });

  it("nom vide, espaces, 101 caractères, caractères de contrôle : refusé ; 100 caractères : accepté", async () => {
    await as("a");
    const c = await client();
    for (const [nom, message] of [
      ["", "Le nom du restaurant doit faire entre 1 et 100 caractères."],
      ["    ", "Le nom du restaurant doit faire entre 1 et 100 caractères."],
      ["é".repeat(101), "Le nom du restaurant doit faire entre 1 et 100 caractères."],
      ["Bar\u0007Tabac", "Le nom du restaurant contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau."],
      ["Bar\nTabac", "Le nom du restaurant contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau."],
      ["Bar\u0000", "Le nom du restaurant contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau."],
    ] as const) {
      expect(
        await c.enregistrerRestaurant(idle, form({ restaurantId: ids.montmartre, nom, fermeture: "", espaceClientId: f.ids.A })),
        JSON.stringify(nom),
      ).toMatchObject({ status: "error", message });
    }
    expect(await restaurantRow(ids.montmartre)).toMatchObject({ name: "Montmartre" });
    const long = "é".repeat(100);
    expect(
      await c.enregistrerRestaurant(idle, form({ restaurantId: ids.montmartre, nom: long, fermeture: "", espaceClientId: f.ids.A })),
    ).toMatchObject({ status: "ok" });
    expect(await restaurantRow(ids.montmartre)).toMatchObject({ name: long });
  });

  it("un nom avec du HTML est affiché comme du texte (pas injecté) sur /reglages, « Mes écrans » et la page admin", async () => {
    const evil = `<img src=x onerror=alert(1)>`;
    await db().update(restaurants).set({ name: evil }).where(eq(restaurants.id, ids.montmartre));
    await as("a");
    const Page = (await import("@/app/(client)/reglages/page")).default;
    const raw = renderToStaticMarkup((await Page()) as ReactElement);
    expect(raw).not.toContain("<img");
    expect(raw).toContain("&lt;img");
    const Ecrans = (await import("@/app/(client)/ecrans/page")).default;
    const rawEcrans = renderToStaticMarkup(
      (await Ecrans({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never)) as ReactElement,
    );
    expect(rawEcrans).not.toContain("<img");
    await as("admin");
    const ClientPage = (await import("@/app/admin/clients/[id]/page")).default;
    const rawAdmin = renderToStaticMarkup((await ClientPage(withId(f.ids.A) as never)) as ReactElement);
    expect(rawAdmin).not.toContain("<img");
  });

  it("creerRestaurant (admin) : nom à caractère de contrôle refusé ; client inexistant / id absurde / client vide → introuvable", async () => {
    await as("admin");
    const a = await admin();
    expect(await a.creerRestaurant(idle, form({ clientId: f.ids.A, nom: "Gare\u0007" }))).toMatchObject({
      status: "error",
      message: "Le nom du restaurant contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau.",
    });
    for (const clientId of [UNKNOWN_UUID, "", "x".repeat(5000), "a\u0000b"]) {
      expect(await a.creerRestaurant(idle, form({ clientId, nom: "Gare" })), clientId.slice(0, 20)).toMatchObject({
        status: "error",
        message: CLIENT_NOT_FOUND,
        values: { nom: "Gare" },
      });
    }
    expect(await db().select().from(restaurants).where(eq(restaurants.name, "Gare"))).toEqual([]);
  });

  it("creerRestaurant (admin) : deux créations simultanées du même nom → une seule réussit", async () => {
    await as("admin");
    const a = await admin();
    const results = await Promise.all([
      a.creerRestaurant(idle, form({ clientId: f.ids.B, nom: "Gare" })),
      a.creerRestaurant(idle, form({ clientId: f.ids.B, nom: " gare " })),
    ]);
    expect(results.filter((r) => r.status === "ok")).toHaveLength(1);
    expect(results.find((r) => r.status === "error")).toMatchObject({ message: RESTAURANT_NAME_TAKEN });
    expect(await db().select().from(restaurants).where(eq(restaurants.clientId, f.ids.B))).toHaveLength(2);
  });
});

// --- Commerce à un seul restaurant ------------------------------------------------

describe("QA commerce à un seul restaurant : jamais le mot « restaurant »", () => {
  it("messages de l'action (succès, effacement, heure invalide, élément d'un autre client) sans le mot « restaurant »", async () => {
    await as("b");
    const c = await client();
    const messages: string[] = [];
    for (const fermeture of ["21:00", "", "24:00", "7:5"]) {
      const r = await c.enregistrerRestaurant(idle, form({ restaurantId: ids.martin, fermeture, espaceClientId: f.ids.B }));
      messages.push((r as { message: string }).message);
    }
    const effacer = form({ restaurantId: ids.martin, fermeture: "21:00", espaceClientId: f.ids.B });
    effacer.set("effacer", "1");
    messages.push(((await c.enregistrerRestaurant(idle, effacer)) as { message: string }).message);
    messages.push(
      ((await c.enregistrerRestaurant(idle, form({ restaurantId: ids.bastille, fermeture: "21:00", espaceClientId: f.ids.B }))) as {
        message: string;
      }).message,
    );
    for (const m of messages) expect(m.toLowerCase(), m).not.toContain("restaurant");
    expect(await restaurantRow(ids.martin)).toMatchObject({ name: "Boulangerie Martin", closingTime: null });
  });

  it("/reglages et « Mes écrans » : ni texte visible ni nom accessible (aria-label, sr-only) avec « restaurant »", async () => {
    await db().update(restaurants).set({ closingTime: "01:30" }).where(eq(restaurants.id, ids.martin));
    for (const who of ["b", "espace B"] as const) {
      if (who === "b") await as("b");
      else await asAdminIn(f.ids.B);
      for (const html of [await reglages(), await mesEcrans()]) {
        expect(html.startsWith("→"), who).toBe(false);
        expect(visible(html).toLowerCase(), who).not.toContain("restaurant");
        const labels = [...html.matchAll(/aria-label="([^"]*)"/g)].map((m) => m[1]!.toLowerCase());
        for (const l of labels) expect(l, who).not.toContain("restaurant");
        expect(html).not.toContain('data-testid="restaurant-carte"');
      }
    }
  });

  it("client à un seul restaurant dont le nom contient « Restaurant » : jamais affiché", async () => {
    await db().update(restaurants).set({ name: "Restaurant Chez Paul" }).where(eq(restaurants.id, ids.martin));
    await as("b");
    for (const html of [await reglages(), await mesEcrans()]) {
      expect(visible(html)).not.toContain("Chez Paul");
    }
  });
});

// --- « Mes écrans » : nombre de restaurants ---------------------------------------

describe("QA « Mes écrans » : noms des restaurants", () => {
  it("plusieurs restaurants dont un sans écran : les noms sont quand même affichés (2 restaurants comptés)", async () => {
    await db().update(screens).set({ restaurantId: ids.bastille }).where(eq(screens.id, ids.terrasse));
    await as("a");
    const html = await mesEcrans();
    // T15b2 : le nom est le titre de la section (plus répété sur chaque carte) ; les 2 cartes y sont.
    const sections = html.split('data-testid="section-restaurant"').slice(1);
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatch(/<h2[^>]*><span[^>]*>Bastille<\/span>/);
    expect(sections[0]!.match(/data-testid="carte-ecran"/g)).toHaveLength(2);
    expect(html).toMatch(/href="\/reglages"[^>]*>Mes restaurants et heures de fermeture</);
    expect(html).not.toContain("Boulangerie Martin");
  });

  it("admin dans l'espace de A : noms de A ; dans l'espace de B : rien de A", async () => {
    await asAdminIn(f.ids.A);
    const a = await mesEcrans();
    expect(a).toContain(">Bastille<");
    await asAdminIn(f.ids.B);
    const b = await mesEcrans();
    expect(b).not.toContain("Bastille");
    expect(b).not.toContain("Montmartre");
  });
});

// --- Attribution (admin) : formulaires forgés ------------------------------------

describe("QA attribution d'un écran : valeurs « idClient:idRestaurant » forgées", () => {
  const base = () => ({ screenId: ids.libre, nom: "Bar", attenduClientId: "", attenduTacheId: "" });

  it("mélanges client/restaurant, séparateurs absurdes, ids inexistants : refusé, aucune tâche, écran inchangé", async () => {
    await as("admin");
    const a = await admin();
    const cases: [string, string][] = [
      [`${f.ids.B}:${ids.bastille}`, RESTAURANT_NOT_FOUND],
      [`${f.ids.A}:${ids.martin}`, RESTAURANT_NOT_FOUND],
      [`${f.ids.A}:${ids.bastille}:x`, RESTAURANT_NOT_FOUND],
      [`${f.ids.A}:${UNKNOWN_UUID}`, RESTAURANT_NOT_FOUND],
      [`${f.ids.A}:${"r".repeat(5000)}`, RESTAURANT_NOT_FOUND],
      [`${f.ids.A}:a\u0000b`, RESTAURANT_NOT_FOUND],
      [`${f.ids.A}:`, RESTAURANT_REQUIRED],
      [`${f.ids.A}`, RESTAURANT_REQUIRED],
      [`:${ids.bastille}`, "Choisissez un client."],
      [":", "Choisissez un client."],
      [`${UNKNOWN_UUID}:${ids.bastille}`, CLIENT_NOT_FOUND],
      [`${UNKNOWN_UUID}`, CLIENT_NOT_FOUND],
      [`${ids.bastille}`, CLIENT_NOT_FOUND],
    ];
    for (const [value, message] of cases) {
      expect(await a.attribuerEcran(idle, form({ ...base(), clientId: value })), value.slice(0, 80)).toEqual({
        status: "error",
        message,
      });
    }
    expect(await screenRow(ids.libre)).toMatchObject({ clientId: null, restaurantId: null });
    expect(await db().select().from(jobs)).toEqual([]);
  });

  it("client désactivé : refusé même avec un de ses restaurants ; il n'est plus proposé dans le menu", async () => {
    await db().update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    await as("admin");
    const a = await admin();
    for (const value of [`${f.ids.A}:${ids.bastille}`, f.ids.A]) {
      expect(await a.attribuerEcran(idle, form({ ...base(), clientId: value })), value).toMatchObject({ status: "error" });
    }
    expect(
      (await a.attribuerEcran(idle, form({ ...base(), clientId: `${f.ids.A}:${ids.bastille}` }))) as { message: string },
    ).toMatchObject({ message: "Ce client est désactivé\u00a0: réactivez-le avant de lui attribuer un écran." });
    expect(await screenRow(ids.libre)).toMatchObject({ clientId: null, restaurantId: null });
    expect(await db().select().from(jobs)).toEqual([]);
    const Page = (await import("@/app/admin/ecrans/[id]/page")).default;
    const html = await render(() => Page(withId(ids.libre) as never));
    expect(html).not.toContain("Le Comptoir");
    expect(html).not.toContain(ids.bastille);
  });

  it("changement de client (A → B) avec un restaurant de A forgé : refusé ; avec B seul : restaurant de B pris d'office", async () => {
    await as("admin");
    const a = await admin();
    const expected = { attenduClientId: f.ids.A, attenduTacheId: "" };
    expect(
      await a.attribuerEcran(idle, form({ screenId: ids.vitrine, nom: "Caisse", clientId: `${f.ids.B}:${ids.bastille}`, ...expected })),
    ).toEqual({ status: "error", message: RESTAURANT_NOT_FOUND });
    expect(await screenRow(ids.vitrine)).toMatchObject({ clientId: f.ids.A, restaurantId: ids.bastille });
    expect(await db().select().from(jobs)).toEqual([]);
    expect(
      await attempt(() => a.attribuerEcran(idle, form({ screenId: ids.vitrine, nom: "Caisse", clientId: f.ids.B, ...expected }))),
    ).toBe(`→ /admin/ecrans/${ids.vitrine}?demande=attribution`);
    expect(await screenRow(ids.vitrine)).toMatchObject({ clientId: f.ids.B, restaurantId: ids.martin });
  });

  it("ajouter un 2e restaurant à B : le menu d'attribution passe B en « Client — Restaurant » et B seul demande un choix", async () => {
    await as("admin");
    const a = await admin();
    expect(await a.creerRestaurant(idle, form({ clientId: f.ids.B, nom: "Croix-Rousse" }))).toMatchObject({ status: "ok" });
    const Page = (await import("@/app/admin/ecrans/[id]/page")).default;
    const html = await render(() => Page(withId(ids.libre) as never));
    expect(html).toContain('<optgroup label="Boulangerie Martin">');
    expect(html).not.toContain(`<option value="${f.ids.B}">`);
    expect(await a.attribuerEcran(idle, form({ ...base(), clientId: f.ids.B }))).toEqual({
      status: "error",
      message: RESTAURANT_REQUIRED,
    });
  });
});

// --- Changement de restaurant (admin) ---------------------------------------------

describe("QA changerRestaurantEcran : jamais de tâche Xibo", () => {
  it("écran de B vers un restaurant de A, ids absurdes : refusé ; même restaurant : ok sans tâche", async () => {
    await as("admin");
    const a = await admin();
    expect(await a.changerRestaurantEcran(idle, form({ screenId: ids.four, restaurantId: ids.bastille }))).toEqual({
      status: "error",
      message: RESTAURANT_NOT_FOUND,
    });
    for (const restaurantId of [UNKNOWN_UUID, "x".repeat(5000), "a\u0000b"]) {
      expect(await a.changerRestaurantEcran(idle, form({ screenId: ids.vitrine, restaurantId }))).toEqual({
        status: "error",
        message: RESTAURANT_NOT_FOUND,
      });
    }
    for (const screenId of ["", UNKNOWN_UUID, "a\u0000b"]) {
      expect(await a.changerRestaurantEcran(idle, form({ screenId, restaurantId: ids.montmartre }))).toEqual({
        status: "error",
        message: "Cet écran est introuvable. Rechargez la page.",
      });
    }
    expect(await screenRow(ids.four)).toMatchObject({ clientId: f.ids.B, restaurantId: ids.martin });
    expect(await screenRow(ids.vitrine)).toMatchObject({ restaurantId: ids.bastille });
    expect(await a.changerRestaurantEcran(idle, form({ screenId: ids.vitrine, restaurantId: ids.bastille }))).toMatchObject({
      status: "ok",
    });
    expect(await db().select().from(jobs)).toEqual([]);
  });

  it("aller-retour Bastille → Montmartre → Bastille : nombre d'écrans à jour, client et nom inchangés, aucune tâche", async () => {
    await as("admin");
    const a = await admin();
    const before = await screenRow(ids.vitrine);
    await a.changerRestaurantEcran(idle, form({ screenId: ids.vitrine, restaurantId: ids.montmartre }));
    const ClientPage = (await import("@/app/admin/clients/[id]/page")).default;
    const html = visible(await render(() => ClientPage(withId(f.ids.A) as never)));
    expect(html).toContain("Montmartre 2 écrans");
    expect(html).toContain("Bastille 0 écran");
    await a.changerRestaurantEcran(idle, form({ screenId: ids.vitrine, restaurantId: ids.bastille }));
    const after = await screenRow(ids.vitrine);
    expect(after).toMatchObject({
      clientId: before.clientId,
      name: before.name,
      xiboDisplayId: before.xiboDisplayId,
      restaurantId: ids.bastille,
    });
    expect(await db().select().from(jobs)).toEqual([]);
  });
});

// --- Admin : modifierRestaurant ---------------------------------------------------

describe("QA modifierRestaurant (admin) : cas limites", () => {
  it("heure 24:00 / 7:5 refusées, saisie conservée ; restaurant inexistant ou id absurde → introuvable", async () => {
    await as("admin");
    const a = await admin();
    for (const fermeture of ["24:00", "7:5"]) {
      expect(await a.modifierRestaurant(idle, form({ restaurantId: ids.bastille, nom: "Bastille", fermeture }))).toEqual({
        status: "error",
        message: CLOSING_TIME_INVALID,
        values: { nom: "Bastille", fermeture, ouvert24h: false },
      });
    }
    for (const restaurantId of [UNKNOWN_UUID, "", "a\u0000b"]) {
      expect(await a.modifierRestaurant(idle, form({ restaurantId, nom: "X", fermeture: "" }))).toMatchObject({
        status: "error",
        message: RESTAURANT_NOT_FOUND,
      });
    }
    expect(await restaurantRow(ids.bastille)).toMatchObject({ name: "Bastille", closingTime: "23:30" });
  });

  it("renommer un restaurant de A avec le nom d'un restaurant de B est permis ; avec celui d'un autre restaurant de A : refusé", async () => {
    await as("admin");
    const a = await admin();
    expect(
      await a.modifierRestaurant(idle, form({ restaurantId: ids.montmartre, nom: "Boulangerie Martin", fermeture: "" })),
    ).toMatchObject({ status: "ok" });
    expect(await a.modifierRestaurant(idle, form({ restaurantId: ids.montmartre, nom: " BASTILLE", fermeture: "" }))).toMatchObject({
      status: "error",
      message: RESTAURANT_NAME_TAKEN,
    });
  });
});
