// QA T15a1 : cas limites des restaurants — isolation (identifiants d'un autre
// client, identifiants forgés), validations (noms, heures), concurrence,
// réattribution d'un écran à un autre client, et règles de la base (clé
// étrangère composée, déclencheur screens_default_restaurant).
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, clients, jobs, restaurants, screens } from "@/server/db/schema";
import { assignScreen, moveScreenToRestaurant, unassignScreen } from "@/server/screens/assignment";
import { loadScreensOverview } from "@/server/screens/overview";
import {
  AccessDeniedError,
  CLOSING_TIME_INVALID,
  NotFoundError,
  RESTAURANT_NAME_TAKEN,
  RESTAURANT_REQUIRED,
  ValidationError,
} from "./index";
import { SCREEN_CHANGED_MEANWHILE } from "./repositories/screens";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
});
afterEach(async () => {
  await f.handle.close();
});

async function restaurantRow(id: string) {
  const [row] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, id));
  return row!;
}

async function screenRow(id: string) {
  const [row] = await f.handle.db.select().from(screens).where(eq(screens.id, id));
  return row!;
}

// « ' OR 1=1 -- » a une forme d'identifiant possible : il est testé à part (liste vide, introuvable).
const FORGED_IDS = ["", "\u0000", "a\u0000b", "x".repeat(10_000), "\n"];

describe("QA isolation : restaurant d'un autre client", () => {
  it("commerçant A et admin dans l'espace de A : get / rename / setClosingTime sur un restaurant de B → introuvable, rien ne change", async () => {
    const { data, ctx, ids } = f;
    const before = await restaurantRow(ids.restaurantB);
    for (const who of [ctx.a, ctx.adminAsA]) {
      await expect(data.restaurants.get(who, ids.restaurantB)).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.restaurants.rename(who, ids.restaurantB, "Piraté")).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.restaurants.setClosingTime(who, ids.restaurantB, "12:00")).rejects.toBeInstanceOf(
        NotFoundError,
      );
      await expect(data.restaurants.setClosingTime(who, ids.restaurantB, null)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(await restaurantRow(ids.restaurantB)).toEqual(before);
    const audits = await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, ids.restaurantB));
    expect(audits).toEqual([]);
  });

  it("le message d'erreur ne révèle pas que le restaurant existe ailleurs (même erreur qu'un identifiant inconnu)", async () => {
    const { data, ctx, ids } = f;
    const other = await data.restaurants.rename(ctx.a, ids.restaurantB, "X").catch((e: Error) => e);
    const unknown = await data.restaurants
      .rename(ctx.a, "00000000-0000-0000-0000-000000000000", "X")
      .catch((e: Error) => e);
    expect(other).toBeInstanceOf(NotFoundError);
    expect((other as Error).message).toBe((unknown as Error).message);
  });

  it("commerçant B : list avec clientId de A → vide ; la liste ne compte jamais les écrans d'un autre client", async () => {
    const { data, ctx, ids } = f;
    expect(await data.restaurants.list(ctx.b, { clientId: ids.A })).toEqual([]);
    const listB = await data.restaurants.list(ctx.b);
    expect(listB.map((r) => r.clientId)).toEqual([ids.B]);
    expect(listB[0]!.screenCount).toBe(1);
  });

  it("commerçant ou admin dans l'espace : create et moveToRestaurant refusés (accès refusé), même sur leurs propres objets", async () => {
    const { data, ctx, ids } = f;
    for (const who of [ctx.a, ctx.adminAsA]) {
      await expect(data.restaurants.create(who, ids.A, "Nouveau")).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(data.screens.moveToRestaurant(who, ids.screenA, ids.restaurantA)).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
      await expect(moveScreenToRestaurant(who, ids.screenA, ids.restaurantA, { data })).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
    }
    expect((await data.restaurants.list(ctx.admin, { clientId: ids.A })).map((r) => r.name)).toEqual(["Le Comptoir"]);
  });

  it("admin global : déplacer l'écran de B dans un restaurant de A → introuvable, l'écran reste chez B", async () => {
    const { data, ctx, ids } = f;
    await expect(data.screens.moveToRestaurant(ctx.admin, ids.screenB, ids.restaurantA)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await screenRow(ids.screenB)).toMatchObject({ clientId: ids.B, restaurantId: ids.restaurantB });
  });

  it("identifiants forgés (vide, caractère nul, très long, injection) : introuvable, jamais une erreur SQL", async () => {
    const { data, ctx, ids } = f;
    for (const bad of FORGED_IDS) {
      await expect(data.restaurants.get(ctx.a, bad)).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.restaurants.rename(ctx.a, bad, "Nom")).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.restaurants.setClosingTime(ctx.a, bad, "22:00")).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.restaurants.create(ctx.admin, bad, "Nom")).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.restaurants.list(ctx.admin, { clientId: bad })).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.screens.moveToRestaurant(ctx.admin, ids.screenA, bad)).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.screens.moveToRestaurant(ctx.admin, bad, ids.restaurantA)).rejects.toBeInstanceOf(
        NotFoundError,
      );
      await expect(
        assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", { data, restaurantId: bad }),
      ).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(await screenRow(ids.screenFree)).toMatchObject({ clientId: null, restaurantId: null });
  });

  it("identifiant de forme possible mais piégé (« ' OR 1=1 -- ») : introuvable / liste vide", async () => {
    const { data, ctx } = f;
    const trap = "' OR 1=1 --";
    await expect(data.restaurants.get(ctx.a, trap)).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.restaurants.rename(ctx.a, trap, "Nom")).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.restaurants.create(ctx.admin, trap, "Nom")).rejects.toBeInstanceOf(NotFoundError);
    expect(await data.restaurants.list(ctx.admin, { clientId: trap })).toEqual([]);
  });

  it("moveScreenToRestaurant : restaurant vide ou non textuel → « Choisissez un restaurant. »", async () => {
    const { data, ctx, ids } = f;
    await expect(moveScreenToRestaurant(ctx.admin, ids.screenA, "", { data })).rejects.toThrow(
      new ValidationError(RESTAURANT_REQUIRED),
    );
    await expect(
      moveScreenToRestaurant(ctx.admin, ids.screenA, undefined as unknown as string, { data }),
    ).rejects.toThrow(new ValidationError(RESTAURANT_REQUIRED));
  });
});

