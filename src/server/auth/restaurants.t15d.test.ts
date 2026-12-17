// T15d : « Ouvert 24 h/24 » par restaurant, dans la garde. Écriture par
// `restaurants.setOpenAllDay` (et `saveRestaurantSettings`, qui garde l'heure
// enregistrée) ; isolation : client A ne règle pas un restaurant de B, un
// gérant limité à Bastille ne règle pas Montmartre.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, restaurants, users, userRestaurants } from "@/server/db/schema";
import { saveRestaurantSettings } from "@/server/restaurants/settings";
import type { AccessContext } from "./context";
import { NotFoundError, OPEN_ALL_DAY_INVALID, ValidationError } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
let montmartre: string;
let gerant: AccessContext;

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  const A = f.ids.A;
  await db.update(restaurants).set({ name: "Bastille" }).where(eq(restaurants.id, f.ids.restaurantA));
  const [m] = await db.insert(restaurants).values({ clientId: A, name: "Montmartre", closingTime: "01:30" }).returning();
  montmartre = m!.id;
  const [g] = await db
    .insert(users)
    .values({ email: "bastille@comptoir.example.com", name: "Gérant Bastille", role: "client", clientId: A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: f.ids.restaurantA, clientId: A });
  gerant = { userId: g!.id, role: "client", clientId: A, restaurantIds: [f.ids.restaurantA] };
});
afterEach(async () => {
  await f.handle.close();
});

async function row(id: string) {
  const [r] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, id));
  return r!;
}
const auditOf = (action: string) => f.handle.db.select().from(auditLog).where(eq(auditLog.action, action));

describe("restaurants.setOpenAllDay", () => {
  it("défaut faux ; le commerçant coche puis décoche (une ligne de journal par changement, aucune si identique)", async () => {
    const { data, ctx, ids } = f;
    expect((await row(ids.restaurantA)).openAllDay).toBe(false);
    expect((await data.restaurants.setOpenAllDay(ctx.a, ids.restaurantA, true)).openAllDay).toBe(true);
    await data.restaurants.setOpenAllDay(ctx.a, ids.restaurantA, true);
    expect((await data.restaurants.setOpenAllDay(ctx.a, ids.restaurantA, false)).openAllDay).toBe(false);
    const entries = await auditOf("restaurant.open_all_day");
    expect(entries.map((e) => e.details)).toEqual(
      expect.arrayContaining([
        { name: "Bastille", from: false, to: true },
        { name: "Bastille", from: true, to: false },
      ]),
    );
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.clientId === ids.A)).toBe(true);
  });

  it.each(["1", "true", 1, null, undefined])("valeur %j refusée, rien d'écrit", async (value) => {
    const { data, ctx, ids } = f;
    await expect(data.restaurants.setOpenAllDay(ctx.a, ids.restaurantA, value)).rejects.toThrow(OPEN_ALL_DAY_INVALID);
    expect((await row(ids.restaurantA)).openAllDay).toBe(false);
  });

  it("isolation : A et l'admin dans l'espace de A ne règlent pas le restaurant de B (introuvable, rien d'écrit)", async () => {
    const { data, ctx, ids } = f;
    for (const who of [ctx.a, ctx.adminAsA]) {
      await expect(data.restaurants.setOpenAllDay(who, ids.restaurantB, true)).rejects.toBeInstanceOf(NotFoundError);
    }
    await expect(data.restaurants.setOpenAllDay(ctx.b, ids.restaurantA, true)).rejects.toBeInstanceOf(NotFoundError);
    expect((await row(ids.restaurantB)).openAllDay).toBe(false);
    expect((await row(ids.restaurantA)).openAllDay).toBe(false);
    expect(await auditOf("restaurant.open_all_day")).toHaveLength(0);
    // L'admin global et l'admin dans l'espace de A règlent ceux de leur périmètre.
    expect((await data.restaurants.setOpenAllDay(ctx.admin, ids.restaurantB, true)).openAllDay).toBe(true);
    expect((await data.restaurants.setOpenAllDay(ctx.adminAsA, montmartre, true)).openAllDay).toBe(true);
  });

  it("gérant limité à Bastille : Bastille oui, Montmartre introuvable (rien d'écrit)", async () => {
    const { data } = f;
    expect((await data.restaurants.setOpenAllDay(gerant, f.ids.restaurantA, true)).openAllDay).toBe(true);
    await expect(data.restaurants.setOpenAllDay(gerant, montmartre, true)).rejects.toBeInstanceOf(NotFoundError);
    await expect(saveRestaurantSettings(gerant, montmartre, { closingTime: "", openAllDay: true }, { data })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await row(montmartre)).toMatchObject({ openAllDay: false, closingTime: "01:30" });
  });
});

describe("saveRestaurantSettings et « Ouvert 24 h/24 »", () => {
  it("cochée : l'heure enregistrée est gardée (ni vérifiée ni effacée) ; décochée : l'heure saisie s'applique", async () => {
    const { data, ctx } = f;
    const saved = await saveRestaurantSettings(ctx.a, montmartre, { closingTime: "n'importe quoi", openAllDay: true }, { data });
    expect(saved).toMatchObject({ openAllDay: true, closingTime: "01:30" });
    expect(await row(montmartre)).toMatchObject({ openAllDay: true, closingTime: "01:30" });
    expect(await auditOf("restaurant.closing_time")).toHaveLength(0);
    const back = await saveRestaurantSettings(ctx.a, montmartre, { closingTime: "02:00", openAllDay: false }, { data });
    expect(back).toMatchObject({ openAllDay: false, closingTime: "02:00" });
  });

  it("valeur invalide : refus AVANT toute écriture (nom inchangé)", async () => {
    const { data, ctx } = f;
    await expect(
      saveRestaurantSettings(ctx.a, montmartre, { name: "Nouveau nom", closingTime: "", openAllDay: "oui" }, { data }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await row(montmartre)).toMatchObject({ name: "Montmartre", openAllDay: false, closingTime: "01:30" });
  });

  it("sans `openAllDay` : inchangé (anciens appels)", async () => {
    const { data, ctx } = f;
    await data.restaurants.setOpenAllDay(ctx.a, montmartre, true);
    await saveRestaurantSettings(ctx.a, montmartre, { closingTime: "03:00" }, { data });
    expect(await row(montmartre)).toMatchObject({ openAllDay: true, closingTime: "03:00" });
  });

  it("client B ne règle pas un restaurant de A par le service (introuvable, rien d'écrit)", async () => {
    const { data, ctx } = f;
    await expect(saveRestaurantSettings(ctx.b, montmartre, { closingTime: "", openAllDay: true }, { data })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await row(montmartre)).toMatchObject({ openAllDay: false, closingTime: "01:30" });
  });
});
