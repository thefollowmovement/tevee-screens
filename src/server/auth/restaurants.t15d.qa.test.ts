// QA T15d : « Ouvert 24 h/24 » par la garde et le service de réglage, et
// « Jusqu'à la fermeture » côté serveur quand un restaurant passe 24 h/24
// entre l'affichage de la page express et l'envoi.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, expressBroadcasts, jobs, media, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import { createExpressUntilClosing, ExpressFormError } from "@/server/express/service";
import { saveRestaurantSettings } from "@/server/restaurants/settings";
import type { AccessContext } from "./context";
import { NotFoundError, OPEN_ALL_DAY_INVALID, RESTAURANT_NAME_TAKEN, ValidationError } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
let montmartre: string;
let salle: string;
let gerant: AccessContext;

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  const A = f.ids.A;
  await db.update(restaurants).set({ name: "Bastille", closingTime: "23:30" }).where(eq(restaurants.id, f.ids.restaurantA));
  const [m] = await db.insert(restaurants).values({ clientId: A, name: "Montmartre", closingTime: "01:30" }).returning();
  montmartre = m!.id;
  await db
    .update(screens)
    .set({ restaurantId: f.ids.restaurantA, xiboPlaylistId: 301, xiboDisplayGroupId: 201 })
    .where(eq(screens.id, f.ids.screenA));
  const [s] = await db
    .insert(screens)
    .values({ clientId: A, restaurantId: montmartre, name: "Salle", xiboDisplayId: 112, xiboPlaylistId: 312, xiboDisplayGroupId: 212 })
    .returning();
  salle = s!.id;
  for (const screenId of [f.ids.screenA, salle]) {
    await db.insert(jobs).values({ clientId: A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId } });
  }
  await db.update(media).set({ xiboMediaId: 950 }).where(eq(media.id, f.ids.mediaA));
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
async function errorOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (error) {
    return error;
  }
  throw new Error("aucune erreur");
}
/** Diffusions express en base (le jeu de données de test en a déjà). */
const broadcastCount = async () => (await f.handle.db.select().from(expressBroadcasts)).length;
const auditOf = (action: string) => f.handle.db.select().from(auditLog).where(eq(auditLog.action, action));

describe("QA T15d — cocher / décocher par le service de réglage (formulaire réel)", () => {
  it("cocher puis décocher en renvoyant le champ heure masqué : l'heure 01:30 revient, aucune ligne « heure »", async () => {
    const { data, ctx } = f;
    // Le formulaire envoie toujours le champ heure masqué (valeur enregistrée).
    await saveRestaurantSettings(ctx.a, montmartre, { name: "Montmartre", closingTime: "01:30", openAllDay: true }, { data });
    expect(await row(montmartre)).toMatchObject({ openAllDay: true, closingTime: "01:30" });
    await saveRestaurantSettings(ctx.a, montmartre, { name: "Montmartre", closingTime: "01:30", openAllDay: false }, { data });
    expect(await row(montmartre)).toMatchObject({ openAllDay: false, closingTime: "01:30" });
    expect(await auditOf("restaurant.closing_time")).toHaveLength(0);
    expect(await auditOf("restaurant.open_all_day")).toHaveLength(2);
    expect(await auditOf("restaurant.rename")).toHaveLength(0);
  });

  it("cocher avec « Effacer l'heure » forgé : l'heure n'est pas effacée", async () => {
    const { data, ctx } = f;
    await saveRestaurantSettings(ctx.a, montmartre, { closingTime: "", openAllDay: true }, { data });
    expect(await row(montmartre)).toMatchObject({ openAllDay: true, closingTime: "01:30" });
  });

  it("24 h/24 sans heure enregistrée, puis décoché sans heure : « pas d'heure », pas « fermé »", async () => {
    const { data, ctx } = f;
    await f.handle.db.update(restaurants).set({ closingTime: null }).where(eq(restaurants.id, montmartre));
    await saveRestaurantSettings(ctx.a, montmartre, { closingTime: "", openAllDay: true }, { data });
    expect(await row(montmartre)).toMatchObject({ openAllDay: true, closingTime: null });
    await saveRestaurantSettings(ctx.a, montmartre, { closingTime: "", openAllDay: false }, { data });
    expect(await row(montmartre)).toMatchObject({ openAllDay: false, closingTime: null });
  });

  it("décocher et saisir une nouvelle heure invalide : refus avant toute écriture, toujours 24 h/24", async () => {
    const { data, ctx } = f;
    await data.restaurants.setOpenAllDay(ctx.a, montmartre, true);
    await expect(
      saveRestaurantSettings(ctx.a, montmartre, { name: "Montmartre 2", closingTime: "24:00", openAllDay: false }, { data }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await row(montmartre)).toMatchObject({ name: "Montmartre", openAllDay: true, closingTime: "01:30" });
  });

  it.each([["on"], ["true"], ["1"], ["oui"], [0], [1], [{}], [[true]]])(
    "valeur forgée %j : refusée, ni nom ni case écrits",
    async (value) => {
      const { data, ctx } = f;
      await expect(
        saveRestaurantSettings(ctx.a, montmartre, { name: "Autre", closingTime: "02:00", openAllDay: value }, { data }),
      ).rejects.toThrow(OPEN_ALL_DAY_INVALID);
      expect(await row(montmartre)).toMatchObject({ name: "Montmartre", openAllDay: false, closingTime: "01:30" });
    },
  );

  it("nom déjà pris + case cochée : rien d'écrit (pas de 24 h/24 à moitié enregistré)", async () => {
    const { data, ctx } = f;
    await expect(
      saveRestaurantSettings(ctx.a, montmartre, { name: "bastille", closingTime: "", openAllDay: true }, { data }),
    ).rejects.toThrow(RESTAURANT_NAME_TAKEN);
    expect(await row(montmartre)).toMatchObject({ name: "Montmartre", openAllDay: false });
  });
});

describe("QA T15d — isolation", () => {
  it("gérant limité à Bastille : restaurant de B et identifiant inconnu introuvables, rien d'écrit", async () => {
    const { data, ids } = f;
    for (const id of [ids.restaurantB, "inconnu", ""]) {
      await expect(data.restaurants.setOpenAllDay(gerant, id, true)).rejects.toBeInstanceOf(NotFoundError);
      await expect(saveRestaurantSettings(gerant, id, { closingTime: "", openAllDay: true }, { data })).rejects.toBeInstanceOf(
        NotFoundError,
      );
    }
    expect((await row(ids.restaurantB)).openAllDay).toBe(false);
    expect(await auditOf("restaurant.open_all_day")).toHaveLength(0);
  });

  it("admin dans l'espace de A : restaurant de B introuvable par le service aussi", async () => {
    const { data, ctx, ids } = f;
    await expect(
      saveRestaurantSettings(ctx.adminAsA, ids.restaurantB, { name: "Pirate", closingTime: "", openAllDay: true }, { data }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await row(ids.restaurantB)).toMatchObject({ name: "Boulangerie Martin", openAllDay: false });
  });

  it("le journal de A ne montre jamais un réglage de B (clientId de la ligne)", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.setOpenAllDay(ctx.admin, ids.restaurantB, true);
    const entries = await auditOf("restaurant.open_all_day");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.clientId).toBe(ids.B);
  });
});

