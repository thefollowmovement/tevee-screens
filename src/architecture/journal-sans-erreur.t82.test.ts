// T82, T83b, T84a, T85a — garde-fou : dans src/app et src/server, ni `console.*`, ni
// `process.stderr/stdout.write`, ni `process.emitWarning` ne reçoit une erreur ou son `message`. Celle de
// la base contient la requête et ses valeurs (jeton, e-mail…). Écrire
// `safeErrorLabel(error)` (src/server/auth/safe-log.ts). `console` et
// `emitWarning` ne se rangent pas non plus sous un autre nom. Contrôle simple, par les noms : ce qui lui
// échappe est écrit dans docs/decisions.md (T83b).
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { isTestFile, listSourceFiles } from "./import-boundaries";

const ROOT = path.resolve(import.meta.dirname, "../..");
/** Écrit l'erreur de configuration du démarrage, dont les messages sont les nôtres. */
const EXEMPT = "src/server/auth/startup.ts";
/** `error`, `err2`, `erreur`, `errors`… ; `errorDb`, `erreur_base` ; `dbError`, `db_error2`, `lastErr`, `dbErrors` (T84a, T85a). Pas `terreur`, ni un simple renseignement (`errorCode`, `errorIds`). */
const ERROR_NAMES = [
  /^(e|errs?|errors?|erreurs?|cause|reason|exceptions?)\d*$/i,
  /^(err|error|erreur|exception)s?[\dA-Z_]/,
  /([a-z\d](Err|Error|Erreur|Exception)|_(err|error|erreur|exception))s?\d*$/,
];
const NOT_ERROR = /(Ids?|Codes?|Count|Key|Label|Kind|Status)$/;
const isErrorName = (name: string) => ERROR_NAMES.some((names) => names.test(name)) && !NOT_ERROR.test(name);
const ERROR_FIELDS = /^(message|stack)$/;
/** Seule propriété sans danger d'un objet nommé comme une erreur (`cause.id`, pas `f(error).id`) : un identifiant. */
const SAFE_FIELD = "id";
/** `errors.length` : un nombre (T85a). */
const COUNT_FIELD = "length";

/** `objet.nom` ou `objet["nom"]` → l'objet et le nom. */
function property(n: ts.Node): { object: ts.Expression; name: string } | null {
  if (ts.isPropertyAccessExpression(n)) return { object: n.expression, name: n.name.text };
  if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) {
    return { object: n.expression, name: n.argumentExpression.text };
  }
  return null;
}

/** Noms donnés par un paramètre, déstructuré ou non : `x`, `{ message: texte }`, `[a]`. */
function boundNames(name: ts.BindingName | undefined): string[] {
  if (!name) return [];
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((e) => (ts.isBindingElement(e) ? boundNames(e.name) : []));
}

/** Erreur attrapée ici : `catch (…)`, ou la fonction donnée à `.catch(…)` ou en second à `.then(…)`. */
function caughtBy(n: ts.Node): string[] {
  if (ts.isCatchClause(n)) return boundNames(n.variableDeclaration?.name);
  const call = n.parent;
  if (!(ts.isArrowFunction(n) || ts.isFunctionExpression(n)) || !ts.isCallExpression(call)) return [];
  const position = { catch: 0, then: 1 }[property(call.expression)?.name ?? ""];
  return position !== undefined && call.arguments[position] === n ? boundNames(n.parameters[0]?.name) : [];
}

