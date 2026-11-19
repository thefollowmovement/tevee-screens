// `npm run db:seed` : remplit la base de DATABASE_URL avec les données de
// démonstration (voir src/server/db/seed.ts). Idempotent.
import { seed } from "@/server/db/seed";

seed()
  .then(({ clients }) => console.log(`Données de démonstration prêtes (${clients} clients).`))
  .catch((error: unknown) => {
    console.error("Échec du chargement des données de démonstration :", error);
    process.exitCode = 1;
  });
