// Données de démonstration (dev uniquement), lancées par `npm run db:seed`
// (scripts/seed.ts).
// Idempotent : relancé, il ne crée pas de doublons (chaque ligne a un
// identifiant fixe et on ignore celles qui existent déjà).
//
// Utilise la base de DATABASE_URL. Avec PGlite en mémoire (valeur par défaut),
// les données disparaissent à la fin du script : utiliser par exemple
// DATABASE_URL=pglite:./.pglite/dev pour les garder.
// Script système : accès direct à la base (voir src/server/db/unsafe-system.ts).
import "server-only";
import { inArray, sql } from "drizzle-orm";
import {
  campaignMedia,
  campaignScreens,
  campaigns,
  clients,
  media,
  restaurants,
  screenItems,
  screens,
  users,
} from "@/server/db/schema";
import { ensurePgliteParentDir } from "@/server/db/pglite-dir";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";
import { createAuth } from "@/server/auth/better-auth";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";

/**
 * Mot de passe des comptes de démonstration (documenté dans le README).
 * Posé UNIQUEMENT dans une base PGlite locale : jamais dans PostgreSQL, même
 * avec --force-postgres.
 */
export const DEMO_PASSWORD = "demo-tevee-2026";

const ID = {
  comptoir: "demo-client-comptoir",
  martin: "demo-client-martin",
  admin: "demo-user-admin",
  userComptoir: "demo-user-comptoir",
  userMartin: "demo-user-martin",
  // Le Comptoir : deux restaurants (franchisé) ; Boulangerie Martin : un seul.
  restaurantBastille: "demo-restaurant-comptoir-bastille",
  restaurantMontmartre: "demo-restaurant-comptoir-montmartre",
  restaurantMartin: "demo-restaurant-martin",
  screenVitrine: "demo-screen-comptoir-vitrine",
  screenTerrasse: "demo-screen-comptoir-terrasse",
  screenMartin: "demo-screen-martin-caisse",
  screenFree: "demo-screen-non-attribue",
  // Médias : identifiants au format UUID, comme ceux créés par l'application
  // (les routes de la médiathèque refusent tout autre format).
  mediaCafe: "00000000-0000-4000-8000-000000000003",
  mediaHappy: "00000000-0000-4000-8000-000000000001",
  mediaCroissant: "00000000-0000-4000-8000-000000000002",
  campaignHappy: "demo-campaign-comptoir-happy-hour",
  campaignPetitDej: "demo-campaign-martin-petit-dej",
} as const;

export interface SeedOptions {
  /** Autorise une base PostgreSQL (drapeau `--force-postgres`). Par défaut : PGlite seulement. */
  forcePostgres?: boolean;
}