function rawErrorsInConsole(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  /** `console`, `globalThis.console`, `process.stderr`, `stderr`… */
  const isOutput = (n: ts.Node, names: RegExp) => (ts.isIdentifier(n) ? names.test(n.text) : names.test(property(n)?.name ?? ""));
  const isWriter = (n: ts.Node): boolean => {
    if (ts.isElementAccessExpression(n) && isOutput(n.expression, /^console$/)) return true;
    const p = property(n);
    return p !== null && (isOutput(p.object, /^console$/) || (/^(write|end)$/.test(p.name) && isOutput(p.object, /^(stderr|stdout)$/)) || p.name === "emitWarning");
  };
  /** `emitWarning` importé ou déstructuré, renommé ou non : la suite ne serait plus contrôlée, comme pour `console` (T85a). */
  const isLooseWarning = (n: ts.Node): boolean => {
    if (!ts.isImportSpecifier(n) && !ts.isBindingElement(n)) return false;
    const original = n.propertyName ?? n.name;
    return (ts.isIdentifier(original) || ts.isStringLiteralLike(original)) && original.text === "emitWarning";
  };
  /** `console` lui-même, rangé, déstructuré ou passé ailleurs : la suite ne serait plus contrôlée. */
  const isLooseConsole = (n: ts.Node): boolean => {
    if (!ts.isIdentifier(n) || n.text !== "console") return false;
    const whole = property(n.parent)?.name === "console" && property(n.parent)?.object !== n ? n.parent : n;
    const user = whole.parent;
    return !((ts.isPropertyAccessExpression(user) || ts.isElementAccessExpression(user)) && user.expression === whole);
  };
  /** `caught` : noms donnés par les `catch (…)` autour. */
  const isRaw = (n: ts.Node, caught: readonly string[]): boolean => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "safeErrorLabel") return false;
    const p = property(n);
    if (p?.name === SAFE_FIELD && ts.isIdentifier(p.object)) return false;
    if (p?.name === COUNT_FIELD) return false;
    if (p) return ERROR_FIELDS.test(p.name) || isErrorName(p.name) || isRaw(p.object, caught);
    if (ts.isIdentifier(n)) return isErrorName(n.text) || caught.includes(n.text);
    return ts.forEachChild(n, (child) => isRaw(child, caught)) ?? false;
  };
  const report = (n: ts.Node) => found.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
  /** `vi.spyOn(console, …)`, `vi.mocked(console[m])` : tests rangés à côté des pages. */
  const isTestSpy = (n: ts.Node) =>
    ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === "vi";
  const visit = (n: ts.Node, caught: readonly string[]): void => {
    if ((isLooseConsole(n) || isWriter(n)) && isTestSpy(n.parent)) return;
    if (isLooseConsole(n) || isLooseWarning(n)) report(n);
    if (isWriter(n)) {
      const call = n.parent;
      // `promesse.catch(console.error)` : l'erreur entière, sans appel visible.
      const direct = ts.isCallExpression(call) && call.expression === n;
      if (!direct || call.arguments.some((arg) => isRaw(arg, caught))) report(n);
    }
    const inside = [...caught, ...caughtBy(n)];
    ts.forEachChild(n, (child) => visit(child, inside));
  };
  visit(sf, []);
  return found;
}

