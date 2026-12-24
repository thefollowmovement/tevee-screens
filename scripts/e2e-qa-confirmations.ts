// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : deux clients à part, « Atelier Trois Appuis » (un par
// format d'écran, les parcours changent leur état), pour la QA de T55
// (e2e/qa-confirmation-commercant.spec.ts).
//
// Contenu, par client : deux restaurants (Nord, Sud) et un écran préparé dans
// chacun ; trois comptes (tout le client ; gérant de Nord seulement ; tout le
// client en anglais) ; cinq campagnes sur Nord et une sur Nord + Sud ; cinq
// visuels qui ne servent nulle part ; six diffusions express en cours sur
// Nord ; quatre éléments dans la liste de chaque écran, jamais publiés
// (Nord) ou déjà publiés (Sud).
// Identifiants : médias `…-000000001000` à `…1011` et `…1100` à `…1111`, Xibo
// 81200 à 81399 (docs/decisions.md, T14q). Refuse toute base qui n'est pas PGlite.
import { createAuth } from "@/server/auth/better-auth";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { DEMO_PASSWORD } from "@/server/db/seed";
import {
  campaignMedia,
  campaignScreens,
  campaigns,
  clients,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";

/** Tous les identifiants sont écrits tels quels : src/e2e-scripts.t14q.qa.test.ts les lit dans ce texte pour repérer ceux repris par un autre script. */
const CLIENTS = [
  {
    client: "e2e-client-trois-appuis-ordinateur",
    places: [
      {
        name: "Nord",
        restaurant: "e2e-restaurant-0-trois-appuis-ordinateur",
        screen: { id: "e2e-screen-0-trois-appuis-ordinateur", xiboDisplayId: 81201, xiboDisplayGroupId: 81202, xiboPlaylistId: 81203, xiboLayoutId: 81204, xiboCampaignId: 81205 },
        job: "e2e-job-0-trois-appuis-ordinateur",
        items: [
          "e2e-item-0-0-trois-appuis-ordinateur",
          "e2e-item-0-1-trois-appuis-ordinateur",
          "e2e-item-0-2-trois-appuis-ordinateur",
          "e2e-item-0-3-trois-appuis-ordinateur",
        ],
      },
      {
        name: "Sud",
        restaurant: "e2e-restaurant-1-trois-appuis-ordinateur",
        screen: { id: "e2e-screen-1-trois-appuis-ordinateur", xiboDisplayId: 81211, xiboDisplayGroupId: 81212, xiboPlaylistId: 81213, xiboLayoutId: 81214, xiboCampaignId: 81215 },
        job: "e2e-job-1-trois-appuis-ordinateur",
        items: [
          "e2e-item-1-0-trois-appuis-ordinateur",
          "e2e-item-1-1-trois-appuis-ordinateur",
          "e2e-item-1-2-trois-appuis-ordinateur",
          "e2e-item-1-3-trois-appuis-ordinateur",
        ],
      },
    ],
    users: [
      { id: "e2e-user-tout-trois-appuis-ordinateur", email: "tout.ordinateur@trois-appuis.example.com", name: "Compte tout", locale: "fr", limitedToRestaurants: false },
      { id: "e2e-user-nord-trois-appuis-ordinateur", email: "nord.ordinateur@trois-appuis.example.com", name: "Compte nord", locale: "fr", limitedToRestaurants: true },
      { id: "e2e-user-english-trois-appuis-ordinateur", email: "english.ordinateur@trois-appuis.example.com", name: "Compte english", locale: "en", limitedToRestaurants: false },
    ],
    media: [
      { id: "0e2e0000-0000-4000-8000-000000001000", xiboMediaId: 81250 },
      { id: "0e2e0000-0000-4000-8000-000000001001", xiboMediaId: 81251 },
      { id: "0e2e0000-0000-4000-8000-000000001002", xiboMediaId: 81252 },
      { id: "0e2e0000-0000-4000-8000-000000001003", xiboMediaId: 81253 },
      { id: "0e2e0000-0000-4000-8000-000000001004", xiboMediaId: 81254 },
      { id: "0e2e0000-0000-4000-8000-000000001005", xiboMediaId: 81255 },
      { id: "0e2e0000-0000-4000-8000-000000001006", xiboMediaId: 81256 },
      { id: "0e2e0000-0000-4000-8000-000000001007", xiboMediaId: 81257 },
      { id: "0e2e0000-0000-4000-8000-000000001008", xiboMediaId: 81258 },
      { id: "0e2e0000-0000-4000-8000-000000001009", xiboMediaId: 81259 },
      { id: "0e2e0000-0000-4000-8000-000000001010", xiboMediaId: 81260 },
      { id: "0e2e0000-0000-4000-8000-000000001011", xiboMediaId: 81261 },
    ],
    campaigns: [
      "e2e-campaign-0-trois-appuis-ordinateur",
      "e2e-campaign-1-trois-appuis-ordinateur",
      "e2e-campaign-2-trois-appuis-ordinateur",
      "e2e-campaign-3-trois-appuis-ordinateur",
      "e2e-campaign-4-trois-appuis-ordinateur",
      "e2e-campaign-5-trois-appuis-ordinateur",
    ],
    express: [
      { id: "e2e-express-6-trois-appuis-ordinateur", media: 6 },
      { id: "e2e-express-7-trois-appuis-ordinateur", media: 7 },
      { id: "e2e-express-8-trois-appuis-ordinateur", media: 8 },
      { id: "e2e-express-9-trois-appuis-ordinateur", media: 9 },
      { id: "e2e-express-10-trois-appuis-ordinateur", media: 10 },
      { id: "e2e-express-11-trois-appuis-ordinateur", media: 11 },
    ],
  },
  {
    client: "e2e-client-trois-appuis-telephone",
    places: [
      {
        name: "Nord",
        restaurant: "e2e-restaurant-0-trois-appuis-telephone",
        screen: { id: "e2e-screen-0-trois-appuis-telephone", xiboDisplayId: 81301, xiboDisplayGroupId: 81302, xiboPlaylistId: 81303, xiboLayoutId: 81304, xiboCampaignId: 81305 },
        job: "e2e-job-0-trois-appuis-telephone",
        items: [
          "e2e-item-0-0-trois-appuis-telephone",
          "e2e-item-0-1-trois-appuis-telephone",
          "e2e-item-0-2-trois-appuis-telephone",
          "e2e-item-0-3-trois-appuis-telephone",
        ],
      },
      {
        name: "Sud",
        restaurant: "e2e-restaurant-1-trois-appuis-telephone",
        screen: { id: "e2e-screen-1-trois-appuis-telephone", xiboDisplayId: 81311, xiboDisplayGroupId: 81312, xiboPlaylistId: 81313, xiboLayoutId: 81314, xiboCampaignId: 81315 },
        job: "e2e-job-1-trois-appuis-telephone",
        items: [
          "e2e-item-1-0-trois-appuis-telephone",
          "e2e-item-1-1-trois-appuis-telephone",
          "e2e-item-1-2-trois-appuis-telephone",
          "e2e-item-1-3-trois-appuis-telephone",
        ],
      },
    ],
    users: [
      { id: "e2e-user-tout-trois-appuis-telephone", email: "tout.telephone@trois-appuis.example.com", name: "Compte tout", locale: "fr", limitedToRestaurants: false },
      { id: "e2e-user-nord-trois-appuis-telephone", email: "nord.telephone@trois-appuis.example.com", name: "Compte nord", locale: "fr", limitedToRestaurants: true },
      { id: "e2e-user-english-trois-appuis-telephone", email: "english.telephone@trois-appuis.example.com", name: "Compte english", locale: "en", limitedToRestaurants: false },
    ],
    media: [
      { id: "0e2e0000-0000-4000-8000-000000001100", xiboMediaId: 81350 },
      { id: "0e2e0000-0000-4000-8000-000000001101", xiboMediaId: 81351 },
      { id: "0e2e0000-0000-4000-8000-000000001102", xiboMediaId: 81352 },
      { id: "0e2e0000-0000-4000-8000-000000001103", xiboMediaId: 81353 },
      { id: "0e2e0000-0000-4000-8000-000000001104", xiboMediaId: 81354 },
      { id: "0e2e0000-0000-4000-8000-000000001105", xiboMediaId: 81355 },
      { id: "0e2e0000-0000-4000-8000-000000001106", xiboMediaId: 81356 },
      { id: "0e2e0000-0000-4000-8000-000000001107", xiboMediaId: 81357 },
      { id: "0e2e0000-0000-4000-8000-000000001108", xiboMediaId: 81358 },
      { id: "0e2e0000-0000-4000-8000-000000001109", xiboMediaId: 81359 },
      { id: "0e2e0000-0000-4000-8000-000000001110", xiboMediaId: 81360 },
      { id: "0e2e0000-0000-4000-8000-000000001111", xiboMediaId: 81361 },
    ],
    campaigns: [
      "e2e-campaign-0-trois-appuis-telephone",
      "e2e-campaign-1-trois-appuis-telephone",
      "e2e-campaign-2-trois-appuis-telephone",
      "e2e-campaign-3-trois-appuis-telephone",
      "e2e-campaign-4-trois-appuis-telephone",
      "e2e-campaign-5-trois-appuis-telephone",
    ],
    express: [
      { id: "e2e-express-6-trois-appuis-telephone", media: 6 },
      { id: "e2e-express-7-trois-appuis-telephone", media: 7 },
      { id: "e2e-express-8-trois-appuis-telephone", media: 8 },
      { id: "e2e-express-9-trois-appuis-telephone", media: 9 },
      { id: "e2e-express-10-trois-appuis-telephone", media: 10 },
      { id: "e2e-express-11-trois-appuis-telephone", media: 11 },
    ],
  },
] as const;

/** Noms des médias, dans l'ordre de `media` ci-dessus. Le premier sert aux campagnes et à la liste de l'écran ; 1 à 5 ne servent nulle part ; 6 à 11 : une diffusion express chacun. */
const MEDIA_NAMES = ["Affiche fixe", "Photo un", "Photo deux", "Photo trois", "Photo quatre", "Photo cinq", "Flash un", "Flash deux", "Flash trois", "Flash quatre", "Flash cinq", "Flash fixe"];
/** Noms des campagnes, dans l'ordre de `campaigns` ci-dessus. */
const CAMPAIGN_NAMES = ["Promo un", "Promo deux", "Promo trois", "Promo quatre", "Promo cinq", "Promo partagée"];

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
      await db.transaction(async (tx) => {
        const clientId = c.client;
        await tx.insert(clients).values({ id: clientId, name: "Atelier Trois Appuis", city: "Lille" });
        for (const place of c.places) {
          await tx.insert(restaurants).values({ id: place.restaurant, clientId, name: `Atelier ${place.name}`, closingTime: "22:00" });
          await tx.insert(screens).values({
            ...place.screen,
            clientId,
            restaurantId: place.restaurant,
            name: `Pupitre ${place.name}`,
            online: true,
            mediaStatus: "up_to_date",
            lastSeenAt: new Date(now),
            // Sud : liste de quatre éléments déjà publiée, sans modification en attente.
            ...(place.name === "Sud" && {
              publishedAt: yesterday,
              publishedItems: place.items.map((itemId) => ({ itemId, mediaId: c.media[0].id, durationSeconds: 10, fromAt: null, toAt: null })),
            }),
          });
          await tx.insert(jobs).values({
            id: place.job,
            clientId,
            type: "prepare_screen",
            payload: { screenId: place.screen.id },
            status: "succeeded",
            createdByRole: "admin",
            attempts: 1,
            createdAt: yesterday,
            finishedAt: yesterday,
          });
        }
        for (const user of c.users) {
          await tx.insert(users).values({ ...user, role: "client", clientId });
          await storePasswordHash(tx, user.id, hash);
          // Gérant de Nord seulement.
          if (user.limitedToRestaurants) await tx.insert(userRestaurants).values({ userId: user.id, restaurantId: c.places[0].restaurant, clientId });
        }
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
        for (const [n, campaignId] of c.campaigns.entries()) {
          const name = CAMPAIGN_NAMES[n]!;
          await tx.insert(campaigns).values({ id: campaignId, clientId, name, frequency: "daily", allDay: true, startDate: "2026-11-20", mode: "rotation" });
          await tx.insert(campaignMedia).values({ campaignId, mediaId: c.media[0].id, position: 0 });
          const places = name === "Promo partagée" ? c.places : [c.places[0]];
          for (const place of places) await tx.insert(campaignScreens).values({ campaignId, screenId: place.screen.id });
        }
        for (const broadcast of c.express) {
          await tx.insert(expressBroadcasts).values({
            id: broadcast.id,
            clientId,
            mediaId: c.media[broadcast.media].id,
            startsAt: new Date(now - broadcast.media * 60_000),
            endsAt: new Date(now + 12 * 3_600_000),
            status: "active",
          });
          await tx.insert(expressBroadcastScreens).values({ broadcastId: broadcast.id, screenId: c.places[0].screen.id });
        }
        await tx.insert(screenItems).values(
          c.places.flatMap((place) => place.items.map((id, position) => ({ id, screenId: place.screen.id, mediaId: c.media[0].id, position, durationSeconds: 10 }))),
        );
      });
    }
  } finally {
    await handle.close();
  }
  console.log("Clients « Atelier Trois Appuis » remplis (QA des fenêtres de confirmation).");
}

main().catch((error: unknown) => {
  console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
