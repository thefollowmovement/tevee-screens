// T15c2 : campagnes et diffusions express d'un compte gérant, dans la garde.
// Client A : Bastille (écrans « Vitrine » et « Comptoir ») et Montmartre
// (écran « Salle Montmartre ») ; client B à part. Gérant limité à Bastille,
// gérant sans restaurant, franchisé (tout A), admin dans l'espace de A.
// Campagnes / diffusions : Bastille seul (tout permis), Bastille + Montmartre
// (visible, non modifiable, sans nom d'écran d'autrui), Montmartre seul et B
// (introuvables).
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  alerts,
  campaignMedia,
  campaignScreens,
  campaignXiboEvents,
  campaigns,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  media,
  restaurants,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import type { AccessContext } from "./context";
import {
  AccessDeniedError,
  CAMPAIGN_SHARED_DENIED,
  EXPRESS_SHARED_DENIED,
  MEDIA_USED_ELSEWHERE,
  NotFoundError,
  RESTRICTED_ACCOUNT_DENIED,
  ValidationError,
  type CampaignRuleFields,
} from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
const ids = {
  vitrine: "",
  comptoir: "",
  salle: "",
  bastille: "",
  montmartre: "",
  ready: "",
  cBastille: "",
  cMixte: "",
  cMontmartre: "",
  eBastille: "",
  eMixte: "",
  eMontmartre: "",
  mMixte: "",
  mBastille: "",
};
let gerant: AccessContext;
let vide: AccessContext;
let franchise: AccessContext;
let adminAsA: AccessContext;

const rule: CampaignRuleFields = {
  name: "Soirée",
  frequency: "daily",
  weekdays: [],
  allDay: true,
  startTime: null,
  endTime: null,
  startDate: "2037-01-01",
  endDate: null,
  mode: "replace",
};

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  const A = f.ids.A;
  ids.bastille = f.ids.restaurantA;
  await db.update(restaurants).set({ name: "Bastille" }).where(eq(restaurants.id, ids.bastille));
  const [montmartre] = await db.insert(restaurants).values({ clientId: A, name: "Montmartre" }).returning();
  ids.montmartre = montmartre!.id;
  ids.vitrine = f.ids.screenA;
  await db.update(screens).set({ restaurantId: ids.bastille, xiboPlaylistId: 301 }).where(eq(screens.id, ids.vitrine));
  const screen = async (restaurantId: string, name: string, n: number) =>
    (
      await db
        .insert(screens)
        .values({ clientId: A, restaurantId, name, xiboDisplayId: n, xiboPlaylistId: 300 + n, xiboDisplayGroupId: 200 + n })
        .returning()
    )[0]!.id;
  ids.comptoir = await screen(ids.bastille, "Comptoir", 11);
  ids.salle = await screen(ids.montmartre, "Salle Montmartre", 12);
  for (const screenId of [ids.vitrine, ids.comptoir, ids.salle]) {
    await db.insert(jobs).values({ clientId: A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId } });
  }
  let counter = 0;
  const mk = async (name: string) =>
    (
      await db
        .insert(media)
        .values({ clientId: A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: 900 + ++counter })
        .returning()
    )[0]!.id;
  ids.ready = await mk("Prêt");
  ids.mMixte = await mk("Visuel mixte");
  ids.mBastille = await mk("Visuel Bastille");
  const campaign = async (name: string, screenIds: string[], mediaId: string) => {
    const [c] = await db.insert(campaigns).values({ ...rule, clientId: A, name }).returning();
    await db.insert(campaignMedia).values({ campaignId: c!.id, mediaId, position: 0 });
    await db.insert(campaignScreens).values(screenIds.map((screenId) => ({ campaignId: c!.id, screenId })));
    return c!.id;
  };
  ids.cBastille = await campaign("Campagne Bastille", [ids.vitrine, ids.comptoir], ids.mBastille);
  ids.cMixte = await campaign("Campagne mixte", [ids.vitrine, ids.salle], ids.mMixte);
  ids.cMontmartre = await campaign("Campagne Montmartre", [ids.salle], ids.ready);
  await db.insert(campaignXiboEvents).values([
    { campaignId: ids.cMixte, xiboEventId: 701, displayGroupId: 201 },
    { campaignId: ids.cMixte, xiboEventId: 702, displayGroupId: 212 },
  ]);
  const now = Date.now();
  const broadcast = async (screenIds: string[], mediaId: string) => {
    const [e] = await db
      .insert(expressBroadcasts)
      .values({
        clientId: A,
        mediaId,
        status: "active",
        startsAt: new Date(now - 600_000),
        endsAt: new Date(now + 3_600_000),
        xiboEventId: 800 + ++counter,
      })
      .returning();
    await db.insert(expressBroadcastScreens).values(screenIds.map((screenId) => ({ broadcastId: e!.id, screenId })));
    return e!.id;
  };
  ids.eBastille = await broadcast([ids.comptoir], ids.ready);
  ids.eMixte = await broadcast([ids.vitrine, ids.salle], ids.mMixte);
  ids.eMontmartre = await broadcast([ids.salle], ids.ready);
  const [g] = await db
    .insert(users)
    .values({ email: "bastille@comptoir.example.com", name: "Gérant Bastille", role: "client", clientId: A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: ids.bastille, clientId: A });
  const [v] = await db
    .insert(users)
    .values({ email: "vide@comptoir.example.com", name: "Sans restaurant", role: "client", clientId: A, limitedToRestaurants: true })
    .returning();
  gerant = { userId: g!.id, role: "client", clientId: A, restaurantIds: [ids.bastille] };
  vide = { userId: v!.id, role: "client", clientId: A, restaurantIds: [] };
  franchise = f.ctx.a;
  adminAsA = f.ctx.adminAsA;
});
afterEach(async () => {
  await f.handle.close();
});

