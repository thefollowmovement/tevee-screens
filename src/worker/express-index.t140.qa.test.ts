// QA T140 : la règle partagée `comparesBroadcastAfter`
// (src/test-utils/query-plan.ts) compte l'index de la diffusion
// (`jobs_client_broadcast_type_idx`) comme un parcours large quand son
// `Index Cond` ne contient pas `'broadcastId'` (depuis T188 : ne compare pas
// la diffusion par une égalité). Cas limites :
//   1. plans écrits à la main, passés à `expectIndexed` TELLE QU'ELLE EST dans
//      express-index.t56.test.ts (lue, transpilée, comme express-index.t140) :
//      BitmapAnd / BitmapOr, autres écritures de la diffusion dans l'`Index
//      Cond` (sans guillemets, autre clé, autre casse), `Recheck Cond`,
//      plusieurs lectures du même index, jointures externes ;
//   2. vrais plans de PGlite, AVEC `jobs_client_id_idx` présent (le cas exact
//      vu par la QA de T137) : Hash Join, Merge Join (l'ordre de l'index sert
//      la jointure), jointures externe / semi / anti, sous-requête, CTE ;
//   3. anciennes limites, levées par T188 (aucune requête de l'application ne
//      les écrit) : une condition sur la diffusion qui n'est PAS une égalité
//      (`IS NOT NULL`, plage) dans l'`Index Cond` faisait passer la lecture
//      pour « par la diffusion » alors qu'elle rend toutes les tâches du
//      client. La règle ne compte plus que l'égalité : ces tests, inversés,
//      vérifient qu'elles sont signalées.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { BROAD_JOBS_INDEXES, BROADCAST_INDEX, comparesBroadcastAfter, type PlanNode } from "@/test-utils/query-plan";

/** Nœud de plan avec les autres champs que la base peut écrire (`Recheck Cond`, `Join Type`…). */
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

const BROADCAST = "(eb.id = (j.payload ->> 'broadcastId'::text))";
const CLIENT_ONLY = "(client_id = 'a'::text)";
const WITH_BROADCAST = "((client_id = 'a'::text) AND ((payload ->> 'broadcastId'::text) = 'x'::text))";
const STATUS = "(status = 'failed'::job_status)";

const seq = (table: string): Node => ({ "Node Type": "Seq Scan", "Relation Name": table });
const indexScan = (indexCond: string | undefined, nodeType = "Index Scan"): Node => ({
  "Node Type": nodeType,
  "Relation Name": "jobs",
  "Index Name": INDEX,
  ...(indexCond === undefined ? {} : { "Index Cond": indexCond }),
});
const bitmapIndex = (index: string, indexCond: string): Node => ({ "Node Type": "Bitmap Index Scan", "Index Name": index, "Index Cond": indexCond });
const heap = (recheck: string, child: Node): Node => ({ "Node Type": "Bitmap Heap Scan", "Relation Name": "jobs", "Recheck Cond": recheck, Plans: [child] });
const hashJoin = (cond: string, jobsSide: Node, joinType = "Inner"): Node => ({
  "Node Type": "Hash Join",
  "Join Type": joinType,
  "Hash Cond": cond,
  Plans: [seq("express_broadcasts"), { "Node Type": "Hash", Plans: [jobsSide] }],
});
const mergeJoin = (cond: string, jobsSide: Node, joinType = "Inner"): Node => ({
  "Node Type": "Merge Join",
  "Join Type": joinType,
  "Merge Cond": cond,
  Plans: [{ "Node Type": "Index Only Scan", "Relation Name": "express_broadcasts", "Index Name": "express_broadcasts_pkey" }, jobsSide],
});
const flaggedTypes = (plan: PlanNode[]) => plan.filter(comparesBroadcastAfter).map((n) => n["Node Type"]);

