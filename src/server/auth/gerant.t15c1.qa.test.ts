// QA T15c1 : comptes gérant, cas limites de la garde.
// Client A (Le Comptoir) à deux restaurants : Bastille (écran « Vitrine » =
// screenA) et Montmartre (écran « Salle Montmartre ») ; client B à part.
// Scénarios : écran déplacé pendant que le gérant travaille, restaurant
// retiré, passage limité ↔ non limité, réglage refusé sans effet partiel,
// tâches et alertes aux charges utiles inattendues, médiathèque utilisée par
// une campagne ou une diffusion seulement, écritures directes incohérentes.
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  alerts,
  auditLog,
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import type { AccessContext } from "./context";
import {
  AccessDeniedError,
  MEDIA_USED_ELSEWHERE,
  NotFoundError,
  RESTRICTED_ACCOUNT_DENIED,
  ValidationError,
} from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
const ids = {
  A: "",
  B: "",
  bastille: "",
  montmartre: "",
  vitrine: "",
  salle: "",
  itemSalle: "",
  gerant: "",
  mediaSalle: "",
  mediaLibre: "",
};
let gerant: AccessContext;
let franchise: AccessContext;

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  ids.A = f.ids.A;
  ids.B = f.ids.B;
  ids.bastille = f.ids.restaurantA;
  ids.vitrine = f.ids.screenA;
  await db.update(restaurants).set({ name: "Bastille" }).where(eq(restaurants.id, ids.bastille));
  const [montmartre] = await db.insert(restaurants).values({ clientId: ids.A, name: "Montmartre" }).returning();
  ids.montmartre = montmartre!.id;
  const [salle] = await db
    .insert(screens)
    .values({ clientId: ids.A, restaurantId: ids.montmartre, name: "Salle Montmartre", xiboDisplayId: 104 })
    .returning();
  ids.salle = salle!.id;
  const [mediaSalle] = await db
    .insert(media)
    .values({ clientId: ids.A, name: "Menu Montmartre", type: "image", sizeBytes: 10, mimeType: "image/png" })
    .returning();
  ids.mediaSalle = mediaSalle!.id;
  const [mediaLibre] = await db
    .insert(media)
    .values({ clientId: ids.A, name: "Affiche libre", type: "image", sizeBytes: 10, mimeType: "image/png" })
    .returning();
  ids.mediaLibre = mediaLibre!.id;
  const [itemSalle] = await db
    .insert(screenItems)
    .values({ screenId: ids.salle, mediaId: ids.mediaSalle, position: 0 })
    .returning();
  ids.itemSalle = itemSalle!.id;
  const [g] = await db
    .insert(users)
    .values({ email: "gerant.qa@comptoir.example.com", name: "Gérant QA", role: "client", clientId: ids.A, limitedToRestaurants: true })
    .returning();
  ids.gerant = g!.id;
  await db.insert(userRestaurants).values({ userId: ids.gerant, restaurantId: ids.bastille, clientId: ids.A });
  gerant = { userId: ids.gerant, role: "client", clientId: ids.A, restaurantIds: [ids.bastille] };
  franchise = f.ctx.a;
});
afterEach(async () => {
  await f.handle.close();
});

const notFound = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(NotFoundError);

/** Contexte tel que `getSession` le reconstruit à la requête suivante (relu en base). */
async function freshCtx(userId: string): Promise<AccessContext> {
  const { db } = f.handle;
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  const ctx: AccessContext = { userId, role: "client", clientId: u!.clientId };
  if (u!.limitedToRestaurants) {
    const rows = await db.select().from(userRestaurants).where(eq(userRestaurants.userId, userId));
    ctx.restaurantIds = rows.map((r) => r.restaurantId);
  }
  return ctx;
}

