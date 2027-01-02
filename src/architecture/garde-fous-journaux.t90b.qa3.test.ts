// QA T90b, tour 3 — seule permission restante : `Object.keys(errors)` écrit tel quel au journal, hors d'une
// erreur attrapée ou d'une boucle sur des erreurs. Jamais une valeur, jamais une erreur.
// Même lecture du contrôle que garde-fous-journaux.t90b.qa.test.ts. Tous les cas « refusé » l'étaient avant T90b.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const guardFile = fs.readFileSync(path.join(import.meta.dirname, "journal-sans-erreur.t82.test.ts"), "utf8");
const code = guardFile.slice(0, guardFile.indexOf("\ndescribe(")).replace(/^import .*$/gm, "").replace(/^const ROOT = .*$/m, "");
const { outputText } = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } });
const rawErrors = new Function("ts", `${outputText}\nreturn rawErrorsInConsole;`)(ts) as (file: string, source: string) => string[];
const refused = (source: string) => rawErrors("exemple.ts", source).length > 0;

describe("QA T90b tour 3 — journal-sans-erreur", () => {
  it.each([
    "try {} catch ({ cause: { errors } }) { console.error(Object.keys(errors)); }",
    "try {} catch ({ errors: list }) { console.error(Object.keys(list)); }",
    "try {} catch (x) { console.error(Object.keys(result.errors)); }",
    "try {} catch (x) { const f = () => console.error(Object.keys(x.errors)); }",
    "work().then(ok, (x) => console.error(Object.keys(x.errors)));",
    'work().catch(({ errors }) => process.stderr.write(`${Object.keys(errors).join(", ")}`));',
    "for await (const x of errors) console.error(Object.keys(x.errors));",
    "errors.forEach(({ errors }) => console.error(Object.keys(errors)));",
    "Object.values(errors).forEach((x) => console.error(Object.keys(x.errors)));",
    "for (const { errors } of failures.map((r) => r.error)) console.error(Object.keys(errors));",
    "errors.reduce((n, x) => { console.error(Object.keys(x.errors)); return n; }, 0);",
  ])("clés d'une erreur attrapée ou d'un élément d'une liste d'erreurs : %s", (source) => {
    expect(refused(source)).toBe(true);
  });

  it.each([
    "console.error(Object.keys(errors).join(x));",
    "console.error(Object.keys(errors).join(error));",
    "console.error(Object.keys(errors)[0]);",
    "console.error(values[Object.keys(errors)[0]]);",
    "console.error(Object.keys(errors).concat(errors));",
    "console.error(String(Object.keys(errors)));",
    "console.error(Object.keys(errors), errors);",
    'console.error(Object.keys(errors).join(", "), error.message);',
    'console.error(`${Object.keys(errors).join(", ")} ${error}`);',
    'console.error(Object.keys(errors).join(", ").concat(error.message));',
    "console.error(Object.keys(errors.detail));",
    "console.error(Object.keys(x.y.errors));",
    "console.error(Object.keys(result.errorsByEmail));",
  ])("autre chose que les clés écrites telles quelles : %s", (source) => {
    expect(refused(source)).toBe(true);
  });

  it.each([
    'process.stderr.write(Object.keys(errors).join(", "));',
    "try {} catch { console.error(Object.keys(errors)); }",
    "rows.forEach((x) => console.error(Object.keys(x.errors)));",
  ])("accepté : %s", (source) => {
    expect(refused(source)).toBe(false);
  });
});