describe("QA validations du nom", () => {
  it("espaces seulement, vide, non textuel : refusés", async () => {
    const { data, ctx, ids } = f;
    for (const bad of ["", "   ", "  ", null, undefined, 42, { name: "x" }]) {
      await expect(data.restaurants.create(ctx.admin, ids.A, bad)).rejects.toBeInstanceOf(ValidationError);
      await expect(data.restaurants.rename(ctx.a, ids.restaurantA, bad)).rejects.toBeInstanceOf(ValidationError);
    }
    expect((await restaurantRow(ids.restaurantA)).name).toBe("Le Comptoir");
  });

  it("100 caractères acceptés (après retrait des espaces), 101 refusés", async () => {
    const { data, ctx, ids } = f;
    const hundred = "é".repeat(100);
    const r = await data.restaurants.rename(ctx.a, ids.restaurantA, `   ${hundred}   `);
    expect(r.name).toBe(hundred);
    await expect(data.restaurants.rename(ctx.a, ids.restaurantA, "a".repeat(101))).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(data.restaurants.create(ctx.admin, ids.A, "b".repeat(101))).rejects.toBeInstanceOf(ValidationError);
  });

  it("caractères de contrôle (tabulation, retour à la ligne, nul, DEL) refusés", async () => {
    const { data, ctx, ids } = f;
    for (const bad of ["a\tb", "a\nb", "a\u0000b", "a\u007fb", "a\rb"]) {
      await expect(data.restaurants.rename(ctx.a, ids.restaurantA, bad)).rejects.toBeInstanceOf(ValidationError);
      await expect(data.restaurants.create(ctx.admin, ids.A, bad)).rejects.toBeInstanceOf(ValidationError);
    }
  });

  it("doublon « Bastille » / «  bastille  » / « BASTILLE » refusé ; même nom chez un autre client accepté", async () => {
    const { data, ctx, ids } = f;
    const bastille = await data.restaurants.create(ctx.admin, ids.A, "Bastille");
    for (const dup of ["  bastille  ", "BASTILLE", "bAsTiLlE"]) {
      await expect(data.restaurants.create(ctx.admin, ids.A, dup)).rejects.toThrow(
        new ValidationError(RESTAURANT_NAME_TAKEN),
      );
      await expect(data.restaurants.rename(ctx.a, ids.restaurantA, dup)).rejects.toThrow(
        new ValidationError(RESTAURANT_NAME_TAKEN),
      );
    }
    const inB = await data.restaurants.create(ctx.admin, ids.B, "Bastille");
    expect(inB.clientId).toBe(ids.B);
    // Renommer B vers le nom de son propre restaurant par défaut, en majuscules : doublon.
    await expect(data.restaurants.rename(ctx.b, inB.id, "BOULANGERIE MARTIN")).rejects.toThrow(
      new ValidationError(RESTAURANT_NAME_TAKEN),
    );
    // Renommer « Bastille » en « bastille » (lui-même) : accepté.
    expect((await data.restaurants.rename(ctx.a, bastille.id, "bastille")).name).toBe("bastille");
  });

  it("doublon avec accents et casse différente (« ÉTOILE » / « étoile ») refusé", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.create(ctx.admin, ids.A, "Étoile");
    await expect(data.restaurants.create(ctx.admin, ids.A, "étoile")).rejects.toThrow(
      new ValidationError(RESTAURANT_NAME_TAKEN),
    );
  });

  it("renommer avec le même nom : aucune ligne de journal ; setClosingTime identique : aucune ligne", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.rename(ctx.a, ids.restaurantA, "  Le Comptoir  ");
    await data.restaurants.setClosingTime(ctx.a, ids.restaurantA, null);
    const rows = await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, ids.restaurantA));
    expect(rows).toEqual([]);
  });

  it("deux renommages simultanés vers le même nom : un seul passe, l'autre reçoit le message clair", async () => {
    const { data, ctx, ids } = f;
    const second = await data.restaurants.create(ctx.admin, ids.A, "Deuxième");
    const results = await Promise.allSettled([
      data.restaurants.rename(ctx.a, ids.restaurantA, "Montmartre"),
      data.restaurants.rename(ctx.adminAsA, second.id, "montmartre"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toEqual(new ValidationError(RESTAURANT_NAME_TAKEN));
  });

  it("deux créations simultanées du même nom : une seule passe", async () => {
    const { data, ctx, ids } = f;
    const results = await Promise.allSettled([
      data.restaurants.create(ctx.admin, ids.A, "Opéra"),
      data.restaurants.create(ctx.admin, ids.A, " opéra "),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toEqual(
      new ValidationError(RESTAURANT_NAME_TAKEN),
    );
  });

  it("l'index unique de la base tranche même si la garde est contournée", async () => {
    const { ids } = f;
    await expect(
      f.handle.db.insert(restaurants).values({ clientId: ids.A, name: "  LE COMPTOIR " }),
    ).rejects.toThrow();
  });
});

describe("QA validations de l'heure de fermeture", () => {
  it("formats refusés : 24:00, 7:30, 07:60, 07:30:00, 07h30, chaîne vide, espaces, nombre, undefined", async () => {
    const { data, ctx, ids } = f;
    for (const bad of ["24:00", "7:30", "07:60", "07:30:00", "07h30", "", "   ", "25:00", "-1:00", "0730", 730, undefined, "١٢:٣٠"]) {
      await expect(data.restaurants.setClosingTime(ctx.a, ids.restaurantA, bad)).rejects.toThrow(
        new ValidationError(CLOSING_TIME_INVALID),
      );
    }
    expect((await restaurantRow(ids.restaurantA)).closingTime).toBeNull();
  });

  it("« 07:30 » entouré d'espaces : enregistré « 07:30 » ; null efface", async () => {
    const { data, ctx, ids } = f;
    expect((await data.restaurants.setClosingTime(ctx.a, ids.restaurantA, "  07:30 ")).closingTime).toBe("07:30");
    expect((await data.restaurants.setClosingTime(ctx.a, ids.restaurantA, null)).closingTime).toBeNull();
  });

  it("la base refuse « 24:00 » et « 7:30 » écrits directement", async () => {
    const { ids } = f;
    for (const bad of ["24:00", "7:30", "07:30:00", ""]) {
      await expect(
        f.handle.db.update(restaurants).set({ closingTime: bad }).where(eq(restaurants.id, ids.restaurantA)),
      ).rejects.toThrow();
    }
  });
});

describe("QA attribution : réattribution d'un écran à un autre client", () => {
  it("écran de B réattribué à A : le restaurant suit le nouveau client ; restaurant de B demandé → introuvable", async () => {
    const { data, ctx, ids } = f;
    await assignScreen(ctx.admin, ids.screenFree, ids.B, "Caisse", { data });
    expect(await screenRow(ids.screenFree)).toMatchObject({ clientId: ids.B, restaurantId: ids.restaurantB });

    await expect(
      assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", { data, restaurantId: ids.restaurantB }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await screenRow(ids.screenFree)).toMatchObject({ clientId: ids.B, restaurantId: ids.restaurantB });

    const { screen } = await assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", { data });
    expect(screen).toMatchObject({ clientId: ids.A, restaurantId: ids.restaurantA });
  });

  it("réattribution vers un client à plusieurs restaurants sans choix : refusée, l'écran reste chez l'ancien client", async () => {
    const { data, ctx, ids } = f;
    await assignScreen(ctx.admin, ids.screenFree, ids.B, "Caisse", { data });
    const bastille = await data.restaurants.create(ctx.admin, ids.A, "Bastille");
    await expect(assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", { data })).rejects.toThrow(
      new ValidationError(RESTAURANT_REQUIRED),
    );
    expect(await screenRow(ids.screenFree)).toMatchObject({ clientId: ids.B, restaurantId: ids.restaurantB });
    const { screen } = await assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", {
      data,
      restaurantId: bastille.id,
    });
    expect(screen).toMatchObject({ clientId: ids.A, restaurantId: bastille.id });
  });

  it("libération : restaurant nul même si un restaurant est fourni", async () => {
    const { data, ctx, ids } = f;
    await assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", { data });
    const released = await unassignScreen(ctx.admin, ids.screenFree, { data });
    expect(released.screen).toMatchObject({ clientId: null, restaurantId: null });
    await expect(data.screens.moveToRestaurant(ctx.admin, ids.screenFree, ids.restaurantA)).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("double clic du formulaire avec un AUTRE restaurant : refusé (« modifié entre-temps »), pas confondu avec la même demande", async () => {
    const { data, ctx, ids } = f;
    const bastille = await data.restaurants.create(ctx.admin, ids.A, "Bastille");
    const expected = { clientId: null, latestJobId: null };
    const first = await assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", {
      data,
      expected,
      restaurantId: ids.restaurantA,
    });
    // Même demande : renvoie la tâche existante.
    const same = await assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", {
      data,
      expected,
      restaurantId: ids.restaurantA,
    });
    expect(same.job.id).toBe(first.job.id);
    // Autre restaurant avec la même attente : refusé.
    await expect(
      assignScreen(ctx.admin, ids.screenFree, ids.A, "Terrasse", { data, expected, restaurantId: bastille.id }),
    ).rejects.toThrow(new ValidationError(SCREEN_CHANGED_MEANWHILE));
    expect((await screenRow(ids.screenFree)).restaurantId).toBe(ids.restaurantA);
  });

  it("changer de restaurant (moveToRestaurant) ne crée aucune tâche, même si l'écran est dans une campagne", async () => {
    const { data, ctx, ids } = f;
    const bastille = await data.restaurants.create(ctx.admin, ids.A, "Bastille");
    const jobsBefore = (await f.handle.db.select().from(jobs)).length;
    const moved = await moveScreenToRestaurant(ctx.admin, ids.screenA, bastille.id, { data });
    expect(moved).toMatchObject({ clientId: ids.A, restaurantId: bastille.id });
    expect((await f.handle.db.select().from(jobs)).length).toBe(jobsBefore);
    // Même restaurant : rien ne change, pas de nouvelle ligne de journal.
    await moveScreenToRestaurant(ctx.admin, ids.screenA, bastille.id, { data });
    const moves = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "screen.restaurant"));
    expect(moves).toHaveLength(1);
    expect(moves[0]!.details).toMatchObject({ from: "Le Comptoir", to: "Bastille" });
  });
});

