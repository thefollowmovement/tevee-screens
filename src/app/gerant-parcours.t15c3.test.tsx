// T15c3 : parcours d'un compte gérant, pages rendues côté serveur de bout en
// bout (page → garde → session better-auth → base PGlite).
// Client A (Le Comptoir) : Bastille (Vitrine), Montmartre (Terrasse secrète),
// Opéra (Salle Opéra). Le gérant limité à Bastille ne voit rien de Montmartre
// ni d'Opéra ; la rangée de filtre par restaurant est masquée (un seul) ; le
// gérant limité à Bastille + Montmartre voit les deux et le filtre, pas Opéra.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  alerts,
  auditLog,
  campaignMedia,
  campaigns,
  campaignScreens,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";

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
    throw new NotFound();
  },
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
const ids = { bastille: "", montmartre: "", opera: "", vitrine: "", terrasse: "", salle: "", mixte: "", cMontmartre: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t15c3-"));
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
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(expressBroadcasts);
  await db.delete(campaigns);
  await db.delete(screenItems);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(userRestaurants);
  await db.delete(restaurants);
  await db.update(users).set({ limitedToRestaurants: false });
  const resto = async (name: string) => (await db.insert(restaurants).values({ clientId: f.ids.A, name }).returning())[0]!.id;
  ids.bastille = await resto("Bastille");
  ids.montmartre = await resto("Montmartre");
  ids.opera = await resto("Opéra");
  await db.insert(restaurants).values({ clientId: f.ids.B, name: "Boulangerie Martin" });
  const screen = async (restaurantId: string, name: string, n: number) =>
    (
      await db
        .insert(screens)
        .values({ clientId: f.ids.A, restaurantId, name, xiboDisplayId: n, lastSeenAt: new Date() })
        .returning()
    )[0]!.id;
  ids.vitrine = await screen(ids.bastille, "Vitrine", 1);
  ids.terrasse = await screen(ids.montmartre, "Terrasse secrète", 2);
  ids.salle = await screen(ids.opera, "Salle Opéra", 3);
  const [menu] = await db
    .insert(media)
    .values({ clientId: f.ids.A, name: "Menu partagé", type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId: 11 })
    .returning();
  await db.insert(screenItems).values({ screenId: ids.terrasse, mediaId: menu!.id, position: 0 });
  const campaign = async (name: string, screenIds: string[]) => {
    const [row] = await db
      .insert(campaigns)
      .values({ clientId: f.ids.A, name, frequency: "daily", allDay: true, startDate: "2037-01-01", mode: "replace" })
      .returning();
    await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId: menu!.id, position: 0 });
    for (const screenId of screenIds) await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
    return row!.id;
  };
  await campaign("Campagne Bastille", [ids.vitrine]);
  ids.mixte = await campaign("Campagne mixte", [ids.vitrine, ids.terrasse]);
  ids.cMontmartre = await campaign("Campagne Montmartre", [ids.terrasse]);
  await campaign("Campagne Opéra", [ids.salle]);
  // Diffusion express en cours sur la Terrasse (Montmartre) seulement.
  const [express] = await db
    .insert(expressBroadcasts)
    .values({
      clientId: f.ids.A,
      mediaId: menu!.id,
      startsAt: new Date(Date.now() - 600_000),
      endsAt: new Date(Date.now() + 3_600_000),
      status: "active",
    })
    .returning();
  await db.insert(expressBroadcastScreens).values({ broadcastId: express!.id, screenId: ids.terrasse });
});

/** Le compte A devient gérant de ces restaurants (lu en base à la prochaine requête). */
async function gerant(restaurantIds: string[]) {
  const { db } = f.handle;
  await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  for (const restaurantId of restaurantIds) {
    await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId, clientId: f.ids.A });
  }
  state.headers = await f.login("a");
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

