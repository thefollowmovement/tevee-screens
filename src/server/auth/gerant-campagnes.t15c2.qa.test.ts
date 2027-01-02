// QA T15c2 (tour 1) : cas limites d'isolation d'un compte gérant sur les
// campagnes et diffusions express, au-delà des tests du développeur.
// Même jeu de données que `gerant-campagnes.t15c2.test.ts` : client A avec
// Bastille (« Vitrine », « Comptoir ») et Montmartre (« Salle Montmartre »),
// client B à part ; gérant limité à Bastille, gérant sans restaurant,
// franchisé, admin dans l'espace de A.
import { eq } from "drizzle-orm";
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
  CAMPAIGN_BEING_DELETED,
  CAMPAIGN_SHARED_DENIED,
  EXPRESS_SHARED_DENIED,
  NotFoundError,
  ValidationError,
  type CampaignRuleFields,
} from "./index";
import { createFixture, type Fixture } from "./test-fixtures";
import { listCampaignRows, loadCampaignFormValues } from "@/server/campaigns/overview";
import { expressOverview, expressReplacementPreview } from "@/server/express/overview";
import { createExpressUntilClosing } from "@/server/express/service";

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
});
afterEach(async () => {
  await f.handle.close();
});

const notFound = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(NotFoundError);
const sorted = (values: readonly string[]) => [...values].sort();
const broadcastRow = async (id: string) => (await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0];
const syncJobs = async (type: "sync_campaign" | "sync_express") =>
  f.handle.db.select().from(jobs).where(eq(jobs.type, type));



const errorOf = async (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error,
  );
const noMontmartre = (value: unknown) => expect(JSON.stringify(value)).not.toMatch(/Salle Montmartre/);
const save = (screenIds: string[], mediaIds = [ids.ready]) => ({ rule, mediaIds, screenIds });
const moveScreen = (screenId: string, restaurantId: string | null) =>
  f.handle.db.update(screens).set({ restaurantId }).where(eq(screens.id, screenId));

describe("QA T15c2 — gérant de deux restaurants", () => {
  it("Bastille + Montmartre : la campagne et la diffusion mixtes sont à lui (modifiables, arrêtables, rien de compté)", async () => {
    const both: AccessContext = { ...gerant, restaurantIds: [ids.bastille, ids.montmartre] };
    expect((await f.data.campaigns.accessInfo(both, [ids.cMixte, ids.cMontmartre]))).toEqual(
      new Map([
        [ids.cMixte, { editable: true, otherScreenCount: 0 }],
        [ids.cMontmartre, { editable: true, otherScreenCount: 0 }],
      ]),
    );
    expect(sorted(await f.data.campaigns.listScreens(both, ids.cMixte))).toEqual(sorted([ids.vitrine, ids.salle]));
    const copy = await f.data.campaigns.duplicate(both, ids.cMixte);
    expect(sorted(await f.data.campaigns.listScreens(franchise, copy.id))).toEqual(sorted([ids.vitrine, ids.salle]));
    expect((await f.data.campaigns.setStatusWithSyncJob(both, ids.cMixte, "paused")).campaign.status).toBe("paused");
    expect((await f.data.expressBroadcasts.requestCancel(both, ids.eMixte)).broadcast.status).toBe("cancelled");
  });
});

