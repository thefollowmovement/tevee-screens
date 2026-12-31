// QA T188 : la règle partagée `comparesBroadcastAfter`
// (src/test-utils/query-plan.ts) ne compte l'index de la diffusion
// (`jobs_client_broadcast_type_idx`) comme « lu par la diffusion » que si son
// `Index Cond` compare la diffusion par une égalité (`=`, `= ANY`). Cas limites :
//   1. plans écrits à la main, passés à `expectIndexed` TELLE QU'ELLE EST dans
//      express-index.t56.test.ts (lue, transpilée, comme express-index.t140) :
//      formes qui ressemblent à une égalité sans en être une sur la diffusion
//      (autre colonne, autre opérateur JSON, comparaison de lignes, fonction
//      autour de la clé, `IS NOT DISTINCT FROM`, texte de la condition caché
//      dans une valeur), et égalités que la base écrit vraiment ;
//   2. vrais plans de PGlite (PostgreSQL 18), dans une transaction annulée :
//      `ROW(...) > ROW(...)`, `BitmapOr` (égalité OU client seul, égalité OU
//      égalité), `= ALL`, `<> ALL`, `IS NOT DISTINCT FROM`, motif `~ '^…'`,
//      `IN (…)` et `OR` changés en `= ANY`, saut de colonne (sans le client),
//      Merge Join, `EXPLAIN VERBOSE` (préfixe de table) ;
//   3. limite connue (non bloquante, aucun test du dépôt n'utilise VERBOSE) :
//      en `EXPLAIN VERBOSE` avec un alias entre guillemets (`"J".payload`), une
//      vraie égalité sur la diffusion n'est pas reconnue : signalée à tort. Le
//      test fige ce comportement : si la règle accepte ces alias, l'inverser.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { comparesBroadcastAfter, type PlanNode } from "@/test-utils/query-plan";

/** Nœud de plan avec les autres champs que la base peut écrire (`Join Type`…). */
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
const KEY = "(payload ->> 'broadcastId'::text)";
const CLIENT = "(client_id = 'a'::text)";

const seq = (table: string): Node => ({ "Node Type": "Seq Scan", "Relation Name": table });
const indexScan = (indexCond: string, nodeType = "Index Scan"): Node => ({ "Node Type": nodeType, "Relation Name": "jobs", "Index Name": INDEX, "Index Cond": indexCond });
const bitmapIndex = (indexCond: string): Node => ({ "Node Type": "Bitmap Index Scan", "Index Name": INDEX, "Index Cond": indexCond });
const heap = (child: Node): Node => ({ "Node Type": "Bitmap Heap Scan", "Relation Name": "jobs", "Recheck Cond": "(recheck)", Plans: [child] });
/** Les trois façons dont la base lit `jobs` par un index. */
const SCANS: readonly [string, (cond: string) => Node][] = [
  ["Index Scan", (c) => indexScan(c)],
  ["Index Only Scan", (c) => indexScan(c, "Index Only Scan")],
  ["Bitmap Heap Scan", (c) => heap(bitmapIndex(c))],
];
const hashJoin = (cond: string, jobsSide: Node): Node => ({
  "Node Type": "Hash Join",
  "Hash Cond": cond,
  Plans: [seq("express_broadcasts"), { "Node Type": "Hash", Plans: [jobsSide] }],
});
const mergeJoin = (cond: string, jobsSide: Node): Node => ({
  "Node Type": "Merge Join",
  "Merge Cond": cond,
  Plans: [{ "Node Type": "Index Only Scan", "Relation Name": "express_broadcasts", "Index Name": "express_broadcasts_pkey" }, jobsSide],
});
const flaggedTypes = (plan: PlanNode[]) => plan.filter(comparesBroadcastAfter).map((n) => n["Node Type"]);

