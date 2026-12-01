// QA T14o — tests de bout en bout uniquement (lancé par playwright.config.ts
// après scripts/e2e-telephone.ts) : un client de démonstration aux NOMS TRÈS
// LONGS SANS ESPACE (nom du commerce, restaurants, écrans, médias, campagnes à
// la longueur maximale acceptée par les formulaires) avec PLUSIEURS diffusions
// express (une en cours, une à venir, une terminée, une annulée, une en échec)
// et deux campagnes en diffusion qui se chevauchent. Sert à
// e2e/qa-telephone-donnees.spec.ts (pas de débordement à 360 px, FR et EN).
//
// Client à part (« QA Noms longs ») : les autres parcours ne le voient pas.
// Deux comptes : qa-longs-fr@example.com (français) et
// qa-longs-en@example.com (anglais). Refuse toute base qui n'est pas PGlite.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createAuth } from "@/server/auth/better-auth";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { DEMO_PASSWORD } from "@/server/db/seed";
import {
  alerts,
  campaignMedia,
  campaignScreens,
  campaigns,
  clients,
  expressBroadcastScreens,
  expressBroadcasts,
  media,
  restaurants,
  screenItems,
  screens,
  users,
} from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";
import { getStorageDir, resolveInStorage } from "@/server/storage";
import { longWord, QA_LONG } from "../e2e/qa-noms-longs";
import { solidPng } from "./e2e-png";

