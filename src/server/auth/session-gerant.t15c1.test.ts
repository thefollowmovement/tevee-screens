// T15c1 : la restriction d'un compte gérant est relue en base à chaque requête
// avec l'utilisateur ; elle ne vient jamais du navigateur.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { restaurants, userRestaurants, users } from "@/server/db/schema";
import { createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { createDataAccess } from "./index";

let f: AuthFixture;
let bastille: string;
let montmartre: string;
beforeEach(async () => {
  f = await createAuthFixture();
  const [a] = await f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.A));
  bastille = a!.id;
  const [m] = await f.handle.db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning();
  montmartre = m!.id;
});
afterEach(async () => {
  await f.close();
});

describe("session d'un compte gérant", () => {
  it("non limité : pas de restriction dans le contexte", async () => {
    const headers = await f.login("a");
    const session = await f.service.getSession(headers);
    expect(session!.ctx).toEqual({ userId: f.ids.userA, role: "client", clientId: f.ids.A });
    expect(session!.ctx).not.toHaveProperty("restaurantIds");
  });

  it("un changement fait par l'admin est pris en compte à la requête suivante, sans reconnexion", async () => {
    const headers = await f.login("a");
    const data = createDataAccess(f.handle.db);
    const admin = { userId: f.ids.admin, role: "admin" as const, clientId: null };

    await data.users.setRestaurantAccess(admin, f.ids.userA, { limited: true, restaurantIds: [bastille] });
    expect((await f.service.getSession(headers))!.ctx.restaurantIds).toEqual([bastille]);

    await data.users.setRestaurantAccess(admin, f.ids.userA, { limited: true, restaurantIds: [bastille, montmartre] });
    expect([...(await f.service.getSession(headers))!.ctx.restaurantIds!].sort()).toEqual([bastille, montmartre].sort());

    // Fermé par défaut : limité sans aucune ligne = aucun restaurant (jamais « tout »).
    await data.users.setRestaurantAccess(admin, f.ids.userA, { limited: true, restaurantIds: [] });
    expect((await f.service.getSession(headers))!.ctx.restaurantIds).toEqual([]);

    await data.users.setRestaurantAccess(admin, f.ids.userA, { limited: false, restaurantIds: [] });
    expect((await f.service.getSession(headers))!.ctx).not.toHaveProperty("restaurantIds");
  });

  it("limité par une écriture directe en base, sans ligne : aucun restaurant", async () => {
    const headers = await f.login("a");
    await f.handle.db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    expect((await f.service.getSession(headers))!.ctx.restaurantIds).toEqual([]);
    await f.handle.db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: montmartre, clientId: f.ids.A });
    expect((await f.service.getSession(headers))!.ctx.restaurantIds).toEqual([montmartre]);
  });

  it("l'admin, même dans l'espace du client, n'est jamais limité", async () => {
    const headers = await f.login("admin");
    const session = (await f.service.getSession(headers))!;
    await f.service.openClientSpace(session, f.ids.A);
    const inSpace = (await f.service.getSession(headers))!;
    expect(inSpace.ctx).toEqual({ userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.A });
  });

  it("un en-tête ou un cookie inventé par le navigateur ne change rien", async () => {
    const headers = await f.login("a");
    headers.set("x-restaurant-ids", JSON.stringify([bastille]));
    headers.set("cookie", `${headers.get("cookie")}; restaurantIds=${bastille}`);
    expect((await f.service.getSession(headers))!.ctx).not.toHaveProperty("restaurantIds");
  });
});
