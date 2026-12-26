// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : client à part « Café du Double Clic », un par format
// d'écran, pour e2e/double-clic-voisins.spec.ts (T57, données à part depuis
// T127). Ce parcours se servait de l'« Atelier Trois Appuis » (écran de Sud) et
// de la campagne « Dîner » du « Double Zinc », que d'autres parcours modifient.
//
// Contenu, par client : un compte (en français), un restaurant, un écran préparé
// dont la liste de quatre éléments (tous « Affiche fixe ») est déjà publiée,
// sans modification en attente ; huit visuels prêts (« Ajouter » dans
// « Modifier l'écran » et dans le formulaire de campagne, qui en demande au
// moins sept) ; une campagne « Dîner » en diffusion sur l'écran, dont la
// dernière mise à jour a échoué (« Réessayer la mise à jour », puis « Pause /
// Reprendre » et « Dupliquer »). Les parcours tournent sans worker.
// Identifiants : médias `…-000000000080` à `…87` et `…88` à `…8f`, Xibo 81600
// à 81699 (docs/decisions.md, T14q et T127). Refuse toute base qui n'est pas PGlite.
import { createAuth } from "@/server/auth/better-auth";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { DEMO_PASSWORD } from "@/server/db/seed";
import { campaignMedia, campaignScreens, campaigns, clients, jobs, media, restaurants, screenItems, screens, users } from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";

/** Identifiants écrits tels quels : src/e2e-scripts.t14q.qa.test.ts les lit dans ce texte. */
const CLIENTS = [
  {
    client: "e2e-client-double-clic-ordinateur",
    restaurant: "e2e-restaurant-double-clic-ordinateur",
    user: { id: "e2e-user-double-clic-ordinateur", email: "ordinateur@double-clic.example.com" },
    screen: { id: "e2e-screen-double-clic-ordinateur", xiboDisplayId: 81601, xiboDisplayGroupId: 81602, xiboPlaylistId: 81603, xiboLayoutId: 81604, xiboCampaignId: 81605 },
    job: "e2e-job-double-clic-ordinateur",
    campaign: "e2e-campaign-double-clic-ordinateur",
    campaignJob: "e2e-job-double-clic-ordinateur-campagne",
    items: ["e2e-item-0-double-clic-ordinateur", "e2e-item-1-double-clic-ordinateur", "e2e-item-2-double-clic-ordinateur", "e2e-item-3-double-clic-ordinateur"],
    media: [
      { id: "0e2e0000-0000-4000-8000-000000000080", xiboMediaId: 81610 },
      { id: "0e2e0000-0000-4000-8000-000000000081", xiboMediaId: 81611 },
      { id: "0e2e0000-0000-4000-8000-000000000082", xiboMediaId: 81612 },
      { id: "0e2e0000-0000-4000-8000-000000000083", xiboMediaId: 81613 },
      { id: "0e2e0000-0000-4000-8000-000000000084", xiboMediaId: 81614 },
      { id: "0e2e0000-0000-4000-8000-000000000085", xiboMediaId: 81615 },
      { id: "0e2e0000-0000-4000-8000-000000000086", xiboMediaId: 81616 },
      { id: "0e2e0000-0000-4000-8000-000000000087", xiboMediaId: 81617 },
    ],
  },
  {
    client: "e2e-client-double-clic-telephone",
    restaurant: "e2e-restaurant-double-clic-telephone",
    user: { id: "e2e-user-double-clic-telephone", email: "telephone@double-clic.example.com" },
    screen: { id: "e2e-screen-double-clic-telephone", xiboDisplayId: 81651, xiboDisplayGroupId: 81652, xiboPlaylistId: 81653, xiboLayoutId: 81654, xiboCampaignId: 81655 },
    job: "e2e-job-double-clic-telephone",
    campaign: "e2e-campaign-double-clic-telephone",
    campaignJob: "e2e-job-double-clic-telephone-campagne",
    items: ["e2e-item-0-double-clic-telephone", "e2e-item-1-double-clic-telephone", "e2e-item-2-double-clic-telephone", "e2e-item-3-double-clic-telephone"],
    media: [
      { id: "0e2e0000-0000-4000-8000-000000000088", xiboMediaId: 81660 },
      { id: "0e2e0000-0000-4000-8000-000000000089", xiboMediaId: 81661 },
      { id: "0e2e0000-0000-4000-8000-00000000008a", xiboMediaId: 81662 },
      { id: "0e2e0000-0000-4000-8000-00000000008b", xiboMediaId: 81663 },
      { id: "0e2e0000-0000-4000-8000-00000000008c", xiboMediaId: 81664 },
      { id: "0e2e0000-0000-4000-8000-00000000008d", xiboMediaId: 81665 },
      { id: "0e2e0000-0000-4000-8000-00000000008e", xiboMediaId: 81666 },
      { id: "0e2e0000-0000-4000-8000-00000000008f", xiboMediaId: 81667 },
    ],
  },
] as const;

/** Noms des médias, dans l'ordre de `media` ci-dessus (la médiathèque montre le plus récent d'abord). Le premier sert à la liste de l'écran et à la campagne. */
const MEDIA_NAMES = ["Affiche fixe", "Photo un", "Photo deux", "Photo trois", "Photo quatre", "Photo cinq", "Photo six", "Photo sept"];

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
        await tx.insert(clients).values({ id: clientId, name: "Café du Double Clic", city: "Rennes" });
        await tx.insert(restaurants).values({ id: c.restaurant, clientId, name: "Café du Double Clic", closingTime: "22:00" });
        await tx.insert(users).values({ ...c.user, name: "Gérant du Double Clic", role: "client", clientId });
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
            // Même ordre à chaque lancement.
            createdAt: new Date(yesterday.getTime() - n * 60_000),
          })),
        );
        // Liste de quatre éléments déjà publiée, sans modification en attente.
        await tx.insert(screens).values({
          ...c.screen,
          clientId,
          restaurantId: c.restaurant,
          name: "Comptoir",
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
        await tx.insert(campaigns).values({ id: c.campaign, clientId, name: "Dîner", frequency: "daily", allDay: true, startDate: "2026-11-20", mode: "rotation" });
        await tx.insert(campaignMedia).values({ campaignId: c.campaign, mediaId: poster.id, position: 0 });
        await tx.insert(campaignScreens).values({ campaignId: c.campaign, screenId: c.screen.id });
        // Dernière mise à jour des écrans en échec (« Réessayer la mise à jour »).
        await tx.insert(jobs).values({
          id: c.campaignJob,
          clientId,
          type: "sync_campaign",
          payload: { campaignId: c.campaign },
          status: "failed",
          createdByRole: "client",
          attempts: 3,
          error: "Le serveur d'affichage ne répond pas.",
          createdAt: new Date(now - 300_000),
          finishedAt: new Date(now - 240_000),
        });
      });
    }
  } finally {
    await handle.close();
  }
  console.log("Clients « Café du Double Clic » remplis (doubles appuis, T57).");
}

main().catch((error: unknown) => {
  console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
