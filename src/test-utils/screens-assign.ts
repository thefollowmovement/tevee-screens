// Attribution d'un écran SANS tâche de préparation Xibo.
//
// RÉSERVÉ AUX TESTS (T06f) : l'écran garderait dans Xibo le contenu de l'ancien
// client. Cette fonction n'existe plus dans le code de l'application : elle vit
// dans src/test-utils/, que le code non-test n'a pas le droit d'importer (test
// d'architecture src/architecture/import-boundaries.test.ts et ESLint).
// L'interface passe obligatoirement par assignScreen / unassignScreen
// (src/server/screens/assignment.ts), qui créent la tâche « prepare_screen ».
// Voir docs/decisions.md (T06f).
import "server-only";
import { requireGlobalAdmin, type AccessContext } from "@/server/auth/context";
import { assignInTx, type Screen } from "@/server/auth/repositories/screens";
import type { Database } from "@/server/db";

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