describe("QA T15d — « Jusqu'à la fermeture » côté serveur", () => {
  const evening = new Date("2026-11-26T17:00:00Z"); // jeudi 18:00 Paris

  it("restaurant passé 24 h/24 APRÈS l'affichage de la page express : refus à l'envoi, rien créé", async () => {
    const { data, ctx, ids } = f;
    // Page affichée : Bastille ferme à 23:30 (option proposée). Puis l'admin coche 24 h/24.
    await data.restaurants.setOpenAllDay(ctx.admin, ids.restaurantA, true);
    const before = await broadcastCount();
    const e = await errorOf(
      createExpressUntilClosing(ctx.a, { mediaId: ids.mediaA, screenIds: [ids.screenA, salle] }, { data, now: evening }),
    );
    expect(e).toBeInstanceOf(ExpressFormError);
    expect((e as ExpressFormError).errors.endsAt).toBe("Bastille est ouvert 24 h/24.");
    expect(await broadcastCount()).toBe(before);
  });

  it("décoché de nouveau : l'heure gardée (23:30) reprend effet à l'envoi", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.setOpenAllDay(ctx.a, ids.restaurantA, true);
    await data.restaurants.setOpenAllDay(ctx.a, ids.restaurantA, false);
    const created = await createExpressUntilClosing(ctx.a, { mediaId: ids.mediaA, screenIds: [ids.screenA] }, { data, now: evening });
    expect(created.map((c) => c.broadcast.endsAt.toISOString())).toEqual(["2026-11-26T22:30:00.000Z"]);
  });

  it("gérant limité dont le seul restaurant est 24 h/24 : message « un seul commerce », jamais le mot « restaurant »", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.setOpenAllDay(ctx.a, ids.restaurantA, true);
    const e = await errorOf(createExpressUntilClosing(gerant, { mediaId: ids.mediaA, screenIds: [ids.screenA] }, { data, now: evening }));
    expect(e).toBeInstanceOf(ExpressFormError);
    const message = (e as ExpressFormError).errors.endsAt!;
    expect(message).toBe("Ouvert 24 h/24\u00a0: choisissez une autre fin.");
    expect(message).not.toMatch(/restaurant|Montmartre/i);
  });

  it("admin global avec le client A : même refus nommé", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.setOpenAllDay(ctx.admin, montmartre, true);
    const e = await errorOf(
      createExpressUntilClosing(ctx.admin, { mediaId: ids.mediaA, screenIds: [salle], clientId: ids.A }, { data, now: evening }),
    );
    expect((e as ExpressFormError).errors.endsAt).toBe("Montmartre est ouvert 24 h/24.");
  });

  it("fermeture à 06:00 vue la veille du passage à l'heure d'hiver : fin dimanche 06:00 heure d'hiver (05:00Z)", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.setClosingTime(ctx.a, ids.restaurantA, "06:00");
    const now = new Date("2026-10-24T20:00:00Z"); // samedi 22:00 Paris (UTC+2)
    const created = await createExpressUntilClosing(ctx.a, { mediaId: ids.mediaA, screenIds: [ids.screenA] }, { data, now });
    expect(created.map((c) => c.broadcast.endsAt.toISOString())).toEqual(["2026-10-25T05:00:00.000Z"]);
  });

  it("fermeture à 06:00 vue à 05:57 la nuit du passage à l'heure d'été : « déjà fermé », rien créé", async () => {
    const { data, ctx, ids } = f;
    await data.restaurants.setClosingTime(ctx.a, ids.restaurantA, "06:00");
    const now = new Date("2026-03-29T03:57:00Z"); // dimanche 05:57 heure d'été
    const before = await broadcastCount();
    const e = await errorOf(createExpressUntilClosing(ctx.a, { mediaId: ids.mediaA, screenIds: [ids.screenA] }, { data, now }));
    expect((e as ExpressFormError).errors.endsAt).toBe("Bastille est déjà fermé.");
    expect(await broadcastCount()).toBe(before);
  });
});
