// T15c1 : comptes gérant limités à leurs restaurants, dans la garde.
// Client A (Le Comptoir) à deux restaurants : Bastille (écran « Vitrine ») et
// Montmartre (écran « Salle ») ; client B à part. Comptes : franchisé (voit
// tout A), gérant Bastille, gérant limité sans restaurant, admin dans
// l'espace de A. Un restaurant de son client hors de sa liste est
// « introuvable », comme un autre client.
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
import { resolveScope } from "./context";
import {
  AccessDeniedError,
  MEDIA_USED_ELSEWHERE,
  NotFoundError,
  RESTRICTED_ACCOUNT_DENIED,
  ValidationError,
} from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
let ids: Fixture["ids"] & {
  bastille: string;
  montmartre: string;
  salle: string;
  itemSalle: string;
  gerant: string;
  gerantVide: string;
  mediaSalle: string;
  mediaLibre: string;
};
let ctx: Fixture["ctx"] & { gerant: AccessContext; vide: AccessContext; franchise: AccessContext };

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  const A = f.ids.A;
  // Le restaurant par défaut de A devient Bastille (il porte « Vitrine »).
  await db.update(restaurants).set({ name: "Bastille" }).where(eq(restaurants.id, f.ids.restaurantA));
  const [montmartre] = await db.insert(restaurants).values({ clientId: A, name: "Montmartre" }).returning();
  const [salle] = await db
    .insert(screens)
    .values({ clientId: A, restaurantId: montmartre!.id, name: "Salle Montmartre", xiboDisplayId: 104 })
    .returning();
  const [mediaSalle] = await db
    .insert(media)
    .values({ clientId: A, name: "Menu Montmartre", type: "image", sizeBytes: 10, mimeType: "image/png" })
    .returning();
  const [mediaLibre] = await db
    .insert(media)
    .values({ clientId: A, name: "Affiche libre", type: "image", sizeBytes: 10, mimeType: "image/png" })
    .returning();
  const [itemSalle] = await db
    .insert(screenItems)
    .values({ screenId: salle!.id, mediaId: mediaSalle!.id, position: 0 })
    .returning();
  const [gerant] = await db
    .insert(users)
    .values({ email: "bastille@comptoir.example.com", name: "Gérant Bastille", role: "client", clientId: A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: gerant!.id, restaurantId: f.ids.restaurantA, clientId: A });
  const [gerantVide] = await db
    .insert(users)
    .values({ email: "vide@comptoir.example.com", name: "Gérant sans restaurant", role: "client", clientId: A, limitedToRestaurants: true })
    .returning();
  ids = {
    ...f.ids,
    bastille: f.ids.restaurantA,
    montmartre: montmartre!.id,
    salle: salle!.id,
    itemSalle: itemSalle!.id,
    gerant: gerant!.id,
    gerantVide: gerantVide!.id,
    mediaSalle: mediaSalle!.id,
    mediaLibre: mediaLibre!.id,
  };
  ctx = {
    ...f.ctx,
    franchise: f.ctx.a,
    gerant: { userId: gerant!.id, role: "client", clientId: A, restaurantIds: [ids.bastille] },
    vide: { userId: gerantVide!.id, role: "client", clientId: A, restaurantIds: [] },
  };
});
afterEach(async () => {
  await f.handle.close();
});

const notFound = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(NotFoundError);
const sorted = (values: string[]) => [...values].sort();

