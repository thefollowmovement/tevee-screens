// T140 : l'index de la diffusion (`jobs_client_broadcast_type_idx`, colonnes
// client, `payload->>'broadcastId'`, type) lu avec un `Index Cond` sur le
// client SEUL (ou sans `Index Cond`), puis la diffusion comparée dans une
// `Hash Cond` / `Merge Cond` : même travail que `jobs_client_id_idx` (toutes
// les tâches du client), donc un parcours large que la règle partagée
// `comparesBroadcastAfter` (src/test-utils/query-plan.ts) doit voir.
//
// Deux parties, comme express-index.t137.qa :
//   1. plans écrits à la main, passés à `expectIndexed` TELLE QU'ELLE EST dans
//      express-index.t56.test.ts (lue, transpilée : l'importer ferait tourner
//      les tests de T56 et leurs 6 000 diffusions) ;
//   2. vrais plans de PGlite (EXPLAIN (FORMAT JSON)), dans une transaction
//      annulée (index retirés et stratégies coupées sans rien laisser).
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
/** `Index Cond` écrits comme la base les écrit. */
const CLIENT_ONLY = "(client_id = 'a'::text)";
const CLIENT_AND_TYPE = "((client_id = 'a'::text) AND (type = 'sync_express'::job_type))";
const WITH_BROADCAST = "((client_id = 'a'::text) AND ((payload ->> 'broadcastId'::text) = ANY ('{x,y}'::text[])))";

const seq = (table: string): PlanNode => ({ "Node Type": "Seq Scan", "Relation Name": table });
/** `jobs` lue par l'index de la diffusion, avec `indexCond` (ou sans `Index Cond` si `undefined`). */
const byIndex = (nodeType: "Index Scan" | "Index Only Scan", indexCond: string | undefined): PlanNode => ({
  "Node Type": nodeType,
  "Relation Name": "jobs",
  "Index Name": INDEX,
  ...(indexCond === undefined ? {} : { "Index Cond": indexCond }),
});
/**
 * `Bitmap Heap Scan` : c'est le `Bitmap Index Scan` en dessous qui porte le nom de l'index et l'`Index Cond`.
 * Le `Recheck Cond` (champ de `PlanNode` depuis T188) est écrit comme la base l'écrit, mais la règle ne le lit pas.
 */
const bitmap = (indexCond: string | undefined): PlanNode => ({
  "Node Type": "Bitmap Heap Scan",
  "Relation Name": "jobs",
  ...(indexCond === undefined ? {} : { "Recheck Cond": indexCond }),
  Plans: [{ "Node Type": "Bitmap Index Scan", "Index Name": INDEX, ...(indexCond === undefined ? {} : { "Index Cond": indexCond }) }],
});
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

