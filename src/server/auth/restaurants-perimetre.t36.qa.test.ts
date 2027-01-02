// T36 — QA indépendante : périmètre des écritures de restaurants (rename,
// setClosingTime, setOpenAllDay). Cas complémentaires de ceux du développeur :
// - chaque refus laisse TOUTES les lignes inchangées et n'écrit RIEN au
//   journal d'audit (pas seulement pour un restaurant) ;
// - identifiant inexistant (UUID valide) ou mal formé → refus, rien écrit ;
// - gérant sans aucun restaurant confié → refus partout, même dans son client ;
// - écriture « sans changement » hors périmètre → refus (jamais un retour
//   silencieux de la ligne d'un autre) ;
// - témoins : admin global, admin dans l'espace du bon client, gérant
//   responsable et client sans limite écrivent toujours, avec une ligne
//   d'audit chacun.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, restaurants, users, userRestaurants } from "@/server/db/schema";
import type { AccessContext } from "./context";
import { NotFoundError } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
let montmartre: string;
let gerantBastille: AccessContext;
let gerantSansRestaurant: AccessContext;

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  const A = f.ids.A;
  const [m] = await db
    .insert(restaurants)
    .values({ clientId: A, name: "Montmartre", closingTime: "01:30", openAllDay: false })
    .returning();
  montmartre = m!.id;
  const [g] = await db
    .insert(users)
    .values({ email: "gerant-qa-t36@comptoir.example.com", name: "Gérant QA", role: "client", clientId: A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: f.ids.restaurantA, clientId: A });
  gerantBastille = { userId: g!.id, role: "client", clientId: A, restaurantIds: [f.ids.restaurantA] };
  const [g2] = await db
    .insert(users)
    .values({ email: "gerant-vide-qa-t36@comptoir.example.com", name: "Gérant sans restaurant", role: "client", clientId: A, limitedToRestaurants: true })
    .returning();
  gerantSansRestaurant = { userId: g2!.id, role: "client", clientId: A, restaurantIds: [] };
});
afterEach(async () => {
  await f.handle.close();
});

async function allRestaurants() {
  return (await f.handle.db.select().from(restaurants)).sort((x, y) => x.id.localeCompare(y.id));
}
async function auditCount() {
  return (await f.handle.db.select().from(auditLog)).length;
}

type Repo = Fixture["data"]["restaurants"];
type Write = (repo: Repo, ctx: AccessContext, id: string) => Promise<{ id: string }>;

const writes: Array<[string, Write]> = [
  ["rename", (repo, ctx, id) => repo.rename(ctx, id, "Nom QA")],
  ["setClosingTime", (repo, ctx, id) => repo.setClosingTime(ctx, id, "03:45")],
  ["setOpenAllDay", (repo, ctx, id) => repo.setOpenAllDay(ctx, id, true)],
];

/** Même valeur que celle déjà en base pour Montmartre / restaurant B (chemin « rien à changer »). */
const noOpWrites: Array<[string, Write]> = [
  ["rename (même nom)", (repo, ctx, id) => repo.rename(ctx, id, id === montmartre ? "Montmartre" : "Boulangerie Martin")],
  ["setOpenAllDay (même valeur)", (repo, ctx, id) => repo.setOpenAllDay(ctx, id, false)],
];

describe("T36 QA — périmètre des écritures de restaurants", () => {
  describe.each(writes)("%s", (_name, write) => {
    it("refus hors périmètre : introuvable, toutes les lignes inchangées, aucun audit", async () => {
      const repo = f.data.restaurants;
      const cases: Array<[string, AccessContext, string]> = [
        ["gérant, autre restaurant du même client", gerantBastille, montmartre],
        ["gérant, restaurant d'un autre client", gerantBastille, f.ids.restaurantB],
        ["gérant sans restaurant, restaurant de son client", gerantSansRestaurant, f.ids.restaurantA],
        ["autre client", f.ctx.b, montmartre],
        ["client A sur restaurant de B", f.ctx.a, f.ids.restaurantB],
        ["admin dans l'espace de A sur restaurant de B", f.ctx.adminAsA, f.ids.restaurantB],
      ];
      const before = await allRestaurants();
      const auditBefore = await auditCount();
      for (const [label, ctx, id] of cases) {
        await expect(write(repo, ctx, id), label).rejects.toBeInstanceOf(NotFoundError);
      }
      expect(await allRestaurants()).toEqual(before);
      expect(await auditCount()).toBe(auditBefore);
    });

    it("identifiant inexistant (UUID valide) : introuvable pour client, gérant et admin, rien écrit", async () => {
      const repo = f.data.restaurants;
      const ghost = "11111111-1111-4111-8111-111111111111";
      const before = await allRestaurants();
      const auditBefore = await auditCount();
      for (const ctx of [f.ctx.a, gerantBastille, f.ctx.adminAsA, f.ctx.admin]) {
        await expect(write(repo, ctx, ghost)).rejects.toBeInstanceOf(NotFoundError);
      }
      expect(await allRestaurants()).toEqual(before);
      expect(await auditCount()).toBe(auditBefore);
    });

    it("identifiant mal formé (vide, injection) : refusé, rien écrit", async () => {
      const repo = f.data.restaurants;
      const before = await allRestaurants();
      const auditBefore = await auditCount();
      for (const id of ["", "pas-un-uuid", `${f.ids.restaurantA}' OR '1'='1`]) {
        await expect(write(repo, f.ctx.a, id)).rejects.toThrow();
      }
      expect(await allRestaurants()).toEqual(before);
      expect(await auditCount()).toBe(auditBefore);
    });

    it("témoins : admin global, admin dans l'espace du bon client, client sans limite, gérant responsable écrivent (une ligne d'audit chacun)", async () => {
      const repo = f.data.restaurants;
      const cases: Array<[AccessContext, string]> = [
        [f.ctx.admin, f.ids.restaurantB],
        [f.ctx.adminAsA, montmartre],
        [f.ctx.a, f.ids.restaurantA],
        [gerantBastille, f.ids.restaurantA],
      ];
      for (const [ctx, id] of cases) {
        // Remet chaque ligne à l'état initial (noms uniques par client) pour
        // que l'écriture change vraiment quelque chose.
        for (const r of await allRestaurants()) {
          await f.handle.db
            .update(restaurants)
            .set({ name: `Initial ${r.id}`, closingTime: "01:30", openAllDay: false })
            .where(eq(restaurants.id, r.id));
        }
        const auditBefore = await auditCount();
        const result = await write(repo, ctx, id);
        expect(result.id).toBe(id);
        const [after] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, id));
        expect([after!.name === "Nom QA", after!.closingTime === "03:45", after!.openAllDay]).toContain(true);
        expect(await auditCount()).toBe(auditBefore + 1);
      }
    });
  });

  describe.each(noOpWrites)("%s hors périmètre", (_name, write) => {
    it("refusé (introuvable), jamais la ligne d'un autre renvoyée en silence", async () => {
      const repo = f.data.restaurants;
      const before = await allRestaurants();
      const auditBefore = await auditCount();
      for (const [ctx, id] of [
        [gerantBastille, montmartre],
        [f.ctx.b, montmartre],
        [f.ctx.adminAsA, f.ids.restaurantB],
      ] as Array<[AccessContext, string]>) {
        await expect(write(repo, ctx, id)).rejects.toBeInstanceOf(NotFoundError);
      }
      expect(await allRestaurants()).toEqual(before);
      expect(await auditCount()).toBe(auditBefore);
    });
  });
});
