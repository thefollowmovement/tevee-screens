// QA T40 : page « introuvable » pour les comptes particuliers (gérant limité à
// un restaurant, admin dans l'espace d'un client, client désactivé).
// Page → garde → session better-auth → base PGlite ; seuls
// `next/headers` et `next/navigation` sont simulés.
import { eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { clients, restaurants, screens, sessions, userRestaurants, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  cookieLocale: undefined as string | undefined,
}));

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({
    get: (name: string) => (name === "tevee.langue" && state.cookieLocale ? { name, value: state.cookieLocale } : undefined),
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
const ids = { ownScreen: "", otherRestaurantScreen: "", screenB: "" };

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  const [mine, notMine] = await db
    .insert(restaurants)
    .values([
      { clientId: f.ids.A, name: "QA restaurant du gérant" },
      { clientId: f.ids.A, name: "QA autre restaurant" },
    ])
    .returning();
  const ofB = (await db.query.restaurants.findFirst({ where: (r, { eq: is }) => is(r.clientId, f.ids.B) }))!;
  const rows = await db
    .insert(screens)
    .values([
      { name: "Écran du gérant", clientId: f.ids.A, restaurantId: mine!.id, xiboDisplayId: 4101 },
      { name: "Écran hors périmètre", clientId: f.ids.A, restaurantId: notMine!.id, xiboDisplayId: 4102 },
      { name: "Écran de B", clientId: f.ids.B, restaurantId: ofB.id, xiboDisplayId: 4103 },
    ])
    .returning();
  [ids.ownScreen, ids.otherRestaurantScreen, ids.screenB] = rows.map((r) => r.id) as [string, string, string];
  await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: mine!.id, clientId: f.ids.A });
});
afterAll(async () => {
  await f.close();
});
beforeEach(() => {
  state.headers = new Headers();
  state.cookieLocale = undefined;
  state.handle = f.handle;
});

/** « ok », « NOT_FOUND » ou « REDIRECT … ». */
async function openScreen(id: string): Promise<string> {
  const { default: Page } = await import("./(client)/ecrans/[id]/page");
  const props = { params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as Parameters<typeof Page>[0];
  return Page(props).then(
    () => "ok",
    (error: Error) => error.message,
  );
}

async function notFoundHtml(): Promise<string> {
  const { default: NotFound } = await import("./not-found");
  return renderToStaticMarkup(await NotFound());
}

const BROKEN = ["", " ", "\u0000", "a\u0000b", "\u200B", "\uD800", "x".repeat(5000), "' OR 1=1--"];

it("gérant limité : écran d'un autre restaurant, d'un autre client, inexistant ou abîmé → même réponse ; le sien s'ouvre", async () => {
  const { db } = f.handle;
  await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  try {
    state.headers = await f.login("a");
    expect(await openScreen(ids.ownScreen)).toBe("ok");
    for (const id of [ids.otherRestaurantScreen, ids.screenB, "nexiste-pas", ...BROKEN]) {
      expect(await openScreen(id), JSON.stringify(id.slice(0, 20))).toBe("NOT_FOUND");
    }
  } finally {
    await db.update(users).set({ limitedToRestaurants: false }).where(eq(users.id, f.ids.userA));
  }
});

it("admin dans l'espace de A : l'écran de B est introuvable ; la page garde la langue de l'admin", async () => {
  const { db } = f.handle;
  state.headers = await f.login("admin");
  await db.update(sessions).set({ actingAsClientId: f.ids.A }).where(eq(sessions.userId, f.ids.admin));
  await db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
  expect(await openScreen(ids.ownScreen)).toBe("ok");
  expect(await openScreen(ids.screenB)).toBe("NOT_FOUND");
  const html = await notFoundHtml();
  expect(html).toContain("Page not found");
  expect(html).not.toMatch(/introuvable|accueil/);
});

it("client désactivé pendant la session : renvoyé à la connexion ; la page introuvable s'affiche, langue du cookie", async () => {
  const { db } = f.handle;
  state.headers = await f.login("b");
  expect(await openScreen(ids.screenB)).toBe("ok");
  await db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
  try {
    state.cookieLocale = "en";
    expect(await notFoundHtml()).toContain("Page not found");
    for (const id of [ids.screenB, ids.ownScreen, "nexiste-pas"]) expect(await openScreen(id)).toBe("REDIRECT /connexion");
  } finally {
    await db.update(clients).set({ active: true }).where(eq(clients.id, f.ids.B));
  }
});
