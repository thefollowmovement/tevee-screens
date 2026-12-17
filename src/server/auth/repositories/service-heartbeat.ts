import "server-only";
import type { Database } from "@/server/db";
import { serviceHeartbeat } from "@/server/db/schema";
import type { Heartbeat } from "@/server/health/rules";
import { resolveScope, type AccessContext, type Executor } from "../context";

/**
 * Signe de vie du worker (T65), sans contexte d'accès : la table n'a qu'une
 * ligne et ne contient rien d'un client. Nul si le worker n'a jamais tourné.
 */
export async function readServiceHeartbeat(db: Executor): Promise<Heartbeat | null> {
  const [row] = await db
    .select({
      lastRunAt: serviceHeartbeat.lastRunAt,
      lastSyncOkAt: serviceHeartbeat.lastSyncOkAt,
      resumedAt: serviceHeartbeat.resumedAt,
      okBeforeInterruptionAt: serviceHeartbeat.okBeforeInterruptionAt,
      contactWindows: serviceHeartbeat.contactWindows,
    })
    .from(serviceHeartbeat)
    .limit(1);
  if (!row) return null;
  const { okBeforeInterruptionAt, contactWindows, ...heartbeat } = row;
  // Champs facultatifs : absents tant qu'aucune interruption n'a été vue (T70, T74).
  return {
    ...heartbeat,
    ...(okBeforeInterruptionAt && { okBeforeInterruptionAt }),
    ...(contactWindows && { contactWindows }),
  };
}

/** Même lecture pour les pages : contexte valide exigé, comme tous les dépôts. */
export function serviceHeartbeatRepository(db: Database) {
  return {
    async get(ctx: AccessContext): Promise<Heartbeat | null> {
      resolveScope(ctx);
      return readServiceHeartbeat(db);
    },
  };
}
