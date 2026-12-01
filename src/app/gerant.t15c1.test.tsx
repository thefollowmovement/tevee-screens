// T15c1 : les pages existantes rendues pour un compte gérant limité à Bastille
// (client A à deux restaurants). Aucune page ne plante et aucune ne montre
// Montmartre ni ce qui s'y trouve. La restriction est relue en base à chaque
// requête (sans reconnexion). Pages rendues côté serveur de bout en bout :
// page → garde → session better-auth → base PGlite.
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
const ids = { bastille: "", montmartre: "", vitrine: "", terrasse: "" };
/** Tout ce qui est à Montmartre : jamais dans le HTML du gérant Bastille. */
const MONTMARTRE = ["Montmartre", "Terrasse secrète", "Menu Montmartre affiché"];

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t15c1-"));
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
  await db.delete(campaigns);
  await db.delete(screenItems);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(restaurants);
  await db.update(users).set({ limitedToRestaurants: false });
  const resto = async (name: string) => (await db.insert(restaurants).values({ clientId: f.ids.A, name }).returning())[0]!.id;
  ids.bastille = await resto("Bastille");
  ids.montmartre = await resto("Montmartre");
  await db.insert(restaurants).values({ clientId: f.ids.B, name: "Boulangerie Martin" });
  const screen = async (restaurantId: string, name: string, n: number) =>
    (await db.insert(screens).values({ clientId: f.ids.A, restaurantId, name, xiboDisplayId: n }).returning())[0]!.id;
  ids.vitrine = await screen(ids.bastille, "Vitrine", 1);
  ids.terrasse = await screen(ids.montmartre, "Terrasse secrète", 2);
  const [menu] = await db
    .insert(media)
    .values({ clientId: f.ids.A, name: "Menu partagé", type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId: 11 })
    .returning();
  await db.insert(screenItems).values({ screenId: ids.terrasse, mediaId: menu!.id, position: 0 });
  const [campaign] = await db
    .insert(campaigns)
    .values({ clientId: f.ids.A, name: "Campagne Montmartre", frequency: "daily", allDay: true, startDate: "2037-01-01", mode: "replace" })
    .returning();
  await db.insert(campaignMedia).values({ campaignId: campaign!.id, mediaId: menu!.id, position: 0 });
  await db.insert(campaignScreens).values({ campaignId: campaign!.id, screenId: ids.terrasse });
  // Écran de Montmartre hors ligne depuis 3 heures : son alerte est pour le franchisé seulement.
  await db.update(screens).set({ lastSeenAt: new Date(Date.now() - 3 * 3_600_000) }).where(eq(screens.id, ids.terrasse));
  await db.insert(alerts).values({
    clientId: f.ids.A,
    type: "screen_offline",
    message: "technique",
    targetType: "screen",
    targetId: ids.terrasse,
  });
});

/** Le compte A devient gérant de Bastille (lu en base à la prochaine requête). */
async function limitToBastille(restaurantIds: string[] = [ids.bastille]) {
  const { db } = f.handle;
  await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await db.delete(userRestaurants).where(eq(userRestaurants.userId, f.ids.userA));
  for (const restaurantId of restaurantIds) {
    await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId, clientId: f.ids.A });
  }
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
  ecrans: async () => render(async () => (await import("@/app/(client)/ecrans/page")).default(props())),
  ecransMontmartre: async () =>
    render(async () => (await import("@/app/(client)/ecrans/page")).default(props({ restaurant: ids.montmartre }))),
  ecran: async (id: string) =>
    render(async () =>
      (await import("@/app/(client)/ecrans/[id]/page")).default({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never),
    ),
  reglages: async () => render(async () => (await import("@/app/(client)/reglages/page")).default()),
  mediatheque: async () => render(async () => (await import("@/app/(client)/mediatheque/page")).default(props())),
  campagnes: async () => render(async () => (await import("@/app/(client)/campagnes/page")).default(props())),
  express: async () => render(async () => (await import("@/app/(client)/diffusion-express/page")).default()),
  alertes: async () => render(async () => (await import("@/app/(client)/alertes/page")).default()),
};

describe("T15c1 — pages d'un gérant limité à Bastille", () => {
  it.each(Object.keys(pages).filter((k) => k !== "ecran") as (keyof typeof pages)[])(
    "%s : se rend et ne montre rien de Montmartre",
    async (name) => {
      await limitToBastille();
      state.headers = await f.login("a");
      const html = await (pages[name] as () => Promise<string>)();
      expect(html).not.toBe("404");
      expect(html).not.toMatch(/^→/);
      for (const secret of MONTMARTRE) expect(html).not.toContain(secret);
      expect(html).not.toContain(ids.montmartre);
      expect(html).not.toContain(ids.terrasse);
    },
  );

  it("« Mes écrans » : la Vitrine, pas la Terrasse ; la page d'un écran de Montmartre est introuvable", async () => {
    await limitToBastille();
    state.headers = await f.login("a");
    expect(await pages.ecrans()).toContain("Vitrine");
    expect(await pages.ecran(ids.vitrine)).toContain("Vitrine");
    expect(await pages.ecran(ids.terrasse)).toBe("404");
  });

  it("médiathèque partagée : le visuel du client est visible", async () => {
    await limitToBastille();
    state.headers = await f.login("a");
    expect(await pages.mediatheque()).toContain("Menu partagé");
  });

  it("gérant sans restaurant : aucun écran, pages rendues sans plantage", async () => {
    await limitToBastille([]);
    state.headers = await f.login("a");
    const html = await pages.ecrans();
    expect(html).not.toContain("Vitrine");
    expect(html).not.toContain("Terrasse");
    expect(await pages.ecran(ids.vitrine)).toBe("404");
    for (const name of ["reglages", "campagnes", "express", "alertes", "mediatheque"] as const) {
      const page = await pages[name]();
      expect(page).not.toMatch(/^→|^404$/);
      expect(page).not.toContain("Montmartre");
    }
  });

  it("le changement de restriction s'applique à la requête suivante, sans reconnexion", async () => {
    state.headers = await f.login("a");
    expect(await pages.ecrans()).toContain("Terrasse secrète");
    await limitToBastille();
    expect(await pages.ecrans()).not.toContain("Terrasse secrète");
    expect(await pages.ecran(ids.terrasse)).toBe("404");
    await f.handle.db.update(users).set({ limitedToRestaurants: false }).where(eq(users.id, f.ids.userA));
    expect(await pages.ecrans()).toContain("Terrasse secrète");
  });

  it("franchisé (non limité) : voit toujours Montmartre", async () => {
    state.headers = await f.login("a");
    expect(await pages.ecrans()).toContain("Terrasse secrète");
    expect(await pages.campagnes()).toContain("Campagne Montmartre");
    expect(await pages.reglages()).toContain("Montmartre");
  });
});