const notFound = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(NotFoundError);
const sorted = (values: readonly string[]) => [...values].sort();
const campaignRow = async (id: string) => (await f.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const broadcastRow = async (id: string) => (await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0];
const syncJobs = async (type: "sync_campaign" | "sync_express") =>
  f.handle.db.select().from(jobs).where(eq(jobs.type, type));

async function sharedDenied(p: Promise<unknown>, message: string) {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AccessDeniedError);
  expect((error as Error).message).toBe(message);
  expect((error as Error).message).not.toMatch(/Salle|Montmartre/);
}

describe("campagnes : lecture", () => {
  it("list : Bastille seul et mixte pour le gérant ; rien pour le gérant sans restaurant ; tout pour le franchisé et l'admin", async () => {
    expect(sorted((await f.data.campaigns.list(gerant)).map((c) => c.id))).toEqual(sorted([ids.cBastille, ids.cMixte, f.ids.campaignA]));
    expect(await f.data.campaigns.list(vide)).toEqual([]);
    const all = sorted([ids.cBastille, ids.cMixte, ids.cMontmartre, f.ids.campaignA]);
    expect(sorted((await f.data.campaigns.list(franchise)).map((c) => c.id))).toEqual(all);
    expect(sorted((await f.data.campaigns.list(adminAsA)).map((c) => c.id))).toEqual(all);
  });

  it("get / listMedia / listScreens / listXiboEvents : Montmartre seul et B introuvables ; mixte sans écran d'autrui", async () => {
    expect((await f.data.campaigns.get(gerant, ids.cMixte)).id).toBe(ids.cMixte);
    expect(await f.data.campaigns.listScreens(gerant, ids.cMixte)).toEqual([ids.vitrine]);
    expect(sorted(await f.data.campaigns.listScreens(franchise, ids.cMixte))).toEqual(sorted([ids.vitrine, ids.salle]));
    expect(await f.data.campaigns.listMedia(gerant, ids.cMixte)).toEqual([ids.mMixte]);
    expect((await f.data.campaigns.listXiboEvents(gerant, ids.cMixte)).map((e) => e.displayGroupId)).toEqual([201]);
    expect((await f.data.campaigns.listXiboEvents(adminAsA, ids.cMixte)).length).toBe(2);
    for (const id of [ids.cMontmartre, f.ids.campaignB]) {
      await notFound(f.data.campaigns.get(gerant, id));
      await notFound(f.data.campaigns.listScreens(gerant, id));
      await notFound(f.data.campaigns.listMedia(gerant, id));
      await notFound(f.data.campaigns.listXiboEvents(gerant, id));
    }
    await notFound(f.data.campaigns.get(vide, ids.cBastille));
  });

  it("accessInfo : modifiable et nombre d'écrans d'ailleurs ; identifiants invisibles ignorés", async () => {
    const access = await f.data.campaigns.accessInfo(gerant, [ids.cBastille, ids.cMixte, ids.cMontmartre, f.ids.campaignB]);
    expect(access).toEqual(
      new Map([
        [ids.cBastille, { editable: true, otherScreenCount: 0 }],
        [ids.cMixte, { editable: false, otherScreenCount: 1 }],
      ]),
    );
    const own = await f.data.campaigns.accessInfo(franchise, [ids.cMixte, ids.cMontmartre, f.ids.campaignB]);
    expect(own).toEqual(
      new Map([
        [ids.cMixte, { editable: true, otherScreenCount: 0 }],
        [ids.cMontmartre, { editable: true, otherScreenCount: 0 }],
      ]),
    );
    expect(await f.data.campaigns.accessInfo(vide, [ids.cBastille])).toEqual(new Map());
  });
});

