// T188 : l'index de la diffusion (`jobs_client_broadcast_type_idx`) ne compte
// comme « lu par la diffusion » que si son `Index Cond` COMPARE la diffusion
// par une égalité (`=` ou `= ANY (…)`). Avant T188, il suffisait que l'`Index
// Cond` contienne le texte `'broadcastId'` : un `IS NOT NULL`, une plage, ou
// même `client_id = 'broadcastId'` passaient pour une lecture par la
// diffusion, alors qu'ils rendent (presque) toutes les tâches du client. Sous
// une `Hash Cond` / `Merge Cond` sur la diffusion, c'est un parcours large que
// la règle partagée `comparesBroadcastAfter` (src/test-utils/query-plan.ts)
// doit voir. Aucune requête de l'application n'écrit ces formes : c'est un
// durcissement de l'outil de test.
//
// Deux parties, comme express-index.t140 :
//   1. plans écrits à la main (texte écrit comme PGlite l'écrit), passés à
//      `expectIndexed` TELLE QU'ELLE EST dans express-index.t56.test.ts (lue,
//      transpilée : l'importer ferait tourner les tests de T56) ;
//   2. vrais plans de PGlite, dans une transaction annulée. Les cas
//      `IS NOT NULL`, plage `> ''`, préfixe `LIKE` et `client_id =
//      'broadcastId'` en Index Scan sont dans express-index.t140.qa.test.ts
//      (partie « anciennes limites », inversée par T188) ; ici : Bitmap Index
//      Scan, Merge Join et plage fermée (BETWEEN).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { BROADCAST_INDEX, comparesBroadcastAfter, type PlanNode } from "@/test-utils/query-plan";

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
const KEY = "(payload ->> 'broadcastId'::text)";

const seq = (table: string): PlanNode => ({ "Node Type": "Seq Scan", "Relation Name": table });
const byIndex = (nodeType: "Index Scan" | "Index Only Scan", indexCond: string): PlanNode => ({
  "Node Type": nodeType,
  "Relation Name": "jobs",
  "Index Name": INDEX,
  "Index Cond": indexCond,
});
const bitmap = (indexCond: string): PlanNode => ({
  "Node Type": "Bitmap Heap Scan",
  "Relation Name": "jobs",
  "Recheck Cond": indexCond,
  Plans: [{ "Node Type": "Bitmap Index Scan", "Index Name": INDEX, "Index Cond": indexCond }],
});
const SCANS: readonly [string, (cond: string) => PlanNode][] = [
  ["Index Scan", (c) => byIndex("Index Scan", c)],
  ["Index Only Scan", (c) => byIndex("Index Only Scan", c)],
  ["Bitmap Index Scan sous Bitmap Heap Scan", bitmap],
];
const hashJoin = (cond: string, jobsSide: PlanNode): PlanNode => ({
  "Node Type": "Hash Join",
  "Hash Cond": cond,
  Plans: [seq("express_broadcasts"), { "Node Type": "Hash", Plans: [jobsSide] }],
});
const mergeJoin = (cond: string, jobsSide: PlanNode): PlanNode => ({
  "Node Type": "Merge Join",
  "Merge Cond": cond,
  Plans: [{ "Node Type": "Sort", Plans: [seq("express_broadcasts")] }, { "Node Type": "Sort", Plans: [jobsSide] }],
});

