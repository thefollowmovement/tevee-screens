// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : deux clients à part, « Le Double Zinc » (un par format
// d'écran, parce que les parcours changent leur état), pour les fenêtres de
// confirmation du commerçant (T55, e2e/confirmation-commercant.spec.ts).
//
// Contenu, par client : un écran préparé ; quatre campagnes en diffusion (la
// mise à jour de la dernière, « Dîner », a échoué ; e2e/double-clic-voisins, T57,
// a ses propres données depuis T127 : scripts/e2e-double-clic.ts) ;
// quatre visuels supprimables (dont un pas encore envoyé) et quatre visuels
// utilisés ; trois diffusions express en cours et une dont l'arrêt a
// échoué (« Réessayer l'arrêt »). Les parcours tournent sans worker.
// Identifiants : médias plage `…f…`, Xibo 81000 à 81199 (docs/decisions.md,
// T14q). Refuse toute base qui n'est pas PGlite.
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
  screens,
  users,
} from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";

const CLIENTS = [
  {
    client: "e2e-client-double-zinc-ordinateur",
    user: "e2e-user-double-zinc-ordinateur",
    email: "ordinateur@double-zinc.example.com",
    restaurant: "e2e-restaurant-double-zinc-ordinateur",
    screen: { id: "e2e-screen-double-zinc-ordinateur", xiboDisplayId: 81001, xiboDisplayGroupId: 81002, xiboPlaylistId: 81003, xiboLayoutId: 81004, xiboCampaignId: 81005 },
    job: "e2e-job-double-zinc-ordinateur",
    campaignJob: "e2e-job-double-zinc-ordinateur-campagne",
    campaign: "e2e-campaign-double-zinc-ordinateur",
    express: "e2e-express-double-zinc-ordinateur",
    media: [
      { id: "0e2e0000-0000-4000-8000-0000000000f0", xiboMediaId: 81010 },
      { id: "0e2e0000-0000-4000-8000-0000000000f1", xiboMediaId: 81011 },
      { id: "0e2e0000-0000-4000-8000-0000000000f2", xiboMediaId: 81012 },
      { id: "0e2e0000-0000-4000-8000-0000000000f3", xiboMediaId: 81013 },
      { id: "0e2e0000-0000-4000-8000-0000000000f4", xiboMediaId: null },
      { id: "0e2e0000-0000-4000-8000-0000000000f5", xiboMediaId: 81015 },
      { id: "0e2e0000-0000-4000-8000-0000000000f6", xiboMediaId: 81016 },
      { id: "0e2e0000-0000-4000-8000-0000000000f7", xiboMediaId: 81017 },
    ],
  },
  {
    client: "e2e-client-double-zinc-telephone",
    user: "e2e-user-double-zinc-telephone",
    email: "telephone@double-zinc.example.com",
    restaurant: "e2e-restaurant-double-zinc-telephone",
    screen: { id: "e2e-screen-double-zinc-telephone", xiboDisplayId: 81101, xiboDisplayGroupId: 81102, xiboPlaylistId: 81103, xiboLayoutId: 81104, xiboCampaignId: 81105 },
    job: "e2e-job-double-zinc-telephone",
    campaignJob: "e2e-job-double-zinc-telephone-campagne",
    campaign: "e2e-campaign-double-zinc-telephone",
    express: "e2e-express-double-zinc-telephone",
    media: [
      { id: "0e2e0000-0000-4000-8000-0000000000f8", xiboMediaId: 81110 },
      { id: "0e2e0000-0000-4000-8000-0000000000f9", xiboMediaId: 81111 },
      { id: "0e2e0000-0000-4000-8000-0000000000fa", xiboMediaId: 81112 },
      { id: "0e2e0000-0000-4000-8000-0000000000fb", xiboMediaId: 81113 },
      { id: "0e2e0000-0000-4000-8000-0000000000fc", xiboMediaId: null },
      { id: "0e2e0000-0000-4000-8000-0000000000fd", xiboMediaId: 81115 },
      { id: "0e2e0000-0000-4000-8000-0000000000fe", xiboMediaId: 81116 },
      { id: "0e2e0000-0000-4000-8000-0000000000ff", xiboMediaId: 81117 },
    ],
  },
] as const;

/**
 * Noms des médias, dans l'ordre de `media` ci-dessus. Le premier est utilisé
 * par les campagnes et l'arrêt en échec, les trois derniers par une diffusion
 * express chacun ; les autres ne servent nulle part (supprimables).
 */