describe("contexte", () => {
  it("le périmètre d'un gérant porte ses restaurants ; absent pour un franchisé", () => {
    expect(resolveScope(ctx.gerant)).toEqual({ kind: "client", clientId: ids.A, restaurantIds: [ids.bastille] });
    expect(resolveScope(ctx.vide)).toEqual({ kind: "client", clientId: ids.A, restaurantIds: [] });
    expect(resolveScope(ctx.franchise)).not.toHaveProperty("restaurantIds");
    expect(resolveScope(ctx.adminAsA)).not.toHaveProperty("restaurantIds");
  });

  it("refuse une restriction sur un admin (global ou dans l'espace d'un client)", async () => {
    const forgedGlobal = { ...ctx.admin, restaurantIds: [ids.bastille] };
    const forgedInSpace = { ...ctx.adminAsA, restaurantIds: [] };
    expect(() => resolveScope(forgedGlobal)).toThrow(AccessDeniedError);
    expect(() => resolveScope(forgedInSpace)).toThrow(AccessDeniedError);
    await expect(f.data.screens.list(forgedInSpace)).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("refuse une valeur qui n'est pas un tableau d'identifiants valides", async () => {
    const bad: unknown[] = ["bastille", null, 3, { 0: ids.bastille }, [""], [42], ["a\u0000b"], ["x".repeat(200)]];
    for (const value of bad) {
      const forged = { ...ctx.franchise, restaurantIds: value } as unknown as AccessContext;
      expect(() => resolveScope(forged)).toThrow(AccessDeniedError);
      await expect(f.data.screens.list(forged)).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(f.data.campaigns.list(forged)).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });

  it("un restaurant d'un autre client dans la liste ne donne rien de plus", async () => {
    const forged: AccessContext = { ...ctx.gerant, restaurantIds: [ids.restaurantB] };
    expect(await f.data.screens.list(forged)).toEqual([]);
    expect(await f.data.restaurants.list(forged)).toEqual([]);
    await notFound(f.data.screens.get(forged, ids.screenB));
  });
});

describe("restaurants", () => {
  it("list : le gérant ne voit que Bastille, le franchisé et l'admin les deux, le gérant vide rien", async () => {
    expect((await f.data.restaurants.list(ctx.gerant)).map((r) => r.name)).toEqual(["Bastille"]);
    expect((await f.data.restaurants.list(ctx.franchise)).map((r) => r.name)).toEqual(["Bastille", "Montmartre"]);
    expect((await f.data.restaurants.list(ctx.adminAsA)).map((r) => r.name)).toEqual(["Bastille", "Montmartre"]);
    expect(await f.data.restaurants.list(ctx.vide)).toEqual([]);
  });

  it("get : Bastille visible ; Montmartre et le restaurant de B introuvables", async () => {
    expect((await f.data.restaurants.get(ctx.gerant, ids.bastille)).name).toBe("Bastille");
    await notFound(f.data.restaurants.get(ctx.gerant, ids.montmartre));
    await notFound(f.data.restaurants.get(ctx.gerant, ids.restaurantB));
    await notFound(f.data.restaurants.get(ctx.vide, ids.bastille));
    expect((await f.data.restaurants.get(ctx.franchise, ids.montmartre)).name).toBe("Montmartre");
    expect((await f.data.restaurants.get(ctx.adminAsA, ids.montmartre)).name).toBe("Montmartre");
  });

  it("rename / setClosingTime : Bastille oui, Montmartre et B introuvables (rien d'écrit)", async () => {
    expect((await f.data.restaurants.rename(ctx.gerant, ids.bastille, "Bastille Centre")).name).toBe("Bastille Centre");
    expect((await f.data.restaurants.setClosingTime(ctx.gerant, ids.bastille, "23:00")).closingTime).toBe("23:00");
    await notFound(f.data.restaurants.rename(ctx.gerant, ids.montmartre, "Pris"));
    await notFound(f.data.restaurants.setClosingTime(ctx.gerant, ids.montmartre, "22:00"));
    await notFound(f.data.restaurants.rename(ctx.gerant, ids.restaurantB, "Pris"));
    await notFound(f.data.restaurants.setClosingTime(ctx.vide, ids.bastille, "22:00"));
    const [m] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, ids.montmartre));
    expect(m).toMatchObject({ name: "Montmartre", closingTime: null });
    // Le franchisé et l'admin dans l'espace règlent Montmartre.
    expect((await f.data.restaurants.setClosingTime(ctx.franchise, ids.montmartre, "01:30")).closingTime).toBe("01:30");
    expect((await f.data.restaurants.rename(ctx.adminAsA, ids.montmartre, "Montmartre Nord")).name).toBe("Montmartre Nord");
  });
});

describe("écrans", () => {
  it("list : écrans de ses restaurants seulement", async () => {
    expect((await f.data.screens.list(ctx.gerant)).map((s) => s.id)).toEqual([ids.screenA]);
    expect(await f.data.screens.list(ctx.vide)).toEqual([]);
    expect(sorted((await f.data.screens.list(ctx.franchise)).map((s) => s.id))).toEqual(sorted([ids.screenA, ids.salle]));
    expect(sorted((await f.data.screens.list(ctx.adminAsA)).map((s) => s.id))).toEqual(sorted([ids.screenA, ids.salle]));
    expect(await f.data.screens.list(ctx.gerant, { unassignedOnly: true })).toEqual([]);
  });

  it("get / update : Vitrine oui ; Salle (Montmartre), écran de B et écran libre introuvables", async () => {
    expect((await f.data.screens.get(ctx.gerant, ids.screenA)).name).toBe("Vitrine");
    expect((await f.data.screens.update(ctx.gerant, ids.screenA, { name: "Vitrine Bastille" })).name).toBe("Vitrine Bastille");
    for (const id of [ids.salle, ids.screenB, ids.screenFree]) {
      await notFound(f.data.screens.get(ctx.gerant, id));
      await notFound(f.data.screens.update(ctx.gerant, id, { name: "Piraté" }));
    }
    await notFound(f.data.screens.get(ctx.vide, ids.screenA));
    const [salle] = await f.handle.db.select().from(screens).where(eq(screens.id, ids.salle));
    expect(salle!.name).toBe("Salle Montmartre");
    expect((await f.data.screens.get(ctx.franchise, ids.salle)).name).toBe("Salle Montmartre");
    expect((await f.data.screens.update(ctx.adminAsA, ids.salle, { name: "Salle" })).name).toBe("Salle");
  });
});

describe("contenu d'un écran (screen-items)", () => {
  it("lecture : Vitrine oui, Salle et B introuvables", async () => {
    expect((await f.data.screenItems.list(ctx.gerant, ids.screenA)).map((i) => i.id)).toEqual([ids.itemA]);
    expect((await f.data.screenItems.get(ctx.gerant, ids.itemA)).id).toBe(ids.itemA);
    await notFound(f.data.screenItems.list(ctx.gerant, ids.salle));
    await notFound(f.data.screenItems.get(ctx.gerant, ids.itemSalle));
    await notFound(f.data.screenItems.list(ctx.gerant, ids.screenB));
    await notFound(f.data.screenItems.get(ctx.gerant, ids.itemB));
    await notFound(f.data.screenItems.list(ctx.vide, ids.screenA));
    expect((await f.data.screenItems.list(ctx.franchise, ids.salle)).map((i) => i.id)).toEqual([ids.itemSalle]);
    expect((await f.data.screenItems.list(ctx.adminAsA, ids.salle)).map((i) => i.id)).toEqual([ids.itemSalle]);
  });

  it("écritures : permises sur Vitrine (média partagé du client), introuvable sur Salle", async () => {
    const added = await f.data.screenItems.add(ctx.gerant, ids.screenA, { mediaId: ids.mediaSalle, position: 1 });
    expect(added.screenId).toBe(ids.screenA);
    expect((await f.data.screenItems.addOnce(ctx.gerant, ids.screenA, ids.mediaLibre)).added).toBe(true);
    expect((await f.data.screenItems.update(ctx.gerant, ids.itemA, { durationSeconds: 20 })).durationSeconds).toBe(20);
    await f.data.screenItems.reorder(ctx.gerant, ids.screenA, [added.id, ids.itemA, (await f.data.screenItems.list(ctx.gerant, ids.screenA))[2]!.id]);
    await f.data.screenItems.remove(ctx.gerant, added.id);
    await f.data.screenItems.restorePublished(ctx.gerant, ids.screenA);

    await notFound(f.data.screenItems.add(ctx.gerant, ids.salle, { mediaId: ids.mediaLibre, position: 1 }));
    await notFound(f.data.screenItems.addOnce(ctx.gerant, ids.salle, ids.mediaLibre));
    await notFound(f.data.screenItems.update(ctx.gerant, ids.itemSalle, { durationSeconds: 5 }));
    await notFound(f.data.screenItems.reorder(ctx.gerant, ids.salle, [ids.itemSalle]));
    await notFound(f.data.screenItems.remove(ctx.gerant, ids.itemSalle));
    await notFound(f.data.screenItems.restorePublished(ctx.gerant, ids.salle));
    await notFound(f.data.screenItems.add(ctx.gerant, ids.screenB, { mediaId: ids.mediaA, position: 1 }));
    await notFound(f.data.screenItems.remove(ctx.vide, ids.itemA));
    // La Salle n'a pas bougé.
    const salleItems = await f.handle.db.select().from(screenItems).where(eq(screenItems.screenId, ids.salle));
    expect(salleItems).toEqual([expect.objectContaining({ id: ids.itemSalle, durationSeconds: null })]);
    // Le franchisé et l'admin dans l'espace modifient la Salle.
    expect((await f.data.screenItems.update(ctx.franchise, ids.itemSalle, { durationSeconds: 7 })).durationSeconds).toBe(7);
    await f.data.screenItems.addOnce(ctx.adminAsA, ids.salle, ids.mediaLibre);
  });
});

describe("publication", () => {
  async function prepare(screenId: string) {
    const { db } = f.handle;
    await db.update(screens).set({ xiboPlaylistId: screenId === ids.screenA ? 301 : 304, xiboDisplayGroupId: screenId === ids.screenA ? 201 : 204 }).where(eq(screens.id, screenId));
    await db.insert(jobs).values({ clientId: ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId } });
  }

  it("Bastille : publication demandée ; Montmartre, B et gérant vide : introuvable", async () => {
    await prepare(ids.screenA);
    await prepare(ids.salle);
    await f.handle.db.update(media).set({ xiboMediaId: 900 }).where(eq(media.id, ids.mediaA));
    await f.handle.db.update(media).set({ xiboMediaId: 901 }).where(eq(media.id, ids.mediaSalle));
    const { job, created } = await f.data.publications.request(ctx.gerant, ids.screenA);
    expect(created).toBe(true);
    expect(job.payload).toMatchObject({ screenId: ids.screenA });
    await notFound(f.data.publications.request(ctx.gerant, ids.salle));
    await notFound(f.data.publications.request(ctx.gerant, ids.screenB));
    await notFound(f.data.publications.request(ctx.vide, ids.screenA));
    const salleJobs = await f.handle.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "publish"), eq(jobs.clientId, ids.A)));
    expect(salleJobs.filter((j) => j.payload.screenId === ids.salle)).toEqual([]);
    expect((await f.data.publications.request(ctx.franchise, ids.salle)).created).toBe(true);
  });
});

