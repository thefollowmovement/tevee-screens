// QA T90b — `Object.keys(errors)` permis, `rows.filter(hasError)` toujours refusé (tour 3) : ce qui était refusé avant et écrit
// une erreur ou une donnée doit le rester. Même lecture du contrôle que garde-fous-journaux.t87b.qa.test.ts.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const guardFile = fs.readFileSync(path.join(import.meta.dirname, "journal-sans-erreur.t82.test.ts"), "utf8");
const code = guardFile.slice(0, guardFile.indexOf("\ndescribe(")).replace(/^import .*$/gm, "").replace(/^const ROOT = .*$/m, "");
const { outputText } = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } });
const rawErrors = new Function("ts", `${outputText}\nreturn rawErrorsInConsole;`)(ts) as (file: string, source: string) => string[];
const refused = (source: string) => rawErrors("exemple.ts", source).length > 0;

describe("QA T90b — journal-sans-erreur", () => {
  // `x` n'est pas la ligne : c'est l'erreur elle-même, ou un morceau de la ligne qui la contient.
  it.each([
    "for (const { error: x } of rows.filter(hasError)) console.error(x.query);",
    "rows.filter(hasError).forEach(({ error: x }) => console.error(x.detail));",
    "rows.filter(hasError).forEach(function ({ cause: x }) { console.error(x.params); });",
    "for (const { result: { error: x } } of rows.filter(hasError)) console.error(x.detail);",
    "for (const [i, { error: x }] of rows.filter(hasError).entries()) console.error(i, x.detail);",
    "rows.filter(hasError).reduce((n, { error: x }) => { console.error(x.detail); return n; }, 0);",
    "rows.filter(hasError).reduce((all, r) => [...all, r.error], []).forEach((x) => console.error(x.detail));",
  ])("erreur sortie de la ligne, déjà refusée avant T90b : %s", (source) => {
    expect(refused(source)).toBe(true);
  });

  // Le nom du champ est permis, pas ce que la personne y a tapé.
  it.each([
    "for (const champ of Object.keys(errors)) console.error(values[champ]);",
    "console.error(Object.keys(errors).map((champ) => values[champ]));",
    "Object.keys(result.errors).forEach((champ) => console.error(champ, form.get(champ)));",
  ])("valeur du champ en erreur, déjà refusée avant T90b : %s", (source) => {
    expect(refused(source)).toBe(true);
  });

  it.each([
    "rows.filter(hasError).forEach((x) => console.error({ ...x }));",
    "rows.filter(hasError).forEach((x, i, all) => console.error(all[0].detail));",
    "rows.filter(hasError).forEach((x, ...rest) => console.error(rest[1]));",
    "rows.filter(hasError).forEach(function () { console.error(arguments[0].detail); });",
    "for (const x of rows.filter(hasError)) for (const y of Object.values(x)) console.error(y.detail);",
    "Array.from(rows.filter(hasError), (r) => r.error).forEach((x) => console.error(x.detail));",
    "rows.map((r) => r.error).filter(hasError).forEach((x) => console.error(x.detail));",
    "Object.values(errors).filter(hasError).forEach((x) => console.error(x.detail));",
    "rows.filter(hasError, errors).forEach((x) => console.error(x.detail));",
    "try {} catch (x) { console.error(Object.keys(x)); }",
    "console.error(Object.keys(errors, error));",
    "console.error(Object.getOwnPropertyDescriptors(errors));",
    // Tour 3 (décision du Chef) : permis au tour 1, refusés comme avant T90b.
    "for (const x of rows.filter(hasError)) console.error(x.id, x.name, x.screen?.name);",
    "for (const [i, x] of rows.filter(hasError).entries()) console.error(i, x.name);",
    "rows.filter(hasError).forEach((x, i) => console.error(i, x.name));",
    "rows.filter(hasError).forEach((x) => console.error(`${x.name} : ${safeErrorLabel(x.error)}`));",
  ])("refusé : %s", (source) => {
    expect(refused(source)).toBe(true);
  });

  it.each([
    'console.error(Object.keys(errors).length, Object.keys(errors).join(", "));',
    "console.error(errors.map((x, i) => i));",
  ])("accepté : %s", (source) => {
    expect(refused(source)).toBe(false);
  });
});
