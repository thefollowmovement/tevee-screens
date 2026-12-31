// Lecture des plans de la base (EXPLAIN (FORMAT JSON)) dans les tests d'index
// des tâches d'une diffusion express (T56, T99b, T126, T137, T140, T188).
//
// RÉSERVÉ AUX TESTS. Une seule règle, partagée par `expectIndexed`
// (src/worker/express-index.t56.test.ts) et le test de plan de
// src/server/auth/repositories/client-state.t126.test.ts. Fichiers qui
// l'utilisent (`grep -rl query-plan src`) :
//   - src/worker/express-index.t56.test.ts (`expectIndexed`) ;
//   - src/server/auth/repositories/client-state.t126.test.ts ;
//   - src/worker/express-index.t99b.qa.test.ts, express-index.t137.qa.test.ts,
//     express-index.t140.test.ts, express-index.t140.qa.test.ts et
//     express-index.t188.test.ts (`expectIndexed` lue dans le fichier de T56
//     et nourrie de cette règle, plans écrits à la main et vrais plans).

/** Nœud d'un plan, champs utiles ici seulement. */
export interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Filter?: string;
  "Join Filter"?: string;
  "Hash Cond"?: string;
  "Merge Cond"?: string;
  "Index Cond"?: string;
  /**
   * Condition revérifiée par un `Bitmap Heap Scan`. Jamais lue par la règle
   * (c'est l'`Index Cond` du `Bitmap Index Scan` en dessous qui décide) : là
   * seulement pour écrire des plans de test sans champ hors type.
   */
  "Recheck Cond"?: string;
  "Parent Relationship"?: string;
  Plans?: PlanNode[];
}

/**
 * T137 : index de `jobs` qui lisent « toutes les tâches du client » (ou d'un
 * type et d'un client), sans la diffusion : un parcours large, comme un
 * `Seq Scan` sur `jobs`. Ne sont PAS dans la liste, donc permis sous une
 * jointure sur la diffusion :
 *   - `jobs_client_broadcast_type_idx` : l'index de la diffusion (T56), mais
 *     seulement s'il est lu AVEC la diffusion (voir `BROADCAST_INDEX`, T140) ;
 *   - `jobs_status_idx` : les tâches en échec, peu nombreuses ; les nouveaux
 *     essais de retrait (`scheduleExpressRetries`) partent d'elles, voulu
 *     depuis T53 ;
 *   - `jobs_express_active_idx` : les seules tâches actives (au plus une par
 *     diffusion), lues par la jointure anti « pas de tâche active ».
 */
export const BROAD_JOBS_INDEXES: readonly string[] = ["jobs_client_id_idx", "jobs_type_client_idx"];

/**
 * T140 : l'index de la diffusion (colonnes client, `payload->>'broadcastId'`,
 * type). Lu avec un `Index Cond` sur le client SEUL (ou sans `Index Cond` du
 * tout : tout l'index parcouru), il rend toutes les tâches du client, comme
 * `jobs_client_id_idx` : un parcours large.
 *
 * T188 : il ne compte comme lecture par la diffusion que si son `Index Cond`
 * COMPARE la diffusion par une égalité, écrite comme la base l'écrit
 * (voir `BROADCAST_EQUALITY`) : `((payload ->> 'broadcastId'::text) = 'x'::text)`,
 * `= $2`, `= eb.id` (jointure paramétrée), ou `= ANY ('{x,y}'::text[])`.
 * Mentionner `'broadcastId'` ne suffit plus : `IS NOT NULL`, une plage
 * (`>`, `<`, `>=`, `<=`, `<>` ; un `LIKE 'préfixe%'` devient une plage dans
 * l'`Index Cond`) ou la valeur texte `'broadcastId'` comparée à une autre
 * colonne (`client_id = 'broadcastId'::text`) rendent (presque) toutes les
 * tâches du client : parcours large.
 *
 * Pour un `Bitmap Heap Scan`, c'est le `Bitmap Index Scan` en dessous qui
 * porte le nom de l'index et l'`Index Cond` (le `Bitmap Heap Scan` n'a qu'un
 * `Recheck Cond`, non lu ici) : le sous-arbre de la jointure le contient.
 */
export const BROADCAST_INDEX = "jobs_client_broadcast_type_idx";

/**
 * T188 : égalité (`=`, donc aussi `= ANY (…)`) sur la clé de la diffusion
 * dans un `Index Cond`. La base écrit toujours la colonne de l'index à gauche
 * (elle retourne la comparaison au besoin), entre parenthèses, la clé
 * transtypée (`'broadcastId'::text`), avec ou sans préfixe de table (`j.`) ;
 * puis ` = ` entouré d'espaces (`>=`, `<=`, `<>` ne passent donc pas).
 */
const BROADCAST_EQUALITY = /\((?:\w+\.)?payload ->> 'broadcastId'::text\) = /;

const subtree = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(subtree)];
/** La diffusion mentionnée (règles « après lecture » : toute mention compte). */
const onBroadcast = (text: string | undefined) => text?.includes("'broadcastId'") === true;
/** T188 : l'`Index Cond` cherche la diffusion par égalité (lecture par la diffusion). */
const seeksBroadcast = (indexCond: string | undefined) => indexCond !== undefined && BROADCAST_EQUALITY.test(indexCond);

/**
 * `jobs` lue en entier (ou toutes les tâches du client) par ce nœud :
 * `Seq Scan` sur `jobs`, index de `BROAD_JOBS_INDEXES`, ou (T140, T188) index
 * de la diffusion dont l'`Index Cond` ne compare pas la diffusion par égalité.
 */
function broadJobsScan(n: PlanNode): boolean {
  if (n["Node Type"] === "Seq Scan") return n["Relation Name"] === "jobs";
  const indexScan = ["Index Scan", "Index Only Scan", "Bitmap Index Scan"].includes(n["Node Type"]);
  if (!indexScan || n["Index Name"] === undefined) return false;
  if (n["Index Name"] === BROADCAST_INDEX) return !seeksBroadcast(n["Index Cond"]);
  return BROAD_JOBS_INDEXES.includes(n["Index Name"]);
}

/**
 * Ce nœud compare la diffusion (`'broadcastId'`) APRÈS avoir lu les tâches,
 * au lieu de la chercher par l'index :
 *   - `Filter` d'un nœud qui lit `jobs` (T56) ;
 *   - `Join Filter` d'une jointure (T99b) ;
 *   - `Filter` d'une relecture de sous-requête ou de requête nommée
 *     (`Subquery Scan`, `CTE Scan`, sans nom de table) (T137) ;
 *   - `Hash Cond` / `Merge Cond` d'une jointure dont le sous-arbre lit `jobs`
 *     par un parcours large (`Seq Scan` ou `BROAD_JOBS_INDEXES`) (T137), ou par
 *     l'index de la diffusion lu sans égalité sur la diffusion (T140, T188).
 * Dans ces quatre champs, toute mention de `'broadcastId'` compte (pas
 * seulement une égalité) : une comparaison après lecture, quelle qu'elle soit,
 * est vue.
 */
export function comparesBroadcastAfter(n: PlanNode): boolean {
  if (n["Relation Name"] === "jobs" && onBroadcast(n.Filter)) return true;
  if (onBroadcast(n["Join Filter"])) return true;
  if ((n["Node Type"] === "Subquery Scan" || n["Node Type"] === "CTE Scan") && onBroadcast(n.Filter)) return true;
  return (onBroadcast(n["Hash Cond"]) || onBroadcast(n["Merge Cond"])) && subtree(n).some(broadJobsScan);
}