describe("QA T15c2 — écrans déplacés", () => {
  it("la Salle rejoint Bastille : la campagne mixte devient modifiable et sa copie garde les deux écrans", async () => {
    await moveScreen(ids.salle, ids.bastille);
    expect((await f.data.campaigns.accessInfo(gerant, [ids.cMixte])).get(ids.cMixte)).toEqual({ editable: true, otherScreenCount: 0 });
    expect((await f.data.campaigns.get(gerant, ids.cMontmartre)).id).toBe(ids.cMontmartre);
    const upd = await f.data.campaigns.updateWithSyncJob(gerant, ids.cMixte, save([ids.vitrine, ids.salle]));
    expect(upd.job.type).toBe("sync_campaign");
  });

  // T150 (règle changée) : un lien vers un écran qui n'est plus au client (ici
  // libéré, lien laissé en base) est ignoré : il n'est pas « d'un autre
  // restaurant » du gérant. Avant T150 : campagne « non modifiable », écran compté.
  it("la Vitrine retirée au client (écran libéré, lien laissé) : ignorée, la campagne de Bastille reste modifiable (T150)", async () => {
    await f.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, ids.vitrine));
    expect((await f.data.campaigns.accessInfo(gerant, [ids.cBastille])).get(ids.cBastille)).toEqual({
      editable: true,
      otherScreenCount: 0,
    });
    expect(await f.data.campaigns.listScreens(gerant, ids.cBastille)).toEqual([ids.comptoir]);
    // La Vitrine libérée ne peut pas être ajoutée à une campagne.
    await notFound(f.data.campaigns.createWithSyncJob(gerant, save([ids.comptoir, ids.vitrine])));
    await notFound(f.data.campaigns.updateWithSyncJob(gerant, ids.cBastille, save([ids.comptoir, ids.vitrine])));
    expect(await syncJobs("sync_campaign")).toEqual([]);
    // Modifier les écrans remplace tous les liens : celui de la Vitrine disparaît.
    await f.data.campaigns.updateWithSyncJob(gerant, ids.cBastille, save([ids.comptoir]));
    const links = await f.handle.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, ids.cBastille));
    expect(links.map((l) => l.screenId)).toEqual([ids.comptoir]);
  });

  it("Vitrine déplacée à Montmartre juste avant « Dupliquer » de la campagne mixte : introuvable, aucune copie", async () => {
    const n = (await f.handle.db.select().from(campaigns)).length;
    await moveScreen(ids.vitrine, ids.montmartre);
    await notFound(f.data.campaigns.duplicate(gerant, ids.cMixte));
    expect((await f.handle.db.select().from(campaigns)).length).toBe(n);
  });

  it("Comptoir déplacé à Montmartre juste avant un lancement express : introuvable, rien créé (tout ou rien)", async () => {
    await f.handle.db.update(media).set({ xiboMediaId: 951 }).where(eq(media.id, f.ids.mediaA));
    const n = (await f.handle.db.select().from(expressBroadcasts)).length;
    await moveScreen(ids.comptoir, ids.montmartre);
    await notFound(
      f.data.expressBroadcasts.createWithSyncJob(gerant, {
        mediaId: f.ids.mediaA,
        screenIds: [ids.vitrine, ids.comptoir],
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 3_600_000),
      }),
    );
    expect((await f.handle.db.select().from(expressBroadcasts)).length).toBe(n);
    expect(await syncJobs("sync_express")).toEqual([]);
    // L'ancienne diffusion du Comptoir n'a pas été « remplacée » au passage.
    expect(await broadcastRow(ids.eBastille)).toMatchObject({ status: "active", cancelReason: null });
  });
});

describe("QA T15c2 — écran de Montmartre forgé et pas prêt : jamais son nom dans le message", () => {
  it("campagne et diffusion : « introuvable », pas « « Salle Montmartre » : écran pas prêt »", async () => {
    await f.handle.db.delete(jobs).where(eq(jobs.type, "prepare_screen"));
    await f.handle.db.update(media).set({ xiboMediaId: 952 }).where(eq(media.id, f.ids.mediaA));
    const c = await errorOf(f.data.campaigns.createWithSyncJob(gerant, { ...save([ids.salle]), rule: { ...rule, status: undefined } as never }));
    expect(c).toBeInstanceOf(NotFoundError);
    noMontmartre(c!.message);
    const e = await errorOf(
      f.data.expressBroadcasts.createWithSyncJob(gerant, {
        mediaId: f.ids.mediaA,
        screenIds: [ids.salle],
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 3_600_000),
      }),
    );
    expect(e).toBeInstanceOf(NotFoundError);
    noMontmartre(e!.message);
  });
});

