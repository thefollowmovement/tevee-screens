import { defineConfig } from "drizzle-kit";

// `npm run db:generate` produit les migrations SQL dans `drizzle/` à partir du
// schéma. Elles sont appliquées par `createDatabase().migrate()` (PGlite en
// dev/tests, PostgreSQL en production).
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/server/db/schema.ts",
  out: "./drizzle",
});
