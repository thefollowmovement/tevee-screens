// `npm run db:seed` : remplit la base de DATABASE_URL avec les données de
// démonstration (voir src/server/db/seed.ts). Idempotent. Refuse une base
// PostgreSQL, sauf avec `npm run db:seed -- --force-postgres`.
import { seed } from "@/server/db/seed";

seed(process.env.DATABASE_URL, { forcePostgres: process.argv.includes("--force-postgres") })
  .then(({ clients, demoPasswords }) => {
    console.log(`Données de démonstration prêtes (${clients} clients).`);
    if (demoPasswords) {
      console.log("Comptes de démonstration (local uniquement)\u00a0: voir le README, section « Comptes de démonstration ».");
    } else {
      console.log("Base PostgreSQL\u00a0: aucun mot de passe de démonstration posé. Créez un admin avec « npm run create-admin ».");
    }
  })
  .catch((error: unknown) => {
    console.error("Échec du chargement des données de démonstration\u00a0:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