describe("QA T15c2 — diffusions express : écrans repris, nouvel essai d'arrêt", () => {
  it("le franchisé reprend la Salle à la diffusion mixte : elle ne passe plus que sur la Vitrine → le gérant peut l'arrêter", async () => {
    await f.handle.db.update(media).set({ xiboMediaId: 953 }).where(eq(media.id, f.ids.mediaA));
    await f.data.expressBroadcasts.createWithSyncJob(franchise, {
      mediaId: f.ids.mediaA,
      screenIds: [ids.salle],
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 3_600_000),
    });
    expect((await f.data.expressBroadcasts.accessInfo(gerant, [ids.eMixte])).get(ids.eMixte)).toEqual({
      editable: true,
      otherScreenCount: 0,
    });
    const { broadcast } = await f.data.expressBroadcasts.requestCancel(gerant, ids.eMixte);
    expect(broadcast.status).toBe("cancelled");
  });

  it("« Réessayer l'arrêt » (annulée mais encore dans Xibo) : refus lisible pour la mixte, permis pour celle de Bastille", async () => {
    await f.handle.db.update(expressBroadcasts).set({ status: "cancelled" });
    const denied = await errorOf(f.data.expressBroadcasts.requestCancel(gerant, ids.eMixte));
    expect(denied).toBeInstanceOf(AccessDeniedError);
    expect(denied!.message).toBe(EXPRESS_SHARED_DENIED);
    await notFound(f.data.expressBroadcasts.requestCancel(gerant, ids.eMontmartre));
    expect((await f.data.expressBroadcasts.requestCancel(gerant, ids.eBastille)).job.type).toBe("sync_express");
    expect((await syncJobs("sync_express")).map((j) => j.payload.broadcastId)).toEqual([ids.eBastille]);
  });

  it("remplacement partiel qui laisse un écran chez lui ET un ailleurs : il la voit encore, non arrêtable, Comptoir seul nommé", async () => {
    // Diffusion du franchisé sur Vitrine + Comptoir + Salle.
    const db = f.handle.db;
    await db.update(media).set({ xiboMediaId: 954 }).where(eq(media.id, f.ids.mediaA));
    await db.update(expressBroadcasts).set({ status: "cancelled" }).where(eq(expressBroadcasts.id, ids.eBastille));
    await db.update(expressBroadcasts).set({ status: "cancelled" }).where(eq(expressBroadcasts.id, ids.eMixte));
    await db.update(expressBroadcasts).set({ status: "cancelled" }).where(eq(expressBroadcasts.id, ids.eMontmartre));
    const big = await f.data.expressBroadcasts.createWithSyncJob(franchise, {
      mediaId: f.ids.mediaA,
      screenIds: [ids.vitrine, ids.comptoir, ids.salle],
      startsAt: new Date(Date.now() - 120_000),
      endsAt: new Date(Date.now() + 3_600_000),
    });
    const now = new Date();
    const preview = await f.data.expressBroadcasts.replacementsFor(gerant, [ids.vitrine], now);
    expect(preview).toEqual([
      expect.objectContaining({
        broadcastId: big.broadcast.id,
        screenIds: [ids.vitrine],
        remainingScreenIds: [ids.comptoir],
        remainingElsewhere: 1,
      }),
    ]);
    const view = await expressReplacementPreview(gerant, [ids.vitrine], { data: f.data, now });
    expect(view).toEqual([expect.objectContaining({ screenNames: ["Vitrine"], fullyReplaced: false })]);
    await f.data.expressBroadcasts.createWithSyncJob(gerant, {
      mediaId: f.ids.mediaA,
      screenIds: [ids.vitrine],
      startsAt: now,
      endsAt: new Date(now.getTime() + 1_800_000),
    });
    expect(await broadcastRow(big.broadcast.id)).toMatchObject({ status: "pending", cancelReason: null });
    expect(await f.data.expressBroadcasts.listScreens(gerant, big.broadcast.id)).toEqual([ids.comptoir]);
    expect((await f.data.expressBroadcasts.accessInfo(gerant, [big.broadcast.id])).get(big.broadcast.id)).toEqual({
      editable: false,
      otherScreenCount: 1,
    });
    const denied = await errorOf(f.data.expressBroadcasts.requestCancel(gerant, big.broadcast.id));
    expect(denied?.message).toBe(EXPRESS_SHARED_DENIED);
    const overview = await expressOverview(gerant, { data: f.data, now });
    noMontmartre(overview);
    const seen = [...overview.current, ...overview.upcoming, ...overview.recent].find((b) => b.id === big.broadcast.id);
    expect(seen).toMatchObject({ screenNames: ["Comptoir"], otherScreenCount: 1, canCancel: false });
  });

  it("diffusion mixte reprise partout (« Remplacée ») : le gérant la voit dans les récentes, Vitrine + 1 écran d'ailleurs, sans bouton", async () => {
    const db = f.handle.db;
    await db.update(expressBroadcastScreens).set({ releasedAt: new Date() }).where(eq(expressBroadcastScreens.broadcastId, ids.eMixte));
    await db
      .update(expressBroadcasts)
      .set({ status: "cancelled", cancelReason: "replaced", xiboEventId: null })
      .where(eq(expressBroadcasts.id, ids.eMixte));
    const overview = await expressOverview(gerant, { data: f.data, now: new Date() });
    noMontmartre(overview);
    const seen = overview.recent.find((b) => b.id === ids.eMixte);
    expect(seen).toMatchObject({ screenNames: ["Vitrine"], otherScreenCount: 1, canCancel: false, stopReservedToOwner: false });
  });

  it("gérant sans restaurant : aucun remplacement annoncé, aucun écran prêt, rien à lancer", async () => {
    expect(await f.data.expressBroadcasts.replacementsFor(vide, [ids.vitrine, ids.salle], new Date())).toEqual([]);
    expect(await expressReplacementPreview(vide, [ids.vitrine], { data: f.data })).toEqual([]);
    expect(await f.data.expressBroadcasts.preparedScreenIds(vide)).toEqual(new Set());
    expect(await f.data.expressBroadcasts.accessInfo(vide, [ids.eBastille, ids.eMixte])).toEqual(new Map());
    await notFound(f.data.expressBroadcasts.requestCancel(vide, ids.eBastille));
    await notFound(
      f.data.expressBroadcasts.createWithSyncJob(vide, {
        mediaId: ids.ready,
        screenIds: [ids.vitrine],
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 3_600_000),
      }),
    );
    await notFound(f.data.campaigns.duplicate(vide, ids.cBastille));
    expect(await syncJobs("sync_express")).toEqual([]);
  });
});