describe("QA T140 — plans écrits à la main", () => {
  it("la liste large de T137 n'a pas changé (l'index de la diffusion est traité à part, pas ajouté à la liste)", () => {
    expect([...BROAD_JOBS_INDEXES].sort()).toEqual(["jobs_client_id_idx", "jobs_type_client_idx"]);
    expect(BROAD_JOBS_INDEXES).not.toContain(BROADCAST_INDEX);
    expect(BROADCAST_INDEX).toBe(INDEX);
  });

  describe("BitmapAnd / BitmapOr qui combinent l'index de la diffusion", () => {
    const LARGE: readonly [string, Node][] = [
      ["BitmapAnd : index de la diffusion (client seul) ET jobs_status_idx", { "Node Type": "BitmapAnd", Plans: [bitmapIndex(INDEX, CLIENT_ONLY), bitmapIndex("jobs_status_idx", STATUS)] }],
      ["BitmapOr : index de la diffusion (client seul) OU jobs_status_idx", { "Node Type": "BitmapOr", Plans: [bitmapIndex(INDEX, CLIENT_ONLY), bitmapIndex("jobs_status_idx", STATUS)] }],
      ["BitmapOr : index de la diffusion avec la diffusion OU le même index par le client seul", { "Node Type": "BitmapOr", Plans: [bitmapIndex(INDEX, WITH_BROADCAST), bitmapIndex(INDEX, CLIENT_ONLY)] }],
      ["BitmapAnd : index de la diffusion avec la diffusion ET jobs_client_id_idx (large de T137)", { "Node Type": "BitmapAnd", Plans: [bitmapIndex(INDEX, WITH_BROADCAST), bitmapIndex("jobs_client_id_idx", CLIENT_ONLY)] }],
      ["BitmapOr dans BitmapAnd, l'index de la diffusion par le client seul tout en bas", { "Node Type": "BitmapAnd", Plans: [bitmapIndex("jobs_status_idx", STATUS), { "Node Type": "BitmapOr", Plans: [bitmapIndex("jobs_express_active_idx", "(x)"), bitmapIndex(INDEX, CLIENT_ONLY)] }] }],
    ];
    it.each(LARGE)("Hash Cond sur la diffusion au-dessus de %s : vue", (_nom, combo) => {
      const join = hashJoin(BROADCAST, heap("(recheck)", combo));
      const flat = nodes(join);
      expect(flat.map((n) => n["Index Name"])).toContain(INDEX);
      expect(flat.filter(comparesBroadcastAfter)).toEqual([join]);
      expect(() => expectIndexed(flat)).toThrow();
    });

    const WITNESS: readonly [string, Node][] = [
      ["BitmapAnd : index de la diffusion avec la diffusion ET jobs_status_idx", { "Node Type": "BitmapAnd", Plans: [bitmapIndex(INDEX, WITH_BROADCAST), bitmapIndex("jobs_status_idx", STATUS)] }],
      ["BitmapOr : l'index de la diffusion deux fois, avec deux diffusions", { "Node Type": "BitmapOr", Plans: [bitmapIndex(INDEX, WITH_BROADCAST), bitmapIndex(INDEX, WITH_BROADCAST.replace("'x'", "'y'"))] }],
    ];
    it.each(WITNESS)("témoin, Hash Cond / Merge Cond sur la diffusion au-dessus de %s : passe", (_nom, combo) => {
      for (const join of [hashJoin(BROADCAST, heap("(recheck)", combo)), mergeJoin(BROADCAST, heap("(recheck)", combo))]) {
        expect(comparesBroadcastAfter(join)).toBe(false);
        expect(() => expectIndexed(nodes(join))).not.toThrow();
      }
    });
  });

  describe("autres écritures de la diffusion dans l'Index Cond", () => {
    // Seule la clé JSON exacte, entre apostrophes, compte comme « lu par la diffusion ».
    const NOT_BROADCAST: readonly [string, string][] = [
      ["broadcastId sans guillemets", "((client_id = 'a'::text) AND (payload ->> broadcastId = 'x'::text))"],
      ["broadcastId entre guillemets doubles (une colonne, pas la clé JSON)", '((client_id = \'a\'::text) AND ("broadcastId" = \'x\'::text))'],
      ["autre casse ('broadcastid', autre clé JSON)", "((client_id = 'a'::text) AND ((payload ->> 'broadcastid'::text) = 'x'::text))"],
      ["clé voisine ('broadcastIds')", "((client_id = 'a'::text) AND ((payload ->> 'broadcastIds'::text) = 'x'::text))"],
      ["clé voisine ('oldbroadcastId')", "((client_id = 'a'::text) AND ((payload ->> 'oldbroadcastId'::text) = 'x'::text))"],
      ["autre clé du payload ('campaignId')", "((client_id = 'a'::text) AND ((payload ->> 'campaignId'::text) = 'x'::text))"],
      ["Index Cond vide", ""],
    ];
    it.each(NOT_BROADCAST)("Index Cond avec %s, puis Hash Cond sur la diffusion : vue", (_nom, cond) => {
      for (const scan of [indexScan(cond), indexScan(cond, "Index Only Scan"), heap(cond, bitmapIndex(INDEX, cond))]) {
        const join = hashJoin(BROADCAST, scan);
        expect(flaggedTypes(nodes(join))).toEqual(["Hash Join"]);
        expect(() => expectIndexed(nodes(join))).toThrow();
      }
    });

    it("la diffusion dans le Filter du parcours (pas dans l'Index Cond) : vue par la règle de T56, et par la Hash Cond", () => {
      const scan = { ...indexScan(CLIENT_ONLY), Filter: "((payload ->> 'broadcastId'::text) = 'x'::text)" };
      const join = hashJoin(BROADCAST, scan);
      const flat = nodes(join);
      expect(flat.filter(comparesBroadcastAfter)).toEqual([join, scan]);
      expect(() => expectIndexed(flat)).toThrow();
    });
  });

  describe("Recheck Cond", () => {
    it("témoin : Recheck Cond sans la diffusion mais Index Cond du Bitmap Index Scan avec : passe (l'Index Cond décide)", () => {
      const join = hashJoin(BROADCAST, heap(CLIENT_ONLY, bitmapIndex(INDEX, WITH_BROADCAST)));
      expect(comparesBroadcastAfter(join)).toBe(false);
      expect(() => expectIndexed(nodes(join))).not.toThrow();
    });

    it("l'Index Cond écrit en « Recheck Cond » sur le Bitmap Index Scan lui-même (champ mal nommé) : compté comme absent, donc vue", () => {
      const child: Node = { "Node Type": "Bitmap Index Scan", "Index Name": INDEX, "Recheck Cond": WITH_BROADCAST };
      const join = hashJoin(BROADCAST, heap(WITH_BROADCAST, child));
      expect(flaggedTypes(nodes(join))).toEqual(["Hash Join"]);
    });

    it("un Bitmap Heap Scan qui porterait lui-même le nom de l'index (jamais écrit par la base) ne compte pas : seul son Bitmap Index Scan décide", () => {
      const odd: Node = { ...heap(CLIENT_ONLY, bitmapIndex(INDEX, WITH_BROADCAST)), "Index Name": INDEX };
      expect(comparesBroadcastAfter(hashJoin(BROADCAST, odd))).toBe(false);
    });
  });

  describe("plusieurs lectures du même index", () => {
    it("deux lectures sous la même jointure, une par la diffusion, l'autre par le client seul : vue", () => {
      const both: Node = { "Node Type": "Append", Plans: [indexScan(WITH_BROADCAST), indexScan(CLIENT_ONLY)] };
      const join = hashJoin(BROADCAST, both);
      expect(flaggedTypes(nodes(join))).toEqual(["Hash Join"]);
    });

    it("deux jointures côte à côte : seule celle qui lit l'index par le client seul est signalée", () => {
      const good = hashJoin(BROADCAST, indexScan(WITH_BROADCAST));
      const bad = mergeJoin(BROADCAST, indexScan(CLIENT_ONLY));
      const flat = nodes({ "Node Type": "Append", Plans: [good, bad] });
      expect(flat.filter(comparesBroadcastAfter)).toEqual([bad]);
      expect(() => expectIndexed(flat)).toThrow();
    });

    it("jointure dans une jointure : la jointure du dessus est signalée aussi (la lecture large est dans son sous-arbre)", () => {
      const inner = hashJoin(BROADCAST, indexScan(CLIENT_ONLY));
      const outer: Node = { "Node Type": "Hash Join", "Hash Cond": "(s.broadcast_id = (j.payload ->> 'broadcastId'::text))", Plans: [inner, { "Node Type": "Hash", Plans: [seq("express_broadcast_screens")] }] };
      expect(nodes(outer).filter(comparesBroadcastAfter)).toEqual([outer, inner]);
    });

    it("témoin : l'index lu deux fois, chaque fois par la diffusion : passe", () => {
      const both: Node = { "Node Type": "Append", Plans: [indexScan(WITH_BROADCAST), indexScan(WITH_BROADCAST, "Index Only Scan")] };
      expect(() => expectIndexed(nodes(hashJoin(BROADCAST, both)))).not.toThrow();
    });
  });

  describe("jointures externes, semi, anti", () => {
    it.each(["Left", "Right", "Full", "Semi", "Anti", "Right Anti"])("Join Type %s, index de la diffusion par le client seul : vue (Hash et Merge)", (joinType) => {
      for (const join of [hashJoin(BROADCAST, indexScan(CLIENT_ONLY), joinType), mergeJoin(BROADCAST, indexScan(CLIENT_ONLY), joinType)]) {
        expect(flaggedTypes(nodes(join))).toHaveLength(1);
        expect(() => expectIndexed(nodes(join))).toThrow();
      }
    });
  });

  describe("sous-requête / CTE", () => {
    it("la lecture par le client seul sous un Subquery Scan haché : vue", () => {
      const join = hashJoin("(eb.id = (s.payload ->> 'broadcastId'::text))", { "Node Type": "Subquery Scan", Alias: "s", Plans: [indexScan(CLIENT_ONLY)] });
      expect(flaggedTypes(nodes(join))).toEqual(["Hash Join"]);
    });

    it("CTE lue par le client seul (InitPlan sous la jointure), puis Hash Cond sur la diffusion : vue", () => {
      const join: Node = {
        "Node Type": "Hash Join",
        "Hash Cond": "(eb.id = (t.payload ->> 'broadcastId'::text))",
        Plans: [
          { ...indexScan(CLIENT_ONLY), "Parent Relationship": "InitPlan", "Subplan Name": "CTE t" } as Node,
          seq("express_broadcasts"),
          { "Node Type": "Hash", Plans: [{ "Node Type": "CTE Scan", "CTE Name": "t" } as Node] },
        ],
      };
      expect(flaggedTypes(nodes(join))).toEqual(["Hash Join"]);
    });
  });
});

