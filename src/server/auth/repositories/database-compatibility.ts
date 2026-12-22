import "server-only";
import { sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import { checkDatabaseCompatibility, type DatabaseProblem } from "@/server/db/compatibility";
import { compatibilityLogLines } from "@/server/db/migration-state";
import { requireGlobalAdmin, type AccessContext } from "../context";

/**
 * T14zd : la base convient-elle à la recherche de la médiathèque ? Équipe
 * Tevee hors de l'espace d'un client seulement (vue d'ensemble /admin). Ne
 * contient rien d'un client. Lu à chaque affichage, sans cache.
 */
export function databaseCompatibilityRepository(db: Database) {
  return {
    /**
     * Problèmes trouvés (vide si tout va bien). Lecture en panne : vide (rien
     * à afficher) et une ligne au journal du serveur, sans le message
     * d'origine ; ne lève jamais pour une panne de la base.
     */
    async problems(ctx: AccessContext): Promise<DatabaseProblem[]> {
      requireGlobalAdmin(ctx);
      const check = await checkDatabaseCompatibility(async (text) => {
        // PGlite rend `{ rows }`, postgres.js (production) un tableau.
        const result: unknown = await db.execute(sql.raw(text));
        return (Array.isArray(result) ? result : (result as { rows: Record<string, unknown>[] }).rows) as Record<string, unknown>[];
      });
      if (check.ok) return check.problems;
      const [line] = compatibilityLogLines(check);
      console.warn(`Vue d'ensemble admin : ${line}`);
      return [];
    },
  };
}
