// Attribution d'un écran SANS tâche de préparation Xibo.
//
// RÉSERVÉ AUX TESTS ET AU CODE INTERNE (worker, src/server/screens/) : l'écran
// garderait dans Xibo le contenu de l'ancien client. L'interface passe
// obligatoirement par assignScreen / unassignScreen
// (src/server/screens/assignment.ts), qui créent la tâche « prepare_screen ».
// Ce module n'est volontairement pas exposé par `getDataAccess()`, et une règle
// ESLint interdit de l'importer (statiquement ou par `import()`) ailleurs que
// dans src/server/auth, src/server/screens, le worker (hors fichiers index) et
// les tests (voir eslint.config.mjs).
import "server-only";
import type { Database } from "@/server/db";
import { requireGlobalAdmin, type AccessContext } from "../context";
import { assignInTx, type Screen } from "../repositories/screens";

/**
 * Attribue l'écran à un client (ou le libère avec `null`), mêmes règles et
 * mêmes refus que `screens.assignWithXiboJob`, mais sans nom, sans remise à
 * zéro de la capture et sans tâche Xibo. Admin global seulement.
 */
export async function assignScreenWithoutXiboJob(
  db: Database,
  ctx: AccessContext,
  id: string,
  clientId: string | null,
): Promise<Screen> {
  requireGlobalAdmin(ctx);
  return db.transaction(async (tx) => (await assignInTx(tx, ctx, id, clientId)).screen);
}
