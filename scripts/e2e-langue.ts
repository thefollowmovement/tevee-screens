// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : un client à part, « Bistrot Babel », pour les parcours
// en anglais (T14q : e2e/langue-parcours.spec.ts et
// e2e/qa-telephone-360-erreurs.spec.ts). Ces parcours lisent toute la page et
// refusent tout mot français : ils ne doivent pas voir les médias ou campagnes
// que d'autres parcours ajoutent au Comptoir pendant le même lancement.
//
// Contenu exact : deux restaurants (Gare, Quai qui ferme après minuit) ; deux
// écrans vus par Xibo mais pas encore préparés par l'équipe Tevee (publier est
// refusé avec un message lisible) : « Ardoise » en ligne, « Patio » hors ligne
// depuis 2 h avec une capture d'il y a 3 jours (date écrite selon la langue,
// comme scripts/e2e-capture.ts pour « Terrasse ») et une alerte ouverte
// « écran hors ligne » (comme scripts/e2e-alertes.ts) ; deux médias pas encore
// envoyés (une image dans la liste d'« Ardoise », une vidéo) ; une campagne le
// week-end en soirée sur les deux écrans. Un compte par parcours (chacun passe
// son compte en anglais puis le remet en français). Identifiants de médias :
// plage `…d…` (docs/decisions.md, T14q). Refuse toute base qui n'est pas PGlite.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createAuth } from "@/server/auth/better-auth";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { DEMO_PASSWORD } from "@/server/db/seed";
import { alerts, campaignMedia, campaignScreens, campaigns, clients, media, restaurants, screenItems, screens, users } from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";
import { getStorageDir, resolveInStorage } from "@/server/storage";
import { solidPng } from "./e2e-png";

const BABEL = {
  client: "e2e-client-bistrot-babel",
  userLangue: "e2e-user-bistrot-babel-langue",
  userErreurs: "e2e-user-bistrot-babel-erreurs",
  restaurantGare: "e2e-restaurant-bistrot-babel-gare",
  restaurantQuai: "e2e-restaurant-bistrot-babel-quai",
  screenArdoise: "e2e-screen-bistrot-babel-ardoise",
  screenPatio: "e2e-screen-bistrot-babel-patio",
  // Identifiants au format UUID, comme ceux créés par l'application.
  mediaFormule: "0e2e0000-0000-4000-8000-0000000000d1",
  mediaHappy: "0e2e0000-0000-4000-8000-0000000000d2",
  campaignHappy: "e2e-campaign-bistrot-babel-happy-hour",
} as const;

/** Capture de « Patio » : chemin distinct de celle de « Terrasse » (scripts/e2e-capture.ts). */
const CAPTURE = "screenshots/0e2e0e2e-0000-4000-8000-00000000babe.png";

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé\u00a0: base PGlite uniquement.");
  const handle = createDatabase(url);
  try {
    const { db } = handle;
    const hash = await hashPassword(createAuth(db), DEMO_PASSWORD);
    const now = new Date();
    const capture = resolveInStorage(getStorageDir(), CAPTURE);
    await mkdir(path.dirname(capture), { recursive: true });
    await writeFile(capture, solidPng(16, 9, [0x23, 0x13, 0x1e]));
    await db.transaction(async (tx) => {
      await tx.insert(clients).values({ id: BABEL.client, name: "Bistrot Babel", city: "Lyon" });
      await tx.insert(restaurants).values([
        { id: BABEL.restaurantGare, clientId: BABEL.client, name: "Bistrot Babel Gare", closingTime: "23:30" },
        // Ferme après minuit : la fermeture tombe le lendemain.
        { id: BABEL.restaurantQuai, clientId: BABEL.client, name: "Bistrot Babel Quai", closingTime: "01:30" },
      ]);
      await tx.insert(users).values([
        { id: BABEL.userLangue, email: "gerant@bistrot-babel.example.com", name: "Gérant du Bistrot Babel", role: "client", clientId: BABEL.client },
        { id: BABEL.userErreurs, email: "equipe@bistrot-babel.example.com", name: "Bistrot Babel team", role: "client", clientId: BABEL.client },
      ]);
      await storePasswordHash(tx, BABEL.userLangue, hash);
      await storePasswordHash(tx, BABEL.userErreurs, hash);
      // Écrans vus par Xibo mais pas encore préparés (ni display group ni playlist).
      await tx.insert(screens).values([
        {
          id: BABEL.screenArdoise,
          clientId: BABEL.client,
          restaurantId: BABEL.restaurantGare,
          name: "Ardoise",
          xiboDisplayId: 9501,
          online: true,
          mediaStatus: "up_to_date",
          lastSeenAt: now,
        },
        {
          id: BABEL.screenPatio,
          clientId: BABEL.client,
          restaurantId: BABEL.restaurantQuai,
          name: "Patio",
          xiboDisplayId: 9502,
          online: false,
          lastSeenAt: new Date(now.getTime() - 2 * 3_600_000),
          // Plus de deux jours : la date (« Nov 28 ») est écrite selon la langue, pas seulement l'heure.
          lastScreenshotPath: CAPTURE,
          lastScreenshotAt: new Date(now.getTime() - 3 * 24 * 3_600_000),
        },
      ]);
      // Médias pas encore envoyés vers Xibo ; un nom saisi en français (jamais traduit).
      await tx.insert(media).values([
        { id: BABEL.mediaFormule, clientId: BABEL.client, name: "Formule déjeuner 12 €", type: "image", sizeBytes: 420_000, mimeType: "image/jpeg" },
        { id: BABEL.mediaHappy, clientId: BABEL.client, name: "Happy hour", type: "video", sizeBytes: 18_000_000, mimeType: "video/mp4" },
      ]);
      await tx.insert(screenItems).values({
        id: "e2e-item-bistrot-babel-1",
        screenId: BABEL.screenArdoise,
        mediaId: BABEL.mediaFormule,
        position: 0,
        durationSeconds: 10,
      });
      await tx.insert(campaigns).values({
        id: BABEL.campaignHappy,
        clientId: BABEL.client,
        name: "Happy hour",
        frequency: "weekdays",
        weekdays: [5, 6],
        startTime: "18:00",
        endTime: "20:00",
        startDate: "2026-11-20",
        mode: "replace",
      });
      await tx.insert(campaignMedia).values({ campaignId: BABEL.campaignHappy, mediaId: BABEL.mediaHappy, position: 0 });
      await tx.insert(campaignScreens).values([
        { campaignId: BABEL.campaignHappy, screenId: BABEL.screenArdoise },
        { campaignId: BABEL.campaignHappy, screenId: BABEL.screenPatio },
      ]);
      // Alerte ouverte comme l'aurait fait le worker : « Patio » hors ligne.
      await tx.insert(alerts).values({
        clientId: BABEL.client,
        type: "screen_offline",
        message: "L'écran « Patio » (Xibo) ne répond plus.",
        targetType: "screen",
        targetId: BABEL.screenPatio,
        episode: `${BABEL.client}:e2e`,
        details: { screenId: BABEL.screenPatio },
      });
    });
  } finally {
    await handle.close();
  }
  console.log("Client de démonstration « Bistrot Babel » rempli (parcours en anglais).");
}

main().catch((error: unknown) => {
  console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