describe("QA T15c1 — écran déplacé pendant que le gérant est connecté", () => {
  it("Vitrine déplacée de Bastille à Montmartre : le même contexte (requête en cours) perd tout de suite l'écran, son contenu, ses tâches et ses alertes", async () => {
    const { db } = f.handle;
    const [job] = await db
      .insert(jobs)
      .values({ clientId: ids.A, type: "screenshot", payload: { screenId: ids.vitrine } })
      .returning();
    const [alert] = await db
      .insert(alerts)
      .values({ clientId: ids.A, type: "screen_offline", message: "x", targetType: "screen", targetId: ids.vitrine })
      .returning();
    expect((await f.data.screens.get(gerant, ids.vitrine)).id).toBe(ids.vitrine);
    expect((await f.data.jobs.get(gerant, job!.id)).id).toBe(job!.id);
    expect((await f.data.alerts.get(gerant, alert!.id)).id).toBe(alert!.id);

    await f.data.screens.moveToRestaurant(f.ctx.admin, ids.vitrine, ids.montmartre);

    await notFound(f.data.screens.get(gerant, ids.vitrine));
    expect((await f.data.screens.list(gerant)).map((s) => s.id)).toEqual([]);
    await notFound(f.data.screenItems.list(gerant, ids.vitrine));
    await notFound(f.data.screenItems.get(gerant, f.ids.itemA));
    await notFound(f.data.screenItems.update(gerant, f.ids.itemA, { durationSeconds: 3 }));
    await notFound(f.data.screenItems.add(gerant, ids.vitrine, { mediaId: ids.mediaLibre, position: 1 }));
    await notFound(f.data.publications.request(gerant, ids.vitrine));
    await notFound(f.data.jobs.get(gerant, job!.id));
    await notFound(f.data.alerts.get(gerant, alert!.id));
    expect((await f.data.alerts.list(gerant)).map((a) => a.id)).not.toContain(alert!.id);
    await notFound(f.data.jobs.create(gerant, { type: "screenshot", payload: { screenId: ids.vitrine } }));
    // Rien n'a été écrit sur l'écran déplacé.
    const [item] = await db.select().from(screenItems).where(eq(screenItems.id, f.ids.itemA));
    expect(item!.durationSeconds).toBe(10);
    // Le franchisé le voit toujours.
    expect((await f.data.screens.get(franchise, ids.vitrine)).restaurantId).toBe(ids.montmartre);
  });

  it("Salle déplacée de Montmartre à Bastille : le gérant la voit aussitôt", async () => {
    await notFound(f.data.screens.get(gerant, ids.salle));
    await f.data.screens.moveToRestaurant(f.ctx.admin, ids.salle, ids.bastille);
    expect((await f.data.screens.get(gerant, ids.salle)).id).toBe(ids.salle);
    expect((await f.data.screenItems.list(gerant, ids.salle)).map((i) => i.id)).toEqual([ids.itemSalle]);
  });
});

