// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : client à part « Le Relais Éteint », pour
// e2e/express-hors-ligne.t172.spec.ts (T172, reprise de T123). Aucun autre
// parcours ne le voit ; le parcours ne fait que cocher et décocher des cases,
// sans jamais envoyer le formulaire.
//
// Contenu : un restaurant (fermeture 23:00), deux comptes (l'un en français,
// l'autre en anglais), deux écrans **prêts** (préparation réussie) : « Lanterne
// allumée », en ligne, et « Pergola éteinte », hors ligne depuis la veille. Aucun
// visuel, aucune diffusion. Identifiants Xibo factices 81700 à 81799
// (docs/decisions.md, T14q). Refuse toute base qui n'est pas PGlite.
import { createAuth } from "@/server/auth/better-auth";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { DEMO_PASSWORD } from "@/server/db/seed";
import { clients, jobs, restaurants, screens, users } from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";

/** Identifiants écrits tels quels : src/e2e-scripts.t14q.qa.test.ts les lit dans ce texte. */
const RELAIS = {
  client: "e2e-client-relais-eteint",
  restaurant: "e2e-restaurant-relais-eteint",
  userFr: { id: "e2e-user-relais-eteint-fr", email: "gerant@relais-eteint.example.com" },
  userEn: { id: "e2e-user-relais-eteint-en", email: "team@relais-eteint.example.com" },
  allumee: { id: "e2e-screen-relais-eteint-lanterne", xiboDisplayId: 81701, xiboDisplayGroupId: 81702, xiboPlaylistId: 81703, xiboLayoutId: 81704, xiboCampaignId: 81705 },
  eteinte: { id: "e2e-screen-relais-eteint-pergola", xiboDisplayId: 81711, xiboDisplayGroupId: 81712, xiboPlaylistId: 81713, xiboLayoutId: 81714, xiboCampaignId: 81715 },
  jobAllumee: "e2e-job-relais-eteint-lanterne",
  jobEteinte: "e2e-job-relais-eteint-pergola",
} as const;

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
      const clientId = RELAIS.client;
      await tx.insert(clients).values({ id: clientId, name: "Le Relais Éteint", city: "Nantes" });
      await tx.insert(restaurants).values({ id: RELAIS.restaurant, clientId, name: "Le Relais Éteint", closingTime: "23:00" });
      await tx.insert(users).values([
        { ...RELAIS.userFr, name: "Gérant du Relais", role: "client", clientId, locale: "fr" },
        { ...RELAIS.userEn, name: "Relais team", role: "client", clientId, locale: "en" },
      ]);
      await storePasswordHash(tx, RELAIS.userFr.id, hash);
      await storePasswordHash(tx, RELAIS.userEn.id, hash);
      await tx.insert(screens).values([
        // En ligne : coché d'office.
        { ...RELAIS.allumee, clientId, restaurantId: RELAIS.restaurant, name: "Lanterne allumée", online: true, mediaStatus: "up_to_date", lastSeenAt: new Date(now) },
        // Hors ligne depuis hier : pas coché d'office, aide « hors ligne » affichée.
        { ...RELAIS.eteinte, clientId, restaurantId: RELAIS.restaurant, name: "Pergola éteinte", online: false, mediaStatus: "up_to_date", lastSeenAt: yesterday },
      ]);
      // Les deux écrans sont prêts : leur préparation a réussi.
      await tx.insert(jobs).values(
        [
          { id: RELAIS.jobAllumee, screenId: RELAIS.allumee.id },
          { id: RELAIS.jobEteinte, screenId: RELAIS.eteinte.id },
        ].map(({ id, screenId }) => ({
          id,
          clientId,
          type: "prepare_screen" as const,
          payload: { screenId },
          status: "succeeded" as const,
          createdByRole: "admin" as const,
          attempts: 1,
          createdAt: yesterday,
          finishedAt: yesterday,
        })),
      );
    });
  } finally {
    await handle.close();
  }
  console.log("Client « Le Relais Éteint » rempli (écran hors ligne, T172).");
}

main().catch((error: unknown) => {
  console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
