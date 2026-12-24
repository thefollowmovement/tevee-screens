// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : un client à part, « La Fabrique », pour
// e2e/qa-modifier-ecran.spec.ts (T14q). Ce parcours mesure l'éditeur avec
// exactement un élément, puis le modifie et annule tout (la liste de l'écran
// devient vide) : sur Le Comptoir, il cassait les parcours lancés après lui
// (la médiathèque compte sur « Café + croissant 3 € » utilisé par « Vitrine »).
//
// Même forme que « Vitrine » des données de démonstration : écran vu par Xibo
// mais pas encore préparé par l'équipe Tevee, un élément jamais publié ; deux
// médias pas encore envoyés (l'image de l'élément et une vidéo), visibles dans
// la mini-médiathèque. Identifiants de médias : plage `…c…` (docs/decisions.md,
// T14q). Refuse toute base qui n'est pas PGlite.
import { createAuth } from "@/server/auth/better-auth";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { DEMO_PASSWORD } from "@/server/db/seed";
import { clients, media, restaurants, screenItems, screens, users } from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";

const FABRIQUE = {
  client: "e2e-client-la-fabrique",
  user: "e2e-user-la-fabrique",
  restaurant: "e2e-restaurant-la-fabrique-centre",
  screen: "e2e-screen-la-fabrique-devanture",
  // Identifiants au format UUID, comme ceux créés par l'application.
  media: "0e2e0000-0000-4000-8000-0000000000c1",
  video: "0e2e0000-0000-4000-8000-0000000000c2",
} as const;

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé\u00a0: base PGlite uniquement.");
  const handle = createDatabase(url);
  try {
    const { db } = handle;
    const hash = await hashPassword(createAuth(db), DEMO_PASSWORD);
    await db.transaction(async (tx) => {
      await tx.insert(clients).values({ id: FABRIQUE.client, name: "La Fabrique", city: "Nantes" });
      await tx.insert(restaurants).values({ id: FABRIQUE.restaurant, clientId: FABRIQUE.client, name: "La Fabrique Centre", closingTime: "22:00" });
      await tx.insert(users).values({ id: FABRIQUE.user, email: "gerant@lafabrique.example.com", name: "Gérant de La Fabrique", role: "client", clientId: FABRIQUE.client });
      await storePasswordHash(tx, FABRIQUE.user, hash);
      await tx.insert(screens).values({
        id: FABRIQUE.screen,
        clientId: FABRIQUE.client,
        restaurantId: FABRIQUE.restaurant,
        name: "Devanture",
        xiboDisplayId: 9001,
        online: true,
        mediaStatus: "up_to_date",
        lastSeenAt: new Date(),
      });
      await tx.insert(media).values([
        { id: FABRIQUE.media, clientId: FABRIQUE.client, name: "Tartine du matin 4 €", type: "image", sizeBytes: 420_000, mimeType: "image/jpeg" },
        { id: FABRIQUE.video, clientId: FABRIQUE.client, name: "Atelier en vidéo", type: "video", sizeBytes: 18_000_000, mimeType: "video/mp4" },
      ]);
      await tx.insert(screenItems).values({ id: "e2e-item-la-fabrique-1", screenId: FABRIQUE.screen, mediaId: FABRIQUE.media, position: 0, durationSeconds: 10 });
    });
  } finally {
    await handle.close();
  }
  console.log("Client de démonstration « La Fabrique » rempli (éditeur d'écran).");
}

main().catch((error: unknown) => {
  console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
