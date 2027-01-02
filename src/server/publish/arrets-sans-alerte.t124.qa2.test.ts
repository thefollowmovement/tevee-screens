// T124 (QA, tour 2) : affectations à `alert` enveloppées d'une conversion de type
// (`as`, `<T>`, `!`, `satisfies`). C'est du TypeScript valide (le typecheck l'accepte)
// et cela met bien `alert` à `false` ; la version T61 (develop) les voyait, puisqu'elle
// comptait chaque `alert` de publish.ts. Les lectures de même forme restent ignorées.
// Les fonctions du test du développeur sont reprises de son fichier, comme dans
// `arrets-sans-alerte.t124.qa.test.ts` ; aucun fichier du dépôt n'est modifié.
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as state from "./state";

interface Control {
  stopsWithoutAlert(code: string): string[];
}

function loadControl(): Control {
  const source = readFileSync("src/server/publish/arrets-sans-alerte.t61.test.ts", "utf8");
  const start = source.indexOf('import * as state from "./state";');
  const end = source.indexOf("const modules = workerModules(ENTRY, disk);");
  if (start < 0 || end < 0) throw new Error("arrets-sans-alerte.t61.test.ts a changé de forme : reprendre l'extraction de ce test QA");
  const body = source.slice(source.indexOf("\n", start) + 1, end);
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const build = new Function("ts", "posix", "readFileSync", "existsSync", "state", `${js}\nreturn { stopsWithoutAlert };`) as (
    ...deps: unknown[]
  ) => Control;
  return build(ts, posix, readFileSync, existsSync, state);
}

const control = loadControl();

describe("T124 QA tour 2 — affectation à travers une conversion de type", () => {
  it.each([
    ["as", `(outcome.alert as boolean) = false;`],
    ["<T>", `(<boolean>outcome.alert) = false;`],
    ["!", `outcome.alert! = false;`],
    ["! entre parenthèses", `(outcome.alert!) = false;`],
    ["satisfies", `(outcome.alert satisfies boolean | undefined) = false;`],
    ["crochets et as", `(outcome["alert"] as boolean) = false;`],
    ["tableau et as", `[(outcome.alert as boolean)] = [false];`],
    ["tableau et !", `[outcome.alert!] = [false];`],
    ["objet et as", `({ a: outcome.alert as boolean } = { a: false });`],
    ["objet et !", `({ a: outcome.alert! } = { a: false });`],
    ["boucle et as", `for ((outcome.alert as boolean) of [false]) {}`],
  ])("vu comme un arrêt : %s", (_case, code) => {
    expect(control.stopsWithoutAlert(code)).toEqual(["ligne 1"]);
  });

  it.each([
    ["as", `const a = outcome.alert as boolean;`],
    ["!", `const a = outcome.alert!;`],
    ["as entre parenthèses", `if ((outcome.alert as boolean) === false) return;`],
    ["tableau à droite", `[x] = [outcome.alert as boolean];`],
    ["objet à droite", `({ a: x } = { a: outcome.alert! });`],
  ])("lecture ignorée : %s", (_case, code) => {
    expect(control.stopsWithoutAlert(code)).toEqual([]);
  });
});