// ---------------------------------------------------------------------------
// Vrais plans de la base (PGlite, même schéma qu'en production), AVEC tous les
// index de `jobs` présents (rien n'est retiré) : la base choisit d'elle-même
// l'index de la diffusion pour lire « les tâches du client ».

let f: Fixture;
beforeAll(async () => {
  f = await createFixture();
  await f.handle.db.execute(sql`ANALYZE`);
});
afterAll(() => f.handle.close());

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

const NO_SEQ = ["SET LOCAL enable_seqscan = off", "SET LOCAL enable_bitmapscan = off"];
const HASH_ONLY = ["SET LOCAL enable_nestloop = off", "SET LOCAL enable_mergejoin = off", ...NO_SEQ];
const MERGE_ONLY = ["SET LOCAL enable_nestloop = off", "SET LOCAL enable_hashjoin = off", "SET LOCAL enable_seqscan = off"];
const JOIN = "SELECT eb.id, j.id FROM express_broadcasts eb JOIN jobs j ON j.payload ->> 'broadcastId' = eb.id";
const broadcastScans = (plan: PlanNode[]) => plan.filter((n) => n["Index Name"] === INDEX);
/** La lecture de `jobs` : par l'index de la diffusion, sur le client seul. */
function expectClientOnlyRead(plan: PlanNode[]) {
  const scans = broadcastScans(plan);
  expect(scans).toHaveLength(1);
  expect(scans[0]!["Index Cond"]).toContain(`client_id = '${f.ids.A}'`);
  expect(scans[0]!["Index Cond"]).not.toContain("broadcastId");
  // `jobs_client_id_idx` existe mais la base ne le prend pas : l'ancienne liste large ne pouvait rien voir.
  expect(plan.map((n) => n["Index Name"]).filter((i) => i !== undefined && BROAD_JOBS_INDEXES.includes(i))).toEqual([]);
}