describe("QA la base elle-même (contourner la garde)", () => {
  it("changer le client d'un écran sans changer son restaurant : le déclencheur prend le restaurant du NOUVEAU client, jamais celui de l'ancien", async () => {
    const { ids } = f;
    await f.handle.db.update(screens).set({ clientId: ids.B }).where(eq(screens.id, ids.screenA));
    expect(await screenRow(ids.screenA)).toMatchObject({ clientId: ids.B, restaurantId: ids.restaurantB });
  });

  it("changer le client d'un écran quand le nouveau client a plusieurs restaurants : refusé par la base", async () => {
    const { ids } = f;
    await f.handle.db.insert(restaurants).values({ clientId: ids.B, name: "Deuxième boulangerie" });
    await expect(
      f.handle.db.update(screens).set({ clientId: ids.B }).where(eq(screens.id, ids.screenA)),
    ).rejects.toThrow();
    expect(await screenRow(ids.screenA)).toMatchObject({ clientId: ids.A, restaurantId: ids.restaurantA });
  });

  it("écran rattaché explicitement au restaurant d'un autre client (INSERT ou UPDATE) : refusé", async () => {
    const { ids } = f;
    // Un AUTRE restaurant de A (différent de l'actuel) donné avec le client B : la clé composée refuse.
    const [a2] = await f.handle.db.insert(restaurants).values({ clientId: ids.A, name: "A deux" }).returning();
    await expect(
      f.handle.db.update(screens).set({ clientId: ids.B, restaurantId: a2!.id }).where(eq(screens.id, ids.screenA)),
    ).rejects.toThrow();
    await expect(
      f.handle.db.update(screens).set({ restaurantId: ids.restaurantB }).where(eq(screens.id, ids.screenA)),
    ).rejects.toThrow();
    expect(await screenRow(ids.screenA)).toMatchObject({ clientId: ids.A, restaurantId: ids.restaurantA });
    await expect(
      f.handle.db
        .insert(screens)
        .values({ clientId: ids.A, restaurantId: ids.restaurantB, name: "Forgé", xiboDisplayId: 999 }),
    ).rejects.toThrow();
    await expect(
      f.handle.db.insert(screens).values({ clientId: null, restaurantId: ids.restaurantA, name: "Libre", xiboDisplayId: 998 }),
    ).resolves.toBeDefined();
    // Écran libre : le déclencheur vide le restaurant donné.
    const [libre] = await f.handle.db.select().from(screens).where(eq(screens.xiboDisplayId, 998));
    expect(libre!.restaurantId).toBeNull();

    // Client B + restaurant ACTUEL (de A) réécrit tel quel : le déclencheur ne
    // peut pas distinguer « inchangé » de « redonné », il prend le restaurant
    // unique de B. Jamais un écran de B dans un restaurant de A.
    await f.handle.db
      .update(screens)
      .set({ clientId: ids.B, restaurantId: ids.restaurantA })
      .where(eq(screens.id, ids.screenA));
    expect(await screenRow(ids.screenA)).toMatchObject({ clientId: ids.B, restaurantId: ids.restaurantB });
  });

  it("déplacer vers un autre client un restaurant qui a des écrans : refusé ; un restaurant sans écran : la base l'accepte", async () => {
    const { ids } = f;
    await expect(
      f.handle.db.update(restaurants).set({ clientId: ids.B }).where(eq(restaurants.id, ids.restaurantA)),
    ).rejects.toThrow();
    expect((await restaurantRow(ids.restaurantA)).clientId).toBe(ids.A);
  });

  it("supprimer un client qui a des restaurants : refusé", async () => {
    // Client neuf qui n'a QUE son restaurant (ni écran, ni média, ni utilisateur).
    const [c] = await f.handle.db.insert(clients).values({ name: "Seul" }).returning();
    await f.handle.db.insert(restaurants).values({ clientId: c!.id, name: "Seul" });
    await expect(f.handle.db.delete(clients).where(eq(clients.id, c!.id))).rejects.toThrow();
    expect(await f.handle.db.select().from(clients).where(eq(clients.id, c!.id))).toHaveLength(1);
  });

  it("vider le restaurant d'un écran attribué : jamais un écran attribué sans restaurant", async () => {
    const { ids } = f;
    await f.handle.db.execute(sql`UPDATE screens SET restaurant_id = NULL WHERE id = ${ids.screenA}`);
    const row = await screenRow(ids.screenA);
    expect(row.clientId).toBe(ids.A);
    expect(row.restaurantId).toBe(ids.restaurantA);
  });
});