const MEDIA_NAMES = ["Ardoise du jour", "Tarte maison", "Soupe du soir", "Plat unique", "Vin nouveau", "Café minute", "Cidre minute", "Crêpe minute"];
/** Médias des diffusions express ; la dernière est annulée, son retrait a échoué. */
const EXPRESS_MEDIA = [5, 6, 7, 0];
const CAMPAIGN_NAMES = ["Apéro", "Brunch", "Goûter", "Dîner"];

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé\u00a0: base PGlite uniquement.");
  const handle = createDatabase(url);
  try {
    const { db } = handle;
    const hash = await hashPassword(createAuth(db), DEMO_PASSWORD);
    const now = Date.now();
    const yesterday = new Date(now - 24 * 3_600_000);
    await db.transaction(async (tx) => {
      for (const c of CLIENTS) {
        await tx.insert(clients).values({ id: c.client, name: "Le Double Zinc", city: "Nantes" });
        await tx.insert(restaurants).values({ id: c.restaurant, clientId: c.client, name: "Le Double Zinc", closingTime: "22:00" });
        await tx.insert(users).values({ id: c.user, email: c.email, name: "Gérant du Double Zinc", role: "client", clientId: c.client });
        await storePasswordHash(tx, c.user, hash);
        await tx.insert(screens).values({
          ...c.screen,
          clientId: c.client,
          restaurantId: c.restaurant,
          name: "Comptoir",
          online: true,
          mediaStatus: "up_to_date",
          lastSeenAt: new Date(now),
        });
        await tx.insert(jobs).values({
          id: `${c.job}-preparation`,
          clientId: c.client,
          type: "prepare_screen",
          payload: { screenId: c.screen.id },
          status: "succeeded",
          createdByRole: "admin",
          attempts: 1,
          createdAt: yesterday,
          finishedAt: yesterday,
        });
        await tx.insert(media).values(
          c.media.map((m, i) => ({
            ...m,
            clientId: c.client,
            name: MEDIA_NAMES[i]!,
            type: "image" as const,
            sizeBytes: 420_000,
            mimeType: "image/png",
            width: 1920,
            height: 1080,
            // Même ordre à chaque lancement (la médiathèque montre le plus récent d'abord).
            createdAt: new Date(yesterday.getTime() - i * 60_000),
          })),
        );
        for (const [i, name] of CAMPAIGN_NAMES.entries()) {
          const id = `${c.campaign}-${i}`;
          await tx.insert(campaigns).values({ id, clientId: c.client, name, frequency: "daily", allDay: true, startDate: "2026-11-20", mode: "rotation" });
          await tx.insert(campaignMedia).values({ campaignId: id, mediaId: c.media[0].id, position: 0 });
          await tx.insert(campaignScreens).values({ campaignId: id, screenId: c.screen.id });
        }
        // « Dîner » : dernière mise à jour des écrans en échec (« Réessayer la mise à jour », T57).
        await tx.insert(jobs).values({
          id: c.campaignJob,
          clientId: c.client,
          type: "sync_campaign",
          payload: { campaignId: `${c.campaign}-3` },
          status: "failed",
          createdByRole: "client",
          attempts: 3,
          error: "Le serveur d'affichage ne répond pas.",
          createdAt: new Date(now - 300_000),
          finishedAt: new Date(now - 240_000),
        });
      }
    });
    // Diffusions express : trois en cours, une annulée dont le retrait a échoué.
    await db.transaction(async (tx) => {
      for (const c of CLIENTS) {
        for (const [i, mediaIndex] of EXPRESS_MEDIA.entries()) {
          const id = `${c.express}-${i}`;
          const stopping = mediaIndex === 0;
          await tx.insert(expressBroadcasts).values({
            id,
            clientId: c.client,
            mediaId: c.media[mediaIndex]!.id,
            startsAt: new Date(now - (10 + i) * 60_000),
            endsAt: new Date(now + 12 * 3_600_000),
            status: stopping ? "cancelled" : "active",
          });
          await tx.insert(expressBroadcastScreens).values({ broadcastId: id, screenId: c.screen.id });
          if (!stopping) continue;
          await tx.insert(jobs).values({
            id: `${c.job}-arret`,
            clientId: c.client,
            type: "sync_express",
            payload: { broadcastId: id },
            status: "failed",
            createdByRole: "client",
            attempts: 3,
            error: "Le serveur d'affichage ne répond pas.",
            createdAt: new Date(now - 300_000),
            finishedAt: new Date(now - 240_000),
          });
        }
      }
    });
  } finally {
    await handle.close();
  }
  console.log("Clients « Le Double Zinc » remplis (fenêtres de confirmation du commerçant).");
}

main().catch((error: unknown) => {
  console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
