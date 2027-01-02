// Jeu de données de test : deux clients (A = Le Comptoir, B = Boulangerie
// Martin) avec une ligne dans chaque table métier, un écran non attribué et des
// lignes techniques sans client. Écrit directement en base (accès système) pour
// ne pas dépendre de la garde qu'on teste.
import "server-only";
import {
  alerts,
  auditLog,
  campaignMedia,
  campaignScreens,
  campaignXiboEvents,
  campaigns,
  clients,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
  users,
} from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import type { AccessContext } from "./context";
import { createDataAccess, type DataAccess } from "./index";

export interface Fixture {
  handle: DatabaseHandle;
  data: DataAccess;
  ids: Awaited<ReturnType<typeof insertFixture>>;
  ctx: {
    admin: AccessContext;
    adminAsA: AccessContext;
    a: AccessContext;
    b: AccessContext;
  };
}

async function insertFixture(handle: DatabaseHandle) {
  const { db } = handle;
  const [clientA] = await db.insert(clients).values({ name: "Le Comptoir", city: "Paris" }).returning();
  const [clientB] = await db
    .insert(clients)
    .values({ name: "Boulangerie Martin", city: "Lyon" })
    .returning();
  const A = clientA!.id;
  const B = clientB!.id;
  // Chaque client a toujours au moins un restaurant (créé avec lui par la garde).
  const [restaurantA] = await db.insert(restaurants).values({ clientId: A, name: "Le Comptoir" }).returning();
  const [restaurantB] = await db.insert(restaurants).values({ clientId: B, name: "Boulangerie Martin" }).returning();

  const [admin] = await db
    .insert(users)
    .values({ email: "admin@example.com", name: "Admin Tevee", role: "admin" })
    .returning();
  const [userA] = await db
    .insert(users)
    .values({ email: "gerant@comptoir.example.com", name: "Gérant A", role: "client", clientId: A })
    .returning();
  const [userB] = await db
    .insert(users)
    .values({ email: "gerant@martin.example.com", name: "Gérant B", role: "client", clientId: B })
    .returning();

  const [screenA] = await db
    .insert(screens)
    .values({ clientId: A, name: "Vitrine", xiboDisplayId: 101, xiboDisplayGroupId: 201 })
    .returning();
  const [screenB] = await db
    .insert(screens)
    .values({ clientId: B, name: "Comptoir pains", xiboDisplayId: 102, xiboDisplayGroupId: 202 })
    .returning();
  const [screenFree] = await db
    .insert(screens)
    .values({ clientId: null, name: "Nouvel écran", xiboDisplayId: 103 })
    .returning();

  const [mediaA] = await db
    .insert(media)
    .values({ clientId: A, name: "Promo café", type: "image", sizeBytes: 1000, mimeType: "image/png" })
    .returning();
  const [mediaB] = await db
    .insert(media)
    .values({ clientId: B, name: "Croissants", type: "video", sizeBytes: 5000, mimeType: "video/mp4" })
    .returning();

  const [itemA] = await db
    .insert(screenItems)
    .values({ screenId: screenA!.id, mediaId: mediaA!.id, position: 0, durationSeconds: 10 })
    .returning();
  const [itemB] = await db
    .insert(screenItems)
    .values({ screenId: screenB!.id, mediaId: mediaB!.id, position: 0 })
    .returning();

  const campaignBase = {
    frequency: "daily" as const,
    allDay: false,
    startTime: "08:00",
    endTime: "11:00",
    startDate: "2026-11-23",
    mode: "replace" as const,
  };
  const [campaignA] = await db
    .insert(campaigns)
    .values({ ...campaignBase, clientId: A, name: "Petit-déj" })
    .returning();
  const [campaignB] = await db
    .insert(campaigns)
    .values({ ...campaignBase, clientId: B, name: "Viennoiseries" })
    .returning();
  await db.insert(campaignMedia).values([
    { campaignId: campaignA!.id, mediaId: mediaA!.id, position: 0 },
    { campaignId: campaignB!.id, mediaId: mediaB!.id, position: 0 },
  ]);
  await db.insert(campaignScreens).values([
    { campaignId: campaignA!.id, screenId: screenA!.id },
    { campaignId: campaignB!.id, screenId: screenB!.id },
  ]);
  await db.insert(campaignXiboEvents).values([
    { campaignId: campaignA!.id, xiboEventId: 501, displayGroupId: 201 },
    { campaignId: campaignB!.id, xiboEventId: 502, displayGroupId: 202 },
  ]);

  const period = {
    startsAt: new Date("2026-11-20T10:00:00Z"),
    endsAt: new Date("2026-11-20T11:00:00Z"),
  };
  const [expressA] = await db
    .insert(expressBroadcasts)
    .values({ ...period, clientId: A, mediaId: mediaA!.id })
    .returning();
  const [expressB] = await db
    .insert(expressBroadcasts)
    .values({ ...period, clientId: B, mediaId: mediaB!.id })
    .returning();
  await db.insert(expressBroadcastScreens).values([
    { broadcastId: expressA!.id, screenId: screenA!.id },
    { broadcastId: expressB!.id, screenId: screenB!.id },
  ]);

  const [jobA] = await db.insert(jobs).values({ clientId: A, type: "publish" }).returning();
  const [jobB] = await db.insert(jobs).values({ clientId: B, type: "publish" }).returning();
  const [jobSystem] = await db.insert(jobs).values({ clientId: null, type: "sync" }).returning();

  const [alertA] = await db
    .insert(alerts)
    .values({ clientId: A, type: "screen_offline", message: "Vitrine hors ligne" })
    .returning();
  const [alertB] = await db
    .insert(alerts)
    .values({ clientId: B, type: "screen_offline", message: "Comptoir hors ligne" })
    .returning();
  const [alertSystem] = await db
    .insert(alerts)
    .values({ clientId: null, type: "xibo_unreachable", message: "Xibo ne répond pas" })
    .returning();

  const [auditA] = await db
    .insert(auditLog)
    .values({ actorUserId: userA!.id, clientId: A, action: "test", targetType: "test" })
    .returning();
  const [auditB] = await db
    .insert(auditLog)
    .values({ actorUserId: userB!.id, clientId: B, action: "test", targetType: "test" })
    .returning();

  return {
    A,
    B,
    restaurantA: restaurantA!.id,
    restaurantB: restaurantB!.id,
    admin: admin!.id,
    userA: userA!.id,
    userB: userB!.id,
    screenA: screenA!.id,
    screenB: screenB!.id,
    screenFree: screenFree!.id,
    mediaA: mediaA!.id,
    mediaB: mediaB!.id,
    itemA: itemA!.id,
    itemB: itemB!.id,
    campaignA: campaignA!.id,
    campaignB: campaignB!.id,
    expressA: expressA!.id,
    expressB: expressB!.id,
    jobA: jobA!.id,
    jobB: jobB!.id,
    jobSystem: jobSystem!.id,
    alertA: alertA!.id,
    alertB: alertB!.id,
    alertSystem: alertSystem!.id,
    auditA: auditA!.id,
    auditB: auditB!.id,
  };
}

/**
 * Base PGlite en mémoire, migrée, avec le jeu de données de test.
 * `vierge` : la base part de zéro et toutes les migrations sont appliquées
 * (sans l'instantané des tests, T34).
 */
export async function createFixture(options: { vierge?: boolean } = {}): Promise<Fixture> {
  const handle = createDatabase("pglite:memory", { vierge: options.vierge === true });
  await handle.migrate();
  const ids = await insertFixture(handle);
  return {
    handle,
    data: createDataAccess(handle.db),
    ids,
    ctx: {
      admin: { userId: ids.admin, role: "admin", clientId: null },
      adminAsA: { userId: ids.admin, role: "admin", clientId: null, actingAsClientId: ids.A },
      a: { userId: ids.userA, role: "client", clientId: ids.A },
      b: { userId: ids.userB, role: "client", clientId: ids.B },
    },
  };
}
