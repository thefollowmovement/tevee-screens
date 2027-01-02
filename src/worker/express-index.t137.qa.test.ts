// QA T137 : `expectIndexed` (src/worker/express-index.t56.test.ts) et la règle
// partagée `comparesBroadcastAfter` (src/test-utils/query-plan.ts) voient la
// comparaison sur la diffusion faite après coup dans « Hash Cond » / « Merge
// Cond » (seulement si `jobs` est lue par un parcours large dans le sous-arbre
// de la jointure) et dans le « Filter » d'un « Subquery Scan » / « CTE Scan ».
//
// Deux parties :
//   1. plans écrits à la main, passés à l'aide TELLE QU'ELLE EST dans le
//      fichier de T56 (lue, transpilée, comme dans express-index.t99b.qa) ;
//   2. vrais plans de PGlite (EXPLAIN (FORMAT JSON)) sur des requêtes écrites
//      ici exprès, pour prouver que la règle lit bien le texte que la base
//      écrit (et pas seulement celui des plans faits à la main). Les index
//      retirés pour forcer un plan le sont dans une transaction annulée.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { BROAD_JOBS_INDEXES, comparesBroadcastAfter, type PlanNode } from "@/test-utils/query-plan";

/** Nœud de plan avec les autres champs que la base peut écrire (texte libre). */
type Node = PlanNode & Record<string, unknown>;

const SOURCE = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "express-index.t56.test.ts"), "utf8");

function extract(pattern: RegExp, what: string): string {
  const m = SOURCE.match(pattern);
  if (!m) throw new Error(`${what} introuvable dans express-index.t56.test.ts`);
  return m[0];
}

const { INDEX, nodes, expectIndexed } = (() => {
  const code = [
    extract(/^const INDEX = .*;$/m, "INDEX"),
    extract(/^const nodes = .*;$/m, "nodes"),
    extract(/^function expectIndexed\([\s\S]*?\n\}$/m, "expectIndexed"),
  ].join("\n");
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  // Code de test du dépôt, lu juste au-dessus (aucune entrée extérieure).
  const build = new Function("expect", "comparesBroadcastAfter", `${js}\nreturn { INDEX, nodes, expectIndexed };`) as (
    e: typeof expect,
    rule: typeof comparesBroadcastAfter,
  ) => { INDEX: string; nodes: (n: PlanNode) => PlanNode[]; expectIndexed: (plan: PlanNode[]) => void };
  return build(expect, comparesBroadcastAfter);
})();

const BROADCAST = "((j.payload ->> 'broadcastId'::text) = eb.id)";
/** T140 : `Index Cond` avec la diffusion (lu sans elle, l'index de la diffusion est un parcours large). */
const ON_BROADCAST = "((client_id = 'a'::text) AND ((payload ->> 'broadcastId'::text) = 'x'::text))";
const byIndex = (): Node => ({ "Node Type": "Index Scan", "Relation Name": "jobs", "Index Name": INDEX, "Index Cond": ON_BROADCAST });
const seq = (table: string): Node => ({ "Node Type": "Seq Scan", "Relation Name": table });
const jobsBy = (nodeType: string, index: string): Node => ({ "Node Type": nodeType, "Relation Name": "jobs", "Index Name": index });
const bitmap = (...indexes: string[]): Node => ({
  "Node Type": "Bitmap Heap Scan",
  "Relation Name": "jobs",
  Plans:
    indexes.length === 1
      ? [{ "Node Type": "Bitmap Index Scan", "Index Name": indexes[0] }]
      : [{ "Node Type": "BitmapOr", Plans: indexes.map((i) => ({ "Node Type": "Bitmap Index Scan", "Index Name": i })) }],
});
/** T140 : le même parcours, l'index de la diffusion lu AVEC la diffusion (`Index Cond` sur le nœud qui porte l'index). */
const withBroadcastCond = (n: Node): Node =>
  n["Index Name"] === INDEX
    ? { ...n, "Index Cond": ON_BROADCAST }
    : { ...n, Plans: (n.Plans ?? []).map((p) => withBroadcastCond(p as Node)) };