export async function seed(url: string | undefined = process.env.DATABASE_URL, options: SeedOptions = {}) {
  const isPglite = resolveDatabaseTarget(url).kind === "pglite";
  if (!isPglite && !options.forcePostgres) {
    throw new Error(
      "Refusé\u00a0: DATABASE_URL ne désigne pas une base PGlite. Les données de démonstration ne vont jamais dans une vraie base sans le drapeau --force-postgres.",
    );
  }
  ensurePgliteParentDir(url);
  const handle = createDatabase(url);
  try {
    await handle.migrate();
    const { db } = handle;
    const demoHash = isPglite ? await hashPassword(createAuth(db), DEMO_PASSWORD) : null;
    await db.transaction(async (tx) => {
      await tx
        .insert(clients)
        .values([
          { id: ID.comptoir, name: "Le Comptoir", city: "Paris" },
          { id: ID.martin, name: "Boulangerie Martin", city: "Enghien-les-Bains" },
        ])
        .onConflictDoNothing();
      await tx
        .insert(restaurants)
        .values([
          { id: ID.restaurantBastille, clientId: ID.comptoir, name: "Le Comptoir Bastille", closingTime: "23:30" },
          // Ferme après minuit : la fermeture tombe le lendemain (journée commerciale).
          { id: ID.restaurantMontmartre, clientId: ID.comptoir, name: "Le Comptoir Montmartre", closingTime: "01:30" },
          // Heure de fermeture pas encore remplie par le commerçant.
          { id: ID.restaurantMartin, clientId: ID.martin, name: "Boulangerie Martin", closingTime: null },
        ])
        .onConflictDoNothing();
      await tx
        .insert(users)
        .values([
          { id: ID.admin, email: "admin@example.com", name: "Admin Tevee", role: "admin" },
          {
            id: ID.userComptoir,
            email: "gerant@lecomptoir.example.com",
            name: "Gérant du Comptoir",
            role: "client",
            clientId: ID.comptoir,
          },
          {
            id: ID.userMartin,
            email: "contact@boulangerie-martin.example.com",
            name: "Claire Martin",
            role: "client",
            clientId: ID.martin,
          },
        ])
        .onConflictDoNothing();
      if (demoHash) {
        const demoUsers = await tx
          .select({ id: users.id })
          .from(users)
          .where(inArray(users.id, [ID.admin, ID.userComptoir, ID.userMartin]));
        for (const { id } of demoUsers) await storePasswordHash(tx, id, demoHash);
      }
      const now = new Date();
      await tx
        .insert(screens)
        .values([
          {
            id: ID.screenVitrine,
            clientId: ID.comptoir,
            restaurantId: ID.restaurantBastille,
            name: "Vitrine",
            xiboDisplayId: 1,
            online: true,
            mediaStatus: "up_to_date",
            lastSeenAt: now,
          },
          {
            id: ID.screenTerrasse,
            clientId: ID.comptoir,
            restaurantId: ID.restaurantMontmartre,
            name: "Terrasse",
            xiboDisplayId: 2,
            online: false,
            lastSeenAt: new Date(now.getTime() - 2 * 3_600_000),
          },
          {
            id: ID.screenMartin,
            clientId: ID.martin,
            restaurantId: ID.restaurantMartin,
            name: "Caisse",
            xiboDisplayId: 3,
            online: true,
            mediaStatus: "downloading",
            lastSeenAt: now,
          },
          { id: ID.screenFree, clientId: null, name: "Nouvel écran", xiboDisplayId: 4 },
        ])
        .onConflictDoNothing();
      await tx
        .insert(media)
        .values([
          { id: ID.mediaCafe, clientId: ID.comptoir, name: "Café + croissant 3 €", type: "image", sizeBytes: 420_000, mimeType: "image/jpeg" },
          { id: ID.mediaHappy, clientId: ID.comptoir, name: "Happy hour", type: "video", sizeBytes: 18_000_000, mimeType: "video/mp4" },
          { id: ID.mediaCroissant, clientId: ID.martin, name: "Croissants du jour", type: "image", sizeBytes: 350_000, mimeType: "image/png" },
        ])
        .onConflictDoNothing();
      await tx
        .insert(screenItems)
        .values([
          { id: "demo-item-vitrine-1", screenId: ID.screenVitrine, mediaId: ID.mediaCafe, position: 0, durationSeconds: 10 },
          { id: "demo-item-martin-1", screenId: ID.screenMartin, mediaId: ID.mediaCroissant, position: 0, durationSeconds: 15 },
        ])
        .onConflictDoNothing();
      await tx
        .insert(campaigns)
        .values([
          {
            id: ID.campaignHappy,
            clientId: ID.comptoir,
            name: "Happy hour",
            frequency: "weekdays",
            weekdays: [5, 6],
            startTime: "18:00",
            endTime: "20:00",
            startDate: "2026-11-20",
            mode: "replace",
          },
          {
            id: ID.campaignPetitDej,
            clientId: ID.martin,
            name: "Petit-déjeuner",
            frequency: "daily",
            startTime: "07:00",
            endTime: "10:30",
            startDate: "2026-11-20",
            endDate: "2026-12-31",
            mode: "rotation",
          },
        ])
        .onConflictDoNothing();
      await tx
        .insert(campaignMedia)
        .values([
          { campaignId: ID.campaignHappy, mediaId: ID.mediaHappy, position: 0 },
          { campaignId: ID.campaignPetitDej, mediaId: ID.mediaCroissant, position: 0 },
        ])
        .onConflictDoNothing();
      await tx
        .insert(campaignScreens)
        .values([
          { campaignId: ID.campaignHappy, screenId: ID.screenVitrine },
          { campaignId: ID.campaignHappy, screenId: ID.screenTerrasse },
          { campaignId: ID.campaignPetitDej, screenId: ID.screenMartin },
        ])
        .onConflictDoNothing();
    });
    const [{ count } = { count: 0 }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(clients);
    return { clients: count, demoPasswords: demoHash !== null };
  } finally {
    await handle.close();
  }
}
