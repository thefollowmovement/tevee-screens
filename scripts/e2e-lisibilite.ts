// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : client à part « Le Grand Comptoir » pour
// e2e/lisibilite.t74.spec.ts. Un écran avec UNE modification pas encore publiée
// (barre du bas à 390 px) et deux campagnes aux noms longs qui se chevauchent
// tous les jours, de 11:00 à 15:00 (grille du planning à 1280 px). Deux comptes :
// un en français, un en anglais. Refuse toute base qui n'est pas PGlite.
import { createAuth } from "@/server/auth/better-auth";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { DEMO_PASSWORD } from "@/server/db/seed";
import { campaignMedia, campaignScreens, campaigns, clients, media, restaurants, screenItems, screens, users } from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";

const CLIENT = "e2e-client-grand-comptoir";
const RESTAURANT = "e2e-restaurant-grand-comptoir";
const SCREEN = "e2e-screen-grand-comptoir";
const MEDIA = "0e2e0000-0000-4000-8000-000000000091";
const ITEM = "e2e-item-grand-comptoir-1";
const LUNCH = "e2e-campaign-grand-comptoir-midi";
const PARTY = "e2e-campaign-grand-comptoir-fete";
const USERS = [
  { id: "e2e-user-grand-comptoir-fr", email: "gerant@grandcomptoir.example.com", locale: "fr" as const },
  { id: "e2e-user-grand-comptoir-en", email: "manager@grandcomptoir.example.com", locale: "en" as const },
];

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé\u00a0: base PGlite uniquement.");
  const handle = createDatabase(url);
  try {
    const { db } = handle;
    const hash = await hashPassword(createAuth(db), DEMO_PASSWORD);
    const now = new Date();
    const startDate = addDays(parisDayOf(now), -10);
    await db.transaction(async (tx) => {
      await tx.insert(clients).values({ id: CLIENT, name: "Le Grand Comptoir", city: "Nantes" });
      await tx.insert(restaurants).values({ id: RESTAURANT, clientId: CLIENT, name: "Le Grand Comptoir", closingTime: "23:00" });
      for (const u of USERS) {
        await tx.insert(users).values({ ...u, name: "Grand Comptoir", role: "client", clientId: CLIENT });
        await storePasswordHash(tx, u.id, hash);
      }
      await tx.insert(media).values({
        id: MEDIA, clientId: CLIENT, name: "Carte d'hiver", type: "image", sizeBytes: 512_000, mimeType: "image/png", xiboMediaId: 84001, width: 1920, height: 1080,
      });
      // Publié à 10 s, réglé à 20 s depuis : une modification à publier.
      await tx.insert(screens).values({
        id: SCREEN, clientId: CLIENT, restaurantId: RESTAURANT, name: "Grande salle",
        xiboDisplayId: 84002, xiboDisplayGroupId: 84003, xiboPlaylistId: 84004, xiboLayoutId: 84005, xiboCampaignId: 84006,
        online: true, mediaStatus: "up_to_date", lastSeenAt: now, publishedAt: new Date(now.getTime() - 3_600_000),
        publishedItems: [{ itemId: ITEM, mediaId: MEDIA, durationSeconds: 10, fromAt: null, toAt: null }],
      });
      await tx.insert(screenItems).values({ id: ITEM, screenId: SCREEN, mediaId: MEDIA, position: 0, durationSeconds: 20, xiboWidgetId: 84007 });
      const base = { clientId: CLIENT, frequency: "daily" as const, startDate, mode: "replace" as const };
      await tx.insert(campaigns).values([
        { ...base, id: LUNCH, name: "Formule déjeuner de l'hiver avec café gourmand offert", startTime: "11:00", endTime: "14:00" },
        { ...base, id: PARTY, name: "Grande soirée anniversaire et concert acoustique", startTime: "12:00", endTime: "15:00" },
      ]);
      await tx.insert(campaignMedia).values([LUNCH, PARTY].map((campaignId) => ({ campaignId, mediaId: MEDIA, position: 0 })));
      await tx.insert(campaignScreens).values([LUNCH, PARTY].map((campaignId) => ({ campaignId, screenId: SCREEN })));
    });
  } finally {
    await handle.close();
  }
  console.log("Client de démonstration « Le Grand Comptoir » rempli (lisibilité).");
}

main().catch((error: unknown) => {
  console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
