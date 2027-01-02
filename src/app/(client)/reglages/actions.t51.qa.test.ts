// QA T51 — message des réglages quand il n'y a pas d'heure : le bon message
// dans chaque cas, en anglais aussi ; refus (droits, autre espace, nom
// invalide) jamais suivis d'un message « Enregistré », ni d'un changement.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { restaurants, userRestaurants, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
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
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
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
  const { db } = f.handle;
  await db.delete(userRestaurants);
  await db.update(users).set({ locale: "fr", limitedToRestaurants: false });
  await db.delete(restaurants);
  const add = async (clientId: string, name: string, closingTime: string | null) =>
    (await db.insert(restaurants).values({ clientId, name, closingTime }).returning())[0]!.id;
  ids.bastille = await add(f.ids.A, "Bastille", "23:30");
  ids.montmartre = await add(f.ids.A, "Montmartre", null);
  ids.martin = await add(f.ids.B, "Martin", "19:00");
  state.headers = await f.login("a");
});

async function save(values: Record<string, string>) {
  const { enregistrerRestaurant } = await import("./actions");
  const fd = new FormData();
  for (const [k, v] of Object.entries({ espaceClientId: f.ids.A, ...values })) fd.set(k, v);
  return enregistrerRestaurant({ status: "idle" }, fd);
}
const row = async (id: string) => (await f.handle.db.select().from(restaurants).where(eq(restaurants.id, id)))[0]!;

const CLEARED = { status: "ok", message: "Enregistré\u00a0: heure de fermeture effacée." };
const NOT_SET = { status: "ok", message: "Enregistré. Heure de fermeture pas encore indiquée." };

it("effacer deux fois : « effacée » une seule fois ; l'autre restaurant n'influence pas le message", async () => {
  expect(await save({ restaurantId: ids.bastille, fermeture: "23:30", effacer: "1" })).toEqual(CLEARED);
  expect(await save({ restaurantId: ids.bastille, fermeture: "23:30", effacer: "1" })).toEqual(NOT_SET);
  await save({ restaurantId: ids.bastille, fermeture: "22:00" });
  expect(await save({ restaurantId: ids.montmartre, fermeture: "" })).toEqual(NOT_SET);
  expect((await row(ids.bastille)).closingTime).toBe("22:00");
});

it("renommer sans heure : le nom est enregistré, rien n'est dit « effacé » ; 24 h/24 garde son message", async () => {
  expect(await save({ restaurantId: ids.montmartre, nom: "Abbesses", fermeture: "" })).toEqual(NOT_SET);
  expect(await row(ids.montmartre)).toMatchObject({ name: "Abbesses", closingTime: null });
  expect(await save({ restaurantId: ids.montmartre, fermeture: "", ouvert24h: "1" })).toEqual({
    status: "ok",
    message: "Enregistré\u00a0: ouvert 24 h/24.",
  });
});

it("en anglais : les deux messages", async () => {
  await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
  state.headers = await f.login("a");
  expect(await save({ restaurantId: ids.bastille, fermeture: "" })).toEqual({ status: "ok", message: "Saved: closing time cleared." });
  expect(await save({ restaurantId: ids.bastille, fermeture: "" })).toEqual({ status: "ok", message: "Saved. Closing time not set yet." });
});

it("refus : autre client, restaurant hors de l'accès du gérant, autre espace, nom vide → erreur, heure gardée", async () => {
  for (const restaurantId of [ids.martin, "inconnu", ""]) {
    expect(await save({ restaurantId, fermeture: "" })).toMatchObject({ status: "error" });
  }
  expect(await save({ restaurantId: ids.bastille, nom: "  ", fermeture: "" })).toMatchObject({ status: "error" });
  expect(await save({ espaceClientId: f.ids.B, restaurantId: ids.martin, fermeture: "" })).toMatchObject({ status: "error" });
  await f.handle.db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await f.handle.db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.montmartre, clientId: f.ids.A });
  expect(await save({ restaurantId: ids.bastille, fermeture: "" })).toMatchObject({ status: "error" });
  expect((await row(ids.bastille)).closingTime).toBe("23:30");
  expect((await row(ids.martin)).closingTime).toBe("19:00");
});
