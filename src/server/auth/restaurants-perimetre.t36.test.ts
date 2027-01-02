// T36 : le WHERE des UPDATE de restaurants (rename, setClosingTime,
// setOpenAllDay) porte le même périmètre que la relecture verrouillée (client
// + restaurants confiés au gérant), comme le veut la règle T03.
// 1. Par la garde : un autre client / un gérant non responsable → introuvable,
//    ligne inchangée, rien au journal.
// 2. Défense en profondeur : on simule une relecture qui laisserait passer une
//    ligne hors périmètre ; l'UPDATE seul doit alors ne rien toucher et
//    finir en « introuvable », jamais en succès silencieux.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@/server/db";
import { auditLog, restaurants, users, userRestaurants } from "@/server/db/schema";
import type { AccessContext } from "./context";
import { NotFoundError } from "./index";
import { restaurantsRepository } from "./repositories/restaurants";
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
    .values({ email: "bastille-t36@comptoir.example.com", name: "Gérant Bastille", role: "client", clientId: A, limitedToRestaurants: true })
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

type Repo = ReturnType<typeof restaurantsRepository>;
const writes: Array<[string, (repo: Repo, ctx: AccessContext, id: string) => Promise<unknown>]> = [
  ["rename", (repo, ctx, id) => repo.rename(ctx, id, "Nom piraté")],
  ["setClosingTime", (repo, ctx, id) => repo.setClosingTime(ctx, id, "04:15")],
  ["setOpenAllDay", (repo, ctx, id) => repo.setOpenAllDay(ctx, id, true)],
];

/** Ligne que la relecture simulée renvoie. */
let leakedId = "";

/**
 * Base dont la PREMIÈRE lecture d'une transaction (la relecture verrouillée)
 * renvoie la vraie ligne sans aucun filtre de périmètre : simule un défaut de
 * la relecture pour vérifier que l'UPDATE, lui, filtre encore.
 */
function dbWithLeakyLock(db: Database): Database {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "transaction") return Reflect.get(target, prop, receiver);
      return (callback: (tx: unknown) => Promise<unknown>) =>
        target.transaction(async (tx) => {
          let leaked = false;
          const leakyTx = new Proxy(tx, {
            get(t, p, r) {
              if (p !== "select" || leaked) return Reflect.get(t, p, r);
              leaked = true;
              return () => ({
                from: () => ({
                  where: () => ({
                    for: async () => {
                      // Ligne lue sans périmètre : l'id seul.
                      const all = await t.select().from(restaurants);
                      return all.filter((x) => x.id === leakedId);
                    },
                  }),
                }),
              });
            },
          });
          return callback(leakyTx);
        });
    },
  });
}
describe("T36 — périmètre dans le WHERE des UPDATE de restaurants", () => {
  describe.each(writes)("%s", (_name, write) => {
    it("autre client, admin dans l'espace d'un autre client, gérant non responsable → introuvable, ligne inchangée", async () => {
      const repo = f.data.restaurants;
      const cases: Array<[AccessContext, string]> = [
        [f.ctx.b, f.ids.restaurantA],
        [f.ctx.a, f.ids.restaurantB],
        [f.ctx.adminAsA, f.ids.restaurantB],
        [gerant, montmartre],
        [gerant, f.ids.restaurantB],
      ];
      for (const [ctx, id] of cases) {
        const before = await row(id);
        await expect(write(repo, ctx, id)).rejects.toBeInstanceOf(NotFoundError);
        expect(await row(id)).toEqual(before);
      }
      expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, montmartre))).toHaveLength(0);
    });

    it("relecture défaillante simulée : l'UPDATE seul refuse (introuvable, jamais un succès silencieux), ligne inchangée", async () => {
      const repo = restaurantsRepository(dbWithLeakyLock(f.handle.db));
      const cases: Array<[AccessContext, string]> = [
        [f.ctx.b, f.ids.restaurantA],
        [f.ctx.adminAsA, f.ids.restaurantB],
        [gerant, montmartre],
      ];
      const auditBefore = (await f.handle.db.select().from(auditLog)).length;
      for (const [ctx, id] of cases) {
        leakedId = id;
        const before = await row(id);
        await expect(write(repo, ctx, id)).rejects.toBeInstanceOf(NotFoundError);
        expect(await row(id)).toEqual(before);
      }
      expect(await f.handle.db.select().from(auditLog)).toHaveLength(auditBefore);
    });

    it("témoin : dans son périmètre, la même base simulée écrit bien (le simulateur ne bloque pas tout)", async () => {
      const repo = restaurantsRepository(dbWithLeakyLock(f.handle.db));
      leakedId = f.ids.restaurantA;
      await write(repo, gerant, f.ids.restaurantA);
      const after = await row(f.ids.restaurantA);
      expect([after.name === "Nom piraté", after.closingTime === "04:15", after.openAllDay]).toContain(true);
    });
  });
});