describe("QA T15c2 — « Jusqu'à la fermeture » d'un gérant", () => {
  it("Montmartre sans heure de fermeture ne bloque pas le gérant de Bastille et n'est jamais nommé", async () => {
    await f.handle.db.update(restaurants).set({ closingTime: "23:30" }).where(eq(restaurants.id, ids.bastille));
    await f.handle.db.update(restaurants).set({ closingTime: null }).where(eq(restaurants.id, ids.montmartre));
    await f.handle.db.update(media).set({ xiboMediaId: 955 }).where(eq(media.id, f.ids.mediaA));
    // 2026-11-26 12:00 à Paris (UTC+1).
    const now = new Date("2026-11-26T11:00:00Z");
    const created = await createExpressUntilClosing(
      gerant,
      { mediaId: f.ids.mediaA, screenIds: [ids.vitrine, ids.comptoir] },
      { data: f.data, now },
    );
    expect(created).toHaveLength(1);
    expect(created[0]!.broadcast.endsAt.toISOString()).toBe("2026-11-26T22:30:00.000Z");
    // Forgé : la Salle (Montmartre, sans heure de fermeture) → introuvable, pas « Indiquez l'heure de fermeture de Montmartre ».
    const e = await errorOf(createExpressUntilClosing(gerant, { mediaId: f.ids.mediaA, screenIds: [ids.salle] }, { data: f.data, now }));
    expect(e).toBeInstanceOf(NotFoundError);
    noMontmartre(e);
    expect(JSON.stringify(e)).not.toContain("Montmartre");
  });

  it("changement d'heure (dernier dimanche d'octobre) : fermeture à 02:30 de Bastille calculée comme pour le franchisé", async () => {
    await f.handle.db.update(restaurants).set({ closingTime: "02:30" });
    await f.handle.db.update(media).set({ xiboMediaId: 956 }).where(eq(media.id, f.ids.mediaA));
    // Samedi 24/10/2026 23:00 à Paris (UTC+2) ; la nuit suivante, 03:00 → 02:00.
    const now = new Date("2026-10-24T21:00:00Z");
    const mine = await createExpressUntilClosing(gerant, { mediaId: f.ids.mediaA, screenIds: [ids.vitrine] }, { data: f.data, now });
    const theirs = await createExpressUntilClosing(franchise, { mediaId: f.ids.mediaA, screenIds: [ids.salle] }, { data: f.data, now });
    expect(mine[0]!.broadcast.endsAt.toISOString()).toBe(theirs[0]!.broadcast.endsAt.toISOString());
  });
});

