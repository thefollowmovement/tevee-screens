// QA T90b, tour 2 — une ligne de `rows.filter(hasError)` peut contenir ce que la personne a tapé : refusée
// sans exception (la permission « nom ou identifiant de la ligne » a été retirée au tour 3).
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

describe("QA T90b tour 2 — journal-sans-erreur", () => {
  it.each([
    "for (const x of rows.filter(hasError)) console.error(x.values.name);",
    "rows.filter(hasError).forEach((x) => console.error(`Panne ${x.form.name}`));",
    "for (const [i, x] of rows.filter(hasError).entries()) console.error(i, x.body.name);",
    "rows.filter(hasError).forEach((x) => console.error(x.data.form.name));",
    "rows.filter(hasError).forEach((x) => console.error(x.user.name));",
  ])("nom tapé dans un formulaire, ou nom d'une personne : %s", (source) => {
    expect(refused(source)).toBe(true);
  });

  it.each([
    "for (let x of rows.filter(hasError)) { x = x.values; console.error(x.name); }",
    "rows.filter(hasError).forEach((x) => read(x.values, (x) => console.error(x.name)));",
    "for (const x of rows.filter(hasError)) { const { form } = x; { const x = form; console.error(x.name); } }",
    "for (const x of rows.filter(hasError)) for (const x of forms) console.error(x.name);",
  ])("`x` n'est plus la ligne : %s", (source) => {
    expect(refused(source)).toBe(true);
  });

  // Comme `Object.keys(error.errors)`, déjà refusé : l'erreur attrapée porte seulement un autre nom.
  it.each([
    "try {} catch (x) { console.error(Object.keys(x.errors)); }",
    "errors.forEach((x) => console.error(Object.keys(x.errors)));",
  ])("clés prises dans une erreur attrapée ou dans une liste d'erreurs : %s", (source) => {
    expect(refused(source)).toBe(true);
  });

  it.each([
    "for (const x of rows.filter(hasError)) console.error(x.id, x.name);",
    "rows.filter(hasError).forEach((x) => console.error(x.screen.name, x.media.name, x.campaign.name, x.campaign.id));",
  ])("permis au tour 2, refusé comme avant T90b (tour 3, décision du Chef) : %s", (source) => {
    expect(refused(source)).toBe(true);
  });
});