describe("campagnes : écritures", () => {
  const save = (screenIds: string[]) => ({ rule, mediaIds: [ids.ready], screenIds });

  it("campagne mixte : modifier, pause, reprise, suppression, médias, écrans, écritures brutes refusés (message lisible), rien n'a bougé", async () => {
    const before = await campaignRow(ids.cMixte);
    await sharedDenied(f.data.campaigns.updateWithSyncJob(gerant, ids.cMixte, save([ids.vitrine])), CAMPAIGN_SHARED_DENIED);
    await sharedDenied(f.data.campaigns.setStatusWithSyncJob(gerant, ids.cMixte, "paused"), CAMPAIGN_SHARED_DENIED);
    await sharedDenied(f.data.campaigns.setStatusWithSyncJob(gerant, ids.cMixte, "active"), CAMPAIGN_SHARED_DENIED);
    await sharedDenied(f.data.campaigns.requestDeletion(gerant, ids.cMixte), CAMPAIGN_SHARED_DENIED);
    await sharedDenied(f.data.campaigns.setMedia(gerant, ids.cMixte, [ids.ready]), CAMPAIGN_SHARED_DENIED);
    await sharedDenied(f.data.campaigns.setScreens(gerant, ids.cMixte, [ids.vitrine]), CAMPAIGN_SHARED_DENIED);
    await sharedDenied(f.data.campaigns.update(gerant, ids.cMixte, { name: "Piraté" }), CAMPAIGN_SHARED_DENIED);
    await sharedDenied(f.data.campaigns.delete(gerant, ids.cMixte), CAMPAIGN_SHARED_DENIED);
    expect(await campaignRow(ids.cMixte)).toEqual(before);
    expect(sorted(await f.data.campaigns.listScreens(franchise, ids.cMixte))).toEqual(sorted([ids.vitrine, ids.salle]));
    expect(await syncJobs("sync_campaign")).toEqual([]);
  });

  it("Montmartre seul et B : introuvables pour toute écriture", async () => {
    for (const id of [ids.cMontmartre, f.ids.campaignB]) {
      await notFound(f.data.campaigns.updateWithSyncJob(gerant, id, save([ids.vitrine])));
      await notFound(f.data.campaigns.setStatusWithSyncJob(gerant, id, "paused"));
      await notFound(f.data.campaigns.requestDeletion(gerant, id));
      await notFound(f.data.campaigns.duplicate(gerant, id));
      await notFound(f.data.campaigns.setMedia(gerant, id, []));
      await notFound(f.data.campaigns.setScreens(gerant, id, [ids.vitrine]));
      await notFound(f.data.campaigns.update(gerant, id, { name: "x" }));
      await notFound(f.data.campaigns.delete(gerant, id));
    }
    await notFound(f.data.campaigns.setStatusWithSyncJob(vide, ids.cBastille, "paused"));
    expect(await syncJobs("sync_campaign")).toEqual([]);
  });

  it("campagne de Bastille : modifier, pause, suppression permis ; ajouter un écran de Montmartre ou de B → introuvable, rien n'a bougé", async () => {
    const updated = await f.data.campaigns.updateWithSyncJob(gerant, ids.cBastille, save([ids.vitrine]));
    expect(updated.job.type).toBe("sync_campaign");
    expect(await f.data.campaigns.listScreens(gerant, ids.cBastille)).toEqual([ids.vitrine]);
    for (const extra of [ids.salle, f.ids.screenB, f.ids.screenFree]) {
      await notFound(f.data.campaigns.updateWithSyncJob(gerant, ids.cBastille, save([ids.vitrine, extra])));
      await notFound(f.data.campaigns.setScreens(gerant, ids.cBastille, [extra]));
    }
    await expect(f.data.campaigns.updateWithSyncJob(gerant, ids.cBastille, save([]))).rejects.toBeInstanceOf(ValidationError);
    expect(await f.data.campaigns.listScreens(franchise, ids.cBastille)).toEqual([ids.vitrine]);
    expect((await f.data.campaigns.setStatusWithSyncJob(gerant, ids.cBastille, "paused")).campaign.status).toBe("paused");
    expect((await f.data.campaigns.requestDeletion(gerant, ids.cBastille)).campaign.deletingAt).not.toBeNull();
  });

  it("créer : sur ses écrans seulement ; un écran de Montmartre, de B ou libre → introuvable, rien de créé", async () => {
    const count = async () => (await f.handle.db.select().from(campaigns)).length;
    const n = await count();
    for (const extra of [ids.salle, f.ids.screenB, f.ids.screenFree]) {
      await notFound(f.data.campaigns.createWithSyncJob(gerant, save([ids.vitrine, extra])));
    }
    await notFound(f.data.campaigns.createWithSyncJob(vide, save([ids.vitrine])));
    await expect(f.data.campaigns.createWithSyncJob(gerant, save([]))).rejects.toBeInstanceOf(ValidationError);
    await expect(f.data.campaigns.create(gerant, { ...rule })).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await count()).toBe(n);
    expect(await syncJobs("sync_campaign")).toEqual([]);
    const created = await f.data.campaigns.createWithSyncJob(gerant, save([ids.vitrine, ids.comptoir]));
    expect(created.campaign.clientId).toBe(f.ids.A);
    expect((await f.data.jobs.get(gerant, created.job.id)).id).toBe(created.job.id);
    expect((await f.data.campaigns.accessInfo(gerant, [created.campaign.id])).get(created.campaign.id)).toEqual({
      editable: true,
      otherScreenCount: 0,
    });
  });

  it("dupliquer : copie en pause limitée à ses écrans (jamais la Salle), modifiable par lui", async () => {
    const copy = await f.data.campaigns.duplicate(gerant, ids.cMixte);
    expect(copy).toMatchObject({ status: "paused", clientId: f.ids.A, name: "Copie de Campagne mixte" });
    expect(await f.data.campaigns.listScreens(franchise, copy.id)).toEqual([ids.vitrine]);
    expect(await f.data.campaigns.listMedia(gerant, copy.id)).toEqual([ids.mMixte]);
    expect((await f.data.campaigns.accessInfo(gerant, [copy.id])).get(copy.id)?.editable).toBe(true);
    // Le franchisé, lui, copie tous les écrans (inchangé).
    const full = await f.data.campaigns.duplicate(franchise, ids.cMixte);
    expect(sorted(await f.data.campaigns.listScreens(franchise, full.id))).toEqual(sorted([ids.vitrine, ids.salle]));
  });

  it("franchisé et admin dans l'espace : la campagne mixte se modifie comme avant", async () => {
    expect((await f.data.campaigns.setStatusWithSyncJob(franchise, ids.cMixte, "paused")).campaign.status).toBe("paused");
    expect((await f.data.campaigns.setStatusWithSyncJob(adminAsA, ids.cMontmartre, "paused")).campaign.status).toBe("paused");
    const upd = await f.data.campaigns.updateWithSyncJob(franchise, ids.cMixte, save([ids.vitrine, ids.salle]));
    expect(upd.campaign.id).toBe(ids.cMixte);
  });

  it("écran déplacé de Bastille vers Montmartre entre deux requêtes : non modifiable puis invisible tout de suite", async () => {
    expect((await f.data.campaigns.accessInfo(gerant, [ids.cBastille])).get(ids.cBastille)?.editable).toBe(true);
    await f.handle.db.update(screens).set({ restaurantId: ids.montmartre }).where(eq(screens.id, ids.comptoir));
    expect((await f.data.campaigns.accessInfo(gerant, [ids.cBastille])).get(ids.cBastille)).toEqual({ editable: false, otherScreenCount: 1 });
    expect(await f.data.campaigns.listScreens(gerant, ids.cBastille)).toEqual([ids.vitrine]);
    await sharedDenied(f.data.campaigns.setStatusWithSyncJob(gerant, ids.cBastille, "paused"), CAMPAIGN_SHARED_DENIED);
    await f.handle.db.update(screens).set({ restaurantId: ids.montmartre }).where(eq(screens.id, ids.vitrine));
    await notFound(f.data.campaigns.get(gerant, ids.cBastille));
    expect((await f.data.campaigns.list(gerant)).map((c) => c.id)).toEqual([]);
  });
});

