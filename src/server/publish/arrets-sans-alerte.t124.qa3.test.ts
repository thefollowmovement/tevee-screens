// T124 (QA, tour 3) : autres formes qui mettent `alert` à `false` et que la version T61
// (develop) voyait, puisqu'elle comptait chaque `alert` de publish.ts : enveloppes
// combinées, affectations composées, `for … in`, export par défaut, tableau d'issues,
// valeurs par défaut de paramètres déstructurés, propriété calculée, classe, JSX.
// Puis : aucune fausse alerte sur des lectures, et imports « side effect » / `export *`
// suivis. Les fonctions du test du développeur sont reprises de son fichier, comme dans
// `arrets-sans-alerte.t124.qa2.test.ts` ; aucun fichier du dépôt n'est modifié.
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as state from "./state";

interface Files {
  read(path: string): string;
  exists(path: string): boolean;
}

interface Control {
  stopsWithoutAlert(code: string, fileName?: string): string[];
  workerModules(entry: string, files: Files): string[];
}

function loadControl(): Control {
  const source = readFileSync("src/server/publish/arrets-sans-alerte.t61.test.ts", "utf8");
  const start = source.indexOf('import * as state from "./state";');
  const end = source.indexOf("const modules = workerModules(ENTRY, disk);");
  if (start < 0 || end < 0) throw new Error("arrets-sans-alerte.t61.test.ts a changé de forme : reprendre l'extraction de ce test QA");
  const body = source.slice(source.indexOf("\n", start) + 1, end);
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const build = new Function(
    "ts",
    "posix",
    "readFileSync",
    "existsSync",
    "state",
    `${js}\nreturn { stopsWithoutAlert, workerModules };`,
  ) as (...deps: unknown[]) => Control;
  return build(ts, posix, readFileSync, existsSync, state);
}

const control = loadControl();
const ENTRY = "src/worker/jobs/publish.ts";

describe("T124 QA tour 3 — formes que develop voyait", () => {
  it.each([
    ["enveloppes combinées", `((outcome.alert as any)!) = false;`],
    ["enveloppes combinées, crochets", `((outcome["alert"] as unknown as boolean)!) = false;`],
    ["double as", `(outcome.alert as unknown as boolean) = false;`],
    ["||=", `outcome.alert ||= false;`],
    ["&&=", `outcome.alert &&= false;`],
    ["??=", `outcome.alert ??= false;`],
    ["||= sous enveloppes", `((outcome.alert as any)!) ||= false;`],
    ["&&= entre crochets", `outcome["alert"] &&= false;`],
    ["variable ||=", `alert ||= false;`],
    ["for … in", `for (outcome.alert in o) {}`],
    ["for … in sous as", `for ((outcome.alert as any) in o) {}`],
    ["for … of déstructuré", `for ([outcome.alert] of [[false]]) {}`],
    ["for … of objet déstructuré", `for ({ a: outcome.alert } of [{ a: false }]) {}`],
    ["export par défaut d'objet", `export default { status: "failed", message: "x", alert: false };`],
    ["tableau d'issues", `const issues = [{ status: "failed", message: "x", alert: false }];`],
    ["paramètre déstructuré par défaut", `const f = ({ alert = false }) => alert;`],
    ["paramètre déstructuré par défaut, renommé", `function f({ a: alert = false }: O) {}`],
    ["variable déstructurée par défaut", `const { alert = false } = o;`],
    ["défaut dans une déstructuration de tableau", `[outcome.alert = false] = [];`],
    ["défaut dans une déstructuration d'objet", `({ a: outcome.alert = false } = {});`],
    ["raccourci avec défaut (affectation)", `({ alert = false } = o);`],
    ["déstructuration imbriquée", `({ a: [outcome.alert] } = { a: [false] });`],
    ["étalement de tableau", `[...outcome.alert] = [false];`],
    ["propriété calculée", `return { status: "failed", message: "x", ["alert"]: false };`],
    ["Object.assign", `Object.assign(outcome, { alert: false });`],
    ["Reflect.set", `Reflect.set(outcome, "alert", false);`],
    ["clé dans une variable", `const k = "alert";\n`],
    ["champ de classe", `class Issue { alert = false; }`],
    ["accesseur", `const o = { get alert() { return false; } };`],
    ["attribut JSX", `const v = <Issue alert={false} />;`],
    ["variable initialisée à !true", `let alert = !true;`],
    ["variable puis affectation", `let alert: boolean;\nalert = false;`],
    ["base enveloppée", `(outcome as any).alert = false;`],
    ["base non nulle", `outcome!.alert = false;`],
    ["clé entre parenthèses", `outcome[("alert")] = false;`],
    ["clé sous as", `outcome["alert" as "alert"] = false;`],
  ])("vu comme un arrêt : %s", (_case, code) => {
    expect(control.stopsWithoutAlert(code, "essai.tsx")).not.toEqual([]);
  });

  it.each([
    ["lecture sous !", `f(outcome.alert!);`],
    ["lecture sous as", `const a = outcome.alert as boolean;`],
    ["lecture sous enveloppes combinées", `g(((outcome.alert as any)!));`],
    ["comparaison", `if (((outcome.alert as boolean)!) !== false) send();`],
    ["lecture entre crochets sous !", `f(outcome["alert"]!);`],
    ["lecture dans une condition ternaire", `const x = outcome.alert ? 1 : 2;`],
    ["lecture à droite d'un ||=", `y ||= outcome.alert;`],
    ["lecture dans un tableau à droite d'une boucle", `for (const x of [outcome.alert]) {}`],
    ["variable lue sous !", `f(alert!);`],
    ["paramètre true par défaut", `const fail = async (message: string, alert = true) => { if (!alert) return; };`],
    ["type de paramètre", `fail: (message: string, alert?: boolean) => Promise<void>,`],
  ])("lecture ignorée : %s", (_case, code) => {
    expect(control.stopsWithoutAlert(code, "essai.tsx")).toEqual([]);
  });
});

