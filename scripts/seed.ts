// `npm run db:seed` : remplit la base de DATABASE_URL avec les données de
// démonstration (voir src/server/db/seed.ts). Idempotent. Refuse une base
// PostgreSQL, sauf avec `npm run db:seed -- --force-postgres`.
import { seed } from "@/server/db/seed";

seed(process.env.DATABASE_URL, { forcePostgres: process.argv.includes("--force-postgres") })
  .then(({ clients }) => console.log(`Données de démonstration prêtes (${clients} clients).`))
  .catch((error: unknown) => {
    console.error("Échec du chargement des données de démonstration :", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