describe("QA T140 — vrais plans de PGlite, tous les index présents", () => {
  it("jobs_client_id_idx et jobs_type_client_idx existent bien dans la base de ces tests", async () => {
    const r = (await f.handle.db.execute(sql`SELECT indexname FROM pg_indexes WHERE tablename = 'jobs'`)) as unknown as { rows: { indexname: string }[] };
    const names = r.rows.map((row) => row.indexname);
    for (const name of [...BROAD_JOBS_INDEXES, INDEX]) expect(names).toContain(name);
  });

  it("cas exact de la QA T137 : Hash Join, index de la diffusion lu par le client seul : signalé", async () => {
    const plan = await realPlan(HASH_ONLY, `${JOIN} WHERE j.client_id = '${f.ids.A}'`);
    expectClientOnlyRead(plan);
    expect(plan.find((n) => n["Node Type"] === "Hash Join")?.["Hash Cond"]).toContain("'broadcastId'");
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it("Merge Join servi par l'ordre de l'index de la diffusion (aucun tri) : signalé", async () => {
    const plan = await realPlan(MERGE_ONLY, `${JOIN} WHERE j.client_id = '${f.ids.A}'`);
    expectClientOnlyRead(plan);
    expect(plan.map((n) => n["Node Type"])).not.toContain("Sort");
    expect(plan.find((n) => n["Node Type"] === "Merge Join")?.["Merge Cond"]).toContain("'broadcastId'");
    expect(flaggedTypes(plan)).toEqual(["Merge Join"]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it("client ET type dans l'Index Cond (sans la diffusion) : signalé", async () => {
    const plan = await realPlan(HASH_ONLY, `${JOIN} WHERE j.client_id = '${f.ids.A}' AND j.type = 'sync_express'`);
    expect(broadcastScans(plan)[0]!["Index Cond"]).toContain("type = 'sync_express'");
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
  });

  it("index de la diffusion parcouru en entier (aucun Index Cond), Hash Cond sur la diffusion et le client : signalé", async () => {
    const plan = await realPlan(HASH_ONLY, `${JOIN} AND j.client_id = eb.client_id`);
    const scans = broadcastScans(plan);
    expect(scans).toHaveLength(1);
    expect(scans[0]!["Index Cond"]).toBeUndefined();
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
  });

  it.each([
    ["LEFT JOIN", "Left", `SELECT eb.id, j.id FROM express_broadcasts eb LEFT JOIN jobs j ON j.payload ->> 'broadcastId' = eb.id AND j.client_id = '%A%'`],
    ["IN (sous-requête) : semi-jointure", "Semi", `SELECT eb.id FROM express_broadcasts eb WHERE eb.id IN (SELECT j.payload ->> 'broadcastId' FROM jobs j WHERE j.client_id = '%A%')`],
    ["NOT EXISTS : anti-jointure", "Anti", `SELECT eb.id FROM express_broadcasts eb WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.client_id = '%A%' AND j.payload ->> 'broadcastId' = eb.id)`],
  ])("%s, index de la diffusion par le client seul : signalé", async (_nom, joinType, query) => {
    const plan = await realPlan(HASH_ONLY, query.replace("%A%", f.ids.A));
    expectClientOnlyRead(plan);
    const join = plan.find((n) => n["Node Type"] === "Hash Join") as Node | undefined;
    expect(join?.["Join Type"]).toBe(joinType);
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it("sous-requête non aplatie (OFFSET 0) jointe sur la diffusion : signalé", async () => {
    const plan = await realPlan(
      HASH_ONLY,
      `SELECT eb.id, s.id FROM express_broadcasts eb JOIN (SELECT * FROM jobs WHERE client_id = '${f.ids.A}' OFFSET 0) s ON s.payload ->> 'broadcastId' = eb.id`,
    );
    expectClientOnlyRead(plan);
    expect(plan.map((n) => n["Node Type"])).toContain("Subquery Scan");
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
  });

  it("CTE matérialisée jointe sur la diffusion (pas de Filter sur le CTE Scan) : signalé par la Hash Cond", async () => {
    const plan = await realPlan(
      HASH_ONLY,
      `WITH t AS MATERIALIZED (SELECT * FROM jobs WHERE client_id = '${f.ids.A}') SELECT eb.id, t.id FROM express_broadcasts eb JOIN t ON t.payload ->> 'broadcastId' = eb.id`,
    );
    expectClientOnlyRead(plan);
    const cte = plan.find((n) => n["Node Type"] === "CTE Scan");
    expect(cte).toBeDefined();
    expect(cte!.Filter).toBeUndefined();
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
  });

  it("deux lectures du même index (UNION ALL) : seule la jointure qui lit par le client seul est signalée", async () => {
    const plan = await realPlan(
      HASH_ONLY,
      `SELECT eb.id FROM express_broadcasts eb JOIN jobs j ON j.payload ->> 'broadcastId' = eb.id AND j.client_id = '${f.ids.A}'
       UNION ALL SELECT j2.id FROM jobs j2 WHERE j2.client_id = '${f.ids.A}' AND j2.payload ->> 'broadcastId' = 'x'`,
    );
    const conds = broadcastScans(plan).map((n) => n["Index Cond"] ?? "");
    expect(conds).toHaveLength(2);
    expect(conds.filter((c) => c.includes("'broadcastId'"))).toHaveLength(1);
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
  });

  it("témoin : Nested Loop, l'index de la diffusion cherché par la diffusion de chaque ligne (Index Cond paramétré) : passe", async () => {
    const plan = await realPlan(
      ["SET LOCAL enable_hashjoin = off", "SET LOCAL enable_mergejoin = off", "SET LOCAL enable_seqscan = off"],
      `${JOIN} AND j.client_id = eb.client_id`,
    );
    const scans = broadcastScans(plan);
    expect(scans).toHaveLength(1);
    expect(scans[0]!["Index Cond"]).toContain("'broadcastId'");
    expect(scans[0]!["Index Cond"]).toContain("eb.id");
    expect(flaggedTypes(plan)).toEqual([]);
    expect(() => expectIndexed(plan)).not.toThrow();
  });
});

describe("QA T140 — anciennes limites (levées par T188) : condition sur la diffusion qui n'est pas une égalité", () => {
  // Avant T188, la règle lisait seulement « 'broadcastId' présent dans l'Index
  // Cond ». Une condition `IS NOT NULL` ou une plage sur la diffusion y met le
  // mot, alors que la lecture rend (presque) toutes les tâches du client.
  // Depuis T188, seule une égalité (`=`, `= ANY`) compte : tests inversés.
  it.each([
    ["IS NOT NULL", "j.payload ->> 'broadcastId' IS NOT NULL", "IS NOT NULL"],
    ["plage (> '')", "j.payload ->> 'broadcastId' > ''", "> ''::text"],
  ])("Hash Join, Index Cond client + %s sur la diffusion : signalé (T188)", async (_nom, where, written) => {
    const plan = await realPlan(HASH_ONLY, `${JOIN} WHERE j.client_id = '${f.ids.A}' AND ${where}`);
    const scans = broadcastScans(plan);
    expect(scans).toHaveLength(1);
    expect(scans[0]!["Index Cond"]).toContain("'broadcastId'");
    expect(scans[0]!["Index Cond"]).toContain(written);
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
  });

  it("préfixe LIKE (changé en plage dans l'Index Cond) : la jointure est signalée (T188), et le parcours par son Filter (règle de T56)", async () => {
    const plan = await realPlan(HASH_ONLY, `${JOIN} WHERE j.client_id = '${f.ids.A}' AND j.payload ->> 'broadcastId' LIKE 't56-%'`);
    const scans = broadcastScans(plan);
    expect(scans).toHaveLength(1);
    expect(scans[0]!["Index Cond"]).toContain(">= 't56-'::text");
    expect(scans[0]!.Filter).toContain("'broadcastId'");
    expect(flaggedTypes(plan)).toEqual(["Hash Join", "Index Scan"]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it("la valeur 'broadcastId' comparée au client (texte, pas la clé) : signalé (T188)", async () => {
    const plan = await realPlan(HASH_ONLY, `${JOIN} WHERE j.client_id = 'broadcastId'`);
    expect(broadcastScans(plan)[0]!["Index Cond"]).toBe("(client_id = 'broadcastId'::text)");
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
  });
});