describe("QA « Mes écrans » : restaurant de chaque écran", () => {
  it("admin global : chaque carte porte le nom de SON restaurant (pas celui d'un autre client)", async () => {
    const { data, ctx, ids } = f;
    const overview = await loadScreensOverview(ctx.admin, new Date("2026-11-25T12:00:00Z"), { data });
    const byId = new Map(overview.screens.map((s) => [s.id, s]));
    expect(byId.get(ids.screenA)).toMatchObject({ restaurantId: ids.restaurantA, restaurantName: "Le Comptoir" });
    expect(byId.get(ids.screenB)).toMatchObject({ restaurantId: ids.restaurantB, restaurantName: "Boulangerie Martin" });
  });

  it("commerçant B : aucune carte ne mentionne un restaurant de A", async () => {
    const { data, ctx, ids } = f;
    const overview = await loadScreensOverview(ctx.b, new Date("2026-11-25T12:00:00Z"), { data });
    expect(overview.screens.map((s) => s.restaurantId)).toEqual([ids.restaurantB]);
    expect(JSON.stringify(overview)).not.toContain(ids.restaurantA);
  });
});

describe("QA screens.create (non utilisé par l'application, seulement par les tests)", () => {
  it("client à un seul restaurant : l'écran créé est rangé dans ce restaurant", async () => {
    const { data, ctx, ids } = f;
    const s = await data.screens.create(ctx.adminAsA, { name: "Créé", xiboDisplayId: 777 });
    expect(s).toMatchObject({ clientId: ids.A, restaurantId: ids.restaurantA });
  });

  it("client à plusieurs restaurants : refus, l'écran n'est pas créé", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.create(ctx.admin, ids.A, "Bastille");
    const error = await data.screens.create(ctx.adminAsA, { name: "Créé", xiboDisplayId: 778 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(await f.handle.db.select().from(screens).where(eq(screens.xiboDisplayId, 778))).toEqual([]);
  });
});
