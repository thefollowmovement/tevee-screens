import "server-only";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/server/db";
import { auditLog } from "@/server/db/schema";
import { resolveScope, scopeCondition, type AccessContext } from "../context";
import { NotFoundError } from "../errors";

export type AuditLogEntry = typeof auditLog.$inferSelect;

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
        .limit(Math.min(Math.max(options.limit ?? 100, 1), 1000));
    },

    async get(ctx: AccessContext, id: string): Promise<AuditLogEntry> {
      const scope = resolveScope(ctx);
      const [row] = await db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.id, id), scopeCondition(scope, auditLog.clientId)));
      if (!row) throw new NotFoundError("entrée du journal");
      return row;
    },
  };
}
