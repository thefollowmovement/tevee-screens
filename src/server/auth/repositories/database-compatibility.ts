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
 *
 * T97a : chaque lecture reçoit un numéro au départ. Une lecture en échec qui a
 * commencé avant la dernière réussite connue (lente, finie après elle) ne
 * compte pas : ni ligne au journal, ni « panne » rouverte. Une lecture coupée
 * par le délai continue côté base (la connexion reste occupée jusqu'au délai
 * de requête de T81).
 */
export function databaseCompatibilityRepository(db: Database, timeoutMs: number = DATABASE_ATTEMPT_MS) {
  let failing = false;
  /** Numéro de la dernière lecture commencée. */
  let attempts = 0;
  /** Numéro de la lecture réussie la plus récente (0 : aucune). */
  let lastSuccess = 0;
  return {
    /**
     * Problèmes trouvés (vide si tout va bien). Lecture en panne ou trop
     * lente : vide (rien à afficher) et, au début de la panne seulement, une
     * ligne au journal du serveur, sans le message d'origine ; ne lève jamais
     * pour une panne de la base.
     */
    async problems(ctx: AccessContext): Promise<DatabaseProblem[]> {
      requireGlobalAdmin(ctx);
      const attempt = ++attempts;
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
        lastSuccess = Math.max(lastSuccess, attempt);
        failing = false;
        return check.problems;
      }
      if (attempt > lastSuccess && !failing) {
        failing = true;
        const [line] = compatibilityLogLines(check);
        console.warn(`Vue d'ensemble admin\u00a0: ${line}`);
      }
      return [];
    },
  };
}
