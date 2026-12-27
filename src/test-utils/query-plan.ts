// Lecture des plans de la base (EXPLAIN (FORMAT JSON)) dans les tests d'index
// des tâches d'une diffusion express (T56, T99b, T126, T137).
//
// RÉSERVÉ AUX TESTS. Une seule règle, partagée par `expectIndexed`
// (src/worker/express-index.t56.test.ts) et le test de plan de
// src/server/auth/repositories/client-state.t126.test.ts.

/** Nœud d'un plan, champs utiles ici seulement. */
export interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Filter?: string;
  "Join Filter"?: string;
  "Hash Cond"?: string;
  "Merge Cond"?: string;
  "Parent Relationship"?: string;
  Plans?: PlanNode[];
}

/**
 * T137 : index de `jobs` qui lisent « toutes les tâches du client » (ou d'un
 * type et d'un client), sans la diffusion : un parcours large, comme un
 * `Seq Scan` sur `jobs`. Ne sont PAS dans la liste, donc permis sous une
 * jointure sur la diffusion :
 *   - `jobs_client_broadcast_type_idx` : l'index de la diffusion (T56) ;
 *   - `jobs_status_idx` : les tâches en échec, peu nombreuses ; les nouveaux
 *     essais de retrait (`scheduleExpressRetries`) partent d'elles, voulu
 *     depuis T53 ;
 *   - `jobs_express_active_idx` : les seules tâches actives (au plus une par
 *     diffusion), lues par la jointure anti « pas de tâche active ».
 */
export const BROAD_JOBS_INDEXES: readonly string[] = ["jobs_client_id_idx", "jobs_type_client_idx"];

const subtree = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(subtree)];
const onBroadcast = (text: string | undefined) => text?.includes("'broadcastId'") === true;

/** `jobs` lue en entier (ou toutes les tâches du client) par ce nœud. */
function broadJobsScan(n: PlanNode): boolean {
  if (n["Node Type"] === "Seq Scan") return n["Relation Name"] === "jobs";
  const indexScan = ["Index Scan", "Index Only Scan", "Bitmap Index Scan"].includes(n["Node Type"]);
  return indexScan && n["Index Name"] !== undefined && BROAD_JOBS_INDEXES.includes(n["Index Name"]);
}

/**
 * Ce nœud compare la diffusion (`'broadcastId'`) APRÈS avoir lu les tâches,
 * au lieu de la chercher par l'index :
 *   - `Filter` d'un nœud qui lit `jobs` (T56) ;
 *   - `Join Filter` d'une jointure (T99b) ;
 *   - `Filter` d'une relecture de sous-requête ou de requête nommée
 *     (`Subquery Scan`, `CTE Scan`, sans nom de table) (T137) ;
 *   - `Hash Cond` / `Merge Cond` d'une jointure dont le sous-arbre lit `jobs`
 *     par un parcours large (`Seq Scan` ou `BROAD_JOBS_INDEXES`) (T137).
 */
export function comparesBroadcastAfter(n: PlanNode): boolean {
  if (n["Relation Name"] === "jobs" && onBroadcast(n.Filter)) return true;
  if (onBroadcast(n["Join Filter"])) return true;
  if ((n["Node Type"] === "Subquery Scan" || n["Node Type"] === "CTE Scan") && onBroadcast(n.Filter)) return true;
  return (onBroadcast(n["Hash Cond"]) || onBroadcast(n["Merge Cond"])) && subtree(n).some(broadJobsScan);
}