describe("tâches", () => {
  let jobVitrine: string;
  let jobSalle: string;
  let jobMedia: string;
  let jobCampaign: string;
  beforeEach(async () => {
    const { db } = f.handle;
    const rows = await db
      .insert(jobs)
      .values([
        { clientId: ids.A, type: "screenshot", payload: { screenId: ids.screenA } },
        { clientId: ids.A, type: "screenshot", payload: { screenId: ids.salle } },
        { clientId: ids.A, type: "upload_media", payload: { mediaId: ids.mediaLibre } },
        { clientId: ids.A, type: "sync_campaign", payload: { campaignId: ids.campaignA } },
      ])
      .returning();
    [jobVitrine, jobSalle, jobMedia, jobCampaign] = rows.map((r) => r.id) as [string, string, string, string];
  });

  it("list / get : tâches de ses écrans et de la médiathèque ; jamais celles d'un autre restaurant ni des campagnes", async () => {
    const seen = (await f.data.jobs.list(ctx.gerant)).map((j) => j.id);
    expect(sorted(seen)).toEqual(sorted([jobVitrine, jobMedia]));
    expect((await f.data.jobs.get(ctx.gerant, jobVitrine)).id).toBe(jobVitrine);
    expect((await f.data.jobs.get(ctx.gerant, jobMedia)).id).toBe(jobMedia);
    await notFound(f.data.jobs.get(ctx.gerant, jobSalle));
    await notFound(f.data.jobs.get(ctx.gerant, jobCampaign));
    await notFound(f.data.jobs.get(ctx.gerant, ids.jobB));
    expect((await f.data.jobs.list(ctx.vide)).map((j) => j.id)).toEqual([jobMedia]);
    const all = (await f.data.jobs.list(ctx.franchise)).map((j) => j.id);
    expect(all).toEqual(expect.arrayContaining([jobVitrine, jobSalle, jobMedia, jobCampaign, ids.jobA]));
    expect((await f.data.jobs.list(ctx.adminAsA)).map((j) => j.id)).toEqual(expect.arrayContaining([jobSalle, jobCampaign]));
  });

  it("latestPerScreen : rien pour un écran d'un autre restaurant", async () => {
    const rows = await f.data.jobs.latestPerScreen(ctx.gerant, "screenshot", [ids.screenA, ids.salle]);
    expect(rows.map((j) => j.id)).toEqual([jobVitrine]);
    expect(await f.data.jobs.latestPerScreen(ctx.vide, "screenshot", [ids.screenA, ids.salle])).toEqual([]);
    expect(sorted((await f.data.jobs.latestPerScreen(ctx.franchise, "screenshot", [ids.screenA, ids.salle])).map((j) => j.id))).toEqual(
      sorted([jobVitrine, jobSalle]),
    );
  });

  it("create : écran hors de ses restaurants introuvable ; tâche sans écran hors médiathèque refusée", async () => {
    await f.handle.db.delete(jobs).where(eq(jobs.type, "screenshot"));
    const created = await f.data.jobs.create(ctx.gerant, { type: "screenshot", payload: { screenId: ids.screenA } });
    expect(created.clientId).toBe(ids.A);
    await notFound(f.data.jobs.create(ctx.gerant, { type: "screenshot", payload: { screenId: ids.salle } }));
    await notFound(f.data.jobs.create(ctx.gerant, { type: "screenshot", payload: { screenId: ids.screenB } }));
    await notFound(f.data.jobs.create(ctx.vide, { type: "screenshot", payload: { screenId: ids.screenA } }));
    await expect(
      f.data.jobs.create(ctx.gerant, { type: "publish", payload: { screenIds: [ids.screenA] } }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(f.data.jobs.create(ctx.gerant, { type: "publish", payload: {} })).rejects.toThrow(RESTRICTED_ACCOUNT_DENIED);
    expect((await f.data.jobs.create(ctx.gerant, { type: "upload_media", payload: { mediaId: ids.mediaSalle } })).type).toBe("upload_media");
    expect((await f.data.jobs.create(ctx.franchise, { type: "screenshot", payload: { screenId: ids.salle } })).type).toBe("screenshot");
  });
});

describe("alertes", () => {
  let offVitrine: string;
  let offSalle: string;
  let failSalle: string;
  let failMedia: string;
  let failCampaign: string;
  beforeEach(async () => {
    const rows = await f.handle.db
      .insert(alerts)
      .values([
        { clientId: ids.A, type: "screen_offline", message: "t", targetType: "screen", targetId: ids.screenA },
        { clientId: ids.A, type: "screen_offline", message: "t", targetType: "screen", targetId: ids.salle },
        { clientId: ids.A, type: "job_failed", message: "t", targetType: "job", targetId: "j1", details: { jobType: "screenshot", screenId: ids.salle } },
        { clientId: ids.A, type: "job_failed", message: "t", targetType: "job", targetId: "j2", details: { jobType: "upload_media", mediaId: ids.mediaLibre } },
        { clientId: ids.A, type: "job_failed", message: "t", targetType: "job", targetId: "j3", details: { jobType: "sync_campaign" } },
      ])
      .returning();
    [offVitrine, offSalle, failSalle, failMedia, failCampaign] = rows.map((r) => r.id) as [string, string, string, string, string];
  });

  it("list / get : alertes de ses écrans et sans écran ; jamais celles d'un autre restaurant ni des campagnes", async () => {
    const seen = (await f.data.alerts.list(ctx.gerant)).map((a) => a.id);
    expect(seen).toEqual(expect.arrayContaining([offVitrine, failMedia, ids.alertA]));
    expect(seen).not.toContain(offSalle);
    expect(seen).not.toContain(failSalle);
    expect(seen).not.toContain(failCampaign);
    expect(seen).not.toContain(ids.alertB);
    for (const id of [offSalle, failSalle, failCampaign, ids.alertB]) await notFound(f.data.alerts.get(ctx.gerant, id));
    expect((await f.data.alerts.get(ctx.gerant, offVitrine)).id).toBe(offVitrine);
    const vide = (await f.data.alerts.list(ctx.vide)).map((a) => a.id);
    expect(vide).not.toContain(offVitrine);
    expect(vide).toContain(failMedia);
    expect((await f.data.alerts.list(ctx.franchise)).map((a) => a.id)).toEqual(
      expect.arrayContaining([offVitrine, offSalle, failSalle, failMedia, failCampaign]),
    );
    expect((await f.data.alerts.list(ctx.adminAsA)).map((a) => a.id)).toEqual(expect.arrayContaining([offSalle, failCampaign]));
  });

  it("aucune modification possible (réservée à l'équipe Tevee, et introuvable hors périmètre)", async () => {
    await notFound(f.data.alerts.update(ctx.gerant, offSalle, { resolved: true }));
    await notFound(f.data.alerts.delete(ctx.gerant, offSalle));
    await expect(f.data.alerts.update(ctx.gerant, offVitrine, { resolved: true })).rejects.toBeInstanceOf(AccessDeniedError);
    const [row] = await f.handle.db.select().from(alerts).where(eq(alerts.id, offSalle));
    expect(row!.resolved).toBe(false);
  });
});

describe("médiathèque (partagée par tout le client)", () => {
  it("le gérant voit, ajoute et renomme tous les visuels du client, jamais ceux de B", async () => {
    const names = (await f.data.media.list(ctx.gerant)).map((m) => m.id);
    expect(sorted(names)).toEqual(sorted([ids.mediaA, ids.mediaSalle, ids.mediaLibre]));
    expect((await f.data.media.list(ctx.vide)).length).toBe(3);
    await notFound(f.data.media.get(ctx.gerant, ids.mediaB));
    const created = await f.data.media.create(ctx.gerant, { name: "Nouveau", type: "image", sizeBytes: 1, mimeType: "image/png" });
    expect(created.clientId).toBe(ids.A);
    expect((await f.data.media.update(ctx.gerant, ids.mediaSalle, { name: "Menu" })).name).toBe("Menu");
  });

  it("usage : seulement les écrans de ses restaurants (jamais le nom d'un écran d'autrui)", async () => {
    await f.handle.db.insert(screenItems).values({ screenId: ids.screenA, mediaId: ids.mediaSalle, position: 1 });
    expect(await f.data.media.usage(ctx.gerant, ids.mediaSalle)).toEqual([{ kind: "screen", id: ids.screenA, name: "Vitrine" }]);
    expect(await f.data.media.usage(ctx.vide, ids.mediaSalle)).toEqual([]);
    expect((await f.data.media.usage(ctx.franchise, ids.mediaSalle)).map((u) => u.id)).toEqual(
      expect.arrayContaining([ids.screenA, ids.salle]),
    );
  });

  it("suppression refusée si le visuel est utilisé hors de ses restaurants, sans rien écrire", async () => {
    // Utilisé sur la Salle (Montmartre).
    const refused = f.data.media.requestDeletion(ctx.gerant, ids.mediaSalle);
    await expect(refused).rejects.toBeInstanceOf(ValidationError);
    await expect(f.data.media.requestDeletion(ctx.gerant, ids.mediaSalle)).rejects.toThrow(MEDIA_USED_ELSEWHERE);
    await expect(f.data.media.requestDeletion(ctx.vide, ids.mediaSalle)).rejects.toThrow(MEDIA_USED_ELSEWHERE);
    expect(MEDIA_USED_ELSEWHERE).not.toContain("Salle");
    // Utilisé par une campagne et une diffusion (mediaA, fixture) : refusé aussi.
    await expect(f.data.media.requestDeletion(ctx.gerant, ids.mediaA)).rejects.toThrow(MEDIA_USED_ELSEWHERE);
    const rows = await f.handle.db.select().from(media).where(eq(media.clientId, ids.A));
    expect(rows.every((m) => m.deletingAt === null)).toBe(true);
    expect(await f.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media"))).toEqual([]);
  });

  it("suppression acceptée si le visuel n'est utilisé que dans ses restaurants (ou nulle part)", async () => {
    const free = await f.data.media.requestDeletion(ctx.gerant, ids.mediaLibre);
    expect(free.job?.type).toBe("delete_media");
    // Utilisé seulement sur Vitrine : le gérant voit l'usage, comme un franchisé.
    const [other] = await f.handle.db
      .insert(media)
      .values({ clientId: ids.A, name: "Bastille seule", type: "image", sizeBytes: 1, mimeType: "image/png" })
      .returning();
    await f.handle.db.insert(screenItems).values({ screenId: ids.screenA, mediaId: other!.id, position: 3 });
    const used = await f.data.media.requestDeletion(ctx.gerant, other!.id);
    expect(used).toEqual({ usage: [{ kind: "screen", id: ids.screenA, name: "Vitrine" }], job: null });
    // Le franchisé, lui, voit l'usage complet (comportement inchangé).
    const franchise = await f.data.media.requestDeletion(ctx.franchise, ids.mediaSalle);
    expect(franchise.job).toBeNull();
    expect(franchise.usage.map((u) => u.id)).toEqual([ids.salle]);
  });
});

describe("campagnes et diffusions express : fermées au gérant en attendant T15c2", () => {
  it("listes vides", async () => {
    expect(await f.data.campaigns.list(ctx.gerant)).toEqual([]);
    expect(await f.data.campaigns.list(ctx.vide)).toEqual([]);
    expect(await f.data.expressBroadcasts.list(ctx.gerant)).toEqual([]);
    expect(await f.data.expressBroadcasts.preparedScreenIds(ctx.gerant)).toEqual(new Set());
    expect(await f.data.expressBroadcasts.screensByBroadcast(ctx.gerant, [ids.expressA])).toEqual(new Map());
    expect(await f.data.expressBroadcasts.latestSyncJobs(ctx.gerant, [ids.expressA])).toEqual(new Map());
    expect(await f.data.expressBroadcasts.replacementsFor(ctx.gerant, [ids.screenA], new Date())).toEqual([]);
    // Le franchisé et l'admin dans l'espace voient toujours tout.
    expect((await f.data.campaigns.list(ctx.franchise)).map((c) => c.id)).toEqual([ids.campaignA]);
    expect((await f.data.expressBroadcasts.list(ctx.adminAsA)).map((e) => e.id)).toEqual([ids.expressA]);
  });

  it("toute autre opération refusée avec un message simple", async () => {
    const denied = (p: Promise<unknown>) => expect(p).rejects.toThrow(new AccessDeniedError(RESTRICTED_ACCOUNT_DENIED));
    await denied(f.data.campaigns.get(ctx.gerant, ids.campaignA));
    await denied(f.data.campaigns.listScreens(ctx.gerant, ids.campaignA));
    await denied(f.data.campaigns.listMedia(ctx.gerant, ids.campaignA));
    await denied(f.data.campaigns.requestDeletion(ctx.gerant, ids.campaignA));
    await denied(f.data.campaigns.duplicate(ctx.gerant, ids.campaignA));
    await denied(f.data.campaigns.get(ctx.gerant, ids.campaignB));
    await denied(f.data.expressBroadcasts.get(ctx.gerant, ids.expressA));
    await denied(f.data.expressBroadcasts.listScreens(ctx.gerant, ids.expressA));
    await denied(f.data.expressBroadcasts.delete(ctx.gerant, ids.expressA));
    await denied(f.data.expressBroadcasts.requestCancel(ctx.gerant, ids.expressA, new Date()));
    await denied(f.data.expressBroadcasts.get(ctx.vide, ids.expressA));
    expect((await f.data.campaigns.get(ctx.franchise, ids.campaignA)).id).toBe(ids.campaignA);
  });

  it("journal d'audit du client : vide pour un gérant", async () => {
    expect(await f.data.auditLog.list(ctx.gerant)).toEqual([]);
    await expect(f.data.auditLog.get(ctx.gerant, ids.auditA)).rejects.toBeInstanceOf(AccessDeniedError);
    expect((await f.data.auditLog.list(ctx.franchise)).map((r) => r.id)).toContain(ids.auditA);
  });
});

describe("users.setRestaurantAccess (équipe Tevee)", () => {
  async function links(userId: string) {
    return (await f.handle.db.select().from(userRestaurants).where(eq(userRestaurants.userId, userId))).map((l) => l.restaurantId);
  }

  it("admin global et admin dans l'espace : remplace la liste en une fois et écrit le journal", async () => {
    const result = await f.data.users.setRestaurantAccess(ctx.admin, ids.userA, { limited: true, restaurantIds: [ids.montmartre] });
    expect(result).toMatchObject({ restaurantIds: [ids.montmartre], user: { limitedToRestaurants: true } });
    expect(await links(ids.userA)).toEqual([ids.montmartre]);
    await f.data.users.setRestaurantAccess(ctx.adminAsA, ids.userA, { limited: true, restaurantIds: [ids.bastille, ids.montmartre, ids.bastille] });
    expect(sorted(await links(ids.userA))).toEqual(sorted([ids.bastille, ids.montmartre]));
    await f.data.users.setRestaurantAccess(ctx.adminAsA, ids.gerant, { limited: false, restaurantIds: [ids.bastille] });
    expect(await links(ids.gerant)).toEqual([]);
    const [gerant] = await f.handle.db.select().from(users).where(eq(users.id, ids.gerant));
    expect(gerant!.limitedToRestaurants).toBe(false);
    const audit = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.restaurants"));
    expect(audit).toHaveLength(3);
    expect(audit[1]).toMatchObject({ actorUserId: ids.admin, actingAsClientId: ids.A, clientId: ids.A, targetId: ids.userA });
  });

  it("refuse un restaurant d'un autre client (introuvable), sans rien changer", async () => {
    await notFound(f.data.users.setRestaurantAccess(ctx.admin, ids.gerant, { limited: true, restaurantIds: [ids.bastille, ids.restaurantB] }));
    await notFound(f.data.users.setRestaurantAccess(ctx.admin, ids.gerant, { limited: true, restaurantIds: ["inconnu"] }));
    expect(await links(ids.gerant)).toEqual([ids.bastille]);
  });

  it("refuse un compte admin, un utilisateur d'un autre client (dans l'espace de A), un appel par un compte client", async () => {
    await expect(
      f.data.users.setRestaurantAccess(ctx.admin, ids.admin, { limited: true, restaurantIds: [] }),
    ).rejects.toBeInstanceOf(ValidationError);
    await notFound(f.data.users.setRestaurantAccess(ctx.adminAsA, ids.userB, { limited: true, restaurantIds: [] }));
    for (const caller of [ctx.franchise, ctx.gerant, ctx.vide, ctx.b]) {
      await expect(
        f.data.users.setRestaurantAccess(caller, ids.gerant, { limited: true, restaurantIds: [ids.bastille, ids.montmartre] }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect(await links(ids.gerant)).toEqual([ids.bastille]);
  });

  it("refuse une entrée mal formée", async () => {
    for (const bad of [null, {}, { limited: "oui", restaurantIds: [] }, { limited: true, restaurantIds: "x" }]) {
      await expect(
        f.data.users.setRestaurantAccess(ctx.admin, ids.gerant, bad as never),
      ).rejects.toThrow();
    }
    expect(await links(ids.gerant)).toEqual([ids.bastille]);
  });
});

describe("base de données", () => {
  it("impossible de lier un utilisateur à un restaurant d'un autre client, même en écriture directe", async () => {
    const { db } = f.handle;
    // client_id recopié = celui de l'utilisateur : le restaurant de B ne correspond pas.
    await expect(
      db.insert(userRestaurants).values({ userId: ids.gerant, restaurantId: ids.restaurantB, clientId: ids.A }),
    ).rejects.toThrow();
    // client_id = celui du restaurant : l'utilisateur ne correspond pas.
    await expect(
      db.insert(userRestaurants).values({ userId: ids.gerant, restaurantId: ids.restaurantB, clientId: ids.B }),
    ).rejects.toThrow();
    // Un admin n'a pas de client : aucune ligne possible.
    await expect(
      db.insert(userRestaurants).values({ userId: ids.admin, restaurantId: ids.bastille, clientId: ids.A }),
    ).rejects.toThrow();
    expect(await db.select().from(userRestaurants)).toHaveLength(1);
  });

  it("un admin ne peut pas être limité ; défaut : non limité", async () => {
    const { db } = f.handle;
    await expect(db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, ids.admin))).rejects.toThrow();
    const [row] = await db.select().from(users).where(eq(users.id, ids.userB));
    expect(row!.limitedToRestaurants).toBe(false);
  });

  it("utilisateur supprimé : ses lignes partent ; changer son client est refusé tant qu'il en a", async () => {
    const { db } = f.handle;
    await expect(db.update(users).set({ clientId: ids.B }).where(eq(users.id, ids.gerant))).rejects.toThrow();
    await db.delete(users).where(eq(users.id, ids.gerant));
    expect(await db.select().from(userRestaurants)).toEqual([]);
  });
});
