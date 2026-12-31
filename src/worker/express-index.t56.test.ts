// T56 : les lectures « tâches de cette diffusion express » passent par l'index
// `jobs_client_broadcast_type_idx`, au lieu de relire toutes les tâches du client
// pour chaque diffusion. Preuve par le plan choisi par la base (EXPLAIN) sur
// les vraies requêtes envoyées par le code, jamais par une durée.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { hasLiveExpress } from "@/server/auth/repositories/express-release";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { media } from "@/server/db/schema";
import { listExpressBroadcasts } from "@/server/express/service";
import { withQueryLog, type LoggedQuery } from "@/test-utils/query-log";
import { comparesBroadcastAfter, type PlanNode } from "@/test-utils/query-plan";
import type { WorkerDeps } from "./deps";
import { scheduleExpressCleanups } from "./jobs/express";

const INDEX = "jobs_client_broadcast_type_idx";

let f: Fixture;
const logged: LoggedQuery[] = [];
let pglite: ReturnType<typeof withQueryLog>;

beforeAll(async () => {
  f = await createFixture();
  const { db } = f.handle;
  pglite = withQueryLog(db, logged);
  const [visuel] = await db
    .insert(media)
    .values({ clientId: f.ids.A, name: "t56.jpg", type: "image", sizeBytes: 1, mimeType: "image/jpeg" })
    .returning();
  // Historique : 6 000 diffusions finies (une sur dix annulée, une sur vingt en
  // échec), chacune avec sa tâche de lancement et sa tâche de retrait.
  await db.execute(sql`
    INSERT INTO express_broadcasts (id, client_id, media_id, starts_at, ends_at, status)
    SELECT 't56-' || n, ${f.ids.A}, ${visuel!.id}, now() - n * interval '2 hours', now() - n * interval '2 hours' + interval '1 hour',
      (CASE WHEN n % 20 = 0 THEN 'failed' WHEN n % 10 = 1 THEN 'cancelled' ELSE 'ended' END)::express_status
    FROM generate_series(1, 6000) n`);
  await db.execute(sql`
    INSERT INTO express_broadcast_screens (broadcast_id, screen_id) SELECT 't56-' || n, ${f.ids.screenA} FROM generate_series(1, 6000) n`);
  await db.execute(sql`
    INSERT INTO jobs (id, client_id, type, status, payload, created_at)
    SELECT 't56-' || n || '-' || k, ${f.ids.A}, 'sync_express', (CASE WHEN k = 0 AND n % 20 = 0 THEN 'failed' ELSE 'succeeded' END)::job_status,
      jsonb_build_object('broadcastId', 't56-' || n) || CASE WHEN k = 1 AND n % 20 = 0 THEN '{"afterFailure":true}'::jsonb ELSE '{}'::jsonb END,
      now() - n * interval '2 hours' + k * interval '1 hour'
    FROM generate_series(1, 6000) n, generate_series(0, 1) k`);
  await db.execute(sql`ANALYZE`);
});
afterAll(() => f.handle.close());

const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

/** Plans des requêtes envoyées par `run` qui cherchent les tâches d'une diffusion. */
async function plansOf(run: () => Promise<unknown>): Promise<PlanNode[][]> {
  logged.length = 0;
  await run();
  const sent = logged.filter(({ query }) => /^(select|update)/i.test(query) && query.includes("->> 'broadcastId' ="));
  const plans: PlanNode[][] = [];
  for (const { query, params } of sent) {
    const { rows } = await pglite.client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(`EXPLAIN (FORMAT JSON) ${query}`, params);
    plans.push(nodes(rows[0]!["QUERY PLAN"][0]!.Plan));
  }
  return plans;
}

/** L'index sert, et jamais « lire plein de tâches puis trier celles de la diffusion ». */
function expectIndexed(plan: PlanNode[]) {
  expect(plan.map((n) => n["Index Name"])).toContain(INDEX);
  // T99b : aussi le tri fait après coup dans une jointure (« Join Filter », sur le nœud de jointure, sans table).
  // T137 : règle partagée (src/test-utils/query-plan.ts) : aussi « Filter » d'un « Subquery Scan » / « CTE Scan »,
  // et « Hash Cond » / « Merge Cond » d'une jointure qui lit `jobs` par un parcours large.
  expect(plan.filter(comparesBroadcastAfter)).toEqual([]);
}

