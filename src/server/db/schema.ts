import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Petite table clé/valeur pour les informations techniques de l'application
 * (version du schéma, dernière synchro, etc.). Sert aussi à prouver que la
 * base fonctionne.
 */
export const appMeta = pgTable("app_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
