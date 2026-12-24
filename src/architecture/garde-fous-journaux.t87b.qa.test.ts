// QA T87b — oublis réalistes et faux positifs des deux garde-fous des journaux.
// Leurs fonctions vivent dans des fichiers de test et ne sont pas exportées :
// leur code est lu tel quel, jusqu'au premier `describe(`, puis exécuté ici.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

function loadGuard<T>(file: string, name: string): T {
  const source = fs.readFileSync(path.join(import.meta.dirname, file), "utf8");
  const end = source.indexOf("\ndescribe(");
  expect(end).toBeGreaterThan(0);
  const code = source.slice(0, end).replace(/^import .*$/gm, "").replace(/^const ROOT = .*$/m, "");
  const { outputText } = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } });
  return new Function("ts", `${outputText}\nreturn ${name};`)(ts) as T;
}

const rawErrors = loadGuard<(file: string, source: string) => string[]>("journal-sans-erreur.t82.test.ts", "rawErrorsInConsole");
const quotingPlaces = loadGuard<(source: string) => string[]>("erreurs-avec-valeur.t85a.test.ts", "quotingPlaces");
const refused = (source: string) => rawErrors("exemple.ts", source).length > 0;

describe("QA T87b — journal-sans-erreur", () => {
  // Refusés avant T87b (contrôle de `develop`) : ils doivent le rester (critère 3).
  it.each([
    'console.error(util.inspect(error).split("\\n").map((line) => `  ${line}`).join("\\n"));',
    'console.error(JSON.stringify(error, null, 2).split("\\n").map((line) => line.trim()).join(" "));',
    "console.error(rows.concat(errors).map((x) => x.detail));",
    "console.error(z.flattenError(error).map((x) => x.text));",
    'try {} catch (x) { console.error(util.inspect(x).split("\\n").map((line) => line.trim())); }',
    // Tour 2 : l'erreur citée plus loin dans la chaîne, ou l'élément rendu sous une autre forme.
    "console.error([first, ...errors].map((x) => x.detail).filter(Boolean).join());",
    "console.error(Object.entries(errors).map(([champ, x]) => `${champ} ${x}`));",
    "console.error(rows.map((r) => r.id).concat(errors).flatMap((x) => [x]));",
    "console.error((await lire(error)).map((x) => ({ ...x })));",
    "console.error(errors.map((x) => { const y = x; return y; }).map((y) => y.detail));",
    "console.error(rows.filter((r) => r.error).map((...tout) => tout[0]));",
    "console.error(errors.map(String).join());",
  ])("déjà refusé avant T87b, toujours refusé : %s", (source) => {
    expect(refused(source)).toBe(true);
  });

  it.each([
    "errors?.forEach((x) => console.error(x));",
    "for (const x of result.errors ?? []) console.error(x);",
    "for (const x of new Set(errors)) console.error(x);",
    "for (const [champ, x] of Object.entries(errors)) console.error(champ, x);",
    "for (const x of errorsByScreen.values()) console.error(x);",
    "try {} catch (x) { x.issues.forEach((y) => console.error(y)); }",
    'settled.filter((r) => r.status === "rejected").map((r) => r.reason).forEach((r) => console.error(r));',
    "console.error(errors.map(function (x) { return String(x); }).join());",
    'import { stderr } from "node:process"; errors.forEach((x) => stderr.write(String(x)));',
    'import proc from "node:process"; proc.stderr.write(String(error));',
    "console.error(XIBO_ERROR.message);",
  ])("refusé : %s", (source) => {
    expect(refused(source)).toBe(true);
  });

  it.each([
    "errors.map((x) => x.id).forEach((id) => console.error(id));",
    "for (const label of errors.map(safeErrorLabel)) console.error(label);",
    "errors.map((x) => { return safeErrorLabel(x); }).forEach((label) => console.error(label));",
    "for (const [champ] of Object.entries(errors)) console.error(champ);",
    'for (const x of errors) { lire(x); console.error("Panne"); }',
    "rows.filter((r) => r.errors.length > 0).forEach((r) => console.error(r.id));",
    "console.error(rows.filter((r) => r.error).map((r) => r.id).join());",
    'console.error(errors.map((x, i) => i), errors.map(() => "panne"));',
    'console.error(util.inspect(error).split("\\n").map((line) => line.length));',
    "const { stdout, stderr } = await runTool(); console.log(stderr.length);",
    'process.stderr.on("error", () => {});',
    "const largeur = process.stdout.columns;",
    "const MAX_ERRORS = 5; console.error(MAX_ERRORS);",
    "console.error(errorIds, errorCodes, errors.length, HTTP_ERROR_STATUS, SERVER_ERROR_TEXT);",
  ])("accepté : %s", (source) => {
    expect(refused(source)).toBe(false);
  });
});

describe("QA T87b — erreurs-avec-valeur", () => {
  it.each([
    "return Promise.reject(Error(`Média « ${name} »`));",
    'throw AggregateError(list, "Média " + name);',
    'throw new Error(name ? `Média « ${name} »` : "Panne");',
    "class A extends BaseError<string> { constructor(name: string) { super(`Média « ${name} »`); } }",
    'class A extends Error { constructor(name: string) { super(name ? "Média " + name : "Panne"); } }',
  ])("vu : %s", (source) => {
    expect(quotingPlaces(source)).toHaveLength(1);
  });

  it.each([
    "setError(`Média « ${name} »`);",
    "actions.setFormError(`Média « ${name} »`);",
    "const champ = <FieldError id={`${id}-erreur`} />;",
    'class A extends Error { constructor(name: string) { super("Panne"); this.label = `${name}`; } }',
    "class A extends Error { f() { return class extends Store { constructor(n: string) { super(`x ${n}`); } }; } }",
  ])("pas vu : %s", (source) => {
    expect(quotingPlaces(source)).toEqual([]);
  });

  it("vrai fichier : la longueur minimum remplacée par le mot de passe se voit", () => {
    const source = fs.readFileSync(path.resolve(import.meta.dirname, "../server/auth/passwords.ts"), "utf8");
    const changed = source.replace("faible\\u00a0: ${PASSWORD_MIN_LENGTH}", "faible\\u00a0: ${password}");
    expect(changed).not.toBe(source);
    expect(quotingPlaces(changed)).toHaveLength(quotingPlaces(source).length);
    expect(quotingPlaces(changed)).not.toEqual(quotingPlaces(source));
  });
});
