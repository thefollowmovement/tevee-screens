// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : client à part « Comptoir des Voisins », un par format
// d'écran, pour e2e/qa-double-clic-voisins.spec.ts (T75b). Ce parcours se servait
// de l'« Atelier Trois Appuis », que d'autres parcours modifient avant lui.
//
// Contenu, par client : un compte en anglais, un écran préparé dont la liste de
// quatre éléments est publiée, quatre visuels, une campagne « Promo partagée ».
// Identifiants : médias `…-000000001200` à `…1203` et `…1210` à `…1213`, Xibo
// 81400 à 81599 (docs/decisions.md, T14q). Refuse toute base qui n'est pas PGlite.
import { createAuth } from "@/server/auth/better-auth";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { DEMO_PASSWORD } from "@/server/db/seed";
import { campaignMedia, campaignScreens, campaigns, clients, jobs, media, restaurants, screenItems, screens, users } from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";

/** Identifiants écrits tels quels : src/e2e-scripts.t14q.qa.test.ts les lit dans ce texte. */
const CLIENTS = [
  {
    client: "e2e-client-voisins-ordinateur",
    restaurant: "e2e-restaurant-voisins-ordinateur",
    user: { id: "e2e-user-voisins-ordinateur", email: "english.ordinateur@voisins.example.com" },
    screen: { id: "e2e-screen-voisins-ordinateur", xiboDisplayId: 81401, xiboDisplayGroupId: 81402, xiboPlaylistId: 81403, xiboLayoutId: 81404, xiboCampaignId: 81405 },
    job: "e2e-job-voisins-ordinateur",
    campaign: "e2e-campaign-voisins-ordinateur",
    items: ["e2e-item-0-voisins-ordinateur", "e2e-item-1-voisins-ordinateur", "e2e-item-2-voisins-ordinateur", "e2e-item-3-voisins-ordinateur"],
    media: [
      { id: "0e2e0000-0000-4000-8000-000000001200", xiboMediaId: 81450 },
      { id: "0e2e0000-0000-4000-8000-000000001201", xiboMediaId: 81451 },
      { id: "0e2e0000-0000-4000-8000-000000001202", xiboMediaId: 81452 },
      { id: "0e2e0000-0000-4000-8000-000000001203", xiboMediaId: 81453 },
    ],
  },
  {
    client: "e2e-client-voisins-telephone",
    restaurant: "e2e-restaurant-voisins-telephone",
    user: { id: "e2e-user-voisins-telephone", email: "english.telephone@voisins.example.com" },
    screen: { id: "e2e-screen-voisins-telephone", xiboDisplayId: 81501, xiboDisplayGroupId: 81502, xiboPlaylistId: 81503, xiboLayoutId: 81504, xiboCampaignId: 81505 },
    job: "e2e-job-voisins-telephone",
    campaign: "e2e-campaign-voisins-telephone",
    items: ["e2e-item-0-voisins-telephone", "e2e-item-1-voisins-telephone", "e2e-item-2-voisins-telephone", "e2e-item-3-voisins-telephone"],
    media: [
      { id: "0e2e0000-0000-4000-8000-000000001210", xiboMediaId: 81550 },
      { id: "0e2e0000-0000-4000-8000-000000001211", xiboMediaId: 81551 },
      { id: "0e2e0000-0000-4000-8000-000000001212", xiboMediaId: 81552 },
      { id: "0e2e0000-0000-4000-8000-000000001213", xiboMediaId: 81553 },
    ],
  },
] as const;

const MEDIA_NAMES = ["Affiche fixe", "Photo un", "Photo deux", "Photo trois"];

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé\u00a0: base PGlite uniquement.");
  const handle = createDatabase(url);
  try {
    const { db } = handle;
    const hash = await hashPassword(createAuth(db), DEMO_PASSWORD);
    const now = Date.now();
    const yesterday = new Date(now - 24 * 3_600_000);
    for (const c of CLIENTS) {
      const clientId = c.client;
      const [poster] = c.media;
      await db.transaction(async (tx) => {
        await tx.insert(clients).values({ id: clientId, name: "Comptoir des Voisins", city: "Lille" });
        await tx.insert(restaurants).values({ id: c.restaurant, clientId, name: "Comptoir des Voisins", closingTime: "22:00" });
        await tx.insert(users).values({ ...c.user, name: "Compte english", locale: "en", role: "client", clientId });
        await storePasswordHash(tx, c.user.id, hash);
        await tx.insert(media).values(
          c.media.map((m, n) => ({
            ...m,
            clientId,
            name: MEDIA_NAMES[n]!,
            type: "image" as const,
            sizeBytes: 420_000,
            mimeType: "image/png",
            width: 1920,
            height: 1080,
            createdAt: new Date(yesterday.getTime() - n * 60_000),
          })),
        );
        await tx.insert(screens).values({
          ...c.screen,
          clientId,
          restaurantId: c.restaurant,
          name: "Pupitre",
          online: true,
          mediaStatus: "up_to_date",
          lastSeenAt: new Date(now),
          publishedAt: yesterday,
          publishedItems: c.items.map((itemId) => ({ itemId, mediaId: poster.id, durationSeconds: 10, fromAt: null, toAt: null })),
        });
        await tx.insert(screenItems).values(c.items.map((id, position) => ({ id, screenId: c.screen.id, mediaId: poster.id, position, durationSeconds: 10 })));
        await tx.insert(jobs).values({
          id: c.job,
          clientId,
          type: "prepare_screen",
          payload: { screenId: c.screen.id },
          status: "succeeded",
          createdByRole: "admin",
          attempts: 1,
          createdAt: yesterday,
          finishedAt: yesterday,
        });
        await tx.insert(campaigns).values({ id: c.campaign, clientId, name: "Promo partagée", frequency: "daily", allDay: true, startDate: "2026-11-20", mode: "rotation" });
        await tx.insert(campaignMedia).values({ campaignId: c.campaign, mediaId: poster.id, position: 0 });
        await tx.insert(campaignScreens).values({ campaignId: c.campaign, screenId: c.screen.id });
      });
    }
  } finally {
    await handle.close();
  }
  console.log("Clients « Comptoir des Voisins » remplis (appuis rapides, en anglais).");
}

main().catch((error: unknown) => {
  console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
