import "server-only";
import { auditLog } from "@/server/db/schema";
import { cleanJsonbDeep } from "@/server/text";
import type { AccessContext, Executor } from "./context";

export interface AuditEntry {
  action: string;
  targetType: string;
  targetId: string | null;
  /** Client concerné par l'action (nul pour une action purement admin). */
  clientId: string | null;
  details?: Record<string, unknown>;
}

/**
 * Ajoute une ligne au journal d'audit. L'acteur est toujours l'utilisateur
 * réel du contexte ; si c'est un admin dans l'espace d'un client, ce client est
 * noté dans `acting_as_client_id`.
 */
export async function writeAudit(
  tx: Executor,
  ctx: AccessContext,
  entry: AuditEntry,
): Promise<void> {
  await tx.insert(auditLog).values({
    actorUserId: ctx.userId,
    actingAsClientId: ctx.actingAsClientId ?? null,
    clientId: entry.clientId,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    details: toJson(entry.details ?? {}),
  });
}

/**
 * Valeur JSON simple et acceptée par PostgreSQL (T14s, T14t) : une moitié
 * d'emoji isolée ou un caractère nul, dans une valeur ou une clé, est retiré —
 * PostgreSQL les refuserait dans le `jsonb` et toute l'action (même
 * transaction) échouerait.
 */
function toJson(value: Record<string, unknown>): Record<string, unknown> {
  return cleanJsonbDeep(JSON.parse(JSON.stringify(value)) as Record<string, unknown>);
}
