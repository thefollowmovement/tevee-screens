// QA T99b : `expectIndexed` de src/worker/express-index.t56.test.ts voit aussi
// un tri sur la diffusion fait après coup dans une jointure (« Join Filter »).
//
// L'aide n'est pas exportée (l'importer ferait tourner les tests de T56 et
// leurs 6 000 diffusions) : on lit son code TEL QU'IL EST dans le fichier,
// on le transpile et on l'appelle sur des plans écrits à la main. Toute
// modification de l'aide est donc vue ici. Depuis T137, l'aide appelle la
// règle partagée `comparesBroadcastAfter` de src/test-utils/query-plan.ts
// (importée ici et fournie à l'aide telle quelle) : c'est cette règle qui
// voit le « Join Filter ». Le type `PlanNode` vient du même fichier.
//
// Cas : jointure imbriquée profond dans des sous-plans, autre écriture de la
// colonne (autres alias, guillemets, conversion), plusieurs jointures dont
// une seule fautive, jointure dans une sous-requête (InitPlan/SubPlan) ;
// témoins sans faux positif : « Join Filter » sur une autre colonne, jointure
// propre, « Filter » sur une autre table.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { comparesBroadcastAfter, type PlanNode } from "@/test-utils/query-plan";

const SOURCE = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "express-index.t56.test.ts"), "utf8");

function extract(pattern: RegExp, what: string): string {
  const m = SOURCE.match(pattern);
  if (!m) throw new Error(`${what} introuvable dans express-index.t56.test.ts`);
  return m[0];
}

const helpers = (() => {
  const code = [
    extract(/^const INDEX = .*;$/m, "INDEX"),
    extract(/^const nodes = .*;$/m, "nodes"),
    extract(/^function expectIndexed\([\s\S]*?\n\}$/m, "expectIndexed"),
  ].join("\n");
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  // Code de test du dépôt, lu juste au-dessus (aucune entrée extérieure).
  // T137 : la règle est partagée (src/test-utils/query-plan.ts), importée par l'aide : fournie telle quelle.
  const build = new Function("expect", "comparesBroadcastAfter", `${js}\nreturn { INDEX, nodes, expectIndexed };`) as (
    e: typeof expect,
    rule: typeof comparesBroadcastAfter,
  ) => {
    INDEX: string;
    nodes: (n: PlanNode) => PlanNode[];
    expectIndexed: (plan: PlanNode[]) => void;
  };
  return build(expect, comparesBroadcastAfter);
})();

const { INDEX, nodes, expectIndexed } = helpers;
const indexScan = (): PlanNode => ({ "Node Type": "Index Scan", "Relation Name": "jobs", "Index Name": INDEX });
const seq = (table: string): PlanNode => ({ "Node Type": "Seq Scan", "Relation Name": table });
const passes = (root: PlanNode) => expect(() => expectIndexed(nodes(root))).not.toThrow();
// Refusé pour la bonne raison : l'index est bien vu dans le plan (sinon le refus
// viendrait du premier critère et ne prouverait rien sur la jointure).
const fails = (root: PlanNode) => {
  expect(nodes(root).map((n) => n["Index Name"])).toContain(INDEX);
  expect(() => expectIndexed(nodes(root))).toThrow();
};

describe("QA T99b — expectIndexed et « Join Filter »", () => {
  it("l'aide lue est bien celle de T56 (index attendu)", () => {
    expect(INDEX).toBe("jobs_client_broadcast_type_idx");
  });

  it("jointure fautive enfouie à 4 niveaux (Limit → Sort → Hash Join → Nested Loop) : vue", () => {
    fails({
      "Node Type": "Limit",
      Plans: [
        {
          "Node Type": "Sort",
          Plans: [
            {
              "Node Type": "Hash Join",
              Plans: [
                seq("express_broadcast_screens"),
                {
                  "Node Type": "Hash",
                  Plans: [
                    {
                      "Node Type": "Nested Loop",
                      "Join Filter": "((j.payload ->> 'broadcastId'::text) = b.id)",
                      Plans: [seq("express_broadcasts"), indexScan()],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
  });

  it.each([
    ["alias complets et guillemets", `(("jobs"."payload" ->> 'broadcastId'::text) = ("express_broadcasts"."id")::text)`],
    ["autre alias, sens inversé", "(eb.id = (jj.payload ->> 'broadcastId'::text))"],
    ["opérateur -> puis conversion", "(((x.payload -> 'broadcastId'::text))::text = eb.id)"],
    ["dans un OR avec une autre colonne", "((j.type = 'sync_express'::job_type) OR ((j.payload ->> 'broadcastId'::text) = b.id))"],
  ] as const)("autre écriture de la colonne (%s) : vue", (_nom, joinFilter) => {
    fails({ "Node Type": "Nested Loop", "Join Filter": joinFilter, Plans: [seq("express_broadcasts"), indexScan()] });
  });

  it("deux jointures, seule la seconde (imbriquée) est fautive : vue", () => {
    fails({
      "Node Type": "Nested Loop",
      "Join Filter": "(j.client_id = b.client_id)",
      Plans: [
        seq("express_broadcasts"),
        {
          "Node Type": "Merge Join",
          "Join Filter": "((j.payload ->> 'broadcastId'::text) = s.broadcast_id)",
          Plans: [seq("express_broadcast_screens"), indexScan()],
        },
      ],
    });
  });

  it("jointure fautive dans une sous-requête (SubPlan d'un Update) : vue", () => {
    fails({
      "Node Type": "ModifyTable",
      "Relation Name": "express_broadcasts",
      Plans: [
        seq("express_broadcasts"),
        {
          "Node Type": "Nested Loop",
          "Parent Relationship": "SubPlan",
          "Join Filter": "((j.payload ->> 'broadcastId'::text) = express_broadcasts.id)",
          Plans: [seq("express_broadcast_screens"), indexScan()],
        },
      ],
    });
  });

  it("témoin : « Join Filter » sur une autre colonne (client, type, date) et index qui sert : passe", () => {
    passes({
      "Node Type": "Nested Loop",
      "Join Filter": "((j.client_id = b.client_id) AND (j.created_at >= b.ends_at))",
      Plans: [
        seq("express_broadcasts"),
        { "Node Type": "Nested Loop", "Join Filter": "(j.type = 'sync_express'::job_type)", Plans: [seq("clients"), indexScan()] },
      ],
    });
  });

  it("témoin : « Filter » sur broadcastId porté par une autre table que jobs (express_broadcast_screens) : passe", () => {
    passes({
      "Node Type": "Nested Loop",
      Plans: [{ ...seq("express_broadcast_screens"), Filter: "(broadcast_id = 'broadcastId')" }, indexScan()],
    });
  });

  it("toujours exigé : sans l'index nulle part, même sans aucun filtre, refusé", () => {
    expect(() => expectIndexed(nodes({ "Node Type": "Nested Loop", Plans: [seq("express_broadcasts"), seq("jobs")] }))).toThrow();
  });

  it("toujours vu : « Filter » sur jobs (sans jointure) avec l'index ailleurs", () => {
    fails({
      "Node Type": "Append",
      Plans: [indexScan(), { ...seq("jobs"), Filter: "((payload ->> 'broadcastId'::text) = 't56-1'::text)" }],
    });
  });
});