it("T99b : un tri sur la diffusion caché dans le filtre d'une jointure (« Join Filter ») est vu, même si l'index sert ailleurs dans le plan", () => {
  // Plan d'une jointure qui lit les tâches du client par l'index (sans la diffusion),
  // puis compare la diffusion de chacune après coup, dans la jointure.
  const plan = nodes({
    "Node Type": "Nested Loop",
    "Join Filter": "((j.payload ->> 'broadcastId'::text) = b.id)",
    Plans: [
      { "Node Type": "Seq Scan", "Relation Name": "express_broadcasts" },
      { "Node Type": "Index Scan", "Relation Name": "jobs", "Index Name": INDEX },
    ],
  });
  // Les deux critères d'avant T99b le laissaient passer : l'index sert, aucun « Filter » sur `jobs`.
  expect(plan.map((n) => n["Index Name"])).toContain(INDEX);
  expect(plan.filter((n) => n["Relation Name"] === "jobs" && n.Filter?.includes("'broadcastId'"))).toEqual([]);
  expect(() => expectIndexed(plan)).toThrow();
  // Témoin : le même plan avec la diffusion lue par l'index passe.
  expect(() =>
    expectIndexed(
      nodes({
        "Node Type": "Nested Loop",
        Plans: [
          { "Node Type": "Seq Scan", "Relation Name": "express_broadcasts" },
          { "Node Type": "Index Scan", "Relation Name": "jobs", "Index Name": INDEX },
        ],
      }),
    ),
  ).not.toThrow();
});

describe("T137 : comparaison sur la diffusion dans « Hash Cond » / « Merge Cond » (parcours large de jobs) et dans « Subquery Scan » / « CTE Scan »", () => {
  /** Condition d'une jointure ou d'un filtre : sur la diffusion, ou (témoin) sur le client seulement. */
  const cond = (broadcast: boolean) => (broadcast ? "(eb.id = (j.payload ->> 'broadcastId'::text))" : "(eb.client_id = j.client_id)");
  // T140 : l'index de la diffusion lu AVEC la diffusion (sinon, sous une jointure sur la diffusion, c'est un parcours large).
  const byIndex = (): PlanNode => ({
    "Node Type": "Index Scan",
    "Relation Name": "jobs",
    "Index Name": INDEX,
    "Index Cond": "((client_id = 'a'::text) AND ((payload ->> 'broadcastId'::text) = 'x'::text))",
  });
  const broadcasts = (): PlanNode => ({ "Node Type": "Seq Scan", "Relation Name": "express_broadcasts" });
  /** Jointure par hachage : les diffusions, puis les tâches lues par `jobsScan` (hachées). */
  const hashJoin = (broadcast: boolean, jobsScan: PlanNode): PlanNode => ({
    "Node Type": "Append",
    // L'index de la diffusion sert ailleurs dans le plan : le refus ne vient pas du premier critère.
    Plans: [byIndex(), { "Node Type": "Hash Join", "Hash Cond": cond(broadcast), Plans: [broadcasts(), { "Node Type": "Hash", Plans: [jobsScan] }] }],
  });
  /** Nom du cas, plan (avec ou sans la comparaison sur la diffusion), type du seul nœud que la règle doit signaler. */
  const CAS: readonly [string, (broadcast: boolean) => PlanNode, string][] = [
    ["Hash Cond, jobs lue en entier (Seq Scan)", (b) => hashJoin(b, { "Node Type": "Seq Scan", "Relation Name": "jobs" }), "Hash Join"],
    [
      "Hash Cond, jobs lue par jobs_client_id_idx (Index Scan)",
      (b) => hashJoin(b, { "Node Type": "Index Scan", "Relation Name": "jobs", "Index Name": "jobs_client_id_idx" }),
      "Hash Join",
    ],
    [
      "Merge Cond, jobs lue par jobs_type_client_idx (Bitmap Index Scan)",
      (b) => ({
        "Node Type": "Append",
        Plans: [
          byIndex(),
          {
            "Node Type": "Merge Join",
            "Merge Cond": cond(b),
            Plans: [
              { "Node Type": "Sort", Plans: [broadcasts()] },
              {
                "Node Type": "Sort",
                Plans: [
                  {
                    "Node Type": "Bitmap Heap Scan",
                    "Relation Name": "jobs",
                    Plans: [{ "Node Type": "Bitmap Index Scan", "Index Name": "jobs_type_client_idx" }],
                  },
                ],
              },
            ],
          },
        ],
      }),
      "Merge Join",
    ],
    [
      "Filter d'un Subquery Scan (sans nom de table)",
      (b) => ({ "Node Type": "Subquery Scan", Filter: cond(b), Plans: [{ "Node Type": "Limit", Plans: [byIndex()] }] }),
      "Subquery Scan",
    ],
    [
      "Filter d'un CTE Scan (sans nom de table)",
      (b) => ({
        "Node Type": "Nested Loop",
        Plans: [{ ...byIndex(), "Parent Relationship": "InitPlan" }, { "Node Type": "CTE Scan", Filter: cond(b) }, broadcasts()],
      }),
      "CTE Scan",
    ],
  ];

  it.each(CAS)("%s : vue", (_nom, plan, flaggedType) => {
    const flat = nodes(plan(true));
    expect(flat.map((n) => n["Index Name"])).toContain(INDEX);
    // Les critères d'avant T137 le laissaient passer.
    expect(
      flat.filter((n) => (n["Relation Name"] === "jobs" && n.Filter?.includes("'broadcastId'")) || n["Join Filter"]?.includes("'broadcastId'")),
    ).toEqual([]);
    expect(() => expectIndexed(flat)).toThrow();
    // Refusé pour la bonne raison : la règle partagée voit la comparaison après coup (pas une autre erreur),
    // et sur le seul nœud attendu (T188 : pas seulement « au moins un »).
    const expected = flat.filter((n) => n["Node Type"] === flaggedType);
    expect(expected).toHaveLength(1);
    expect(flat.filter(comparesBroadcastAfter)).toEqual(expected);
  });

  it.each(CAS)("témoin, %s sans la comparaison sur la diffusion : passe", (_nom, plan) => {
    expect(() => expectIndexed(nodes(plan(false)))).not.toThrow();
  });

  it.each<[string, PlanNode]>([
    ["jobs_status_idx (tâches en échec, T53)", { "Node Type": "Index Scan", "Relation Name": "jobs", "Index Name": "jobs_status_idx" }],
    [
      "jobs_express_active_idx (tâches actives)",
      { "Node Type": "Bitmap Heap Scan", "Relation Name": "jobs", Plans: [{ "Node Type": "Bitmap Index Scan", "Index Name": "jobs_express_active_idx" }] },
    ],
    ["l'index de la diffusion", byIndex()],
  ])("témoin, Hash Cond sur la diffusion avec jobs lue par %s : passe", (_nom, jobsScan) => {
    expect(() => expectIndexed(nodes(hashJoin(true, jobsScan)))).not.toThrow();
  });
});