describe("QA T188 — plans écrits à la main : ce qui ressemble à une égalité sur la diffusion sans en être une", () => {
  const LOOKALIKES: readonly [string, string][] = [
    ["autre colonne dont le nom finit par payload (old_payload)", `(${CLIENT} AND ((old_payload ->> 'broadcastId'::text) = 'x'::text))`],
    ["autre colonne, préfixe de table (j.old_payload)", `(${CLIENT} AND ((j.old_payload ->> 'broadcastId'::text) = 'x'::text))`],
    ["opérateur JSON -> (pas ->>), comparé à du jsonb", `(${CLIENT} AND ((payload -> 'broadcastId'::text) = '"x"'::jsonb))`],
    ["chemin #>> '{broadcastId}'", `(${CLIENT} AND ((payload #>> '{broadcastId}'::text[]) = 'x'::text))`],
    ["clé sans transtypage écrit (forme jamais écrite par la base)", `(${CLIENT} AND ((payload ->> 'broadcastId') = 'x'::text))`],
    ["fonction autour de la clé (lower)", `(${CLIENT} AND (lower(${KEY}) = 'x'::text))`],
    ["COALESCE autour de la clé", `(${CLIENT} AND (COALESCE(${KEY}, ''::text) = 'x'::text))`],
    ["IS NOT DISTINCT FROM (écrit NOT … IS DISTINCT FROM)", `(${CLIENT} AND (NOT (${KEY} IS DISTINCT FROM 'x'::text)))`],
    ["IS DISTINCT FROM", `(${CLIENT} AND (${KEY} IS DISTINCT FROM 'x'::text))`],
    ["<> ALL (NOT IN)", `(${CLIENT} AND (${KEY} <> ALL ('{x}'::text[])))`],
    ["<> ANY", `(${CLIENT} AND (${KEY} <> ANY ('{x,y}'::text[])))`],
    ["comparaison de lignes ROW(client, diffusion) > ROW(…)", `(ROW(client_id, ${KEY}) > ROW('a'::text, 'x'::text))`],
    ["comparaison de lignes ROW(client, diffusion) >= ROW(…)", `(ROW(client_id, ${KEY}) >= ROW('a'::text, 'x'::text))`],
    ["comparaison de lignes ROW(diffusion, type) >= ROW(…) après le client", `(${CLIENT} AND (ROW(${KEY}, type) >= ROW('x'::text, 'sync_express'::text)))`],
    ["opérateurs de motif (text_pattern_ops) ~>=~ et ~<~", `(${CLIENT} AND (${KEY} ~>=~ 't56'::text) AND (${KEY} ~<~ 't57'::text))`],
    ["opérateur d'extension qui commence par = (=~), pas l'égalité", `(${CLIENT} AND (${KEY} =~ 'x'::text))`],
    ["opérateur écrit OPERATOR(pg_catalog.>=)",`(${CLIENT} AND (${KEY} OPERATOR(pg_catalog.>=) 'x'::text))`],
    ["la condition d'égalité cachée dans une valeur texte (apostrophes doublées par la base)", "(client_id = '(payload ->> ''broadcastId''::text) = x'::text)"],
    ["clé de la diffusion à droite, comparée au client (jamais écrit, même relation)", `(client_id = ${KEY})`],
  ];

  for (const [scanName, scan] of SCANS) {
    it.each(LOOKALIKES)(`Hash Cond / Merge Cond sur la diffusion, jobs lue par ${scanName}, Index Cond avec %s : vue`, (_nom, cond) => {
      for (const join of [hashJoin(BROADCAST, scan(cond)), mergeJoin(BROADCAST, scan(cond))]) {
        const flat = nodes(join);
        expect(flat.map((n) => n["Index Name"])).toContain(INDEX);
        expect(flat.filter(comparesBroadcastAfter)).toEqual([join]);
        expect(() => expectIndexed(flat)).toThrow();
      }
    });
  }

  /** Égalités que la base écrit vraiment (relevées sur les vrais plans plus bas) ou équivalentes. */
  const EQUALITIES: readonly [string, string][] = [
    ["= ANY (ARRAY[eb.id, 'y'::text]) (tableau construit, jointure paramétrée)", `((client_id = eb.client_id) AND (${KEY} = ANY (ARRAY[eb.id, 'y'::text])))`],
    ["préfixe jobs. (EXPLAIN VERBOSE, sans alias)", "((jobs.client_id = 'a'::text) AND ((jobs.payload ->> 'broadcastId'::text) = 'x'::text))"],
    ["préfixe jobs_1. (alias généré par la base)", "((jobs_1.client_id = 'a'::text) AND ((jobs_1.payload ->> 'broadcastId'::text) = 'x'::text))"],
    ["= ($1)::text (paramètre transtypé)", `((client_id = $1) AND (${KEY} = ($1)::text))`],
    ["= 'x'::text COLLATE \"C\"", `(${CLIENT} AND (${KEY} = 'x'::text COLLATE "C"))`],
    ["égalité, puis plage sur le type", `(${CLIENT} AND (${KEY} = 'x'::text) AND (type >= 'a'::text))`],
    // `= ALL` sur la diffusion : au plus une valeur (toutes les valeurs du tableau à la fois), jamais un parcours large.
    // La base ne le met jamais dans un Index Cond (vrai plan plus bas : il reste en Filter).
    ["= ALL (tableau) : au plus une diffusion", `(${CLIENT} AND (${KEY} = ALL ('{x}'::text[])))`],
  ];

  for (const [scanName, scan] of SCANS) {
    it.each(EQUALITIES)(`témoin, Hash Cond / Merge Cond sur la diffusion, jobs lue par ${scanName}, Index Cond avec %s : passe`, (_nom, cond) => {
      for (const join of [hashJoin(BROADCAST, scan(cond)), mergeJoin(BROADCAST, scan(cond))]) {
        expect(nodes(join).filter(comparesBroadcastAfter)).toEqual([]);
        expect(() => expectIndexed(nodes(join))).not.toThrow();
      }
    });
  }

  it("BitmapOr : égalité sur la diffusion OU même index par une plage sur la diffusion : vue (une branche large suffit)", () => {
    const or: Node = { "Node Type": "BitmapOr", Plans: [bitmapIndex(`(${CLIENT} AND (${KEY} = 'x'::text))`), bitmapIndex(`(${CLIENT} AND (${KEY} > 'y'::text))`)] };
    const join = hashJoin(BROADCAST, heap(or));
    expect(flaggedTypes(nodes(join))).toEqual(["Hash Join"]);
  });

  it("BitmapAnd : égalité sur la diffusion ET plage sur la diffusion (même index) : vue (la branche plage lit tout le client)", () => {
    const and: Node = { "Node Type": "BitmapAnd", Plans: [bitmapIndex(`(${CLIENT} AND (${KEY} = 'x'::text))`), bitmapIndex(`(${CLIENT} AND (${KEY} IS NOT NULL))`)] };
    const join = mergeJoin(BROADCAST, heap(and));
    expect(flaggedTypes(nodes(join))).toEqual(["Merge Join"]);
  });

  it("la règle ne regarde l'Index Cond que pour l'index de la diffusion : égalité sur la diffusion via jobs_client_id_idx (impossible, mais) reste large", () => {
    const scan: Node = { "Node Type": "Index Scan", "Relation Name": "jobs", "Index Name": "jobs_client_id_idx", "Index Cond": `(${CLIENT} AND (${KEY} = 'x'::text))` };
    expect(flaggedTypes(nodes(hashJoin(BROADCAST, scan)))).toEqual(["Hash Join"]);
  });

  it("Hash Cond qui ne compare PAS la diffusion par égalité (<>) au-dessus d'une lecture large : vue (toute mention compte)", () => {
    const join = hashJoin("((eb.client_id = j.client_id) AND ((j.payload ->> 'broadcastId'::text) <> eb.id))", indexScan(CLIENT));
    expect(flaggedTypes(nodes(join))).toEqual(["Hash Join"]);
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

async function realPlan(setup: string[], query: string, verbose = false): Promise<PlanNode[]> {
  const { db } = f.handle;
  await db.execute(sql.raw("BEGIN"));
  try {
    for (const s of setup) await db.execute(sql.raw(s));
    const r = (await db.execute(sql.raw(`EXPLAIN (FORMAT JSON${verbose ? ", VERBOSE" : ""}) ${query}`))) as unknown as {
      rows: { "QUERY PLAN": { Plan: PlanNode }[] }[];
    };
    return nodes(r.rows[0]!["QUERY PLAN"][0]!.Plan);
  } finally {
    await db.execute(sql.raw("ROLLBACK"));
  }
}

const HASH_ONLY = ["SET LOCAL enable_nestloop = off", "SET LOCAL enable_mergejoin = off"];
const MERGE_ONLY = ["SET LOCAL enable_nestloop = off", "SET LOCAL enable_hashjoin = off"];
/** Les autres index du client retirés : seul l'index de la diffusion peut lire « les tâches du client ». */
const ONLY_BROADCAST_INDEX = ["DROP INDEX jobs_client_id_idx", "DROP INDEX jobs_type_client_idx", "SET LOCAL enable_seqscan = off"];
const JOIN = "SELECT eb.id, j.id FROM express_broadcasts eb JOIN jobs j ON j.payload ->> 'broadcastId' = eb.id";
const broadcastScans = (plan: PlanNode[]) => plan.filter((n) => n["Index Name"] === INDEX);
const hashCond = (plan: PlanNode[]) => plan.find((n) => n["Node Type"] === "Hash Join")?.["Hash Cond"];

describe("QA T188 — vrais plans de PGlite : non-égalités sur la diffusion, signalées", () => {
  it("la base de ces tests est bien PostgreSQL 18 (saut de colonne d'index possible)", async () => {
    const r = (await f.handle.db.execute(sql`SELECT current_setting('server_version_num')::int AS v`)) as unknown as { rows: { v: number }[] };
    expect(r.rows[0]!.v).toBeGreaterThanOrEqual(180000);
  });

  it("ROW(client, diffusion) > ROW(…) : Index Cond en comparaison de lignes, Hash Join signalé", async () => {
    const plan = await realPlan([...HASH_ONLY, ...ONLY_BROADCAST_INDEX], `${JOIN} WHERE (j.client_id, j.payload ->> 'broadcastId') > ('${f.ids.A}', 'x')`);
    const scans = broadcastScans(plan);
    expect(scans).toHaveLength(1);
    expect(scans[0]!["Index Cond"]).toBe(`(ROW(client_id, (payload ->> 'broadcastId'::text)) > ROW('${f.ids.A}'::text, 'x'::text))`);
    expect(hashCond(plan)).toContain("'broadcastId'");
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it("BitmapOr : (client ET égalité sur la diffusion) OU un autre client seul : Hash Join signalé", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, ...ONLY_BROADCAST_INDEX],
      `${JOIN} WHERE (j.client_id = '${f.ids.A}' AND j.payload ->> 'broadcastId' = 'x') OR j.client_id = 'b'`,
    );
    const conds = broadcastScans(plan).map((n) => n["Index Cond"]);
    expect(plan.map((n) => n["Node Type"])).toContain("BitmapOr");
    expect(conds).toEqual([`((client_id = '${f.ids.A}'::text) AND ((payload ->> 'broadcastId'::text) = 'x'::text))`, "(client_id = 'b'::text)"]);
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it.each([
    ["= ALL (tableau)", "= ALL ('{x}')", "= ALL ('{x}'::text[])"],
    ["<> ALL (NOT IN)", "NOT IN ('x')", "<> 'x'::text"],
    ["IS NOT DISTINCT FROM", "IS NOT DISTINCT FROM 'x'", "IS DISTINCT FROM 'x'::text"],
  ])("%s : la base le laisse en Filter (Index Cond sur le client seul), Hash Join et parcours signalés", async (_nom, where, written) => {
    const plan = await realPlan([...HASH_ONLY, ...ONLY_BROADCAST_INDEX], `${JOIN} WHERE j.client_id = '${f.ids.A}' AND j.payload ->> 'broadcastId' ${where}`);
    const scans = broadcastScans(plan);
    expect(scans).toHaveLength(1);
    expect(scans[0]!["Index Cond"]).toBe(`(client_id = '${f.ids.A}'::text)`);
    expect(scans[0]!.Filter).toContain(written);
    expect(flaggedTypes(plan)).toEqual(["Hash Join", scans[0]!["Node Type"]]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it("motif ~ '^t56' (changé en plage dans l'Index Cond) : Hash Join et parcours signalés", async () => {
    const plan = await realPlan([...HASH_ONLY, ...ONLY_BROADCAST_INDEX], `${JOIN} WHERE j.client_id = '${f.ids.A}' AND j.payload ->> 'broadcastId' ~ '^t56'`);
    const scans = broadcastScans(plan);
    expect(scans).toHaveLength(1);
    expect(scans[0]!["Index Cond"]).toContain(">= 't56'::text");
    expect(scans[0]!["Index Cond"]).toContain("< 't57'::text");
    expect(scans[0]!["Index Cond"]).not.toMatch(/'broadcastId'::text\) = /);
    expect(flaggedTypes(plan)).toEqual(["Hash Join", "Index Scan"]);
  });

  it("EXPLAIN VERBOSE (préfixe j.) avec IS NOT NULL sur la diffusion : Hash Join signalé", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, ...ONLY_BROADCAST_INDEX],
      `${JOIN} WHERE j.client_id = '${f.ids.A}' AND j.payload ->> 'broadcastId' IS NOT NULL`,
      true,
    );
    expect(broadcastScans(plan)[0]!["Index Cond"]).toContain("(j.payload ->> 'broadcastId'::text) IS NOT NULL");
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
  });

  it("sous-requête non aplatie (OFFSET 0) avec IS NOT NULL sur la diffusion : Hash Join signalé", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, ...ONLY_BROADCAST_INDEX],
      `SELECT eb.id FROM express_broadcasts eb JOIN (SELECT * FROM jobs WHERE client_id = '${f.ids.A}' AND payload ->> 'broadcastId' IS NOT NULL OFFSET 0) s ON s.payload ->> 'broadcastId' = eb.id`,
    );
    expect(plan.map((n) => n["Node Type"])).toContain("Subquery Scan");
    expect(broadcastScans(plan)[0]!["Index Cond"]).toContain("IS NOT NULL");
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
  });
});

describe("QA T188 — vrais plans de PGlite : égalités sur la diffusion, non signalées (témoins)", () => {
  it.each([
    ["IN ('x', 'y') changé en = ANY", `j.client_id = '%A%' AND j.payload ->> 'broadcastId' IN ('x', 'y')`],
    ["OR de deux égalités changé en = ANY (PostgreSQL 18)", `j.client_id = '%A%' AND (j.payload ->> 'broadcastId' = 'x' OR j.payload ->> 'broadcastId' = 'y')`],
  ])("Hash Join, %s : passe", async (_nom, where) => {
    const plan = await realPlan([...HASH_ONLY, ...ONLY_BROADCAST_INDEX], `${JOIN} WHERE ${where.replace("%A%", f.ids.A)}`);
    const scans = broadcastScans(plan);
    expect(scans).toHaveLength(1);
    expect(scans[0]!["Index Cond"]).toContain("(payload ->> 'broadcastId'::text) = ANY ('{x,y}'::text[])");
    expect(hashCond(plan)).toContain("'broadcastId'");
    expect(flaggedTypes(plan)).toEqual([]);
    expect(() => expectIndexed(plan)).not.toThrow();
  });

  it("BitmapOr de deux égalités (deux clients, deux diffusions) : passe", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, ...ONLY_BROADCAST_INDEX, "SET LOCAL enable_indexscan = off"],
      `${JOIN} WHERE (j.client_id = '${f.ids.A}' AND j.payload ->> 'broadcastId' = 'x') OR (j.client_id = 'b' AND j.payload ->> 'broadcastId' = 'y')`,
    );
    const scans = broadcastScans(plan);
    expect(plan.map((n) => n["Node Type"])).toContain("BitmapOr");
    expect(scans.map((n) => n["Node Type"])).toEqual(["Bitmap Index Scan", "Bitmap Index Scan"]);
    for (const s of scans) expect(s["Index Cond"]).toMatch(/\(payload ->> 'broadcastId'::text\) = '[xy]'::text/);
    expect(hashCond(plan)).toContain("'broadcastId'");
    expect(flaggedTypes(plan)).toEqual([]);
    expect(() => expectIndexed(plan)).not.toThrow();
  });

  it("égalité sur la diffusion SANS le client (saut de la première colonne de l'index) : passe", async () => {
    const plan = await realPlan([...HASH_ONLY, ...ONLY_BROADCAST_INDEX], `${JOIN} WHERE j.payload ->> 'broadcastId' IN ('x', 'y')`);
    const scans = broadcastScans(plan);
    expect(scans).toHaveLength(1);
    expect(scans[0]!["Index Cond"]).toBe("((payload ->> 'broadcastId'::text) = ANY ('{x,y}'::text[]))");
    expect(hashCond(plan)).toContain("'broadcastId'");
    expect(flaggedTypes(plan)).toEqual([]);
  });

  it("Merge Join, = ANY sur la diffusion : passe", async () => {
    const plan = await realPlan(
      [...MERGE_ONLY, ...ONLY_BROADCAST_INDEX],
      `${JOIN} WHERE j.client_id = '${f.ids.A}' AND j.payload ->> 'broadcastId' IN ('x', 'y')`,
    );
    const merge = plan.find((n) => n["Node Type"] === "Merge Join");
    expect(merge?.["Merge Cond"]).toContain("'broadcastId'");
    expect(broadcastScans(plan)[0]!["Index Cond"]).toContain("= ANY ('{x,y}'::text[])");
    expect(flaggedTypes(plan)).toEqual([]);
    expect(() => expectIndexed(plan)).not.toThrow();
  });

  it("EXPLAIN VERBOSE (préfixe j. et jobs. dans l'Index Cond) : passe", async () => {
    for (const [alias, from] of [["j", "jobs j"], ["jobs", "jobs"]] as const) {
      const plan = await realPlan(
        [...HASH_ONLY, ...ONLY_BROADCAST_INDEX],
        `SELECT eb.id FROM express_broadcasts eb JOIN ${from} ON ${alias}.payload ->> 'broadcastId' = eb.id WHERE ${alias}.client_id = '${f.ids.A}' AND ${alias}.payload ->> 'broadcastId' IN ('x', 'y')`,
        true,
      );
      expect(broadcastScans(plan)[0]!["Index Cond"]).toContain(`(${alias}.payload ->> 'broadcastId'::text) = ANY`);
      expect(hashCond(plan)).toContain("'broadcastId'");
      expect(flaggedTypes(plan)).toEqual([]);
    }
  });

  it("Nested Loop paramétré, = ANY (ARRAY[eb.id, 'y']) : passe", async () => {
    const plan = await realPlan(
      ["SET LOCAL enable_hashjoin = off", "SET LOCAL enable_mergejoin = off", ...ONLY_BROADCAST_INDEX],
      "SELECT eb.id FROM express_broadcasts eb JOIN jobs j ON j.client_id = eb.client_id AND j.payload ->> 'broadcastId' = ANY (ARRAY[eb.id, 'y'])",
    );
    expect(broadcastScans(plan)[0]!["Index Cond"]).toBe("((client_id = eb.client_id) AND ((payload ->> 'broadcastId'::text) = ANY (ARRAY[eb.id, 'y'::text])))");
    expect(flaggedTypes(plan)).toEqual([]);
  });
});

describe("QA T188 — limite connue (non bloquante) : alias entre guillemets en EXPLAIN VERBOSE", () => {
  it("vraie égalité sur la diffusion écrite (\"J\".payload ->> …) = ANY : signalée à tort aujourd'hui", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, ...ONLY_BROADCAST_INDEX],
      `SELECT eb.id FROM express_broadcasts eb JOIN jobs "J" ON "J".payload ->> 'broadcastId' = eb.id WHERE "J".client_id = '${f.ids.A}' AND "J".payload ->> 'broadcastId' IN ('x', 'y')`,
      true,
    );
    expect(broadcastScans(plan)[0]!["Index Cond"]).toContain(`(("J".payload ->> 'broadcastId'::text) = ANY ('{x,y}'::text[]))`);
    // Aucun test du dépôt n'écrit EXPLAIN VERBOSE ni d'alias entre guillemets. Si la règle les accepte, inverser : toEqual([]).
    expect(flaggedTypes(plan)).toEqual(["Hash Join"]);
  });
});