async function render(load: () => unknown): Promise<string> {
  try {
    return decode(renderToStaticMarkup((await load()) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const props = (searchParams: Record<string, string> = {}) =>
  ({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) }) as never;

const pages = {
  ecrans: () => render(async () => (await import("@/app/(client)/ecrans/page")).default(props())),
  campagnes: () => render(async () => (await import("@/app/(client)/campagnes/page")).default(props())),
  nouvelleCampagne: () => render(async () => (await import("@/app/(client)/campagnes/nouvelle/page")).default()),
  express: () => render(async () => (await import("@/app/(client)/diffusion-express/page")).default()),
  reglages: () => render(async () => (await import("@/app/(client)/reglages/page")).default()),
  mediatheque: () => render(async () => (await import("@/app/(client)/mediatheque/page")).default(props())),
};
const modifier = (id: string) =>
  render(async () =>
    (await import("@/app/(client)/campagnes/[id]/modifier/page")).default({ params: Promise.resolve({ id }) } as never),
  );

/** Restaurants proposés dans la rangée de filtre (`null` : pas de rangée). */
function filterRow(html: string): string[] | null {
  const start = html.indexOf('data-testid="filtre-restaurant"');
  if (start === -1) return null;
  const nav = html.slice(start, html.indexOf("</nav>", start));
  return [...nav.matchAll(/data-restaurant="([^"]+)"/g)].map((m) => m[1]!);
}

describe("T15c3 — parcours du gérant limité à Bastille", () => {
  const OTHERS = ["Montmartre", "Terrasse secrète", "Opéra", "Salle Opéra", "Campagne Montmartre", "Campagne Opéra"];

  it.each(Object.keys(pages) as (keyof typeof pages)[])("%s : aucun écran ni restaurant d'ailleurs", async (name) => {
    await gerant([ids.bastille]);
    const html = await pages[name]();
    expect(html).not.toMatch(/^→|^404$/);
    for (const secret of OTHERS) expect(html).not.toContain(secret);
    for (const id of [ids.montmartre, ids.opera, ids.terrasse, ids.salle, ids.cMontmartre]) expect(html).not.toContain(id);
    // Un seul restaurant : pas de rangée de filtre.
    expect(filterRow(html)).toBeNull();
  });

  it("« Mes écrans » : la Vitrine ; « Réglages » : seulement Bastille, présenté comme un commerce à un seul restaurant", async () => {
    await gerant([ids.bastille]);
    expect(await pages.ecrans()).toContain("Vitrine");
    const reglages = await pages.reglages();
    expect(reglages).toContain('data-testid="fermeture-unique"');
    expect(reglages).toContain(`name="restaurantId" value="${ids.bastille}"`);
    expect([...reglages.matchAll(/name="restaurantId"/g)]).toHaveLength(1);
  });

  it("« Campagnes » : sa campagne et la campagne partagée (comptée, pas nommée) ; création : seulement la Vitrine", async () => {
    await gerant([ids.bastille]);
    const liste = await pages.campagnes();
    expect(liste).toContain("Campagne Bastille");
    expect(liste).toContain("Campagne mixte");
    expect(liste).toContain("Vitrine + 1 écran d'un autre restaurant");
    const nouvelle = await pages.nouvelleCampagne();
    expect(nouvelle).toContain(`value="${ids.vitrine}"`);
    expect([...nouvelle.matchAll(/name="screenIds"/g)]).toHaveLength(1);
  });

  it("« Diffusion express » : la diffusion de Montmartre n'apparaît pas ; seule la Vitrine est proposée", async () => {
    await gerant([ids.bastille]);
    const html = await pages.express();
    expect(html).not.toContain('data-testid="diffusion"');
    expect(html).toContain('data-testid="aucune-diffusion"');
    expect(html).not.toContain(`value="${ids.terrasse}"`);
    expect(html).not.toMatch(/Tous les restaurants|Tout le restaurant/);
  });

  it("« Modifier » une campagne partagée : phrase lisible + retour aux campagnes, sans formulaire ; hors de ses restaurants : introuvable", async () => {
    await gerant([ids.bastille]);
    const html = await modifier(ids.mixte);
    expect(html).toContain(
      "Cette campagne passe aussi sur les écrans d'autres restaurants\u00a0: seul le responsable du compte peut la modifier.",
    );
    const note = html.slice(html.indexOf('data-testid="campagne-partagee"'));
    expect(note).toMatch(/<a[^>]*href="\/campagnes"[^>]*>Retour aux campagnes<\/a>/);
    expect(html).not.toContain('name="screenIds"');
    expect(html).not.toContain("Terrasse secrète");
    expect(html).not.toMatch(/Une erreur|Something went wrong/i);
    expect(await modifier(ids.cMontmartre)).toBe("404");
  });
});

describe("T15c3 — gérant limité à Bastille + Montmartre", () => {
  it("« Mes écrans » et « Campagnes » : filtre avec ses deux restaurants, jamais Opéra", async () => {
    await gerant([ids.bastille, ids.montmartre]);
    const ecrans = await pages.ecrans();
    expect(filterRow(ecrans)).toEqual(["tous", ids.bastille, ids.montmartre]);
    expect(ecrans).toContain("Vitrine");
    expect(ecrans).toContain("Terrasse secrète");
    const campagnes = await pages.campagnes();
    expect(filterRow(campagnes)).toEqual(["tous", ids.bastille, ids.montmartre]);
    expect(campagnes).toContain("Campagne Montmartre");
    for (const html of [ecrans, campagnes, await pages.reglages(), await pages.nouvelleCampagne(), await pages.express()]) {
      expect(html).not.toContain("Opéra");
      expect(html).not.toContain(ids.opera);
      expect(html).not.toContain(ids.salle);
    }
  });

  it("« Réglages » : ses deux restaurants", async () => {
    await gerant([ids.bastille, ids.montmartre]);
    const html = await pages.reglages();
    expect(html).toContain("Mes restaurants");
    expect(html).toContain("Bastille");
    expect(html).toContain("Montmartre");
  });

  it("la campagne mixte (Vitrine + Terrasse) devient modifiable pour lui", async () => {
    await gerant([ids.bastille, ids.montmartre]);
    const html = await modifier(ids.mixte);
    expect(html).not.toContain('data-testid="campagne-partagee"');
    expect(html).toContain('name="screenIds"');
  });
});

describe("T15c3 — franchisé (non limité), pour comparaison", () => {
  it("voit les trois restaurants dans le filtre et la diffusion de Montmartre", async () => {
    state.headers = await f.login("a");
    expect(filterRow(await pages.ecrans())).toEqual(["tous", ids.bastille, ids.montmartre, ids.opera]);
    expect(await pages.express()).toContain('data-testid="diffusion"');
  });
});
