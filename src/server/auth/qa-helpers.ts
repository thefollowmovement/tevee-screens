// Outils des tests QA (T03) : requêtes brutes pour vérifier l'état réel de la
// base, indépendamment de la garde testée.
import "server-only";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@/server/db";

/** Lignes d'une requête brute (base PGlite des tests : résultat `{ rows }`). */
export async function rows<T>(db: Database, query: SQL): Promise<T[]> {
  const result = (await db.execute(query)) as unknown as { rows: T[] };
  return result.rows;
}

export async function count(db: Database, table: string): Promise<number> {
  const [r] = await rows<{ n: number }>(db, sql.raw(`select count(*)::int as n from "${table}"`));
  return r!.n;
}

/** Nombre de lignes par table métier (pour vérifier qu'une opération refusée n'a rien changé). */
export async function snapshotCounts(db: Database): Promise<Record<string, number>> {
  const tables = [
    "clients",
    "users",
    "screens",
    "media",
    "screen_items",
    "campaigns",
    "campaign_media",
    "campaign_screens",
    "campaign_xibo_events",
    "express_broadcasts",
    "express_broadcast_screens",
    "jobs",
    "alerts",
    "audit_log",
  ];
  const out: Record<string, number> = {};
  for (const t of tables) out[t] = await count(db, t);
  return out;
}

/**
 * Liens qui mélangent deux clients (ne doit JAMAIS arriver) : média d'un client
 * sur l'écran d'un autre, campagne/diffusion d'un client qui vise l'écran ou le
 * média d'un autre.
 */
export async function crossClientLinks(db: Database): Promise<string[]> {
  const checks: [string, string][] = [
    [
      "screen_items : média d'un autre client que l'écran",
      `select si.id from screen_items si join screens s on s.id = si.screen_id
       join media m on m.id = si.media_id where s.client_id is distinct from m.client_id`,
    ],
    [
      "campaign_screens : écran d'un autre client que la campagne",
      `select cs.campaign_id from campaign_screens cs join campaigns c on c.id = cs.campaign_id
       join screens s on s.id = cs.screen_id where s.client_id is distinct from c.client_id`,
    ],
    [
      "campaign_media : média d'un autre client que la campagne",
      `select cm.campaign_id from campaign_media cm join campaigns c on c.id = cm.campaign_id
       join media m on m.id = cm.media_id where m.client_id is distinct from c.client_id`,
    ],
    [
      "express_broadcast_screens : écran d'un autre client que la diffusion",
      `select e.id from express_broadcast_screens es join express_broadcasts e on e.id = es.broadcast_id
       join screens s on s.id = es.screen_id where s.client_id is distinct from e.client_id`,
    ],
    [
      "express_broadcasts : média d'un autre client que la diffusion",
      `select e.id from express_broadcasts e join media m on m.id = e.media_id
       where m.client_id is distinct from e.client_id`,
    ],
  ];
  const problems: string[] = [];
  for (const [label, query] of checks) {
    const found = await rows<unknown>(db, sql.raw(query));
    if (found.length > 0) problems.push(`${label} (${found.length})`);
  }
  return problems;
}