describe("diffusions express", () => {
  it("list / get / listScreens / screensByBroadcast / latestSyncJobs / accessInfo", async () => {
    expect(sorted((await f.data.expressBroadcasts.list(gerant)).map((e) => e.id))).toEqual(
      sorted([ids.eBastille, ids.eMixte, f.ids.expressA]),
    );
    expect(await f.data.expressBroadcasts.list(vide)).toEqual([]);
    expect((await f.data.expressBroadcasts.list(franchise)).length).toBe(4);
    expect(await f.data.expressBroadcasts.listScreens(gerant, ids.eMixte)).toEqual([ids.vitrine]);
    expect(await f.data.expressBroadcasts.listScreens(gerant, ids.eMixte, { includeReleased: true })).toEqual([ids.vitrine]);
    for (const id of [ids.eMontmartre, f.ids.expressB]) {
      await notFound(f.data.expressBroadcasts.get(gerant, id));
      await notFound(f.data.expressBroadcasts.listScreens(gerant, id));
    }
    const screensBy = await f.data.expressBroadcasts.screensByBroadcast(gerant, [ids.eMixte, ids.eMontmartre, f.ids.expressB]);
    expect(screensBy).toEqual(new Map([[ids.eMixte, [ids.vitrine]]]));
    await f.handle.db.insert(jobs).values([
      { clientId: f.ids.A, type: "sync_express", status: "failed", payload: { broadcastId: ids.eMixte } },
      { clientId: f.ids.A, type: "sync_express", status: "failed", payload: { broadcastId: ids.eMontmartre } },
    ]);
    expect([...(await f.data.expressBroadcasts.latestSyncJobs(gerant, [ids.eMixte, ids.eMontmartre])).keys()]).toEqual([ids.eMixte]);
    expect(await f.data.expressBroadcasts.accessInfo(gerant, [ids.eBastille, ids.eMixte, ids.eMontmartre])).toEqual(
      new Map([
        [ids.eBastille, { editable: true, otherScreenCount: 0 }],
        [ids.eMixte, { editable: false, otherScreenCount: 1 }],
      ]),
    );
    expect(await f.data.expressBroadcasts.preparedScreenIds(gerant)).toEqual(new Set([ids.vitrine, ids.comptoir]));
    expect(await f.data.expressBroadcasts.preparedScreenIds(vide)).toEqual(new Set());
  });

  it("arrêter : Bastille seul oui ; mixte refusé (message lisible), Montmartre et B introuvables ; franchisé inchangé", async () => {
    await sharedDenied(f.data.expressBroadcasts.requestCancel(gerant, ids.eMixte), EXPRESS_SHARED_DENIED);
    expect((await broadcastRow(ids.eMixte))!.status).toBe("active");
    await notFound(f.data.expressBroadcasts.requestCancel(gerant, ids.eMontmartre));
    await notFound(f.data.expressBroadcasts.requestCancel(gerant, f.ids.expressB));
    await notFound(f.data.expressBroadcasts.requestCancel(vide, ids.eBastille));
    expect(await syncJobs("sync_express")).toEqual([]);
    expect((await f.data.expressBroadcasts.requestCancel(gerant, ids.eBastille)).broadcast.status).toBe("cancelled");
    expect((await f.data.expressBroadcasts.requestCancel(franchise, ids.eMixte)).broadcast.status).toBe("cancelled");
    // Réessayer l'arrêt (annulée, encore dans Xibo) : même règle.
    await sharedDenied(f.data.expressBroadcasts.requestCancel(gerant, ids.eMixte), EXPRESS_SHARED_DENIED);
  });

  it("écritures brutes : toujours refusées au gérant", async () => {
    await expect(f.data.expressBroadcasts.delete(gerant, ids.eBastille)).rejects.toBeInstanceOf(AccessDeniedError);
    await notFound(f.data.expressBroadcasts.delete(gerant, ids.eMontmartre));
    await expect(f.data.expressBroadcasts.update(gerant, ids.eBastille, { status: "ended" })).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("lancer : seulement sur ses écrans (tout ou rien) ; un écran de Montmartre ou de B → introuvable", async () => {
    const start = { mediaId: f.ids.mediaA, startsAt: new Date(), endsAt: new Date(Date.now() + 3_600_000) };
    await f.handle.db.update(media).set({ xiboMediaId: 950 }).where(eq(media.id, f.ids.mediaA));
    const n = (await f.handle.db.select().from(expressBroadcasts)).length;
    for (const extra of [ids.salle, f.ids.screenB]) {
      await notFound(f.data.expressBroadcasts.createWithSyncJob(gerant, { ...start, screenIds: [ids.vitrine, extra] }));
      await notFound(
        f.data.expressBroadcasts.createGroupsWithSyncJob(gerant, {
          mediaId: start.mediaId,
          startsAt: start.startsAt,
          groups: [
            { screenIds: [ids.vitrine], endsAt: start.endsAt },
            { screenIds: [extra], endsAt: new Date(start.endsAt.getTime() + 60_000) },
          ],
        }),
      );
    }
    await notFound(f.data.expressBroadcasts.createWithSyncJob(vide, { ...start, screenIds: [ids.vitrine] }));
    expect((await f.handle.db.select().from(expressBroadcasts)).length).toBe(n);
    expect(await syncJobs("sync_express")).toEqual([]);
    const created = await f.data.expressBroadcasts.createWithSyncJob(gerant, { ...start, screenIds: [ids.comptoir] });
    expect((await f.data.jobs.get(gerant, created.job.id)).id).toBe(created.job.id);
    // « La plus récente remplace » : eBastille (Comptoir seul) remplacée ; eMixte et eMontmartre intactes.
    expect(await broadcastRow(ids.eBastille)).toMatchObject({ status: "cancelled", cancelReason: "replaced" });
    expect((await broadcastRow(ids.eMixte))!.status).toBe("active");
  });

  it("remplacement partiel : la diffusion mixte perd la Vitrine, garde la Salle, n'est pas « remplacée » et n'est plus visible du gérant", async () => {
    const preview = await f.data.expressBroadcasts.replacementsFor(gerant, [ids.vitrine, ids.salle, f.ids.screenB], new Date());
    expect(preview).toEqual([
      expect.objectContaining({ broadcastId: ids.eMixte, screenIds: [ids.vitrine], remainingScreenIds: [], remainingElsewhere: 1 }),
    ]);
    expect(JSON.stringify(preview)).not.toContain(ids.salle);
    await f.handle.db.update(media).set({ xiboMediaId: 950 }).where(eq(media.id, f.ids.mediaA));
    const mine = await f.data.expressBroadcasts.createWithSyncJob(gerant, {
      mediaId: f.ids.mediaA,
      screenIds: [ids.vitrine],
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 3_600_000),
    });
    expect(await broadcastRow(ids.eMixte)).toMatchObject({ status: "active", cancelReason: null });
    expect(await f.data.expressBroadcasts.listScreens(franchise, ids.eMixte)).toEqual([ids.salle]);
    await notFound(f.data.expressBroadcasts.get(gerant, ids.eMixte));
    // La tâche de l'ancienne existe (le worker mettra son événement à jour), mais elle est cachée au gérant.
    const oldJobs = (await syncJobs("sync_express")).filter((j) => j.payload.broadcastId === ids.eMixte);
    expect(oldJobs).toHaveLength(1);
    await notFound(f.data.jobs.get(gerant, oldJobs[0]!.id));
    expect((await f.data.jobs.list(gerant, { type: "sync_express" })).map((j) => j.id)).toEqual([mine.job.id]);
  });

  it("écran déplacé vers Montmartre : la diffusion devient non arrêtable par le gérant", async () => {
    await f.handle.db.update(screens).set({ restaurantId: ids.montmartre }).where(eq(screens.id, ids.vitrine));
    await notFound(f.data.expressBroadcasts.requestCancel(gerant, ids.eMixte));
    await f.handle.db.update(screens).set({ restaurantId: ids.bastille }).where(eq(screens.id, ids.vitrine));
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: ids.eBastille, screenId: ids.vitrine });
    await f.handle.db.update(screens).set({ restaurantId: ids.montmartre }).where(eq(screens.id, ids.comptoir));
    await sharedDenied(f.data.expressBroadcasts.requestCancel(gerant, ids.eBastille), EXPRESS_SHARED_DENIED);
  });
});