describe("QA T15c1 — droits changés (limité ↔ non limité, restaurant retiré)", () => {
  it("restaurant retiré du gérant : à la requête suivante, plus rien ; reste limité (jamais « tout »)", async () => {
    await f.data.users.setRestaurantAccess(f.ctx.admin, ids.gerant, { limited: true, restaurantIds: [] });
    const ctx = await freshCtx(ids.gerant);
    expect(ctx.restaurantIds).toEqual([]);
    expect(await f.data.screens.list(ctx)).toEqual([]);
    expect(await f.data.restaurants.list(ctx)).toEqual([]);
    await notFound(f.data.screens.get(ctx, ids.vitrine));
    expect(await f.data.campaigns.list(ctx)).toEqual([]);
  });

  it("restaurant supprimé en base : les lignes partent (cascade), le gérant reste limité et ne voit plus rien", async () => {
    const { db } = f.handle;
    await db.insert(userRestaurants).values({ userId: ids.gerant, restaurantId: ids.montmartre, clientId: ids.A });
    await db.delete(screenItems).where(eq(screenItems.screenId, ids.salle));
    await db.delete(screens).where(eq(screens.id, ids.salle));
    await db.delete(restaurants).where(eq(restaurants.id, ids.montmartre));
    const ctx = await freshCtx(ids.gerant);
    expect(ctx.restaurantIds).toEqual([ids.bastille]);
    const [u] = await db.select().from(users).where(eq(users.id, ids.gerant));
    expect(u!.limitedToRestaurants).toBe(true);
  });

  it("limité → non limité → limité : Montmartre visible puis de nouveau introuvable ; la liste est vidée au passage", async () => {
    await f.data.users.setRestaurantAccess(f.ctx.admin, ids.gerant, { limited: false, restaurantIds: [] });
    const { db } = f.handle;
    expect(await db.select().from(userRestaurants).where(eq(userRestaurants.userId, ids.gerant))).toEqual([]);
    let ctx = await freshCtx(ids.gerant);
    expect(ctx.restaurantIds).toBeUndefined();
    expect((await f.data.screens.get(ctx, ids.salle)).id).toBe(ids.salle);
    expect((await f.data.campaigns.list(ctx)).length).toBeGreaterThan(0);

    // Retour à limité sans restaurant : fermé par défaut (l'ancienne liste n'est pas ressuscitée).
    await f.data.users.setRestaurantAccess(f.ctx.adminAsA, ids.gerant, { limited: true, restaurantIds: [] });
    ctx = await freshCtx(ids.gerant);
    expect(ctx.restaurantIds).toEqual([]);
    await notFound(f.data.screens.get(ctx, ids.salle));
    await notFound(f.data.screens.get(ctx, ids.vitrine));
  });

  it("réglage refusé (un restaurant de B mêlé à Montmartre) : rien n'a changé, ni drapeau, ni liste, ni journal", async () => {
    const { db } = f.handle;
    const before = await db.select().from(auditLog).where(eq(auditLog.action, "user.restaurants"));
    await notFound(
      f.data.users.setRestaurantAccess(f.ctx.admin, ids.gerant, { limited: true, restaurantIds: [ids.montmartre, f.ids.restaurantB] }),
    );
    const rows = await db.select().from(userRestaurants).where(eq(userRestaurants.userId, ids.gerant));
    expect(rows.map((r) => r.restaurantId)).toEqual([ids.bastille]);
    const after = await db.select().from(auditLog).where(eq(auditLog.action, "user.restaurants"));
    expect(after.length).toBe(before.length);
    // Franchisé : passer limité sur un restaurant inexistant ne le limite pas à moitié.
    await notFound(f.data.users.setRestaurantAccess(f.ctx.admin, f.ids.userA, { limited: true, restaurantIds: ["inexistant"] }));
    const [userA] = await db.select().from(users).where(eq(users.id, f.ids.userA));
    expect(userA!.limitedToRestaurants).toBe(false);
  });

  it("doublons dans la liste : une seule ligne ; l'admin dans l'espace de B ne règle pas un compte de A", async () => {
    const res = await f.data.users.setRestaurantAccess(f.ctx.admin, ids.gerant, {
      limited: true,
      restaurantIds: [ids.montmartre, ids.montmartre, ids.bastille],
    });
    expect([...res.restaurantIds].sort()).toEqual([ids.bastille, ids.montmartre].sort());
    const adminAsB: AccessContext = { ...f.ctx.admin, actingAsClientId: ids.B };
    await notFound(f.data.users.setRestaurantAccess(adminAsB, ids.gerant, { limited: false, restaurantIds: [] }));
  });

  it("un gérant ou un franchisé ne peut pas se donner plus de droits (ni par setRestaurantAccess, ni par update)", async () => {
    await expect(
      f.data.users.setRestaurantAccess(gerant, ids.gerant, { limited: false, restaurantIds: [] }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      f.data.users.setRestaurantAccess(franchise, ids.gerant, { limited: false, restaurantIds: [] }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      f.data.users.update(f.ctx.adminAsA, ids.gerant, { limitedToRestaurants: false } as never),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    const [u] = await f.handle.db.select().from(users).where(eq(users.id, ids.gerant));
    expect(u!.limitedToRestaurants).toBe(true);
  });
});

describe("QA T15c1 — identifiants forgés par le gérant", () => {
  it("restaurants : list filtré par client B ou A ne donne que Bastille ; renommer Montmartre introuvable, sans écriture", async () => {
    expect((await f.data.restaurants.list(gerant, { clientId: ids.A })).map((r) => r.id)).toEqual([ids.bastille]);
    expect(await f.data.restaurants.list(gerant, { clientId: ids.B })).toEqual([]);
    await notFound(f.data.restaurants.rename(gerant, ids.montmartre, "Piraté"));
    const [m] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, ids.montmartre));
    expect(m!.name).toBe("Montmartre");
  });

  it("écran : déplacer sa Vitrine vers Montmartre par un update forgé est refusé", async () => {
    await expect(
      f.data.screens.update(gerant, ids.vitrine, { restaurantId: ids.montmartre } as never),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(f.data.screens.moveToRestaurant(gerant, ids.vitrine, ids.montmartre)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    const [s] = await f.handle.db.select().from(screens).where(eq(screens.id, ids.vitrine));
    expect(s!.restaurantId).toBe(ids.bastille);
  });

  it("tâches : charges utiles forgées (écran de Montmartre déguisé en envoi de média, screenIds, écran non textuel)", async () => {
    await notFound(f.data.jobs.create(gerant, { type: "upload_media", payload: { mediaId: ids.mediaLibre, screenId: ids.salle } }));
    await expect(
      f.data.jobs.create(gerant, { type: "upload_media", payload: { mediaId: ids.mediaLibre, screenIds: [] } }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      f.data.jobs.create(gerant, { type: "publish", payload: { screenId: { $ne: null } } as never }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(f.data.jobs.create(gerant, { type: "publish", payload: {} })).rejects.toThrow(RESTRICTED_ACCOUNT_DENIED);
    await expect(f.data.jobs.create(gerant, { type: "sync_campaign", payload: { campaignId: f.ids.campaignA } })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    const created = await f.handle.db.select().from(jobs).where(eq(jobs.clientId, ids.A));
    expect(created.filter((j) => j.payload.screenId === ids.salle)).toEqual([]);
  });

  it("tâches écrites par le worker ou le franchisé : envoi de média qui vise la Salle, tâche à plusieurs écrans → cachées au gérant", async () => {
    const { db } = f.handle;
    const rows = await db
      .insert(jobs)
      .values([
        { clientId: ids.A, type: "upload_media", status: "failed", payload: { mediaId: ids.mediaSalle, screenId: ids.salle } },
        { clientId: ids.A, type: "upload_media", status: "failed", payload: { mediaId: ids.mediaSalle, screenIds: [ids.vitrine] } },
        { clientId: ids.A, type: "delete_media", status: "failed", payload: { mediaId: ids.mediaSalle, screenId: "" } },
        { clientId: ids.A, type: "publish", payload: { screenId: f.ids.screenB } },
      ])
      .returning();
    const visible = (await f.data.jobs.list(gerant)).map((j) => j.id);
    for (const r of rows) {
      expect(visible).not.toContain(r.id);
      await notFound(f.data.jobs.get(gerant, r.id));
    }
  });

  it("alertes aux détails inattendus : écran inconnu, écran vide, écran de B, campagne → cachées ; Xibo injoignable du client → visible", async () => {
    const { db } = f.handle;
    const hidden = await db
      .insert(alerts)
      .values([
        { clientId: ids.A, type: "job_failed", message: "x", targetType: "job", targetId: "j1", details: { jobType: "publish", screenId: "inconnu" } },
        { clientId: ids.A, type: "job_failed", message: "x", targetType: "job", targetId: "j2", details: { jobType: "publish", screenId: "" } },
        { clientId: ids.A, type: "job_failed", message: "x", targetType: "job", targetId: "j3", details: { jobType: "publish", screenId: f.ids.screenB } },
        { clientId: ids.A, type: "job_failed", message: "x", targetType: "job", targetId: "j4", details: { jobType: "sync_express" } },
        { clientId: ids.A, type: "screen_missing", message: "x", targetType: "screen", targetId: ids.salle },
        { clientId: ids.A, type: "screen_missing", message: "x", targetType: "screen", targetId: null },
      ])
      .returning();
    const [visible] = await db
      .insert(alerts)
      .values({ clientId: ids.A, type: "job_failed", message: "x", targetType: "job", targetId: "j5", details: { jobType: "upload_media", mediaId: ids.mediaLibre } })
      .returning();
    const seen = (await f.data.alerts.list(gerant)).map((a) => a.id);
    for (const a of hidden) expect(seen).not.toContain(a.id);
    expect(seen).toContain(visible!.id);
    // Le franchisé voit tout.
    const all = (await f.data.alerts.list(franchise)).map((a) => a.id);
    for (const a of hidden) expect(all).toContain(a.id);
  });

  it("contenu : réordonner sa Vitrine en y glissant l'élément de la Salle est refusé, sans rien déplacer", async () => {
    await expect(f.data.screenItems.reorder(gerant, ids.vitrine, [f.ids.itemA, ids.itemSalle])).rejects.toThrow();
    const [item] = await f.handle.db.select().from(screenItems).where(eq(screenItems.id, ids.itemSalle));
    expect(item!.screenId).toBe(ids.salle);
  });
});

describe("QA T15c1 — médiathèque partagée : suppression", () => {
  it("visuel utilisé seulement par une campagne et une diffusion de Bastille : usage habituel (T15c2), rien marqué, aucune tâche", async () => {
    const { db } = f.handle;
    // mediaA est sur la Vitrine, dans la campagne A et la diffusion A : on le retire de la Vitrine.
    await db.delete(screenItems).where(eq(screenItems.mediaId, f.ids.mediaA));
    // T15c2 : la campagne et la diffusion ne passent que sur la Vitrine (Bastille) : pas « ailleurs ».
    const own = await f.data.media.requestDeletion(gerant, f.ids.mediaA);
    expect(own.job).toBeNull();
    expect(own.usage.map((u) => u.kind).sort()).toEqual(["campaign", "express"]);
    const [m] = await db.select().from(media).where(eq(media.id, f.ids.mediaA));
    expect(m!.deletingAt).toBeNull();
    const del = await db.select().from(jobs).where(and(eq(jobs.type, "delete_media"), eq(jobs.clientId, ids.A)));
    expect(del).toEqual([]);
    // Le franchisé, lui, reçoit la liste habituelle (campagne, diffusion).
    const res = await f.data.media.requestDeletion(franchise, f.ids.mediaA);
    expect(res.job).toBeNull();
    expect(res.usage.map((u) => u.kind).sort()).toEqual(["campaign", "express"]);
  });

  it("visuel sur la Vitrine et sur la Salle : refus sans nommer la Salle ; usage du gérant = Vitrine seulement", async () => {
    await f.handle.db.insert(screenItems).values({ screenId: ids.vitrine, mediaId: ids.mediaSalle, position: 5 });
    const usage = await f.data.media.usage(gerant, ids.mediaSalle);
    expect(usage).toEqual([{ kind: "screen", id: ids.vitrine, name: expect.any(String) }]);
    const error = await f.data.media.requestDeletion(gerant, ids.mediaSalle).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toBe(MEDIA_USED_ELSEWHERE);
    expect((error as Error).message).not.toContain("Salle");
    expect((error as Error).message).not.toContain("Montmartre");
  });

  it("visuel de B : introuvable pour le gérant (usage, suppression, renommage)", async () => {
    await notFound(f.data.media.usage(gerant, f.ids.mediaB));
    await notFound(f.data.media.requestDeletion(gerant, f.ids.mediaB));
    await notFound(f.data.media.update(gerant, f.ids.mediaB, { name: "x" }));
  });

  it("visuel libre : le gérant peut demander la suppression (tâche de la médiathèque, visible pour lui)", async () => {
    const res = await f.data.media.requestDeletion(gerant, ids.mediaLibre);
    expect(res.job).not.toBeNull();
    expect((await f.data.jobs.get(gerant, res.job!.id)).type).toBe("delete_media");
  });
});

describe("QA T15c1 — campagnes et diffusions express forgées", () => {
  it("chaque opération par identifiant de B est introuvable pour le gérant, sans fuite de données (T15c2 : plus de refus provisoire)", async () => {
    const calls: Array<() => Promise<unknown>> = [
      () => f.data.campaigns.get(gerant, f.ids.campaignB),
      () => f.data.campaigns.listMedia(gerant, f.ids.campaignB),
      () => f.data.campaigns.listScreens(gerant, f.ids.campaignB),
      () => f.data.campaigns.requestDeletion(gerant, f.ids.campaignB),
      () => f.data.campaigns.duplicate(gerant, f.ids.campaignB),
      () => f.data.expressBroadcasts.get(gerant, f.ids.expressB),
      () => f.data.expressBroadcasts.listScreens(gerant, f.ids.expressB),
      () => f.data.expressBroadcasts.requestCancel(gerant, f.ids.expressB),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toBeInstanceOf(NotFoundError);
    }
    // Lecture : rien pour la diffusion A (terminée), ni pour un écran de B.
    expect(await f.data.expressBroadcasts.replacementsFor(gerant, [ids.vitrine, f.ids.screenB], new Date())).toEqual([]);
  });
});

describe("QA T15c1 — base : écritures directes incohérentes", () => {
  it("client recopié faux, restaurant d'un autre client, changement de client d'un restaurant lié : refusés par la base", async () => {
    const { db } = f.handle;
    // Utilisateur de A, restaurant de A, mais client_id B.
    await expect(
      db.insert(userRestaurants).values({ userId: ids.gerant, restaurantId: ids.montmartre, clientId: ids.B }),
    ).rejects.toThrow();
    // Modifier le client recopié d'une ligne existante.
    await expect(
      db.update(userRestaurants).set({ clientId: ids.B }).where(eq(userRestaurants.userId, ids.gerant)),
    ).rejects.toThrow();
    // Basculer Bastille chez B alors qu'un gérant de A y est lié.
    await expect(db.update(restaurants).set({ clientId: ids.B }).where(eq(restaurants.id, ids.bastille))).rejects.toThrow();
    // Faire du gérant un admin (client nul) : refusé.
    await expect(
      db.update(users).set({ role: "admin", clientId: null }).where(eq(users.id, ids.gerant)),
    ).rejects.toThrow();
    // Doublon utilisateur + restaurant.
    await expect(
      db.insert(userRestaurants).values({ userId: ids.gerant, restaurantId: ids.bastille, clientId: ids.A }),
    ).rejects.toThrow();
    const rows = await db.select().from(userRestaurants);
    expect(rows).toEqual([{ userId: ids.gerant, restaurantId: ids.bastille, clientId: ids.A }]);
  });

  it("contexte forgé : un gérant qui ajoute Montmartre à son contexte ne passe pas si ce n'est pas en base (la session relit)", async () => {
    const forged: AccessContext = { ...gerant, restaurantIds: [ids.bastille, ids.montmartre] };
    // La garde fait confiance au contexte : c'est la session qui doit le reconstruire.
    expect((await f.data.screens.get(forged, ids.salle)).id).toBe(ids.salle);
    const rebuilt = await freshCtx(ids.gerant);
    await notFound(f.data.screens.get(rebuilt, ids.salle));
  });
});
