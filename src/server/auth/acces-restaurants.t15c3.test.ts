// T15c3 (tour 2) : lecture par la garde des restaurants des comptes limités
// (`users.restaurantAccessByUser`, page d'un client de l'équipe Tevee) et
// entrée forgée à la création d'un gérant.
// Client A : Bastille (restaurant par défaut) et Montmartre ; un gérant limité
// à Montmartre + Bastille. Client B : un gérant limité à son restaurant.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { restaurants, userRestaurants, users } from "@/server/db/schema";
import { AccessDeniedError, NotFoundError, RESTAURANT_CHOICE_REQUIRED, ValidationError } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
const ids = { montmartre: "", gerantA: "", gerantB: "" };

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  await db.update(restaurants).set({ name: "Bastille" }).where(eq(restaurants.id, f.ids.restaurantA));
  const [montmartre] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning();
  ids.montmartre = montmartre!.id;
  const [gerantA] = await db
    .insert(users)
    .values({ email: "deux@comptoir.example.com", name: "Gérant A", role: "client", clientId: f.ids.A, limitedToRestaurants: true })
    .returning();
  const [gerantB] = await db
    .insert(users)
    .values({ email: "gerant-limite@martin.example.com", name: "Gérant B", role: "client", clientId: f.ids.B, limitedToRestaurants: true })
    .returning();
  ids.gerantA = gerantA!.id;
  ids.gerantB = gerantB!.id;
  // Montmartre inséré AVANT Bastille : l'ordre de lecture doit venir du tri par nom.
  await db.insert(userRestaurants).values([
    { userId: gerantA!.id, restaurantId: montmartre!.id, clientId: f.ids.A },
    { userId: gerantA!.id, restaurantId: f.ids.restaurantA, clientId: f.ids.A },
    { userId: gerantB!.id, restaurantId: f.ids.restaurantB, clientId: f.ids.B },
  ]);
});
afterEach(async () => {
  await f.handle.close();
});

const read = (ctx: Fixture["ctx"][keyof Fixture["ctx"]], clientId: string) =>
  f.data.users.restaurantAccessByUser(ctx, clientId);

describe("users.restaurantAccessByUser (garde)", () => {
  it("admin global : seulement le client demandé, restaurants triés par nom", async () => {
    const a = await read(f.ctx.admin, f.ids.A);
    expect([...a.entries()]).toEqual([[ids.gerantA, [f.ids.restaurantA, ids.montmartre]]]);
    const b = await read(f.ctx.admin, f.ids.B);
    expect([...b.entries()]).toEqual([[ids.gerantB, [f.ids.restaurantB]]]);
  });

  it("admin dans l'espace de A : A lisible, rien de B", async () => {
    expect([...(await read(f.ctx.adminAsA, f.ids.A)).keys()]).toEqual([ids.gerantA]);
    const b = await read(f.ctx.adminAsA, f.ids.B);
    expect(b.size).toBe(0);
  });

  it("compte client : refusé, pour son propre client comme pour un autre", async () => {
    await expect(read(f.ctx.a, f.ids.A)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(read(f.ctx.a, f.ids.B)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(read(f.ctx.b, f.ids.A)).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("identifiant de client mal formé ou inconnu : introuvable / vide, jamais les données d'un autre", async () => {
    for (const bad of ["", "x".repeat(500), "a\u0000b", 42, null, undefined, [f.ids.A]] as unknown[]) {
      await expect(read(f.ctx.admin, bad as string)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect((await read(f.ctx.admin, "client-inconnu")).size).toBe(0);
  });
});

describe("création d'un gérant : liste de restaurants forgée", () => {
  const input = () => ({ email: "forge@comptoir.example.com", name: "Forgé", clientId: f.ids.A });

  it("refuse une liste qui n'est pas un tableau (chaîne, nombre, objet) sans rien créer", async () => {
    for (const forged of [f.ids.restaurantA, 42, { 0: f.ids.restaurantA, length: 1 }, null] as unknown[]) {
      const attempt = f.data.users.createClientUserWithPasswordHash(f.ctx.admin, input(), "empreinte", {
        restaurantIds: forged as string[],
      });
      await expect(attempt).rejects.toBeInstanceOf(ValidationError);
      await expect(attempt).rejects.toThrow(RESTAURANT_CHOICE_REQUIRED);
    }
    const created = await f.handle.db.select().from(users).where(eq(users.email, "forge@comptoir.example.com"));
    expect(created).toHaveLength(0);
  });
});