describe("tâches et alertes des campagnes et diffusions", () => {
  it("visibles si et seulement si la campagne / diffusion est visible pour le gérant", async () => {
    const rows = await f.handle.db
      .insert(jobs)
      .values([
        { clientId: f.ids.A, type: "sync_campaign", status: "failed", payload: { campaignId: ids.cMixte } },
        { clientId: f.ids.A, type: "sync_campaign", status: "failed", payload: { campaignId: ids.cMontmartre } },
        { clientId: f.ids.A, type: "sync_express", status: "failed", payload: { broadcastId: ids.eMixte, screenIds: [ids.vitrine, ids.salle] } },
        { clientId: f.ids.A, type: "sync_express", status: "failed", payload: { broadcastId: ids.eMontmartre, screenIds: [ids.salle] } },
        { clientId: f.ids.B, type: "sync_campaign", status: "failed", payload: { campaignId: f.ids.campaignB } },
      ])
      .returning();
    const [jMixte, jMontmartre, eMixte, eMontmartre, jB] = rows.map((r) => r.id) as [string, string, string, string, string];
    const seen = (await f.data.jobs.list(gerant)).map((j) => j.id);
    expect(seen).toEqual(expect.arrayContaining([jMixte, eMixte]));
    for (const hidden of [jMontmartre, eMontmartre, jB]) {
      expect(seen).not.toContain(hidden);
      await notFound(f.data.jobs.get(gerant, hidden));
    }
    expect((await f.data.jobs.list(vide)).map((j) => j.type)).not.toContain("sync_campaign");
    expect((await f.data.jobs.list(franchise)).map((j) => j.id)).toEqual(expect.arrayContaining([jMixte, jMontmartre, eMixte, eMontmartre]));
    // Création directe d'une tâche de campagne : toujours refusée à un compte client.
    await expect(f.data.jobs.create(gerant, { type: "sync_campaign", payload: { campaignId: ids.cBastille } })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );

    const alert = (jobId: string, jobType: string, clientId = f.ids.A) => ({
      clientId,
      type: "job_failed",
      message: "technique",
      targetType: "job",
      targetId: jobId,
      details: { jobId, jobType },
    });
    const alertRows = await f.handle.db
      .insert(alerts)
      .values([
        alert(jMixte, "sync_campaign"),
        alert(jMontmartre, "sync_campaign"),
        alert(eMixte, "sync_express"),
        alert(eMontmartre, "sync_express"),
        alert(jB, "sync_campaign", f.ids.B),
        // Tâche d'un type inconnu, sans écran : liste blanche → cachée.
        { clientId: f.ids.A, type: "job_failed", message: "t", targetType: "job", targetId: "x", details: { jobType: "publish" } },
        // Alerte de tâche de campagne qui prétend viser la tâche visible, mais d'un autre type : cachée.
        { ...alert(jMixte, "sync_express"), resolved: true },
      ])
      .returning();
    const [aMixte, aMontmartre, aeMixte, aeMontmartre, aB, aUnknown, aForged] = alertRows.map((r) => r.id) as string[];
    const visible = (await f.data.alerts.list(gerant)).map((a) => a.id);
    expect(visible).toEqual(expect.arrayContaining([aMixte, aeMixte]));
    for (const hidden of [aMontmartre, aeMontmartre, aB, aUnknown, aForged]) {
      expect(visible).not.toContain(hidden);
      await notFound(f.data.alerts.get(gerant, hidden!));
    }
    expect((await f.data.alerts.list(franchise)).map((a) => a.id)).toEqual(
      expect.arrayContaining([aMixte, aMontmartre, aeMixte, aeMontmartre, aUnknown]),
    );
    // Écran de la campagne déplacé : la tâche et l'alerte disparaissent pour le gérant.
    await f.handle.db.update(screens).set({ restaurantId: ids.montmartre }).where(eq(screens.id, ids.vitrine));
    await notFound(f.data.jobs.get(gerant, jMixte));
    await notFound(f.data.alerts.get(gerant, aMixte!));
  });
});