describe("T124 QA tour 3 — imports", () => {
  const memory = (tree: Record<string, string>): Files => ({
    read: (path) => {
      if (!(path in tree)) throw new Error(`lecture inattendue : ${path}`);
      return tree[path];
    },
    exists: (path) => path in tree,
  });

  it("suit un import sans liaison, `export *` et `export * as`, et un import depuis un sous-dossier", () => {
    const files = memory({
      [ENTRY]: `import "./effet";\nexport * from "./tout";\nexport * as ns from "../outils/ns";\nimport { a } from "./sous/a";`,
      "src/worker/jobs/effet.ts": "",
      "src/worker/jobs/tout.ts": "",
      "src/worker/outils/ns.ts": "",
      "src/worker/jobs/sous/a.ts": `import { b } from "../../b";`,
      "src/worker/b.ts": "",
    });
    expect(control.workerModules(ENTRY, files)).toEqual([
      "src/worker/b.ts",
      "src/worker/jobs/effet.ts",
      "src/worker/jobs/publish.ts",
      "src/worker/jobs/sous/a.ts",
      "src/worker/jobs/tout.ts",
      "src/worker/outils/ns.ts",
    ]);
  });

  it("ne sort pas de src/worker par un détour « @/worker/../server »", () => {
    const files = memory({ [ENTRY]: `import { s } from "@/worker/../server/publish/state";` });
    expect(control.workerModules(ENTRY, files)).toEqual([ENTRY]);
  });

  it("le vrai code : aucune fausse alerte dans les modules lus", () => {
    const disk: Files = { read: (p) => readFileSync(p, "utf8"), exists: (p) => existsSync(p) };
    const modules = control.workerModules(ENTRY, disk);
    expect(modules).toContain("src/worker/jobs/runner.ts");
    const found = modules.flatMap((file) => control.stopsWithoutAlert(disk.read(file), file).map((s) => `${file} : ${s}`));
    // Lectures et types de runner.ts (`alert = true`, `!alert`, `outcome.alert !== false`) : jamais comptés.
    expect(found).not.toEqual([]);
    expect(found.filter((s) => s.includes("runner.ts") || / ligne \d+$/.test(s))).toEqual([]);
  });
});
