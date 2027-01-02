// T15c3 — tests QA (cas limites) du parcours d'un compte gérant : filtre
// `?restaurant=` forgé, restriction changée par l'équipe Tevee pendant que le
// gérant est connecté (effet immédiat, sans reconnexion), gérant limité à
// aucun restaurant, campagne d'un restaurant interdit. Même montage que
// `gerant-parcours.t15c3.test.tsx` (pages rendues côté serveur, garde et base
// PGlite réelles).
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

const pagesWith = (searchParams: Record<string, string>) => ({
  ecrans: () => render(async () => (await import("@/app/(client)/ecrans/page")).default(props(searchParams))),
  campagnes: () => render(async () => (await import("@/app/(client)/campagnes/page")).default(props(searchParams))),
  mediatheque: () => render(async () => (await import("@/app/(client)/mediatheque/page")).default(props(searchParams))),
});

const SECRETS_MONTMARTRE = ["Montmartre", "Terrasse secrète"];

describe("QA T15c3 — gérant limité à Bastille qui forge ?restaurant=", () => {
  it.each(["ecrans", "campagnes", "mediatheque"] as const)(
    "%s avec ?restaurant=<Montmartre> : rien de Montmartre, page normale",
    async (name) => {
      await gerant([ids.bastille]);
      const html = await pagesWith({ restaurant: ids.montmartre })[name]();
      expect(html).not.toMatch(/^→|^404$/);
      for (const secret of SECRETS_MONTMARTRE) expect(html).not.toContain(secret);
      expect(html).not.toContain(ids.terrasse);
      expect(html).not.toContain(ids.cMontmartre);
      expect(filterRow(html)).toBeNull();
    },
  );

  it("limité à Bastille + Opéra, ?restaurant=<Montmartre> : retombe sur « Tous » de ses restaurants, jamais Montmartre", async () => {
    await gerant([ids.bastille, ids.opera]);
    for (const page of ["ecrans", "campagnes"] as const) {
      const html = await pagesWith({ restaurant: ids.montmartre })[page]();
      expect(filterRow(html)).toEqual(["tous", ids.bastille, ids.opera]);
      for (const secret of SECRETS_MONTMARTRE) expect(html).not.toContain(secret);
      expect(html).not.toContain(ids.terrasse);
    }
  });

  it("?restaurant=<restaurant d'un autre client> ou valeur bizarre : rien d'ailleurs, pas d'erreur", async () => {
    const [martin] = await f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.B));
    await gerant([ids.bastille]);
    for (const value of [martin!.id, "", "\0", "x".repeat(5000), "<script>qa-xss</script>"]) {
      for (const page of ["ecrans", "campagnes"] as const) {
        const html = await pagesWith({ restaurant: value })[page]();
        expect(html).not.toMatch(/^→|^404$/);
        expect(html).not.toContain("Boulangerie Martin");
        expect(html).not.toContain("qa-xss"); // valeur inconnue : jamais recopiée dans la page
        for (const secret of SECRETS_MONTMARTRE) expect(html).not.toContain(secret);
      }
    }
  });
});

describe("QA T15c3 — restriction changée par l'équipe Tevee pendant que le gérant est connecté", () => {
  const fd = (values: Record<string, string | string[]>) => {
    const out = new FormData();
    for (const [k, v] of Object.entries(values)) for (const item of Array.isArray(v) ? v : [v]) out.append(k, item);
    return out;
  };
  const idle = { status: "idle" } as const;

  it("restriction retirée : la session déjà ouverte voit Montmartre dès la requête suivante ; remise : il disparaît aussitôt", async () => {
    await gerant([ids.bastille]);
    const gerantHeaders = state.headers;
    expect(await pages.ecrans()).not.toContain("Terrasse secrète");

    // L'admin (autre navigateur) remet l'accès à tous les restaurants.
    state.headers = await f.login("admin");
    const a = await import("@/app/admin/gestion-actions");
    expect(await a.reglerRestaurantsUtilisateur(idle, fd({ clientId: f.ids.A, userId: f.ids.userA, acces: "tous" }))).toMatchObject({
      status: "ok",
    });

    state.headers = gerantHeaders;
    const after = await pages.ecrans();
    expect(after).toContain("Terrasse secrète");
    expect(filterRow(after)).toEqual(["tous", ids.bastille, ids.montmartre, ids.opera]);

    // L'admin limite de nouveau à Bastille : effet immédiat aussi.
    state.headers = await f.login("admin");
    expect(
      await a.reglerRestaurantsUtilisateur(
        idle,
        fd({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.bastille] }),
      ),
    ).toMatchObject({ status: "ok" });
    state.headers = gerantHeaders;
    const again = await pages.ecrans();
    expect(again).not.toContain("Terrasse secrète");
    expect(again).toContain("Vitrine");
    expect(await modifier(ids.cMontmartre)).toBe("404");
  });
});

describe("QA T15c3 — gérant limité à aucun restaurant (restaurant supprimé, ou moteur)", () => {
  it.each(Object.keys(pages) as (keyof typeof pages)[])("%s : page lisible, rien du client", async (name) => {
    await gerant([]);
    const html = await pages[name]();
    expect(html).not.toMatch(/^404$/);
    for (const secret of ["Vitrine", "Terrasse secrète", "Salle Opéra", "Campagne Bastille", "Campagne Montmartre"]) {
      expect(html).not.toContain(secret);
    }
  });
});

describe("QA T15c3 — « Modifier » hors de ses restaurants", () => {
  it("campagne d'Opéra ou identifiant forgé : introuvable pour un gérant limité à Bastille", async () => {
    await gerant([ids.bastille]);
    const [opera] = await f.handle.db.select().from(campaigns).where(eq(campaigns.name, "Campagne Opéra"));
    expect(await modifier(opera!.id)).toBe("404");
    expect(await modifier("00000000-0000-4000-8000-000000000000")).toBe("404");
    expect(await modifier("x\0")).toBe("404");
  });
});
