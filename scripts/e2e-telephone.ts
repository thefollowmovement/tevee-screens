// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : un client de démonstration « bien rempli » pour la revue
// téléphone avec données (T14o, e2e/telephone-donnees.spec.ts), comme si le
// worker avait déjà tout envoyé : écrans préparés avec du contenu publié,
// médias prêts (images sur le disque), une campagne en diffusion, une
// programmée, une terminée, une diffusion express en cours, une alerte.
//
// Client à part (« Le Petit Zinc ») : les autres parcours, qui partent des
// données de démonstration, ne voient rien de tout ça. Deux comptes : un en
// français, un en anglais. Refuse toute base qui n'est pas PGlite.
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
import { solidPng } from "./e2e-png";

const TEL = {
  client: "e2e-client-petit-zinc",
  userFr: "e2e-user-petit-zinc-fr",
  userEn: "e2e-user-petit-zinc-en",
  restaurantGare: "e2e-restaurant-petit-zinc-gare",
  restaurantPort: "e2e-restaurant-petit-zinc-port",
  screenComptoir: "e2e-screen-petit-zinc-comptoir",
  screenSalle: "e2e-screen-petit-zinc-salle",
  mediaMenu: "0e2e0000-0000-4000-8000-0000000000a1",
  mediaPlat: "0e2e0000-0000-4000-8000-0000000000a2",
  mediaDessert: "0e2e0000-0000-4000-8000-0000000000a3",
  campaignLive: "e2e-campaign-petit-zinc-live",
  campaignNext: "e2e-campaign-petit-zinc-next",
  campaignEnded: "e2e-campaign-petit-zinc-ended",
  express: "e2e-express-petit-zinc",
} as const;

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé\u00a0: base PGlite uniquement.");

  // Images des médias, comme après un envoi réussi (aperçu = fichier d'origine).
  const storage = getStorageDir();
  const files: [string, [number, number, number]][] = [
    [TEL.mediaMenu, [0xff, 0x48, 0x8b]],
    [TEL.mediaPlat, [0x23, 0x13, 0x1e]],
    [TEL.mediaDessert, [0xfb, 0xf4, 0xe8]],
  ];
  for (const [id, color] of files) {
    const full = resolveInStorage(storage, `media/${id}.png`);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, solidPng(32, 18, color));
  }

  const handle = createDatabase(url);
  try {
    const { db } = handle;
    const hash = await hashPassword(createAuth(db), DEMO_PASSWORD);
    const now = new Date();
    const today = parisDayOf(now);
    await db.transaction(async (tx) => {
      await tx.insert(clients).values({ id: TEL.client, name: "Le Petit Zinc", city: "Lyon" });
      await tx.insert(restaurants).values([
        { id: TEL.restaurantGare, clientId: TEL.client, name: "Le Petit Zinc Gare", closingTime: "23:00" },
        { id: TEL.restaurantPort, clientId: TEL.client, name: "Le Petit Zinc Port", closingTime: "01:00" },
      ]);
      await tx.insert(users).values([
        { id: TEL.userFr, email: "gerant@petitzinc.example.com", name: "Gérant du Petit Zinc", role: "client", clientId: TEL.client },
        {
          id: TEL.userEn,
          email: "manager@petitzinc.example.com",
          name: "Petit Zinc manager",
          role: "client",
          clientId: TEL.client,
          locale: "en",
        },
      ]);
      await storePasswordHash(tx, TEL.userFr, hash);
      await storePasswordHash(tx, TEL.userEn, hash);
      await tx.insert(media).values([
        { id: TEL.mediaMenu, clientId: TEL.client, name: "Menu du jour", type: "image", sizeBytes: 512_000, mimeType: "image/png", xiboMediaId: 9101, width: 1920, height: 1080 },
        { id: TEL.mediaPlat, clientId: TEL.client, name: "Plat signature", type: "image", sizeBytes: 640_000, mimeType: "image/png", xiboMediaId: 9102, width: 1920, height: 1080 },
        { id: TEL.mediaDessert, clientId: TEL.client, name: "Dessert maison", type: "image", sizeBytes: 380_000, mimeType: "image/png", xiboMediaId: 9103, width: 1920, height: 1080 },
      ]);
      const published = (items: { id: string; mediaId: string; durationSeconds: number }[]) =>
        items.map((i) => ({ itemId: i.id, mediaId: i.mediaId, durationSeconds: i.durationSeconds, fromAt: null, toAt: null }));
      const comptoirItems = [
        { id: "e2e-item-petit-zinc-1", mediaId: TEL.mediaMenu, durationSeconds: 10, xiboWidgetId: 9301 },
        { id: "e2e-item-petit-zinc-2", mediaId: TEL.mediaPlat, durationSeconds: 15, xiboWidgetId: 9302 },
      ];
      await tx.insert(screens).values([
        {
          id: TEL.screenComptoir,
          clientId: TEL.client,
          restaurantId: TEL.restaurantGare,
          name: "Comptoir",
          xiboDisplayId: 9201,
          xiboDisplayGroupId: 9211,
          xiboPlaylistId: 9221,
          xiboLayoutId: 9231,
          xiboCampaignId: 9241,
          online: true,
          mediaStatus: "up_to_date",
          lastSeenAt: now,
          publishedItems: published(comptoirItems),
          publishedAt: new Date(now.getTime() - 3_600_000),
        },
        {
          id: TEL.screenSalle,
          clientId: TEL.client,
          restaurantId: TEL.restaurantPort,
          name: "Salle",
          xiboDisplayId: 9202,
          xiboDisplayGroupId: 9212,
          xiboPlaylistId: 9222,
          xiboLayoutId: 9232,
          xiboCampaignId: 9242,
          online: true,
          mediaStatus: "up_to_date",
          lastSeenAt: now,
          publishedItems: published([{ id: "e2e-item-petit-zinc-3", mediaId: TEL.mediaDessert, durationSeconds: 10 }]),
          publishedAt: new Date(now.getTime() - 3_600_000),
        },
      ]);
      await tx.insert(screenItems).values([
        ...comptoirItems.map((i, position) => ({ ...i, screenId: TEL.screenComptoir, position })),
        { id: "e2e-item-petit-zinc-3", screenId: TEL.screenSalle, mediaId: TEL.mediaDessert, position: 0, durationSeconds: 10, xiboWidgetId: 9303 },
      ]);
      await tx.insert(campaigns).values([
        // En diffusion : tous les jours, toute la journée, depuis 10 jours.
        { id: TEL.campaignLive, clientId: TEL.client, name: "Formule midi", frequency: "daily", allDay: true, startDate: addDays(today, -10), mode: "rotation" },
        // Programmée : commence dans un mois, le week-end en soirée.
        {
          id: TEL.campaignNext,
          clientId: TEL.client,
          name: "Soirées jazz",
          frequency: "weekdays",
          weekdays: [5, 6],
          startTime: "19:00",
          endTime: "23:00",
          startDate: addDays(today, 30),
          endDate: addDays(today, 90),
          mode: "replace",
        },
        // Terminée : le mois dernier.
        { id: TEL.campaignEnded, clientId: TEL.client, name: "Fête des vendanges", frequency: "daily", startTime: "11:00", endTime: "15:00", startDate: addDays(today, -60), endDate: addDays(today, -30), mode: "rotation" },
      ]);
      await tx.insert(campaignMedia).values([
        { campaignId: TEL.campaignLive, mediaId: TEL.mediaPlat, position: 0 },
        { campaignId: TEL.campaignNext, mediaId: TEL.mediaDessert, position: 0 },
        { campaignId: TEL.campaignEnded, mediaId: TEL.mediaMenu, position: 0 },
      ]);
      await tx.insert(campaignScreens).values([
        { campaignId: TEL.campaignLive, screenId: TEL.screenComptoir },
        { campaignId: TEL.campaignLive, screenId: TEL.screenSalle },
        { campaignId: TEL.campaignNext, screenId: TEL.screenSalle },
        { campaignId: TEL.campaignEnded, screenId: TEL.screenComptoir },
      ]);
      // Diffusion express en cours sur « Comptoir » : commencée il y a 10 minutes, pour 12 heures.
      await tx.insert(expressBroadcasts).values({
        id: TEL.express,
        clientId: TEL.client,
        mediaId: TEL.mediaMenu,
        startsAt: new Date(now.getTime() - 10 * 60_000),
        endsAt: new Date(now.getTime() + 12 * 3_600_000),
        status: "active",
        xiboEventId: 9401,
      });
      await tx.insert(expressBroadcastScreens).values({ broadcastId: TEL.express, screenId: TEL.screenComptoir });
      await tx.insert(alerts).values({
        clientId: TEL.client,
        type: "job_failed",
        // Ancien format du message (avant T42, nom interne de tâche) gardé exprès : il exerce la réécriture à l'affichage.
        message: "[tâche e2e-tel] Tâche « upload_media » en échec : Xibo a répondu 500 sur POST /api/library",
        targetType: "job",
        targetId: "e2e-job-tel",
        details: { jobId: "e2e-job-tel", jobType: "upload_media", mediaId: TEL.mediaDessert },
      });
    });
  } finally {
    await handle.close();
  }
  console.log("Client de démonstration « Le Petit Zinc » rempli (revue téléphone).");
}

main().catch((error: unknown) => {
  console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
