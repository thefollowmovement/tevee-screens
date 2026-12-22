import "server-only";
import { sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import { checkDatabaseCompatibility, type DatabaseProblem } from "@/server/db/compatibility";
import { compatibilityLogLines, DATABASE_ATTEMPT_MS, withinMs } from "@/server/db/migration-state";
import { requireGlobalAdmin, type AccessContext } from "../context";

/**
 * T14zd : la base convient-elle à la recherche de la médiathèque ? Équipe
 * Tevee hors de l'espace d'un client seulement (vue d'ensemble /admin). Ne
 * contient rien d'un client. Lu à chaque affichage, sans cache.
 *
 * T96a : la lecture a un délai propre (`DATABASE_ATTEMPT_MS`, le même que pour
 * un essai au démarrage) : si la base ne répond pas, /admin n'attend pas plus.
 * Journal pendant une panne (docs/decisions.md, « T96a ») : UNE ligne à la
 * première lecture en échec (panne ou délai dépassé), puis plus rien tant que
 * les lectures échouent ; une lecture réussie clôt la panne, et la panne
 * suivante redonne une ligne. État gardé par jeu de dépôts (un par processus
 * en pratique, `getDataAccess`).
 */
export function databaseCompatibilityRepository(db: Database, timeoutMs: number = DATABASE_ATTEMPT_MS) {
  let failing = false;
  return {
    /**
     * Problèmes trouvés (vide si tout va bien). Lecture en panne ou trop
     * lente : vide (rien à afficher) et, au début de la panne seulement, une
     * ligne au journal du serveur, sans le message d'origine ; ne lève jamais
     * pour une panne de la base.
     */
    async problems(ctx: AccessContext): Promise<DatabaseProblem[]> {
      requireGlobalAdmin(ctx);
      const check = await checkDatabaseCompatibility((text) =>
        withinMs(
          (async () => {
            // PGlite rend `{ rows }`, postgres.js (production) un tableau.
            const result: unknown = await db.execute(sql.raw(text));
            return (Array.isArray(result) ? result : (result as { rows: Record<string, unknown>[] }).rows) as Record<string, unknown>[];
          })(),
          timeoutMs,
        ),
      );
      if (check.ok) {
        failing = false;
        return check.problems;
      }
      if (!failing) {
        failing = true;
        const [line] = compatibilityLogLines(check);
        console.warn(`Vue d'ensemble admin : ${line}`);
      }
      return [];
    },
  };
}