describe("médiathèque : visuel utilisé par une campagne ou une diffusion", () => {
  it("« utilisé ailleurs » seulement si la campagne / diffusion n'est pas entièrement dans ses restaurants", async () => {
    // mMixte : campagne mixte et diffusion mixte.
    await expect(f.data.media.requestDeletion(gerant, ids.mMixte)).rejects.toThrow(MEDIA_USED_ELSEWHERE);
    // mBastille : seulement la campagne de Bastille → usage habituel, nommé.
    expect(await f.data.media.requestDeletion(gerant, ids.mBastille)).toEqual({
      usage: [{ kind: "campaign", id: ids.cBastille, name: "Campagne Bastille" }],
      job: null,
    });
    // Le franchisé : usage complet (inchangé).
    expect((await f.data.media.usage(franchise, ids.mMixte)).map((u) => u.kind).sort()).toEqual(["campaign", "express"]);
    const marked = await f.handle.db.select().from(media).where(and(eq(media.clientId, f.ids.A)));
    expect(marked.every((m) => m.deletingAt === null)).toBe(true);
  });
});

describe("plus de refus provisoire de T15c1", () => {
  it("le message « pas encore disponible » n'apparaît plus pour les campagnes et diffusions", async () => {
    const results = await Promise.allSettled([
      f.data.campaigns.list(gerant),
      f.data.campaigns.requestDeletion(gerant, ids.cMixte),
      f.data.campaigns.get(gerant, ids.cMontmartre),
      f.data.expressBroadcasts.requestCancel(gerant, ids.eMixte),
      f.data.expressBroadcasts.list(vide),
    ]);
    for (const r of results) {
      if (r.status === "rejected") expect((r.reason as Error).message).not.toBe(RESTRICTED_ACCOUNT_DENIED);
    }
    // Le journal d'audit du client reste fermé au gérant.
    expect(await f.data.auditLog.list(gerant)).toEqual([]);
  });
});
