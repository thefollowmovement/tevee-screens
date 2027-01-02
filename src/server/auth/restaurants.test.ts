// T15a1 : restaurants (points de vente) dans la garde — lecture, création
// (admin global), renommage et heure de fermeture (commerçant), attribution
// d'un écran à client + restaurant, changement de restaurant, journal
// d'audit, isolation entre clients, et règles posées par la base elle-même.
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient } from "@/server/admin/management";
import { auditLog, jobs, restaurants, screens } from "@/server/db/schema";
import { assignScreen, moveScreenToRestaurant, unassignScreen } from "@/server/screens/assignment";
import { loadScreenCard, loadScreensOverview } from "@/server/screens/overview";
import {
  AccessDeniedError,
  CLOSING_TIME_INVALID,
  NotFoundError,
  RESTAURANT_NAME_TAKEN,
  RESTAURANT_REQUIRED,
  ValidationError,
} from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
});
afterEach(async () => {
  await f.handle.close();
});

async function auditOf(action: string) {
  return f.handle.db.select().from(auditLog).where(eq(auditLog.action, action));
}

async function restaurantRow(id: string) {
  const [row] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, id));
  return row!;
}

async function screenRow(id: string) {
  const [row] = await f.handle.db.select().from(screens).where(eq(screens.id, id));
  return row!;
}