const ID = {
  client: "e2e-client-qa-longs",
  userFr: "e2e-user-qa-longs-fr",
  userEn: "e2e-user-qa-longs-en",
  restaurantA: "e2e-restaurant-qa-longs-a",
  restaurantB: "e2e-restaurant-qa-longs-b",
  screenA: "e2e-screen-qa-longs-a",
  screenB: "e2e-screen-qa-longs-b",
  mediaA: "0e2e0000-0000-4000-8000-0000000000b1",
  mediaB: "0e2e0000-0000-4000-8000-0000000000b2",
  mediaC: "0e2e0000-0000-4000-8000-0000000000b3",
} as const;

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé : base PGlite uniquement.");

  const storage = getStorageDir();
  for (const id of [ID.mediaA, ID.mediaB, ID.mediaC]) {
    const full = resolveInStorage(storage, `media/${id}.png`);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, solidPng(32, 18, [0x23, 0x13, 0x1e]));
  }

  const handle = createDatabase(url);
  try {
    const { db } = handle;
    const hash = await hashPassword(createAuth(db), DEMO_PASSWORD);
    const now = new Date();
    const today = parisDayOf(now);
    const hour = 3_600_000;
    await db.transaction(async (tx) => {
      await tx.insert(clients).values({ id: ID.client, name: QA_LONG.client, city: "Lyon" });
      await tx.insert(restaurants).values([
        { id: ID.restaurantA, clientId: ID.client, name: QA_LONG.restaurantA, closingTime: "23:00" },
        { id: ID.restaurantB, clientId: ID.client, name: QA_LONG.restaurantB, closingTime: "02:00" },
      ]);
      await tx.insert(users).values([
        { id: ID.userFr, email: "qa-longs-fr@example.com", name: longWord("Gerant", 100), role: "client", clientId: ID.client },
        { id: ID.userEn, email: "qa-longs-en@example.com", name: longWord("Manager", 100), role: "client", clientId: ID.client, locale: "en" },
      ]);
      await storePasswordHash(tx, ID.userFr, hash);
      await storePasswordHash(tx, ID.userEn, hash);
      await tx.insert(media).values([
        { id: ID.mediaA, clientId: ID.client, name: QA_LONG.mediaA, type: "image", sizeBytes: 512_000, mimeType: "image/png", xiboMediaId: 9601, width: 1920, height: 1080 },
        { id: ID.mediaB, clientId: ID.client, name: QA_LONG.mediaB, type: "image", sizeBytes: 640_000, mimeType: "image/png", xiboMediaId: 9602, width: 1920, height: 1080 },
        { id: ID.mediaC, clientId: ID.client, name: QA_LONG.mediaC, type: "image", sizeBytes: 380_000, mimeType: "image/png", xiboMediaId: 9603, width: 1080, height: 1920 },
      ]);
      const itemsA = [
        { id: "e2e-item-qa-longs-1", mediaId: ID.mediaA, durationSeconds: 10 },
        { id: "e2e-item-qa-longs-2", mediaId: ID.mediaB, durationSeconds: 15 },
        { id: "e2e-item-qa-longs-3", mediaId: ID.mediaC, durationSeconds: 20 },
      ];
      const itemsB = [{ id: "e2e-item-qa-longs-4", mediaId: ID.mediaC, durationSeconds: 10 }];
      const published = (items: typeof itemsA) =>
        items.map((i) => ({ itemId: i.id, mediaId: i.mediaId, durationSeconds: i.durationSeconds, fromAt: null, toAt: null }));
      await tx.insert(screens).values([
        {
          id: ID.screenA,
          clientId: ID.client,
          restaurantId: ID.restaurantA,
          name: QA_LONG.screenA,
          xiboDisplayId: 9701,
          xiboDisplayGroupId: 9711,
          xiboPlaylistId: 9721,
          xiboLayoutId: 9731,
          xiboCampaignId: 9741,
          online: true,
          mediaStatus: "up_to_date",
          lastSeenAt: now,
          publishedItems: published(itemsA),
          publishedAt: new Date(now.getTime() - hour),
        },
        {
          id: ID.screenB,
          clientId: ID.client,
          restaurantId: ID.restaurantB,
          name: QA_LONG.screenB,
          xiboDisplayId: 9702,
          xiboDisplayGroupId: 9712,
          xiboPlaylistId: 9722,
          xiboLayoutId: 9732,
          xiboCampaignId: 9742,
          // Écran hors ligne : badge et message supplémentaires sur la carte.
          online: false,
          mediaStatus: "up_to_date",
          lastSeenAt: new Date(now.getTime() - 26 * hour),
          publishedItems: published(itemsB),
          publishedAt: new Date(now.getTime() - 2 * hour),
        },
      ]);
      await tx.insert(screenItems).values([
        ...itemsA.map((i, position) => ({ ...i, screenId: ID.screenA, position, xiboWidgetId: 9801 + position })),
        ...itemsB.map((i, position) => ({ ...i, screenId: ID.screenB, position, xiboWidgetId: 9811 + position })),
      ]);
      await tx.insert(campaigns).values([
        { id: "e2e-campaign-qa-longs-live", clientId: ID.client, name: QA_LONG.campaignLive, frequency: "daily", allDay: true, startDate: addDays(today, -10), mode: "rotation" },
        // Deuxième campagne en diffusion qui chevauche la première (tous les jours, 00:00 → 24:00).
        { id: "e2e-campaign-qa-longs-live2", clientId: ID.client, name: QA_LONG.campaignLive2, frequency: "daily", startTime: "00:00", endTime: "24:00", startDate: addDays(today, -3), endDate: addDays(today, 20), mode: "replace" },
        { id: "e2e-campaign-qa-longs-next", clientId: ID.client, name: QA_LONG.campaignNext, frequency: "weekdays", weekdays: [1, 2, 3, 4, 5, 6, 7], startTime: "19:00", endTime: "23:00", startDate: addDays(today, 30), endDate: addDays(today, 90), mode: "replace" },
        { id: "e2e-campaign-qa-longs-ended", clientId: ID.client, name: QA_LONG.campaignEnded, frequency: "daily", startTime: "11:00", endTime: "15:00", startDate: addDays(today, -60), endDate: addDays(today, -30), mode: "rotation" },
      ]);
      await tx.insert(campaignMedia).values([
        { campaignId: "e2e-campaign-qa-longs-live", mediaId: ID.mediaA, position: 0 },
        { campaignId: "e2e-campaign-qa-longs-live", mediaId: ID.mediaB, position: 1 },
        { campaignId: "e2e-campaign-qa-longs-live", mediaId: ID.mediaC, position: 2 },
        { campaignId: "e2e-campaign-qa-longs-live2", mediaId: ID.mediaB, position: 0 },
        { campaignId: "e2e-campaign-qa-longs-next", mediaId: ID.mediaC, position: 0 },
        { campaignId: "e2e-campaign-qa-longs-ended", mediaId: ID.mediaA, position: 0 },
      ]);
      await tx.insert(campaignScreens).values([
        { campaignId: "e2e-campaign-qa-longs-live", screenId: ID.screenA },
        { campaignId: "e2e-campaign-qa-longs-live", screenId: ID.screenB },
        { campaignId: "e2e-campaign-qa-longs-live2", screenId: ID.screenA },
        { campaignId: "e2e-campaign-qa-longs-next", screenId: ID.screenA },
        { campaignId: "e2e-campaign-qa-longs-next", screenId: ID.screenB },
        { campaignId: "e2e-campaign-qa-longs-ended", screenId: ID.screenB },
      ]);
      // Plusieurs diffusions express : en cours (2 écrans), à venir, terminée, annulée, en échec.
      const express = [
        { id: "e2e-express-qa-longs-live", mediaId: ID.mediaA, startsAt: new Date(now.getTime() - 600_000), endsAt: new Date(now.getTime() + 12 * hour), status: "active" as const, xiboEventId: 9901, screens: [ID.screenA, ID.screenB] },
        { id: "e2e-express-qa-longs-next", mediaId: ID.mediaB, startsAt: new Date(now.getTime() + 24 * hour), endsAt: new Date(now.getTime() + 30 * hour), status: "active" as const, xiboEventId: 9902, screens: [ID.screenB] },
        { id: "e2e-express-qa-longs-ended", mediaId: ID.mediaC, startsAt: new Date(now.getTime() - 30 * hour), endsAt: new Date(now.getTime() - 24 * hour), status: "ended" as const, xiboEventId: 9903, screens: [ID.screenA] },
        { id: "e2e-express-qa-longs-cancelled", mediaId: ID.mediaB, startsAt: new Date(now.getTime() - 20 * hour), endsAt: new Date(now.getTime() - 18 * hour), status: "cancelled" as const, xiboEventId: null, screens: [ID.screenA] },
        { id: "e2e-express-qa-longs-failed", mediaId: ID.mediaA, startsAt: new Date(now.getTime() - 5 * hour), endsAt: new Date(now.getTime() - 4 * hour), status: "failed" as const, xiboEventId: null, screens: [ID.screenB] },
      ];
      await tx.insert(expressBroadcasts).values(express.map((b) => ({ id: b.id, mediaId: b.mediaId, startsAt: b.startsAt, endsAt: b.endsAt, status: b.status, xiboEventId: b.xiboEventId, clientId: ID.client })));
      await tx.insert(expressBroadcastScreens).values(express.flatMap((b) => b.screens.map((screenId) => ({ broadcastId: b.id, screenId }))));
      await tx.insert(alerts).values({
        clientId: ID.client,
        type: "screen_offline",
        message: `Écran ${QA_LONG.screenB} hors ligne`,
        targetType: "screen",
        targetId: ID.screenB,
        details: { screenId: ID.screenB },
      });
    });
  } finally {
    await handle.close();
  }
  console.log("Client QA « noms longs » rempli (revue téléphone).");
}

main().catch((error: unknown) => {
  console.error("Échec :", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
