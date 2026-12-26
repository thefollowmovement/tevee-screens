// `npm run db:migrate` : applique les mises à jour (migrations) manquantes sur
// la base de DATABASE_URL (.env.local). À lancer à l'installation et à chaque
// nouvelle version, app et worker arrêtés. Relançable sans risque (T63).
import { DatabaseConfigError } from "@/server/db/database-url";
import { migrateDatabase, NothingMigratedError } from "@/server/db/migrate-database";
import { describeDatabaseError, NEWER_DATABASE_MESSAGE } from "@/server/db/migration-state";

migrateDatabase(process.env.DATABASE_URL, () =>
  console.log("Une autre mise à jour de cette base est en cours\u00a0: attente de sa fin…"),
)
  .then((result) => {
    if (result.status === "applied") {
      const plural = result.count > 1 ? "s" : "";
      console.log(`Base mise à jour\u00a0: ${result.count} migration${plural} appliquée${plural}.`);
    } else if (result.status === "current") {
      console.log("La base est déjà à jour.");
    } else {
      console.warn(`Rien à appliquer. Attention\u00a0: ${NEWER_DATABASE_MESSAGE}`);
    }
  })
  .catch((error: unknown) => {
    // Jamais le message d'origine : il peut citer l'adresse ou l'utilisateur.
    console.error("Échec\u00a0:", error instanceof DatabaseConfigError ? error.message : describeDatabaseError(error));
    if (error instanceof NothingMigratedError) {
      console.error("Rien n'a été enregistré\u00a0: la base est restée comme avant cette commande.");
    }
    process.exitCode = 1;
  });