const hashJoin = (cond: string, jobsSide: Node, other: Node = seq("express_broadcasts")): Node => ({
  "Node Type": "Hash Join",
  "Hash Cond": cond,
  Plans: [other, { "Node Type": "Hash", Plans: [jobsSide] }],
});
/** L'index de la diffusion sert ailleurs : un refus ne vient donc pas du premier critère. */
const withIndexElsewhere = (n: Node): Node => ({ "Node Type": "Append", Plans: [byIndex(), n] });

const passes = (root: Node) => expect(() => expectIndexed(nodes(root))).not.toThrow();
const fails = (root: Node) => {
  expect(nodes(root).map((n) => n["Index Name"])).toContain(INDEX);
  expect(() => expectIndexed(nodes(root))).toThrow();
};

describe("QA T137 — plans écrits à la main, aide de T56 telle qu'elle est", () => {
  it("l'aide lue est bien celle de T56 et elle appelle la règle partagée", () => {
    expect(INDEX).toBe("jobs_client_broadcast_type_idx");
    expect(extract(/^function expectIndexed\([\s\S]*?\n\}$/m, "expectIndexed")).toContain("comparesBroadcastAfter");
  });

  it("liste des parcours larges : exactement les deux index de la décision du Chef", () => {
    expect([...BROAD_JOBS_INDEXES].sort()).toEqual(["jobs_client_id_idx", "jobs_type_client_idx"]);
  });

  it("Hash Cond enfouie à 5 niveaux (Limit → Sort → Append → Hash Join → … → Nested Loop), jobs par jobs_client_id_idx : vue", () => {
    fails({
      "Node Type": "Limit",
      Plans: [
        {
          "Node Type": "Sort",
          Plans: [
            withIndexElsewhere(
              hashJoin(BROADCAST, {
                "Node Type": "Materialize",
                Plans: [
                  {
                    "Node Type": "Nested Loop",
                    Plans: [seq("express_broadcast_screens"), jobsBy("Index Scan", "jobs_client_id_idx")],
                  },
                ],
              }),
            ),
          ],
        },
      ],
    });
  });

  it("Hash Cond dans une jointure elle-même sous une autre jointure propre : seule l'intérieure est vue", () => {
    const inner = hashJoin(BROADCAST, seq("jobs"));
    const root: Node = {
      "Node Type": "Hash Join",
      "Hash Cond": "(eb.client_id = c.id)",
      Plans: [seq("clients"), { "Node Type": "Hash", Plans: [withIndexElsewhere(inner)] }],
    };
    fails(root);
    expect(nodes(root).filter(comparesBroadcastAfter)).toEqual([inner]);
  });

  it("jointure dont un côté lit jobs par l'index de la diffusion et l'autre en entier : refusée", () => {
    fails(hashJoin(BROADCAST, seq("jobs"), byIndex()));
    fails(hashJoin(BROADCAST, byIndex(), seq("jobs")));
  });

  it("Merge Cond, un côté par l'index de la diffusion, l'autre par jobs_type_client_idx : refusée", () => {
    fails({
      "Node Type": "Merge Join",
      "Merge Cond": "(eb.id = ((j.payload ->> 'broadcastId'::text)))",
      Plans: [byIndex(), { "Node Type": "Sort", Plans: [jobsBy("Index Scan", "jobs_type_client_idx")] }],
    });
  });

  it.each([
    ["Bitmap Heap Scan par jobs_client_id_idx", bitmap("jobs_client_id_idx")],
    ["Bitmap Heap Scan par jobs_type_client_idx", bitmap("jobs_type_client_idx")],
    ["BitmapOr : jobs_status_idx (permis) OU jobs_client_id_idx (large)", bitmap("jobs_status_idx", "jobs_client_id_idx")],
    ["Index Only Scan par jobs_type_client_idx", jobsBy("Index Only Scan", "jobs_type_client_idx")],
    ["Index Only Scan par jobs_client_id_idx", jobsBy("Index Only Scan", "jobs_client_id_idx")],
  ] as const)("Hash Cond sur la diffusion, jobs lue par %s : vue", (_nom, scan) => {
    fails(withIndexElsewhere(hashJoin(BROADCAST, scan)));
  });

  it.each([
    ["Index Only Scan par l'index de la diffusion (avec la diffusion)", withBroadcastCond(jobsBy("Index Only Scan", INDEX))],
    ["Bitmap Heap Scan par l'index de la diffusion (avec la diffusion)", withBroadcastCond(bitmap(INDEX))],
    ["BitmapOr : jobs_status_idx OU jobs_express_active_idx", bitmap("jobs_status_idx", "jobs_express_active_idx")],
    ["Index Only Scan par jobs_status_idx", jobsBy("Index Only Scan", "jobs_status_idx")],
  ] as const)("témoin, Hash Cond sur la diffusion, jobs lue par %s : passe", (_nom, scan) => {
    passes(withIndexElsewhere(hashJoin(BROADCAST, scan)));
    passes(
      withIndexElsewhere({
        "Node Type": "Merge Join",
        "Merge Cond": BROADCAST,
        Plans: [seq("express_broadcasts"), { "Node Type": "Sort", Plans: [scan] }],
      }),
    );
  });

  it("témoin : jobs lue en entier AILLEURS dans le plan, pas sous la jointure sur la diffusion : passe", () => {
    passes({ "Node Type": "Append", Plans: [seq("jobs"), hashJoin(BROADCAST, byIndex())] });
  });

  it("témoin : jointure sur la diffusion sans jobs dessous (une autre table s'appelle presque pareil) : passe", () => {
    passes(withIndexElsewhere(hashJoin(BROADCAST, seq("jobs_archive"))));
    passes(withIndexElsewhere(hashJoin(BROADCAST, seq("express_broadcast_screens"))));
  });

  it.each([
    ["autre clé : 'broadcastIds'", "((j.payload ->> 'broadcastIds'::text) = eb.id)"],
    ["autre clé : 'broadcast_id'", "((j.payload ->> 'broadcast_id'::text) = eb.id)"],
    ["casse différente : 'BroadcastId'", "((j.payload ->> 'BroadcastId'::text) = eb.id)"],
    ["client seulement", "(eb.client_id = j.client_id)"],
  ] as const)("témoin, Hash Cond / Merge Cond / Subquery Scan / CTE Scan sur %s, jobs lue en entier : passe", (_nom, cond) => {
    passes(withIndexElsewhere(hashJoin(cond, seq("jobs"))));
    passes(withIndexElsewhere({ "Node Type": "Merge Join", "Merge Cond": cond, Plans: [seq("express_broadcasts"), seq("jobs")] }));
    passes({ "Node Type": "Subquery Scan", Filter: cond, Plans: [byIndex()] });
    passes({ "Node Type": "CTE Scan", Filter: cond, Plans: [byIndex()] });
  });

  it.each([
    // T188 : gardé (aucun autre cas ne passe ce nœud seul sous un Nested Loop qui lit aussi jobs en entier) ;
    // `byIndex()` porte déjà cet Index Cond (ON_BROADCAST), écrit une seule fois.
    ["Index Cond", byIndex()],
    [
      "Recheck Cond",
      {
        "Node Type": "Bitmap Heap Scan",
        "Relation Name": "jobs",
        "Recheck Cond": "((payload ->> 'broadcastId'::text) = 'x'::text)",
        Plans: [{ "Node Type": "Bitmap Index Scan", "Index Name": INDEX }],
      },
    ],
    ["Sort Key", { "Node Type": "Sort", "Sort Key": ["((j.payload ->> 'broadcastId'::text))"], Plans: [byIndex()] }],
    ["Group Key", { "Node Type": "Aggregate", "Group Key": ["(j.payload ->> 'broadcastId'::text)"], Plans: [byIndex()] }],
    ["Output", { ...byIndex(), Output: ["(payload ->> 'broadcastId'::text)"] }],
    ["Cache Key (Memoize)", { "Node Type": "Memoize", "Cache Key": "eb.id", Plans: [{ ...byIndex(), "Index Cond": BROADCAST }] }],
    ["Filter d'une autre table", { "Node Type": "Seq Scan", "Relation Name": "express_broadcasts", Filter: "(id = 'broadcastId'::text)" }],
  ] as const)("témoin : 'broadcastId' écrit dans %s, sans comparaison après coup : passe", (_nom, node) => {
    passes(withIndexElsewhere({ "Node Type": "Nested Loop", Plans: [seq("jobs"), node as Node] }));
  });

  it("CTE Scan / Subquery Scan filtrés sur la diffusion : refusés même si le dessous lit jobs par l'index de la diffusion", () => {
    fails({ "Node Type": "CTE Scan", "CTE Name": "t", Filter: "((payload ->> 'broadcastId'::text) = 'x'::text)", Plans: [byIndex()] });
    fails({
      "Node Type": "Subquery Scan",
      Filter: "((s.payload ->> 'broadcastId'::text) = 'x'::text)",
      Plans: [{ "Node Type": "Limit", Plans: [byIndex()] }],
    });
    // CTE Scan enfoui sous une jointure par hachage propre et un tri.
    fails({
      "Node Type": "Sort",
      Plans: [
        {
          "Node Type": "Hash Join",
          "Hash Cond": "(t.client_id = c.id)",
          Plans: [
            { "Node Type": "CTE Scan", Filter: "(t.payload ->> 'broadcastId'::text) = ANY ($1)" },
            { "Node Type": "Hash", Plans: [seq("clients")] },
          ],
        },
        { ...byIndex(), "Parent Relationship": "InitPlan" },
      ],
    });
  });

  it("plans vides ou minimes : rien n'est signalé, et l'index manquant fait toujours refuser", () => {
    expect(() => expectIndexed([])).toThrow();
    expect(comparesBroadcastAfter({ "Node Type": "Result" })).toBe(false);
    expect(comparesBroadcastAfter({ "Node Type": "Result", Plans: [] })).toBe(false);
    // Condition sur la diffusion, mais aucun enfant (donc pas de jobs lue largement).
    expect(comparesBroadcastAfter({ "Node Type": "Hash Join", "Hash Cond": BROADCAST })).toBe(false);
    expect(comparesBroadcastAfter({ "Node Type": "Merge Join", "Merge Cond": BROADCAST, Plans: [] })).toBe(false);
    // Champs vides.
    expect(comparesBroadcastAfter({ "Node Type": "Subquery Scan", Filter: "" })).toBe(false);
    expect(comparesBroadcastAfter({ "Node Type": "Hash Join", "Hash Cond": "", Plans: [seq("jobs")] })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Vrais plans de la base (PGlite, même schéma qu'en production).

let f: Fixture;
beforeAll(async () => {
  f = await createFixture();
  await f.handle.db.execute(sql`ANALYZE`);
});
afterAll(() => f.handle.close());

/**
 * Plan réel de `query`, dans une transaction annulée : `setup` peut retirer
 * des index ou couper des stratégies (`SET LOCAL`) sans rien laisser derrière.
 */
async function realPlan(setup: string[], query: string): Promise<PlanNode[]> {
  const { db } = f.handle;
  await db.execute(sql.raw("BEGIN"));
  try {
    for (const s of setup) await db.execute(sql.raw(s));
    const r = (await db.execute(sql.raw(`EXPLAIN (FORMAT JSON) ${query}`))) as unknown as { rows: { "QUERY PLAN": { Plan: PlanNode }[] }[] };
    return nodes(r.rows[0]!["QUERY PLAN"][0]!.Plan);
  } finally {
    await db.execute(sql.raw("ROLLBACK"));
  }
}

const NO_NESTLOOP = ["SET LOCAL enable_nestloop = off"];
const HASH_ONLY = [...NO_NESTLOOP, "SET LOCAL enable_mergejoin = off"];
const MERGE_ONLY = [...NO_NESTLOOP, "SET LOCAL enable_hashjoin = off"];
const INDEX_ONLY = ["SET LOCAL enable_seqscan = off", "SET LOCAL enable_bitmapscan = off"];
const JOIN = "SELECT eb.id, j.id FROM express_broadcasts eb JOIN jobs j ON j.payload ->> 'broadcastId' = eb.id";
const types = (plan: PlanNode[]) => plan.filter(comparesBroadcastAfter).map((n) => n["Node Type"]);

describe("QA T137 — vrais plans de PGlite", () => {
  it("chaque index de la liste large, et ceux laissés permis, existent bien sur jobs (pas de nom périmé)", async () => {
    const r = (await f.handle.db.execute(sql`SELECT indexname FROM pg_indexes WHERE tablename = 'jobs'`)) as unknown as {
      rows: { indexname: string }[];
    };
    const names = r.rows.map((row) => row.indexname);
    for (const name of [...BROAD_JOBS_INDEXES, "jobs_status_idx", "jobs_express_active_idx", INDEX]) expect(names).toContain(name);
  });

  it("Hash Join, jobs lue en entier (Seq Scan) : la jointure est signalée", async () => {
    const plan = await realPlan(HASH_ONLY, JOIN);
    expect(plan.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "jobs")).toBe(true);
    expect(plan.find((n) => n["Node Type"] === "Hash Join")?.["Hash Cond"]).toContain("'broadcastId'");
    expect(types(plan)).toEqual(["Hash Join"]);
  });

  it("Merge Join, jobs lue en entier : la jointure est signalée", async () => {
    const plan = await realPlan(MERGE_ONLY, JOIN);
    expect(plan.find((n) => n["Node Type"] === "Merge Join")?.["Merge Cond"]).toContain("'broadcastId'");
    expect(types(plan)).toEqual(["Merge Join"]);
  });

  it("Hash Join, jobs lue par jobs_client_id_idx (index de la diffusion retiré) : signalée", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, ...INDEX_ONLY, `DROP INDEX ${INDEX}`],
      `${JOIN} WHERE j.client_id = '${f.ids.A}'`,
    );
    expect(plan.map((n) => n["Index Name"])).toContain("jobs_client_id_idx");
    expect(types(plan)).toEqual(["Hash Join"]);
  });

  it("Hash Join, jobs lue par jobs_type_client_idx (index de la diffusion et du client retirés) : signalée", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, ...INDEX_ONLY, `DROP INDEX ${INDEX}`, "DROP INDEX jobs_client_id_idx"],
      `${JOIN} WHERE j.type = 'sync_express' AND j.client_id = '${f.ids.A}'`,
    );
    expect(plan.map((n) => n["Index Name"])).toContain("jobs_type_client_idx");
    expect(types(plan)).toEqual(["Hash Join"]);
  });

  it("témoin : Hash Join, jobs lue par jobs_status_idx (tâches en échec, T53) : non signalée", async () => {
    const plan = await realPlan([...HASH_ONLY, ...INDEX_ONLY], `${JOIN} WHERE j.status = 'failed'`);
    expect(plan.map((n) => n["Index Name"])).toContain("jobs_status_idx");
    expect(plan.find((n) => n["Node Type"] === "Hash Join")?.["Hash Cond"]).toContain("'broadcastId'");
    expect(types(plan)).toEqual([]);
  });

  it("CTE matérialisée filtrée sur la diffusion : le CTE Scan est signalé, même lue par l'index de la diffusion", async () => {
    const plan = await realPlan(
      [],
      `WITH t AS MATERIALIZED (SELECT * FROM jobs WHERE client_id = '${f.ids.A}') SELECT * FROM t WHERE t.payload ->> 'broadcastId' = 'x'`,
    );
    expect(types(plan)).toEqual(["CTE Scan"]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it("sous-requête coupée (LIMIT) puis filtrée sur la diffusion : le Subquery Scan est signalé", async () => {
    const plan = await realPlan(
      [],
      `SELECT * FROM (SELECT * FROM jobs WHERE client_id = '${f.ids.A}' LIMIT 100) s WHERE s.payload ->> 'broadcastId' = 'x'`,
    );
    expect(types(plan)).toEqual(["Subquery Scan"]);
  });

  it("témoin : la bonne lecture (diffusion cherchée par l'index) passe expectIndexed", async () => {
    const plan = await realPlan(
      ["SET LOCAL enable_seqscan = off"],
      `SELECT * FROM jobs WHERE client_id = '${f.ids.A}' AND payload ->> 'broadcastId' = 'x' AND type = 'sync_express'`,
    );
    expect(plan.map((n) => n["Index Name"])).toContain(INDEX);
    expect(() => expectIndexed(plan)).not.toThrow();
  });
});