describe("T82 — aucune erreur brute dans le journal de l'app web", () => {
  it("src/app et src/server", () => {
    const files = listSourceFiles(ROOT).files.filter(
      (f) => /^src\/(app|server)\/.*\.tsx?$/.test(f) && f !== EXEMPT && !isTestFile(f, { testInclude: vitestConfig.test?.include ?? [] }),
    );
    expect(files).toContain("src/server/media/http.ts");
    expect(files).toContain("src/app/(client)/ecrans/today.tsx");
    expect(files.flatMap((f) => rawErrorsInConsole(f, fs.readFileSync(path.join(ROOT, f), "utf8")))).toEqual([]);
  });

  it.each([
    ['try {} catch (x) { console.error("Panne", x); }', 1],
    ['try {} catch (x) { console.warn(`Panne ${x instanceof Error ? x.message : x}`); }', 1],
    ['work().catch((error) => console.error("Panne", error));', 1],
    ['console.log("Panne", result.error);', 1],
    ['console.log("Panne", result?.error);', 1],
    ['console.log("Panne", result["error"]);', 1],
    ['console.log("Panne", settled.reason);', 1],
    ["console.error(error.detail);", 1],
    ["console.error(cause.id.message);", 1],
    ['console["error"]("Panne", error);', 1],
    ["console[level](`Panne ${error}`);", 1],
    ["globalThis.console.error(error);", 1],
    ["const { error } = console;", 1],
    ["const journal = console;", 1],
    ["const { log } = globalThis.console;", 1],
    ["write(console);", 1],
    ["try {} catch ({ message }) { console.error(message); }", 1],
    ["try {} catch ({ message: texte }) { console.error(`Panne ${texte}`); }", 1],
    ["try {} catch ({ cause: { detail } }) { console.error(detail); }", 1],
    ["work().catch((x) => console.error(x));", 1],
    ["work().catch(({ message: texte }) => console.error(texte));", 1],
    ["work().then(ok, (x) => console.error(x));", 1],
    ["work().then((x) => console.log(x));", 0],
    ["console.error(parse(error).id);", 1],
    ["process.stderr.end(String(error));", 1],
    ["process.stderr.write(error.message);", 1],
    ["process.stderr.write(String(error));", 1],
    ['process["stdout"].write(`${error}`);', 1],
    ["work().catch(process.stderr.write);", 1],
    ["console.error(failure.stack);", 1],
    ["work().catch(console.error);", 1],
    ["try {} catch (x) { console.error(`Panne : ${safeErrorLabel(x)}.`); }", 0],
    ['console.error("Panne", campaign.id);', 0],
    ['console.error("Panne", cause.id);', 0],
    ['console.error("Panne", cause["id"]);', 0],
    ['console["error"]("Panne");', 0],
    ["console.error(`Panne : ${safeErrorLabel(result.error)}.`);", 0],
    ["try {} catch ({ message }) { console.error(\"Panne\"); }", 0],
    ['process.stderr.write("Panne");', 0],
    ["process.emitWarning(erreur);", 1],
    ["process.emitWarning(error.message);", 1],
    ['globalThis.process.emitWarning("Panne", { detail: String(err) });', 1],
    ['process["emitWarning"](error);', 1],
    ["work().catch(process.emitWarning);", 1],
    ["try {} catch (x) { process.emitWarning(x); }", 1],
    ["process.emitWarning(`Panne : ${safeErrorLabel(error)}.`);", 0],
    ["process.exitCode = describe(error);", 0],
    ['import { emitWarning as w } from "node:process"; w(error);', 1],
    ['import { emitWarning } from "process"; emitWarning(error);', 1],
    ['import * as p from "node:process"; p.emitWarning(error);', 1],
    ["const w = process.emitWarning; w(error);", 1],
    ["const w = process.emitWarning.bind(process); w(error);", 1],
    ["let w; w = process.emitWarning; w(error);", 1],
    ["const { emitWarning: w } = process; w(error);", 1],
    ['const { "emitWarning": w } = process; w(error);', 1],
    ["const { emitWarning } = process; emitWarning(error);", 1],
    ['process.emitWarning("Panne");', 0],
    ['import { cwd as w } from "node:process"; w();', 0],
    ["const { cwd: emitWarning } = process;", 0],
    ["console.error(err2);", 1],
    ["console.error(`Panne ${dbError}`);", 1],
    ["console.error(erreurBase);", 1],
    ["console.error(erreur_base);", 1],
    ["console.error(db_error);", 1],
    ["console.error(errorDb);", 1],
    ["console.error(lastErr);", 1],
    ["console.error(result.lastError);", 1],
    ["console.error(derniereErreur);", 1],
    ["console.error(dbException2);", 1],
    ["console.error(cause2.detail);", 1],
    ["console.error(errors);", 1],
    ["console.error(erreurs);", 1],
    ['console.error(erreurs.join(", "));', 1],
    ["console.error(errors[0]);", 1],
    ["console.error(result.errors);", 1],
    ["console.error(dbErrors, 1);", 1],
    ["console.error(erreursBase);", 1],
    ["console.error(errorIds, errorCodes, dbErrorIds);", 0],
    ["console.error(`${errors.length} pannes`);", 0],
    ["console.error(errorCount, errorKey, dbErrorCode);", 0],
    ["console.error(terreur, errant, causes, element, mirror);", 0],
    ["console.error(`Panne : ${safeErrorLabel(dbError)}.`);", 0],
  ])("%s → %i", (source, count) => {
    expect(rawErrorsInConsole("exemple.ts", source)).toHaveLength(count);
  });
});
