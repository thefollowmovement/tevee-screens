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

/** Le premier sert aux campagnes et à la liste de l'écran ; 1 à 5 ne servent nulle part ; 6 à 11 : une diffusion express chacun. */
const MEDIA = ["Affiche fixe", "Photo un", "Photo deux", "Photo trois", "Photo quatre", "Photo cinq", "Flash un", "Flash deux", "Flash trois", "Flash quatre", "Flash cinq", "Flash fixe"];
const CAMPAIGNS = ["Promo un", "Promo deux", "Promo trois", "Promo quatre", "Promo cinq", "Promo partagée"];
/** Place des éléments dans la liste d'un écran. */
const POSITIONS = [0, 1, 2, 3];

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé : base PGlite uniquement.");
  const handle = createDatabase(url);
  try {
    const { db } = handle;
    const hash = await hashPassword(createAuth(db), DEMO_PASSWORD);
    const now = Date.now();
    const yesterday = new Date(now - 24 * 3_600_000);
    for (const [k, format] of ["ordinateur", "telephone"].entries()) {
      const id = (what: string) => `e2e-${what}-trois-appuis-${format}`;
      const mediaId = (n: number) => `0e2e0000-0000-4000-8000-00000000${1000 + k * 100 + n}`;
      const xibo = 81200 + k * 100;
      await db.transaction(async (tx) => {
        const clientId = id("client");
        await tx.insert(clients).values({ id: clientId, name: "Atelier Trois Appuis", city: "Lille" });
        for (const [r, name] of ["Nord", "Sud"].entries()) {
          await tx.insert(restaurants).values({ id: id(`restaurant-${r}`), clientId, name: `Atelier ${name}`, closingTime: "22:00" });
          await tx.insert(screens).values({
            id: id(`screen-${r}`),
            clientId,
            restaurantId: id(`restaurant-${r}`),
            name: `Pupitre ${name}`,
            xiboDisplayId: xibo + r * 10 + 1,
            xiboDisplayGroupId: xibo + r * 10 + 2,
            xiboPlaylistId: xibo + r * 10 + 3,
            xiboLayoutId: xibo + r * 10 + 4,
            xiboCampaignId: xibo + r * 10 + 5,
            online: true,
            mediaStatus: "up_to_date",
            lastSeenAt: new Date(now),
            // Sud : liste de quatre éléments déjà publiée, sans modification en attente.
            ...(r === 1 && {
              publishedAt: yesterday,
              publishedItems: POSITIONS.map((n) => ({ itemId: id(`item-1-${n}`), mediaId: mediaId(0), durationSeconds: 10, fromAt: null, toAt: null })),
            }),
          });
          await tx.insert(jobs).values({
            id: id(`job-${r}`),
            clientId,
            type: "prepare_screen",
            payload: { screenId: id(`screen-${r}`) },
            status: "succeeded",
            createdByRole: "admin",
            attempts: 1,
            createdAt: yesterday,
            finishedAt: yesterday,
          });
        }
        for (const [who, locale] of [["tout", "fr"], ["nord", "fr"], ["english", "en"]] as const) {
          const userId = id(`user-${who}`);
          const limited = who === "nord";
          await tx.insert(users).values({
            id: userId,
            email: `${who}.${format}@trois-appuis.example.com`,
            name: `Compte ${who}`,
            role: "client",
            clientId,
            locale,
            limitedToRestaurants: limited,
          });
          await storePasswordHash(tx, userId, hash);
          if (limited) await tx.insert(userRestaurants).values({ userId, restaurantId: id("restaurant-0"), clientId });
        }
        await tx.insert(media).values(
          MEDIA.map((name, n) => ({
            id: mediaId(n),
            xiboMediaId: xibo + 50 + n,
            clientId,
            name,
            type: "image" as const,
            sizeBytes: 420_000,
            mimeType: "image/png",
            width: 1920,
            height: 1080,
            createdAt: new Date(yesterday.getTime() - n * 60_000),
          })),
        );
        for (const [n, name] of CAMPAIGNS.entries()) {
          const campaignId = id(`campaign-${n}`);
          await tx.insert(campaigns).values({ id: campaignId, clientId, name, frequency: "daily", allDay: true, startDate: "2026-11-20", mode: "rotation" });
          await tx.insert(campaignMedia).values({ campaignId, mediaId: mediaId(0), position: 0 });
          for (const r of name === "Promo partagée" ? [0, 1] : [0]) await tx.insert(campaignScreens).values({ campaignId, screenId: id(`screen-${r}`) });
        }
        for (let n = 6; n < MEDIA.length; n++) {
          const broadcastId = id(`express-${n}`);
          await tx.insert(expressBroadcasts).values({
            id: broadcastId,
            clientId,
            mediaId: mediaId(n),
            startsAt: new Date(now - n * 60_000),
            endsAt: new Date(now + 12 * 3_600_000),
            status: "active",
          });
          await tx.insert(expressBroadcastScreens).values({ broadcastId, screenId: id("screen-0") });
        }
        await tx.insert(screenItems).values(
          [0, 1].flatMap((r) => POSITIONS.map((position) => ({ id: id(`item-${r}-${position}`), screenId: id(`screen-${r}`), mediaId: mediaId(0), position, durationSeconds: 10 }))),
        );
      });
    }
  } finally {
    await handle.close();
  }
  console.log("Clients « Atelier Trois Appuis » remplis (QA des fenêtres de confirmation).");
}

main().catch((error: unknown) => {
  console.error("Échec :", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