describe("T188 — l'index de la diffusion ne compte que pour une égalité sur la diffusion (plans écrits à la main)", () => {
  it("l'aide lue est celle de T56, et l'index visé est bien celui de la règle partagée", () => {
    expect(INDEX).toBe("jobs_client_broadcast_type_idx");
    expect(BROADCAST_INDEX).toBe(INDEX);
  });

  /** `Index Cond` qui mentionnent la diffusion sans la chercher par égalité : la lecture rend (presque) toutes les tâches du client. */
  const NOT_EQUALITY: readonly [string, string][] = [
    ["IS NOT NULL", `((client_id = 'a'::text) AND (${KEY} IS NOT NULL))`],
    ["IS NOT NULL, préfixe de table (j.)", "((j.client_id = 'a'::text) AND ((j.payload ->> 'broadcastId'::text) IS NOT NULL))"],
    ["IS NULL", `((client_id = 'a'::text) AND (${KEY} IS NULL))`],
    ["plage > ''", `((client_id = 'a'::text) AND (${KEY} > ''::text))`],
    ["plage <", `((client_id = 'a'::text) AND (${KEY} < 'zzz'::text))`],
    ["plage >=", `((client_id = 'a'::text) AND (${KEY} >= 't56-'::text))`],
    ["plage <=", `((client_id = 'a'::text) AND (${KEY} <= 't56-9'::text))`],
    ["différence <>", `((client_id = 'a'::text) AND (${KEY} <> 'x'::text))`],
    ["plage fermée (préfixe LIKE réécrit par la base)", `((client_id = 'a'::text) AND (${KEY} >= 't56-'::text) AND (${KEY} < 't56.'::text))`],
    ["LIKE (~~)", `((client_id = 'a'::text) AND (${KEY} ~~ 't56-%'::text))`],
    ["LIKE insensible à la casse (~~*)", `((client_id = 'a'::text) AND (${KEY} ~~* 't56-%'::text))`],
    ["la valeur texte 'broadcastId' comparée au client", "(client_id = 'broadcastId'::text)"],
    ["la valeur 'broadcastId' comparée au client, et IS NOT NULL", `((client_id = 'broadcastId'::text) AND (${KEY} IS NOT NULL))`],
    ["une autre clé égale au texte 'broadcastId'", "((client_id = 'a'::text) AND ((payload ->> 'campaignId'::text) = 'broadcastId'::text))"],
  ];

  for (const [scanName, scan] of SCANS) {
    it.each(NOT_EQUALITY)(`Hash Cond sur la diffusion, jobs lue par ${scanName}, Index Cond avec %s : vue`, (_nom, cond) => {
      const join = hashJoin(BROADCAST, scan(cond));
      const flat = nodes(join);
      // L'index de la diffusion est dans le plan : le refus ne vient pas du premier critère d'`expectIndexed`.
      expect(flat.map((n) => n["Index Name"])).toContain(INDEX);
      expect(flat.filter(comparesBroadcastAfter)).toEqual([join]);
      expect(() => expectIndexed(flat)).toThrow();
    });

    it.each(NOT_EQUALITY)(`Merge Cond sur la diffusion, jobs lue par ${scanName}, Index Cond avec %s : vue`, (_nom, cond) => {
      const join = mergeJoin(BROADCAST, scan(cond));
      const flat = nodes(join);
      expect(flat.map((n) => n["Index Name"])).toContain(INDEX);
      expect(flat.filter(comparesBroadcastAfter)).toEqual([join]);
      expect(() => expectIndexed(flat)).toThrow();
    });
  }

  /** Égalités sur la diffusion, écrites comme la base les écrit : lecture par la diffusion. */
  const EQUALITY: readonly [string, string][] = [
    ["= valeur", `((client_id = 'a'::text) AND (${KEY} = 'x'::text))`],
    ["= ANY (tableau)", `((client_id = 'a'::text) AND (${KEY} = ANY ('{x,y}'::text[])))`],
    ["= $2 (requête préparée)", `((client_id = $1) AND (${KEY} = $2))`],
    ["= ANY ($2) (requête préparée)", `((client_id = $1) AND (${KEY} = ANY ($2)))`],
    ["= eb.id (jointure paramétrée, préfixe de table)", "((j.client_id = eb.client_id) AND ((j.payload ->> 'broadcastId'::text) = eb.id))"],
    ["= valeur, sans le client", `(${KEY} = 'x'::text)`],
    ["égalité ET IS NOT NULL", `((client_id = 'a'::text) AND (${KEY} = 'x'::text) AND (${KEY} IS NOT NULL))`],
    ["égalité, client et type", `((client_id = 'a'::text) AND (${KEY} = 'x'::text) AND (type = 'sync_express'::job_type))`],
  ];

  for (const [scanName, scan] of SCANS) {
    it.each(EQUALITY)(`témoin, Hash Cond / Merge Cond sur la diffusion, jobs lue par ${scanName}, Index Cond avec %s : passe`, (_nom, cond) => {
      for (const join of [hashJoin(BROADCAST, scan(cond)), mergeJoin(BROADCAST, scan(cond))]) {
        expect(comparesBroadcastAfter(join)).toBe(false);
        expect(nodes(join).filter(comparesBroadcastAfter)).toEqual([]);
        expect(() => expectIndexed(nodes(join))).not.toThrow();
      }
    });
  }

  it("témoin : Index Cond sans égalité sur la diffusion, mais aucune comparaison sur la diffusion ensuite : passe", () => {
    const scan = byIndex("Index Scan", `((client_id = 'a'::text) AND (${KEY} IS NOT NULL))`);
    expect(() => expectIndexed(nodes(hashJoin("(eb.client_id = j.client_id)", scan)))).not.toThrow();
    expect(() => expectIndexed(nodes(scan))).not.toThrow();
  });

  describe("les règles « après lecture » gardent leur sens : toute mention de la diffusion compte, pas seulement l'égalité", () => {
    const withIndex = (n: PlanNode): PlanNode => ({
      "Node Type": "Append",
      Plans: [byIndex("Index Scan", `((client_id = 'a'::text) AND (${KEY} = 'x'::text))`), n],
    });
    it.each([
      ["Filter IS NOT NULL sur jobs", (): PlanNode => ({ ...seq("jobs"), Filter: `(${KEY} IS NOT NULL)` })],
      ["Filter LIKE sur jobs", (): PlanNode => ({ ...seq("jobs"), Filter: `(${KEY} ~~ 't56-%'::text)` })],
      [
        "Join Filter <> sur la diffusion",
        (): PlanNode => ({ "Node Type": "Nested Loop", "Join Filter": "((j.payload ->> 'broadcastId'::text) <> eb.id)", Plans: [seq("express_broadcasts")] }),
      ],
      ["Filter d'un Subquery Scan, plage", (): PlanNode => ({ "Node Type": "Subquery Scan", Filter: "((s.payload ->> 'broadcastId'::text) > ''::text)" })],
      ["Filter d'un CTE Scan, IS NOT NULL", (): PlanNode => ({ "Node Type": "CTE Scan", Filter: "((t.payload ->> 'broadcastId'::text) IS NOT NULL)" })],
    ] as const)("%s : vue", (_nom, make) => {
      const node = make();
      const flat = nodes(withIndex(node));
      expect(flat.filter(comparesBroadcastAfter)).toEqual([node]);
      expect(() => expectIndexed(flat)).toThrow();
    });

    it("Hash Cond / Merge Cond sur la diffusion, jobs lue en entier (Seq Scan) : vue (inchangé)", () => {
      for (const join of [hashJoin(BROADCAST, seq("jobs")), mergeJoin(BROADCAST, seq("jobs"))]) {
        expect(nodes(withIndex(join)).filter(comparesBroadcastAfter)).toEqual([join]);
      }
    });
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

const HASH_ONLY = ["SET LOCAL enable_nestloop = off", "SET LOCAL enable_mergejoin = off"];
const MERGE_ONLY = ["SET LOCAL enable_nestloop = off", "SET LOCAL enable_hashjoin = off"];
/** Les autres index du client retirés : seul l'index de la diffusion peut lire « les tâches du client ». */
const ONLY_BROADCAST_INDEX = ["DROP INDEX jobs_client_id_idx", "DROP INDEX jobs_type_client_idx"];
const JOIN = "SELECT eb.id, j.id FROM express_broadcasts eb JOIN jobs j ON j.payload ->> 'broadcastId' = eb.id";
const flagged = (plan: PlanNode[]) => plan.filter(comparesBroadcastAfter).map((n) => n["Node Type"]);
const broadcastIndexScans = (plan: PlanNode[]) => plan.filter((n) => n["Index Name"] === INDEX);

describe("T188 — vrais plans de PGlite", () => {
  it("Hash Join, Bitmap Index Scan de l'index de la diffusion avec client + IS NOT NULL : signalée", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, "SET LOCAL enable_seqscan = off", "SET LOCAL enable_indexscan = off", ...ONLY_BROADCAST_INDEX],
      `${JOIN} WHERE j.client_id = '${f.ids.A}' AND j.payload ->> 'broadcastId' IS NOT NULL`,
    );
    const scans = broadcastIndexScans(plan);
    expect(scans.map((n) => n["Node Type"])).toEqual(["Bitmap Index Scan"]);
    expect(scans[0]!["Index Cond"]).toContain("(payload ->> 'broadcastId'::text) IS NOT NULL");
    expect(plan.find((n) => n["Node Type"] === "Hash Join")?.["Hash Cond"]).toContain("'broadcastId'");
    expect(flagged(plan)).toEqual(["Hash Join"]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it("Merge Join, Index Scan de l'index de la diffusion avec client + plage fermée (BETWEEN) : signalée", async () => {
    const plan = await realPlan(
      [...MERGE_ONLY, "SET LOCAL enable_seqscan = off", "SET LOCAL enable_bitmapscan = off", ...ONLY_BROADCAST_INDEX],
      `${JOIN} WHERE j.client_id = '${f.ids.A}' AND j.payload ->> 'broadcastId' BETWEEN 'a' AND 'z'`,
    );
    const scans = broadcastIndexScans(plan);
    expect(scans).toHaveLength(1);
    expect(scans[0]!["Index Cond"]).toContain(">= 'a'::text");
    expect(scans[0]!["Index Cond"]).toContain("<= 'z'::text");
    expect(plan.find((n) => n["Node Type"] === "Merge Join")?.["Merge Cond"]).toContain("'broadcastId'");
    expect(flagged(plan)).toEqual(["Merge Join"]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it("témoin : Hash Join, Bitmap Index Scan de l'index de la diffusion avec client + égalité sur la diffusion : non signalée", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, "SET LOCAL enable_seqscan = off", "SET LOCAL enable_indexscan = off", ...ONLY_BROADCAST_INDEX],
      `${JOIN} WHERE j.client_id = '${f.ids.A}' AND j.payload ->> 'broadcastId' = 'x'`,
    );
    const scans = broadcastIndexScans(plan);
    expect(scans.map((n) => n["Node Type"])).toEqual(["Bitmap Index Scan"]);
    expect(scans[0]!["Index Cond"]).toContain("(payload ->> 'broadcastId'::text) = 'x'::text");
    expect(flagged(plan)).toEqual([]);
    expect(() => expectIndexed(plan)).not.toThrow();
  });

  it("témoin : requête préparée (paramètres $1, $2) avec = ANY sur la diffusion : non signalée", async () => {
    const { db } = f.handle;
    let prepared = false;
    await db.execute(sql.raw("BEGIN"));
    try {
      for (const s of [...HASH_ONLY, "SET LOCAL enable_seqscan = off", "SET LOCAL enable_bitmapscan = off", ...ONLY_BROADCAST_INDEX]) {
        await db.execute(sql.raw(s));
      }
      // Plan générique (sans les valeurs) : la base écrit `$1` / `$2` dans l'Index Cond.
      await db.execute(sql.raw("SET LOCAL plan_cache_mode = force_generic_plan"));
      await db.execute(sql.raw(`PREPARE t188 (text, text[]) AS ${JOIN} WHERE j.client_id = $1 AND j.payload ->> 'broadcastId' = ANY ($2)`));
      prepared = true;
      const r = (await db.execute(sql.raw(`EXPLAIN (FORMAT JSON) EXECUTE t188 ('${f.ids.A}', '{x,y}')`))) as unknown as {
        rows: { "QUERY PLAN": { Plan: PlanNode }[] }[];
      };
      const plan = nodes(r.rows[0]!["QUERY PLAN"][0]!.Plan);
      const scans = broadcastIndexScans(plan);
      expect(scans).toHaveLength(1);
      expect(scans[0]!["Index Cond"]).toContain("(payload ->> 'broadcastId'::text) = ANY ($2)");
      expect(flagged(plan)).toEqual([]);
      expect(() => expectIndexed(plan)).not.toThrow();
    } finally {
      await db.execute(sql.raw("ROLLBACK"));
      // Une requête préparée survit à l'annulation de la transaction : la retirer.
      if (prepared) await db.execute(sql.raw("DEALLOCATE t188"));
    }
  });
});
