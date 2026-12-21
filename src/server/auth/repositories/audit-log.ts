import "server-only";
import { and, asc, count, desc, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "@/server/db";
import { auditLog, clients, users } from "@/server/db/schema";
import {
  assertIdentifier,
  requireGlobalAdmin,
  resolveScope,
  scopeCondition,
  type AccessContext,
} from "../context";
import { NotFoundError } from "../errors";
import { hasForbiddenCharacters } from "@/server/text";
import { closedToRestrictedAccounts } from "./restricted";

export type AuditLogEntry = typeof auditLog.$inferSelect;

/** Ligne du journal avec les noms lisibles (page « Journal » de l'équipe Tevee). */
export interface AuditLogRow extends AuditLogEntry {
  actorName: string | null;
  actorEmail: string | null;
  actorRole: "admin" | "client" | null;
  clientName: string | null;
  actingAsClientName: string | null;
}

export interface AuditSearch {
  clientId?: string;
  action?: string;
  /** Page demandée, à partir de 1. */
  page?: number;
  /** Lignes par page (1 à 200, 50 par défaut). */
  pageSize?: number;
}

/** Texte de filtre utilisable tel quel : texte de 200 caractères au plus, sans caractère de contrôle. */
export function isPlainFilter(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && !hasForbiddenCharacters(value);
}

/** Numéro de page lu dans l'URL : entier ≥ 1 (1 par défaut), plafonné. */
export function clampPage(page: unknown): number {
  const n = Math.trunc(Number(page));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, 100_000);
}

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
  // Compte gérant (T15c1) : le journal du client cite des écrans et restaurants d'autrui → rien.
  return closedToRestrictedAccounts(auditLogRepositoryForAllAccounts(db), { list: () => [] });
}

function auditLogRepositoryForAllAccounts(db: Database) {
  return {
    async list(ctx: AccessContext, options: { limit?: number } = {}): Promise<AuditLogEntry[]> {
      const scope = resolveScope(ctx);
      return db
        .select()
        .from(auditLog)
        .where(scopeCondition(scope, auditLog.clientId))
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(clampLimit(options.limit));
    },

    /**
     * Équipe Tevee hors de l'espace d'un client seulement : journal complet,
     * paginé côté serveur, filtrable par client et par action, du plus récent
     * au plus ancien.
     */
    async search(ctx: AccessContext, options: AuditSearch = {}): Promise<{ rows: AuditLogRow[]; total: number; page: number; pageSize: number }> {
      requireGlobalAdmin(ctx);
      const pageSize = Math.min(Math.max(Math.trunc(Number(options.pageSize ?? 50)) || 50, 1), 200);
      const page = clampPage(options.page);
      if (options.clientId !== undefined) assertIdentifier(options.clientId, "client");
      // Filtre texte venu de l'URL : un caractère de contrôle (NUL compris, refusé
      // par PostgreSQL en erreur 22021) ou une longueur démesurée ne désigne
      // aucune action : liste vide, sans requête.
      if (options.action !== undefined && !isPlainFilter(options.action)) {
        return { rows: [], total: 0, page, pageSize };
      }
      const where = and(
        options.clientId !== undefined ? eq(auditLog.clientId, options.clientId) : undefined,
        options.action !== undefined ? eq(auditLog.action, options.action) : undefined,
      );
      const client = alias(clients, "audit_client");
      const actingAs = alias(clients, "audit_acting_as");
      const [{ total } = { total: 0 }] = await db.select({ total: count() }).from(auditLog).where(where);
      const rows = await db
        .select({
          entry: auditLog,
          actorName: users.name,
          actorEmail: users.email,
          actorRole: users.role,
          clientName: client.name,
          actingAsClientName: actingAs.name,
        })
        .from(auditLog)
        .leftJoin(users, eq(users.id, auditLog.actorUserId))
        .leftJoin(client, eq(client.id, auditLog.clientId))
        .leftJoin(actingAs, eq(actingAs.id, auditLog.actingAsClientId))
        .where(where)
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize);
      return {
        rows: rows.map(({ entry, ...names }) => ({ ...entry, ...names })),
        total: Number(total),
        page,
        pageSize,
      };
    },

    /** Équipe Tevee hors espace : liste des actions présentes dans le journal (filtre). */
    async actions(ctx: AccessContext): Promise<string[]> {
      requireGlobalAdmin(ctx);
      const rows = await db
        .selectDistinct({ action: auditLog.action })
        .from(auditLog)
        .orderBy(asc(auditLog.action));
      return rows.map((r) => r.action);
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