it("passage du worker : lancements échoués, retraits à faire et nouveaux essais lisent l'index", async () => {
  const deps = { db: pglite.db, now: () => new Date(), config: { jobMaxAttempts: 3 } } as unknown as WorkerDeps;
  const plans = await plansOf(() => scheduleExpressCleanups(deps));
  expect(plans).toHaveLength(3);
  plans.forEach(expectIndexed);
});

it("changement de client d'un écran : le contrôle des diffusions liées lit l'index", async () => {
  const plans = await plansOf(() => hasLiveExpress(pglite.db, f.ids.screenA));
  expect(plans).toHaveLength(1);
  plans.forEach(expectIndexed);
});

it("page « Diffusion express » : les dernières tâches des diffusions affichées lisent l'index", async () => {
  const data = createDataAccess(pglite.db);
  const shown = Array.from({ length: 20 }, (_, n) => `t56-${n + 1}`);
  const plans = await plansOf(() => data.expressBroadcasts.latestSyncJobs(f.ctx.a, shown));
  expect(plans).toHaveLength(1);
  plans.forEach(expectIndexed);
  // Un autre client n'obtient rien de ces diffusions.
  expect((await data.expressBroadcasts.latestSyncJobs(f.ctx.a, shown)).size).toBe(20);
  expect((await data.expressBroadcasts.latestSyncJobs(f.ctx.b, shown)).size).toBe(0);
});

it("T75b, liste des diffusions : une seule lecture de tâches pour les plus anciennes peut-être encore à l'écran, par l'index ; jamais celles des échecs finis", async () => {
  const { db } = f.handle;
  // Lancement en échec sans réponse claire, plus ancien que les 20 dernières, et pas fini.
  await db.execute(sql`UPDATE express_broadcasts SET ends_at = now() + interval '1 hour' WHERE id = 't56-40'`);
  await db.execute(sql`UPDATE jobs SET payload = payload || '{"eventMaybe":true}'::jsonb, status = 'failed' WHERE id = 't56-40-1'`);
  // Trente diffusions annulées (leurs tâches étaient déjà lues avant T75b).
  await db.execute(sql`DELETE FROM express_broadcasts WHERE status = 'cancelled' AND starts_at < now() - 301 * interval '2 hours'`);
  await db.execute(sql`ANALYZE`);
  const plans = await plansOf(async () => {
    const list = await listExpressBroadcasts(f.ctx.a, { data: createDataAccess(pglite.db) });
    expect(list.recent.map((b) => b.id)).toContain("t56-40");
  });
  expect(plans).toHaveLength(1);
  plans.forEach(expectIndexed);
  const asked = logged.find(({ query }) => query.includes("->> 'broadcastId' ="))!.params.map(String).filter((p) => p.startsWith("t56-"));
  // Ajoutée par T75b : elle seule, pas les 299 autres échecs.
  expect(asked.filter((id) => Number(id.slice(4)) % 10 !== 1)).toEqual(["t56-40"]);
});