describe("restaurants.list", () => {
  it("commerçant : ses restaurants seulement, avec le nombre d'écrans", async () => {
    const { data, ctx, ids } = f;
    expect(await data.restaurants.list(ctx.a)).toEqual([
      expect.objectContaining({ id: ids.restaurantA, clientId: ids.A, name: "Le Comptoir", screenCount: 1 }),
    ]);
    expect((await data.restaurants.list(ctx.b)).map((r) => r.id)).toEqual([ids.restaurantB]);
  });

  it("triés par nom (sans tenir compte des majuscules)", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.create(ctx.admin, ids.A, "bastille");
    await data.restaurants.create(ctx.admin, ids.A, "Abbesses");
    expect((await data.restaurants.list(ctx.a)).map((r) => r.name)).toEqual(["Abbesses", "bastille", "Le Comptoir"]);
  });

  it("admin dans l'espace de A : seulement ceux de A, même en demandant ceux de B", async () => {
    const { data, ctx, ids } = f;
    expect((await data.restaurants.list(ctx.adminAsA)).map((r) => r.id)).toEqual([ids.restaurantA]);
    expect(await data.restaurants.list(ctx.adminAsA, { clientId: ids.B })).toEqual([]);
    expect(await data.restaurants.list(ctx.a, { clientId: ids.B })).toEqual([]);
  });

  it("admin global : tous, ou ceux d'un client", async () => {
    const { data, ctx, ids } = f;
    expect((await data.restaurants.list(ctx.admin)).map((r) => r.id).sort()).toEqual(
      [ids.restaurantA, ids.restaurantB].sort(),
    );
    expect((await data.restaurants.list(ctx.admin, { clientId: ids.B })).map((r) => r.id)).toEqual([ids.restaurantB]);
  });

  it("get : restaurant d'un autre client = introuvable", async () => {
    const { data, ctx, ids } = f;
    expect((await data.restaurants.get(ctx.a, ids.restaurantA)).id).toBe(ids.restaurantA);
    await expect(data.restaurants.get(ctx.a, ids.restaurantB)).rejects.toThrow(new NotFoundError("restaurant"));
    await expect(data.restaurants.get(ctx.adminAsA, ids.restaurantB)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("restaurants.create (admin global seulement)", () => {
  it("crée un restaurant pour un client, nom nettoyé, journal d'audit", async () => {
    const { data, ctx, ids } = f;
    const created = await data.restaurants.create(ctx.admin, ids.A, "  Le Comptoir Bastille  ");
    expect(created).toMatchObject({ clientId: ids.A, name: "Le Comptoir Bastille", closingTime: null });
    expect(await auditOf("restaurant.create")).toEqual([
      expect.objectContaining({
        actorUserId: ids.admin,
        clientId: ids.A,
        targetType: "restaurant",
        targetId: created.id,
        details: { name: "Le Comptoir Bastille" },
      }),
    ]);
  });

  it("refusé pour un commerçant et pour un admin dans l'espace d'un client", async () => {
    const { data, ctx, ids } = f;
    await expect(data.restaurants.create(ctx.a, ids.A, "Nouveau")).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.restaurants.create(ctx.b, ids.A, "Nouveau")).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.restaurants.create(ctx.adminAsA, ids.A, "Nouveau")).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await f.handle.db.select().from(restaurants)).toHaveLength(2);
  });

  it("doublon chez le même client (majuscules, espaces) refusé ; même nom chez un autre client accepté", async () => {
    const { data, ctx, ids } = f;
    await expect(data.restaurants.create(ctx.admin, ids.A, " le comptoir ")).rejects.toThrow(
      new ValidationError(RESTAURANT_NAME_TAKEN),
    );
    await expect(data.restaurants.create(ctx.admin, ids.B, "Le Comptoir")).resolves.toMatchObject({ clientId: ids.B });
  });

  it("nom invalide ou client inconnu refusés", async () => {
    const { data, ctx, ids } = f;
    for (const name of ["", "   ", "x".repeat(101), "Nom\u0000", "Nom\nlong", 42]) {
      await expect(data.restaurants.create(ctx.admin, ids.A, name)).rejects.toBeInstanceOf(ValidationError);
    }
    await expect(data.restaurants.create(ctx.admin, ids.A, "x".repeat(100))).resolves.toBeDefined();
    await expect(data.restaurants.create(ctx.admin, "client-inconnu", "Nouveau")).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.restaurants.create(ctx.admin, "a\u0000b", "Nouveau")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("restaurants.rename", () => {
  it("le commerçant renomme son restaurant (journal d'audit)", async () => {
    const { data, ctx, ids } = f;
    const renamed = await data.restaurants.rename(ctx.a, ids.restaurantA, "  Le Comptoir Bastille ");
    expect(renamed.name).toBe("Le Comptoir Bastille");
    expect(await auditOf("restaurant.rename")).toEqual([
      expect.objectContaining({
        actorUserId: ids.userA,
        clientId: ids.A,
        targetId: ids.restaurantA,
        details: { from: "Le Comptoir", to: "Le Comptoir Bastille" },
      }),
    ]);
  });

  it("l'admin dans l'espace de A renomme ceux de A ; l'admin réel est noté au journal", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.rename(ctx.adminAsA, ids.restaurantA, "Comptoir");
    const [entry] = await auditOf("restaurant.rename");
    expect(entry).toMatchObject({ actorUserId: ids.admin, actingAsClientId: ids.A, clientId: ids.A });
  });

  it("isolation : A ne peut pas renommer un restaurant de B (introuvable, rien ne change)", async () => {
    const { data, ctx, ids } = f;
    await expect(data.restaurants.rename(ctx.a, ids.restaurantB, "Piraté")).rejects.toThrow(
      new NotFoundError("restaurant"),
    );
    await expect(data.restaurants.rename(ctx.adminAsA, ids.restaurantB, "Piraté")).rejects.toBeInstanceOf(NotFoundError);
    expect((await restaurantRow(ids.restaurantB)).name).toBe("Boulangerie Martin");
    expect(await auditOf("restaurant.rename")).toEqual([]);
  });

  it("doublon refusé ; changer seulement les majuscules de son propre nom accepté", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.create(ctx.admin, ids.A, "Bastille");
    await expect(data.restaurants.rename(ctx.a, ids.restaurantA, "BASTILLE")).rejects.toThrow(RESTAURANT_NAME_TAKEN);
    await expect(data.restaurants.rename(ctx.a, ids.restaurantA, "LE COMPTOIR")).resolves.toMatchObject({
      name: "LE COMPTOIR",
    });
  });

  it("nom invalide ou identifiant invalide refusés", async () => {
    const { data, ctx, ids } = f;
    await expect(data.restaurants.rename(ctx.a, ids.restaurantA, "")).rejects.toBeInstanceOf(ValidationError);
    await expect(data.restaurants.rename(ctx.a, ids.restaurantA, "a\u0007b")).rejects.toBeInstanceOf(ValidationError);
    await expect(data.restaurants.rename(ctx.a, "x\u0000y", "Nom")).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.restaurants.rename(ctx.a, "inconnu", "Nom")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("restaurants.setClosingTime", () => {
  it("le commerçant règle puis efface l'heure de fermeture (journal d'audit)", async () => {
    const { data, ctx, ids } = f;
    expect((await data.restaurants.setClosingTime(ctx.a, ids.restaurantA, "22:30")).closingTime).toBe("22:30");
    expect((await data.restaurants.setClosingTime(ctx.a, ids.restaurantA, "01:30")).closingTime).toBe("01:30");
    expect((await data.restaurants.setClosingTime(ctx.a, ids.restaurantA, null)).closingTime).toBeNull();
    const entries = await auditOf("restaurant.closing_time");
    expect(entries.map((e) => e.details)).toEqual(
      expect.arrayContaining([
        { name: "Le Comptoir", from: null, to: "22:30" },
        { name: "Le Comptoir", from: "22:30", to: "01:30" },
        { name: "Le Comptoir", from: "01:30", to: null },
      ]),
    );
    expect(entries.every((e) => e.clientId === ids.A && e.actorUserId === ids.userA)).toBe(true);
  });

  it("heures limites acceptées : 00:00 et 23:59", async () => {
    const { data, ctx, ids } = f;
    await expect(data.restaurants.setClosingTime(ctx.a, ids.restaurantA, "00:00")).resolves.toMatchObject({ closingTime: "00:00" });
    await expect(data.restaurants.setClosingTime(ctx.a, ids.restaurantA, "23:59")).resolves.toMatchObject({ closingTime: "23:59" });
  });

  it.each(["24:00", "7:30", "22h30", "22:60", "", "  ", "22:30:00", undefined, 2230])(
    "heure invalide %j refusée avec le message prévu",
    async (value) => {
      const { data, ctx, ids } = f;
      await expect(data.restaurants.setClosingTime(ctx.a, ids.restaurantA, value)).rejects.toThrow(
        new ValidationError(CLOSING_TIME_INVALID),
      );
      expect((await restaurantRow(ids.restaurantA)).closingTime).toBeNull();
    },
  );

  it("isolation : A ne peut pas régler l'heure d'un restaurant de B (introuvable, rien ne change)", async () => {
    const { data, ctx, ids } = f;
    await expect(data.restaurants.setClosingTime(ctx.a, ids.restaurantB, "22:00")).rejects.toThrow(
      new NotFoundError("restaurant"),
    );
    await expect(data.restaurants.setClosingTime(ctx.adminAsA, ids.restaurantB, "22:00")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect((await restaurantRow(ids.restaurantB)).closingTime).toBeNull();
    expect(await auditOf("restaurant.closing_time")).toEqual([]);
  });

  it("la base refuse aussi une heure mal formée écrite directement", async () => {
    const { ids } = f;
    await expect(
      f.handle.db.execute(sql`UPDATE restaurants SET closing_time = '25:00' WHERE id = ${ids.restaurantA}`),
    ).rejects.toThrow();
  });
});

describe("nouveau client : restaurant par défaut", () => {
  it("createClient crée, dans la même transaction, un restaurant nommé comme le client", async () => {
    const { data, ctx, ids } = f;
    const client = await createClient(ctx.admin, { name: "  Pizzeria Roma ", city: "Lyon" }, { data });
    const own = await f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, client.id));
    expect(own).toEqual([expect.objectContaining({ name: "Pizzeria Roma", closingTime: null })]);
    // Une seule ligne de journal pour la création (le restaurant par défaut y est noté).
    const [entry] = (await auditOf("client.create")).filter((e) => e.clientId === client.id);
    expect(entry!.details).toMatchObject({ name: "Pizzeria Roma", defaultRestaurant: { id: own[0]!.id, name: "Pizzeria Roma" } });
    expect(ids.A).not.toBe(client.id);
  });

  it("si la création du restaurant échoue, le client n'est pas créé non plus", async () => {
    const { data, ctx } = f;
    await f.handle.db.execute(sql.raw(`
      CREATE FUNCTION qa_refuse_restaurant() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'refusé'; END $$`));
    await f.handle.db.execute(
      sql`CREATE TRIGGER qa_refuse_restaurant BEFORE INSERT ON restaurants FOR EACH ROW EXECUTE FUNCTION qa_refuse_restaurant()`,
    );
    await expect(createClient(ctx.admin, { name: "Sans restaurant", city: "" }, { data })).rejects.toThrow();
    expect((await data.clients.list(ctx.admin)).map((c) => c.name)).not.toContain("Sans restaurant");
  });
});

describe("attribution d'un écran à un client + restaurant", () => {
  it("client à un seul restaurant : restaurant choisi d'office ; libérer vide le restaurant", async () => {
    const { data, ctx, ids } = f;
    const { screen } = await assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", { data });
    expect(screen).toMatchObject({ clientId: ids.A, restaurantId: ids.restaurantA });
    const [entry] = (await auditOf("screen.assign")).filter((e) => e.targetId === ids.screenFree);
    expect(entry!.details).toMatchObject({ restaurantId: ids.restaurantA });

    const released = await unassignScreen(ctx.admin, ids.screenFree, { data });
    expect(released.screen).toMatchObject({ clientId: null, restaurantId: null });
  });

  it("client à plusieurs restaurants : « Choisissez un restaurant. » sans restaurant, accepté avec", async () => {
    const { data, ctx, ids } = f;
    const second = await data.restaurants.create(ctx.admin, ids.A, "Le Comptoir Bastille");
    await expect(assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", { data })).rejects.toThrow(
      new ValidationError(RESTAURANT_REQUIRED),
    );
    expect(await screenRow(ids.screenFree)).toMatchObject({ clientId: null, restaurantId: null });
    const { screen, job } = await assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", {
      data,
      restaurantId: second.id,
    });
    expect(screen).toMatchObject({ clientId: ids.A, restaurantId: second.id });
    expect(job.type).toBe("prepare_screen");
    // Relancer la préparation (même client) sans préciser : le restaurant reste.
    const again = await assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", { data });
    expect(again.screen.restaurantId).toBe(second.id);
  });

  it("isolation : un restaurant d'un autre client est refusé (introuvable), l'écran reste libre", async () => {
    const { data, ctx, ids } = f;
    await expect(
      assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", { data, restaurantId: ids.restaurantB }),
    ).rejects.toThrow(new NotFoundError("restaurant"));
    expect(await screenRow(ids.screenFree)).toMatchObject({ clientId: null, restaurantId: null });
    await expect(
      assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", { data, restaurantId: "a\u0000b" }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await f.handle.db.select().from(jobs).where(eq(jobs.type, "prepare_screen"))).toEqual([]);
  });

  it("un commerçant ou un admin dans l'espace d'un client ne peut pas attribuer", async () => {
    const { data, ctx, ids } = f;
    for (const who of [ctx.a, ctx.adminAsA]) {
      await expect(
        assignScreen(who, ids.screenFree, ids.A, "Terrasse", { data, restaurantId: ids.restaurantA }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });
});

describe("changer le restaurant d'un écran attribué (admin global)", () => {
  it("même client : restaurant changé, sans nouvelle tâche Xibo, journal d'audit", async () => {
    const { data, ctx, ids } = f;
    const second = await data.restaurants.create(ctx.admin, ids.A, "Le Comptoir Bastille");
    const jobsBefore = (await f.handle.db.select().from(jobs)).length;
    const moved = await moveScreenToRestaurant(ctx.admin, ids.screenA, second.id, { data });
    expect(moved).toMatchObject({ id: ids.screenA, clientId: ids.A, restaurantId: second.id, name: "Vitrine" });
    expect((await f.handle.db.select().from(jobs)).length).toBe(jobsBefore);
    expect(await auditOf("screen.restaurant")).toEqual([
      expect.objectContaining({
        actorUserId: ids.admin,
        clientId: ids.A,
        targetId: ids.screenA,
        details: { name: "Vitrine", from: "Le Comptoir", to: "Le Comptoir Bastille" },
      }),
    ]);
    // Même restaurant : rien à faire, pas de nouvelle ligne.
    await moveScreenToRestaurant(ctx.admin, ids.screenA, second.id, { data });
    expect(await auditOf("screen.restaurant")).toHaveLength(1);
    expect((await data.restaurants.list(ctx.a)).map((r) => [r.name, r.screenCount])).toEqual([
      ["Le Comptoir", 0],
      ["Le Comptoir Bastille", 1],
    ]);
  });

  it("isolation : vers un restaurant d'un autre client → introuvable, rien ne change", async () => {
    const { data, ctx, ids } = f;
    await expect(moveScreenToRestaurant(ctx.admin, ids.screenA, ids.restaurantB, { data })).rejects.toThrow(
      new NotFoundError("restaurant"),
    );
    expect((await screenRow(ids.screenA)).restaurantId).toBe(ids.restaurantA);
  });

  it("refusé pour un commerçant, un admin dans l'espace, et pour un écran libre", async () => {
    const { data, ctx, ids } = f;
    await expect(moveScreenToRestaurant(ctx.a, ids.screenA, ids.restaurantA, { data })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(
      moveScreenToRestaurant(ctx.adminAsA, ids.screenA, ids.restaurantA, { data }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(moveScreenToRestaurant(ctx.admin, ids.screenFree, ids.restaurantA, { data })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(moveScreenToRestaurant(ctx.admin, ids.screenA, "", { data })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("la base elle-même garde le lien écran → restaurant du même client", () => {
  it("refuse un écran rattaché au restaurant d'un autre client (écriture SQL directe)", async () => {
    const { ids } = f;
    await expect(
      f.handle.db.execute(sql`UPDATE screens SET restaurant_id = ${ids.restaurantB} WHERE id = ${ids.screenA}`),
    ).rejects.toThrow();
    await expect(
      f.handle.db.execute(
        sql`INSERT INTO screens (id, client_id, restaurant_id, name, xibo_display_id) VALUES ('s-x', ${ids.A}, ${ids.restaurantB}, 'X', 9001)`,
      ),
    ).rejects.toThrow();
    expect((await screenRow(ids.screenA)).restaurantId).toBe(ids.restaurantA);
  });

  it("un écran libre n'a pas de restaurant ; un écran attribué en a toujours un", async () => {
    const { data, ctx, ids } = f;
    await expect(
      f.handle.db.execute(
        sql`UPDATE screens SET client_id = NULL, restaurant_id = ${ids.restaurantA} WHERE id = ${ids.screenFree}`,
      ),
    ).resolves.toBeDefined();
    // Le déclencheur vide le restaurant d'un écran sans client.
    expect((await screenRow(ids.screenFree)).restaurantId).toBeNull();
    // Client à plusieurs restaurants, écriture sans restaurant : refusée par la base.
    await data.restaurants.create(ctx.admin, ids.A, "Bastille");
    await expect(
      f.handle.db.execute(sql`UPDATE screens SET client_id = ${ids.A} WHERE id = ${ids.screenFree}`),
    ).rejects.toThrow();
    // Client à un seul restaurant : la base prend celui-là.
    await f.handle.db.execute(sql`UPDATE screens SET client_id = ${ids.B} WHERE id = ${ids.screenFree}`);
    expect(await screenRow(ids.screenFree)).toMatchObject({ clientId: ids.B, restaurantId: ids.restaurantB });
  });

  it("un restaurant qui a des écrans ne peut pas être supprimé", async () => {
    const { ids } = f;
    await expect(
      f.handle.db.delete(restaurants).where(and(eq(restaurants.id, ids.restaurantA))),
    ).rejects.toThrow();
  });
});

describe("lecture « Mes écrans » : restaurant de chaque écran", () => {
  it("chaque carte porte l'identifiant et le nom de son restaurant ; jamais un restaurant d'un autre client", async () => {
    const { data, ctx, ids } = f;
    const now = new Date("2026-11-25T12:00:00Z");
    const overview = await loadScreensOverview(ctx.a, now, { data, offlineAfterMinutes: 10 });
    expect(overview.screens.map((s) => [s.id, s.restaurantId, s.restaurantName])).toEqual([
      [ids.screenA, ids.restaurantA, "Le Comptoir"],
    ]);
    const card = await loadScreenCard(ctx.b, ids.screenB, now, { data, offlineAfterMinutes: 10 });
    expect(card).toMatchObject({ restaurantId: ids.restaurantB, restaurantName: "Boulangerie Martin" });
  });
});