describe("T140 — l'index de la diffusion lu sans la diffusion est un parcours large (plans écrits à la main)", () => {
  it("l'aide lue est celle de T56, et l'index visé est bien celui de la règle partagée", () => {
    expect(INDEX).toBe("jobs_client_broadcast_type_idx");
    expect(BROADCAST_INDEX).toBe(INDEX);
  });

  const LARGE: readonly [string, (cond: string | undefined) => PlanNode, string | undefined][] = [
    ["Index Scan, Index Cond sur le client seul", (c) => byIndex("Index Scan", c), CLIENT_ONLY],
    ["Index Only Scan, Index Cond sur le client seul", (c) => byIndex("Index Only Scan", c), CLIENT_ONLY],
    ["Bitmap Index Scan sous Bitmap Heap Scan, Index Cond sur le client seul", bitmap, CLIENT_ONLY],
    ["Index Scan, Index Cond sur le client et le type (sans la diffusion)", (c) => byIndex("Index Scan", c), CLIENT_AND_TYPE],
    ["Index Scan, Index Cond absent (tout l'index parcouru)", (c) => byIndex("Index Scan", c), undefined],
    ["Index Only Scan, Index Cond absent", (c) => byIndex("Index Only Scan", c), undefined],
    ["Bitmap Index Scan sous Bitmap Heap Scan, Index Cond absent", bitmap, undefined],
  ];

  it.each(LARGE)("Hash Cond sur la diffusion, jobs lue par %s : vue", (_nom, scan, cond) => {
    const join = hashJoin(BROADCAST, scan(cond));
    const flat = nodes(join);
    // L'index de la diffusion est dans le plan : le refus ne vient pas du premier critère d'`expectIndexed`.
    expect(flat.map((n) => n["Index Name"])).toContain(INDEX);
    expect(comparesBroadcastAfter(join)).toBe(true);
    expect(flat.filter(comparesBroadcastAfter)).toEqual([join]);
    expect(() => expectIndexed(flat)).toThrow();
  });

  it.each(LARGE)("Merge Cond sur la diffusion, jobs lue par %s : vue", (_nom, scan, cond) => {
    const join = mergeJoin(BROADCAST, scan(cond));
    const flat = nodes(join);
    expect(flat.map((n) => n["Index Name"])).toContain(INDEX);
    expect(flat.filter(comparesBroadcastAfter)).toEqual([join]);
    expect(() => expectIndexed(flat)).toThrow();
  });

  it("vue même quand l'index de la diffusion est AUSSI lu ailleurs avec la diffusion", () => {
    const join = hashJoin(BROADCAST, byIndex("Index Scan", CLIENT_ONLY));
    const flat = nodes({ "Node Type": "Append", Plans: [byIndex("Index Scan", WITH_BROADCAST), join] });
    expect(flat.filter(comparesBroadcastAfter)).toEqual([join]);
    expect(() => expectIndexed(flat)).toThrow();
  });

  const WITNESS: readonly [string, PlanNode][] = [
    ["Index Scan", byIndex("Index Scan", WITH_BROADCAST)],
    ["Index Only Scan", byIndex("Index Only Scan", WITH_BROADCAST)],
    ["Bitmap Index Scan sous Bitmap Heap Scan", bitmap(WITH_BROADCAST)],
  ];

  it.each(WITNESS)("témoin, Hash Cond / Merge Cond sur la diffusion, jobs lue par %s AVEC 'broadcastId' dans l'Index Cond : passe", (_nom, scan) => {
    for (const join of [hashJoin(BROADCAST, scan), mergeJoin(BROADCAST, scan)]) {
      expect(comparesBroadcastAfter(join)).toBe(false);
      expect(() => expectIndexed(nodes(join))).not.toThrow();
    }
  });

  it("témoin : l'index de la diffusion lu par le client seul, sans comparaison sur la diffusion ensuite : passe", () => {
    // Jointure sur le client, pas sur la diffusion.
    expect(() => expectIndexed(nodes(hashJoin("(eb.client_id = j.client_id)", byIndex("Index Scan", CLIENT_ONLY))))).not.toThrow();
    // Aucune jointure.
    expect(() => expectIndexed(nodes(bitmap(CLIENT_ONLY)))).not.toThrow();
  });

  it("la diffusion seulement dans le Recheck Cond du Bitmap Heap Scan ne suffit pas : vue (l'Index Cond du Bitmap Index Scan décide)", () => {
    const scan: PlanNode = {
      "Node Type": "Bitmap Heap Scan",
      "Relation Name": "jobs",
      Plans: [{ "Node Type": "Bitmap Index Scan", "Index Name": INDEX, "Index Cond": CLIENT_ONLY }],
    };
    const withRecheck: PlanNode = { ...scan, "Recheck Cond": WITH_BROADCAST };
    expect(comparesBroadcastAfter(hashJoin(BROADCAST, withRecheck))).toBe(true);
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
/** Les autres index du client retirés : seul l'index de la diffusion peut lire « les tâches du client ». */
const ONLY_BROADCAST_INDEX = ["DROP INDEX jobs_client_id_idx", "DROP INDEX jobs_type_client_idx"];
const JOIN = "SELECT eb.id, j.id FROM express_broadcasts eb JOIN jobs j ON j.payload ->> 'broadcastId' = eb.id";
const flagged = (plan: PlanNode[]) => plan.filter(comparesBroadcastAfter).map((n) => n["Node Type"]);
const broadcastIndexScans = (plan: PlanNode[]) => plan.filter((n) => n["Index Name"] === INDEX);

describe("T140 — vrais plans de PGlite", () => {
  it("Hash Join, jobs lue par l'index de la diffusion (Index Scan) avec l'Index Cond sur le client seul : signalée", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, "SET LOCAL enable_seqscan = off", "SET LOCAL enable_bitmapscan = off", ...ONLY_BROADCAST_INDEX],
      `${JOIN} WHERE j.client_id = '${f.ids.A}'`,
    );
    const scans = broadcastIndexScans(plan);
    expect(scans.map((n) => n["Node Type"])).toEqual(["Index Scan"]);
    expect(scans[0]!["Index Cond"]).toContain("client_id");
    expect(scans[0]!["Index Cond"]).not.toContain("'broadcastId'");
    expect(plan.find((n) => n["Node Type"] === "Hash Join")?.["Hash Cond"]).toContain("'broadcastId'");
    expect(flagged(plan)).toEqual(["Hash Join"]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it("Hash Join, jobs lue par l'index de la diffusion (Bitmap Index Scan sous Bitmap Heap Scan) sur le client seul : signalée", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, "SET LOCAL enable_seqscan = off", "SET LOCAL enable_indexscan = off", ...ONLY_BROADCAST_INDEX],
      `${JOIN} WHERE j.client_id = '${f.ids.A}'`,
    );
    const scans = broadcastIndexScans(plan);
    expect(scans.map((n) => n["Node Type"])).toEqual(["Bitmap Index Scan"]);
    expect(scans[0]!["Index Cond"]).not.toContain("'broadcastId'");
    expect(plan.map((n) => n["Node Type"])).toContain("Bitmap Heap Scan");
    expect(flagged(plan)).toEqual(["Hash Join"]);
    expect(() => expectIndexed(plan)).toThrow();
  });

  it("témoin : Hash Join, jobs lue par l'index de la diffusion AVEC la diffusion dans l'Index Cond : non signalée", async () => {
    const plan = await realPlan(
      [...HASH_ONLY, "SET LOCAL enable_seqscan = off", "SET LOCAL enable_bitmapscan = off", ...ONLY_BROADCAST_INDEX],
      `${JOIN} WHERE j.client_id = '${f.ids.A}' AND j.payload ->> 'broadcastId' = ANY (ARRAY['x', 'y'])`,
    );
    const scans = broadcastIndexScans(plan);
    expect(scans.map((n) => n["Node Type"])).toEqual(["Index Scan"]);
    expect(scans[0]!["Index Cond"]).toContain("'broadcastId'");
    expect(plan.find((n) => n["Node Type"] === "Hash Join")?.["Hash Cond"]).toContain("'broadcastId'");
    expect(flagged(plan)).toEqual([]);
    expect(() => expectIndexed(plan)).not.toThrow();
  });
});