describe("QA T15c2 — campagnes : suppression en cours, pages", () => {
  it("campagne mixte en cours de suppression (par le franchisé) : copie refusée « en cours de suppression », nouvel essai de suppression refusé", async () => {
    await f.handle.db.update(campaigns).set({ deletingAt: new Date() }).where(eq(campaigns.id, ids.cMixte));
    const copy = await errorOf(f.data.campaigns.duplicate(gerant, ids.cMixte));
    expect(copy).toBeInstanceOf(ValidationError);
    expect(copy!.message).toBe(CAMPAIGN_BEING_DELETED);
    const retry = await errorOf(f.data.campaigns.requestDeletion(gerant, ids.cMixte));
    expect(retry?.message).toBe(CAMPAIGN_SHARED_DENIED);
    expect(await syncJobs("sync_campaign")).toEqual([]);
  });

  it("listCampaignRows et loadCampaignFormValues : jamais la Salle ni Montmartre ; mixte non modifiable, restaurants = Bastille", async () => {
    const rows = await listCampaignRows(gerant, new Date(), { data: f.data, library: [] });
    noMontmartre(rows);
    expect(JSON.stringify(rows)).not.toContain(ids.salle);
    expect(JSON.stringify(rows)).not.toContain(ids.montmartre);
    const mixte = rows.find((r) => r.id === ids.cMixte)!;
    expect(mixte).toMatchObject({ editable: false, otherScreenCount: 1, screenNames: ["Vitrine"], restaurantIds: [ids.bastille] });
    expect(rows.find((r) => r.id === ids.cBastille)).toMatchObject({ editable: true, otherScreenCount: 0 });
    expect(rows.map((r) => r.id)).not.toContain(ids.cMontmartre);
    const form = await loadCampaignFormValues(gerant, ids.cMixte, f.data);
    expect(form.editable).toBe(false);
    expect(form.values.screenIds).toEqual([ids.vitrine]);
    await notFound(loadCampaignFormValues(gerant, ids.cMontmartre, f.data));
    // Franchisé : inchangé.
    const all = await listCampaignRows(franchise, new Date(), { data: f.data, library: [] });
    expect(all.find((r) => r.id === ids.cMixte)).toMatchObject({ editable: true, otherScreenCount: 0 });
  });

  it("accessInfo : identifiant forgé (texte quelconque) ignoré sans erreur, doublons sans effet", async () => {
    expect(await f.data.campaigns.accessInfo(gerant, ["'; DROP TABLE campaigns; --"])).toEqual(new Map());
    expect(await f.data.expressBroadcasts.accessInfo(gerant, ["../x", f.ids.expressB])).toEqual(new Map());
    expect((await f.handle.db.select().from(campaigns)).length).toBeGreaterThan(0);
    expect((await f.data.campaigns.accessInfo(gerant, [ids.cMixte, ids.cMixte])).get(ids.cMixte)).toEqual({
      editable: false,
      otherScreenCount: 1,
    });
  });
});

describe("QA T15c2 — alertes (liste blanche)", () => {
  it("alerte d'une tâche de campagne visible mais qui vise la Salle : cachée ; alerte sans cible ni tâche : cachée au gérant, vue du franchisé", async () => {
    const [job] = await f.handle.db
      .insert(jobs)
      .values({ clientId: f.ids.A, type: "sync_campaign", status: "failed", payload: { campaignId: ids.cMixte } })
      .returning();
    const rows = await f.handle.db
      .insert(alerts)
      .values([
        { clientId: f.ids.A, type: "job_failed", message: "t", targetType: "job", targetId: job!.id, details: { jobId: job!.id, jobType: "sync_campaign", screenId: ids.salle } },
        { clientId: f.ids.A, type: "job_failed", message: "t", targetType: "job", targetId: job!.id, details: { jobId: job!.id, jobType: "sync_campaign", screenId: ids.vitrine }, resolved: true },
        { clientId: f.ids.A, type: "autre_probleme", message: "t", details: {} },
      ])
      .returning();
    const [onSalle, onVitrine, noTarget] = rows.map((r) => r.id) as [string, string, string];
    const seen = (await f.data.alerts.list(gerant)).map((a) => a.id);
    expect(seen).toContain(onVitrine);
    expect(seen).not.toContain(onSalle);
    expect(seen).not.toContain(noTarget);
    expect((await f.data.alerts.list(franchise)).map((a) => a.id)).toEqual(expect.arrayContaining([onSalle, onVitrine, noTarget]));
  });
});
