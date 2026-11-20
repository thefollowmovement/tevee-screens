import "server-only";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { auditLog } from "@/server/db/schema";
import { assertIdentifier, resolveScope, scopeCondition, type AccessContext } from "../context";
import { NotFoundError } from "../errors";

export type AuditLogEntry = typeof auditLog.$inferSelect;

/** Nombre de lignes demandé, ramené à un entier entre 1 et 500 (100 par défaut). */
export function clampLimit(limit: number | undefined): number {
  const n = Math.trunc(Number(limit ?? 100));
  if (!Number.isFinite(n)) return 100;
  return Math.min(Math.max(n, 1), 500);
}

/**
 * Journal d'audit en lecture seule (les lignes sont écrites par la garde à
 * chaque modification, jamais modifiées ni supprimées). Un client (ou un admin
 * dans son espace) ne voit que les lignes qui concernent ce client.
 */
export function auditLogRepository(db: Database) {
  return {
    async list(ctx: AccessContext, options: { limit?: number } = {}): Promise<AuditLogEntry[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(auditLog)
        .where(scopeCondition(scope, auditLog.clientId))
        .orderBy(desc(auditLog.createdAt))
        .limit(clampLimit(options.limit));
    },

    async get(ctx: AccessContext, id: string): Promise<AuditLogEntry> {
      const scope = resolveScope(ctx);
      assertIdentifier(id, "entrée du journal");
      const [row] = await db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.id, id), scopeCondition(scope, auditLog.clientId)));
      if (!row) throw new NotFoundError("entrée du journal");
      return row;
    },
  };
}
