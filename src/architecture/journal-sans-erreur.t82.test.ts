// T82, T83b, T84a, T85a, T87b, T90b — garde-fou : dans src/app et src/server, ni `console.*`, ni
// `process.stderr/stdout.write`, ni `process.emitWarning` ne reçoit une erreur ou son `message`. Celle de
// la base contient la requête et ses valeurs (jeton, e-mail…). Écrire
// `safeErrorLabel(error)` (src/server/auth/safe-log.ts). `console` et
// `emitWarning` ne se rangent pas non plus sous un autre nom, ni `stderr` et `stdout`. Contrôle simple,
// par les noms : ce qui lui échappe est écrit dans docs/decisions.md (T83b, T87b, T90b).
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
/** `DB_ERROR`, `DB_ERRORS`, `ERROR_DB` (T87b). Pas `ERROR_CODES` ni `CLIENT_TEXT_ERRORS` (textes d'erreur). */
const UPPER_ERROR = /^((ERR|ERROR|ERREUR|EXCEPTION)S?\d*(_[A-Z\d]+)*|[A-Z\d_]+_(ERR|ERROR|ERREUR|EXCEPTION)S?\d*)$/;
const UPPER_NOT_ERROR = /_(IDS?|CODES?|COUNT|KEY|LABEL|KIND|STATUS|TEXTS?|TEXT_ERRORS?)$/;
const isErrorName = (name: string) =>
  (ERROR_NAMES.some((names) => names.test(name)) && !NOT_ERROR.test(name) && !UPPER_NOT_ERROR.test(name)) || (UPPER_ERROR.test(name) && !UPPER_NOT_ERROR.test(name));
/** Constantes au texte écrit dans le code (`LOGIN_ERROR = translate("fr", "…")`, `= "…"`, un nombre) : sans danger (T87b). */
const FIXED_CONSTANT = /\bconst ([A-Z][A-Z\d_]*) =\s*(?:translate(?:Admin)?\(\s*"[^"]*",\s*"[^"]*",?\s*\)|"(?:[^"\\\n]|\\.)*"|\d+)(?: as const)?;/g;
const fixedConstants = (source: string) => [...source.matchAll(FIXED_CONSTANT)].map((match) => match[1]!);
/** Méthodes d'une liste → place de l'élément dans les paramètres de leur fonction (T87b). */
const LIST_METHODS = new Map([["forEach", 0], ["map", 0], ["flatMap", 0], ["filter", 0], ["find", 0], ["some", 0], ["every", 0], ["reduce", 1]]);
/** `hasError` : répond oui ou non, et l'élément gardé A une erreur. Pas `isError` : l'élément gardé EST une erreur (T90b). */
const HAS_ERROR = /^has[A-Z]/;
/** Devant le nom d'une ligne gardée par `filter(hasError)` : seuls `x.name`, `x.screen.name`… y sont permis (T90b). */
const ROW = "ligne:";
const ROW_FIELDS = /^(id|name)$/;
/** Seuls noms dont `Object.keys(…)` est permis : des rangs ou des champs de formulaire. Pas `errorsByEmail` : ses clés sont des données (T90b). */
const PLAIN_ERRORS = /^(errors|erreurs)$/;
const CONSOLE_MODULE = /^(node:)?console$/;
const PROCESS_MODULE = /^(node:)?process$/;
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

/**
 * Noms qui donnent un élément de la liste ou la liste entière, dans la fonction donnée à une de ses
 * méthodes. `position` : place de l'élément ; juste après, le rang, sans danger. Le reste des paramètres
 * (`...rest`) contient toujours la liste : tout y est refusé, même le rang (T90b).
 */
function listNames(fn: ts.ArrowFunction | ts.FunctionExpression, position: number, itemNames = boundNames): string[] {
  const names = fn.parameters.flatMap((param, i) => {
    if (param.dotDotDotToken) return boundNames(param.name);
    if (i === position) return itemNames(param.name);
    return i < position || i === position + 1 ? [] : boundNames(param.name);
  });
  return ts.isFunctionExpression(fn) ? [...names, "arguments"] : names;
}

/** `Object.keys(errors)`, `Object.keys(result.errors)` : des clés, jamais une erreur. Permis seulement écrit tel quel, voir `isWrittenAsIs` (T90b). */
function isPlainKeys(n: ts.Node): boolean {
  const method = ts.isCallExpression(n) ? property(n.expression) : null;
  if (!method || !ts.isCallExpression(n) || method.name !== "keys" || !ts.isIdentifier(method.object) || method.object.text !== "Object") return false;
  const list = n.arguments[0];
  if (!list || n.arguments.length !== 1) return false;
  const owner = property(list);
  return ts.isIdentifier(list) ? PLAIN_ERRORS.test(list.text) : owner !== null && ts.isIdentifier(owner.object) && !isErrorName(owner.object.text) && PLAIN_ERRORS.test(owner.name);
}

const isInlineFunction = (n: ts.Node | undefined): n is ts.ArrowFunction | ts.FunctionExpression =>
  n !== undefined && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

/** Module demandé par `import … from`, `export … from`, `import(…)` ou `require(…)`, sauf pour un type seul. */
function loadedModule(n: ts.Node): string | null {
  let from: ts.Node | undefined;
  if (ts.isImportDeclaration(n) && n.importClause && !n.importClause.isTypeOnly) from = n.moduleSpecifier;
  else if (ts.isExportDeclaration(n) && !n.isTypeOnly) from = n.moduleSpecifier;
  else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) from = n.arguments[0];
  return from && ts.isStringLiteralLike(from) ? from.text : null;
}

function rawErrorsInConsole(file: string, source: string, fixed: ReadonlySet<string> = new Set(fixedConstants(source))): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  /** `p` de `import p from "node:process"` ou `import * as p from "node:process"`. */
  const processNames = sf.statements.flatMap((s) => {
    if (!ts.isImportDeclaration(s) || !PROCESS_MODULE.test(loadedModule(s) ?? "")) return [];
    const bindings = s.importClause?.namedBindings;
    return [s.importClause?.name?.text, bindings && ts.isNamespaceImport(bindings) ? bindings.name.text : undefined].filter((name) => name !== undefined);
  });
  const isProcess = (n: ts.Node | undefined): boolean => {
    if (!n) return false;
    if (ts.isAwaitExpression(n) || ts.isParenthesizedExpression(n)) return isProcess(n.expression);
    if (ts.isIdentifier(n)) return n.text === "process" || processNames.includes(n.text);
    return property(n)?.name === "process" || PROCESS_MODULE.test(loadedModule(n) ?? "");
  };
  /**
   * `stderr` ou `stdout` du programme sous un autre nom, importé, déstructuré ou rangé (T87b). Sous leur
   * nom (`import { stderr }`), la suite reste contrôlée. Ceux d'un autre programme (ffmpeg) : permis.
   */
  const isLooseStream = (n: ts.Node): boolean => {
    const p = property(n);
    if (p && /^(stderr|stdout)$/.test(p.name) && isProcess(p.object)) return property(n.parent)?.object !== n;
    if (!ts.isImportSpecifier(n) && !ts.isBindingElement(n)) return false;
    if (!n.propertyName || !/^["']?(stderr|stdout)["']?$/.test(n.propertyName.getText(sf)) || n.propertyName.getText(sf) === n.name.getText(sf)) return false;
    if (ts.isImportSpecifier(n)) return !n.isTypeOnly && PROCESS_MODULE.test(loadedModule(n.parent.parent.parent) ?? "");
    const owner = n.parent.parent;
    return ts.isVariableDeclaration(owner) && isProcess(owner.initializer);
  };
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
  /**
   * Donné directement au journal, seul, dans un texte à trous, ou après `.join(", ")`. Une clé ou un
   * nom qui sert à autre chose (`values[champ]`, `form.get(champ)`) peut donner la valeur saisie : refusé (T90b).
   */
  const isWrittenAsIs = (n: ts.Node): boolean => {
    const join = n.parent.parent;
    if (property(n.parent)?.object === n && property(n.parent)?.name === "join" && ts.isCallExpression(join) && join.expression === n.parent) {
      return join.arguments.every((arg) => ts.isStringLiteralLike(arg)) && isWrittenAsIs(join);
    }
    const whole = ts.isTemplateSpan(n.parent) ? n.parent.parent : n;
    return ts.isCallExpression(whole.parent) && whole.parent.expression !== whole && isWriter(whole.parent.expression);
  };
  /** `x.name`, `x.screen.name` d'une ligne gardée par `filter(hasError)`, sans passer par son erreur (T90b). */
  const isRowField = (n: ts.Node, caught: readonly string[]): boolean => {
    if (!ts.isPropertyAccessExpression(n) || !ROW_FIELDS.test(n.name.text)) return false;
    let owner = n.expression;
    while (ts.isPropertyAccessExpression(owner) && !isErrorName(owner.name.text) && !ERROR_FIELDS.test(owner.name.text)) owner = owner.expression;
    return ts.isIdentifier(owner) && caught.includes(ROW + owner.text) && !caught.includes(owner.text) && !isErrorName(owner.text);
  };
  /** `caught` : noms donnés par les `catch (…)` autour. */
  const isRaw = (n: ts.Node, caught: readonly string[]): boolean => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "safeErrorLabel") return false;
    if (isPlainKeys(n) && isWrittenAsIs(n)) return false;
    if (isRowField(n, caught) && isWrittenAsIs(n)) return false;
    const p = property(n);
    if (p?.name === SAFE_FIELD && ts.isIdentifier(p.object)) return false;
    if (p?.name === COUNT_FIELD) return false;
    if (p) return ERROR_FIELDS.test(p.name) || (isErrorName(p.name) && !fixed.has(p.name)) || isRaw(p.object, caught);
    if (ts.isIdentifier(n)) return (isErrorName(n.text) && !fixed.has(n.text)) || caught.includes(n.text) || caught.includes(ROW + n.text);
    const method = ts.isCallExpression(n) ? property(n.expression) : null;
    if (method && ts.isCallExpression(n) && /^(map|flatMap)$/.test(method.name)) {
      // `errors.map((x) => …)` : seul compte ce que rend la fonction (T87b). Dès qu'une erreur est citée
      // avant `.map` (`inspect(error).split("\n")`, `rows.filter((r) => r.error)`), l'élément en est une.
      const made = n.arguments[0];
      if (made && ts.isIdentifier(made) && made.text === "safeErrorLabel") return false;
      if (isInlineFunction(made)) {
        const items = isRaw(method.object, caught) ? listNames(made, 0) : [];
        return isRaw(made.body, [...caught, ...items]);
      }
    }
    return ts.forEachChild(n, (child) => isRaw(child, caught)) ?? false;
  };
  /** Liste d'erreurs : `errors`, `errors.filter(…)`, `Object.values(errors)`, `rows.map((r) => r.error)`. Pas `rows.filter((r) => r.error)`. */
  const isErrorList = (n: ts.Expression, caught: readonly string[]): boolean => {
    const p = ts.isCallExpression(n) ? property(n.expression) : null;
    if (!p || !ts.isCallExpression(n) || /^(map|flatMap)$/.test(p.name)) return isRaw(n, caught);
    if (ts.isIdentifier(p.object) && /^(Object|Array)$/.test(p.object.text)) return n.arguments.some((arg) => isErrorList(arg, caught));
    // `known.concat(errors)` : la liste vient aussi de ce qui est donné à la méthode.
    return isErrorList(p.object, caught) || n.arguments.some((arg) => !isInlineFunction(arg) && isRaw(arg, caught));
  };
  /** `rows`, `result.rows`, suivis seulement de `.filter(hasError)` et de `.slice(…)` : des lignes entières (T90b). */
  const isRowList = (n: ts.Expression, caught: readonly string[]): boolean => {
    const p = property(ts.isCallExpression(n) ? n.expression : n);
    if (p && ts.isCallExpression(n)) {
      const [arg] = n.arguments;
      const keepsRows = p.name === "slice" || (p.name === "filter" && n.arguments.length === 1 && arg !== undefined && ts.isIdentifier(arg) && HAS_ERROR.test(arg.text));
      return keepsRows && isRowList(p.object, caught);
    }
    return p ? isRowList(p.object, caught) && !isRaw(n, caught) : ts.isIdentifier(n) && !isRaw(n, caught);
  };
  /** Nom de la ligne : `x`, ou `x` de `[i, x]` avec `.entries()`. Jamais un morceau de la ligne (`{ error: x }`) (T90b). */
  const rowName = (item: ts.BindingName | undefined, list: ts.Expression, caught: readonly string[]): string | null => {
    const entries = ts.isCallExpression(list) ? property(list.expression) : null;
    // `Object.entries(errors)` : l'élément est une erreur, pas une ligne.
    if (entries?.name !== "entries" || !ts.isCallExpression(list) || list.arguments.length > 0) return item && ts.isIdentifier(item) && isRowList(list, caught) ? item.text : null;
    const second = item && ts.isArrayBindingPattern(item) && item.elements.length === 2 ? item.elements[1] : undefined;
    const simple = second && ts.isBindingElement(second) && !second.dotDotDotToken && !second.initializer && ts.isIdentifier(second.name);
    return simple && isRowList(entries.object, caught) ? second.name.getText(sf) : null;
  };
  /** Élément d'une liste d'erreurs : `for (const x of errors)`, `errors.forEach((x) => …)` (T87b). */
  const itemOf = (n: ts.Node, caught: readonly string[]): string[] => {
    let list: ts.Expression;
    // `for (const [i, x] of errors.entries())` : le premier est un rang ou un nom de champ.
    const itemNames = (item: ts.BindingName | undefined): string[] =>
      item && ts.isArrayBindingPattern(item) && ts.isCallExpression(list) && property(list.expression)?.name === "entries"
        ? item.elements.slice(1).flatMap((e) => (ts.isBindingElement(e) ? boundNames(e.name) : []))
        : boundNames(item);
    let names: string[];
    let row: ts.BindingName | undefined;
    if (ts.isForOfStatement(n)) {
      list = n.expression;
      row = ts.isVariableDeclarationList(n.initializer) ? n.initializer.declarations[0]?.name : undefined;
      names = itemNames(row);
    } else {
      if (!isInlineFunction(n) || !ts.isCallExpression(n.parent) || n.parent.arguments[0] !== n) return [];
      const method = property(n.parent.expression);
      const position = LIST_METHODS.get(method?.name ?? "");
      if (!method || position === undefined) return [];
      list = method.object;
      names = listNames(n, position, itemNames);
      if (method.name === "forEach" && !n.parameters[0]?.dotDotDotToken && !n.parameters[0]?.initializer) row = n.parameters[0]?.name;
    }
    if (names.length === 0 || !isErrorList(list, caught)) return [];
    const simpleRow = rowName(row, list, caught);
    return names.map((name) => (name === simpleRow ? ROW + name : name));
  };
  const report = (n: ts.Node) => found.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
  /** `vi.spyOn(console, …)`, `vi.mocked(console[m])` : tests rangés à côté des pages. */
  const isTestSpy = (n: ts.Node) =>
    ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === "vi";
  const visit = (n: ts.Node, caught: readonly string[]): void => {
    if ((isLooseConsole(n) || isLooseStream(n) || isWriter(n)) && isTestSpy(n.parent)) return;
    // `import { error } from "node:console"` : même règle que `const { error } = console` (T87b).
    if (CONSOLE_MODULE.test(loadedModule(n) ?? "")) return void report(n);
    if (isLooseConsole(n) || isLooseWarning(n) || isLooseStream(n)) report(n);
    if (isWriter(n)) {
      const call = n.parent;
      // `promesse.catch(console.error)` : l'erreur entière, sans appel visible.
      const direct = ts.isCallExpression(call) && call.expression === n;
      if (!direct || call.arguments.some((arg) => isRaw(arg, caught))) report(n);
    }
    const inside = [...caught, ...caughtBy(n), ...itemOf(n, caught)];
    ts.forEachChild(n, (child) => visit(child, inside));
  };
  visit(sf, []);
  return found;
}

describe("T82 — aucune erreur brute dans le journal de l'app web", () => {
  it("src/app et src/server", () => {
    const all = listSourceFiles(ROOT).files.filter((f) => /^src\/.*\.tsx?$/.test(f) && !isTestFile(f, { testInclude: vitestConfig.test?.include ?? [] }));
    const fixed = new Set(all.flatMap((f) => fixedConstants(fs.readFileSync(path.join(ROOT, f), "utf8"))));
    expect(fixed).toContain("LOGIN_ERROR");
    const files = all.filter(
      (f) => /^src\/(app|server)\/.*\.tsx?$/.test(f) && f !== EXEMPT,
    );
    expect(files).toContain("src/server/media/http.ts");
    expect(files).toContain("src/app/(client)/ecrans/today.tsx");
    expect(files.flatMap((f) => rawErrorsInConsole(f, fs.readFileSync(path.join(ROOT, f), "utf8"), fixed))).toEqual([]);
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
    // T87b : l'élément d'une liste d'erreurs.
    ["errors.forEach((x) => console.error(x));", 1],
    ["erreurs.map((x) => console.error(`Panne ${x}`));", 1],
    ["for (const x of errors) console.error(x);", 1],
    ["for (const x of result.errors) { console.warn(x.detail); }", 1],
    ["for (const { detail } of dbErrors) console.error(detail);", 1],
    ["for (const [i, x] of errors.entries()) console.error(i, x);", 1],
    ["Object.values(errors).forEach((x) => console.error(x));", 1],
    ["errors.filter(Boolean).forEach(function (x) { console.error(x); });", 1],
    ["errors.reduce((n, x) => { console.error(x); return n; }, 0);", 1],
    ["rows.map((r) => r.error).forEach((x) => console.error(x));", 1],
    ["console.error(errors.map((x) => x.detail));", 1],
    ["console.error(rows.map((r) => r.error));", 1],
    ["errors.forEach((x) => console.error(safeErrorLabel(x)));", 0],
    ["for (const x of errors) console.error(`Panne : ${safeErrorLabel(x)}.`);", 0],
    ["for (const x of errors) console.error(x.id);", 0],
    ["for (const [i] of errors.entries()) console.error(i);", 0],
    ["errors.forEach((x, i) => console.error(i));", 0],
    ["for (const x of errorIds) console.error(x);", 0],
    ["errorCodes.forEach((x) => console.error(x));", 0],
    ["for (const x of screens) console.error(x);", 0],
    ["rows.filter((r) => r.error).forEach((x) => console.error(x.name));", 0],
    ["console.error(errors.map((x) => safeErrorLabel(x)).join());", 0],
    ["console.error(errors.map(safeErrorLabel).join());", 0],
    // T87b : l'erreur donnée à la méthode d'avant `.map(…)`.
    ['console.error(util.inspect(error).split("\\n").map((l) => l.trim()).join());', 1],
    ['console.error(JSON.stringify(error, null, 2).split("\\n").map((l) => l.trim()).join(" "));', 1],
    ["console.error(util.format(error).map((l) => l));", 1],
    ["console.error(rows.concat(errors).map((x) => x.detail));", 1],
    ["console.error(known.concat(errors).map((x) => String(x)));", 1],
    ["console.error(rows.filter((r) => r.error).map((r) => JSON.stringify(r)));", 1],
    ["console.error(rows.filter((r) => r.error).map((r) => `n° ${r.id}`).join());", 0],
    ["console.error(errors.map((x, i, all) => all[i]));", 1],
    ["console.error(errors.map((x, i) => i));", 0],
    ["known.concat(errors).forEach((x) => console.error(x));", 1],
    ["console.error(known.concat(errors).map((x) => safeErrorLabel(x)).join());", 0],
    ["console.error(known.concat(screens).map((x) => x.name).join());", 0],
    // T90b : lignes gardées par une fonction qui dit oui ou non. Entières, elles contiennent leur erreur.
    ["rows.filter(hasError).forEach((x) => console.error(x.name, x.screen.name));", 0],
    ["for (const x of result.rows.filter(hasErrors).slice(0, 3)) console.error(`Panne ${x.name}`);", 0],
    ["console.error(rows.filter(hasError).length);", 0],
    ["console.error(rows.filter(hasError));", 1],
    ["console.error(rows.filter((r) => r.error));", 1],
    ["console.error(rows.filter(hasError).map((r) => r));", 1],
    ["console.error(rows.filter(hasError).map((r) => r.detail));", 1],
    ["rows.filter(hasError).forEach((x) => console.error(x));", 1],
    ["for (const x of rows.filter(hasError)) console.error(JSON.stringify(x));", 1],
    ["for (const x of rows.filter(hasError)) console.error(`${x}`, x[champ], x.toString());", 1],
    ["for (const x of rows.filter(hasError)) console.error(x.toString());", 1],
    ["for (const x of rows.filter(hasError)) console.error(x[champ]);", 1],
    ["for (const { detail } of rows.filter(hasError)) console.error(detail);", 1],
    ["rows.filter(hasError).forEach((x) => console.error(x.error));", 1],
    ["rows.filter(hasError).forEach((x) => console.error(x.error.detail));", 1],
    ["rows.filter(hasError).forEach((x, i, all) => console.error(all));", 1],
    ["errors.filter(hasError).forEach((x) => console.error(x.detail));", 1],
    ["errors.filter(hasDetail).forEach((x) => console.error(x.detail));", 1],
    ["rows.filter(hasError).concat(errors).forEach((x) => console.error(x.detail));", 1],
    ["errors.forEach((x) => rows.filter(hasError).forEach((y) => console.error(y.name, x.detail)));", 1],
    ["errors.forEach((x) => rows.filter(hasError).forEach((x) => console.error(x.detail)));", 1],
    ["values.filter(isError).forEach((x) => console.error(x.detail));", 1],
    ["rows.filter(dbError).forEach((x) => console.error(x.detail));", 1],
    ["for (const [i, x] of rows.slice(0, 3).filter(hasError).entries()) console.error(i, x.name, x.screen.id);", 0],
    ["for (const x of rows.filter(hasError)) console.error(x.detail);", 1],
    ["for (const x of rows.filter(hasError)) console.error(values[x.name]);", 1],
    ["for (const x of rows.filter(hasError)) console.error(form.get(x.name));", 1],
    ["for (const [champ, x] of Object.entries(errors)) console.error(champ, x.name);", 1],
    ["for (const x of rows.filter(hasError)) console.error((x.toString)());", 1],
    ["for (const x of rows.filter(hasError)) console.error(x.error.name, x.name);", 1],
    ["for (const x of rows.filter(hasError).entries()) console.error(x.name);", 1],
    ["for (const { error: x } of rows.filter(hasError)) console.error(x.name);", 1],
    ["for (const [i, { error: x }] of rows.filter(hasError).entries()) console.error(x.name);", 1],
    ["for (const [i, ...x] of rows.filter(hasError).entries()) console.error(x.name);", 1],
    ["for (const [x, y] of rows.filter(hasError)) console.error(y.name);", 1],
    ["rows.filter(hasError).reduce((n, x) => { console.error(x.name); return n; }, 0);", 1],
    ["rows.filter(hasError).reduce((n, { error: x }) => { console.error(x.name); return n; }, 0);", 1],
    ["rows.filter(hasError).reduce((all, r) => [...all, r.error], []).forEach((x) => console.error(x.name));", 1],
    ["rows.filter(hasError).forEach((x, i, all) => console.error(all.name));", 1],
    ["rows.filter(hasError).forEach((x) => x.causes.forEach((y) => console.error(y)));", 1],
    ["rows.map((r) => r.result).filter(hasError).forEach((x) => console.error(x.name));", 1],
    // T90b : les clés de `errors` (rangs, champs), jamais une erreur, mais seulement écrites telles quelles.
    ["console.error(Object.keys(errors));", 0],
    ['console.error(`Champs : ${Object.keys(result.errors).join(", ")}`);', 0],
    ["console.error(`Champs : ${Object.keys(erreurs)}`);", 0],
    ["Object.keys(errors).forEach((champ) => console.error(champ));", 1],
    ["for (const champ of Object.keys(erreurs)) console.error(champ);", 1],
    ["for (const champ of Object.keys(errors)) console.error(values[champ]);", 1],
    ["console.error(Object.keys(errors).map((champ) => form.get(champ)));", 1],
    ["console.error(Object.keys(errors).reduce((all, champ) => all + values[champ], \"\"));", 1],
    ["console.error(values[Object.keys(errors)[0]]);", 1],
    ["console.error(form.get(Object.keys(errors).join()));", 1],
    ["console.error(Object.keys(errors).join(values.email));", 1],
    ["console.error(texte`${Object.keys(errors)}`);", 1],
    ["console.error(Object.keys(error.errors));", 1],
    ["console.error(Object.keys(errors).map((champ) => errors[champ]));", 1],
    ["Object.keys(errors).forEach((champ) => console.error(errors[champ]));", 1],
    ["Object.keys(errors).map((champ) => errors[champ]).forEach((x) => console.error(x));", 1],
    ["Object.keys(errors).concat(errors).forEach((x) => console.error(x));", 1],
    ["console.error(Object.keys(errors), errors);", 1],
    ["console.error(Object.values(errors));", 1],
    ["console.error(Object.entries(errors));", 1],
    ["console.error(Object.keys(errorsByEmail));", 1],
    ["for (const email of Object.keys(errorsByEmail)) console.error(email);", 1],
    ["console.error(Object.keys(JSON.parse(error.message)));", 1],
    ["console.error(Object.keys(lire(error).errors));", 1],
    // T90b : la liste entière par le reste des paramètres, le troisième ou `arguments`.
    ["console.error(errors.map((x, ...rest) => rest));", 1],
    ["console.error(errors.map((x, ...rest) => rest[1]));", 1],
    ["console.error(errors.map(function (x, ...rest) { return rest; }));", 1],
    ["console.error(errors.flatMap((x, ...[i, all]) => all));", 1],
    ["console.error(errors.map((x, ...[, all]) => all));", 1],
    ["console.error(errors.map((x, ...[i]) => i));", 1],
    ["console.error(errors.map((x, ...{ 1: all }) => all));", 1],
    ["console.error(errors.map((...[x]) => x));", 1],
    ["console.error(errors.map(function () { return arguments[0]; }));", 1],
    ["errors.forEach((x, i, all) => console.error(all));", 1],
    ["errors.forEach((x, ...rest) => console.error(rest));", 1],
    ["errors.forEach((x, ...[i, all]) => console.error(all[i]));", 1],
    ["errors.forEach(function () { console.error(arguments); });", 1],
    ["errors.reduce((n, x, i, all) => { console.error(all); return n; }, 0);", 1],
    ["errors.reduce((n, ...rest) => { console.error(rest); return n; }, 0);", 1],
    ["errors.reduce((...tout) => { console.error(tout); return 0; }, 0);", 1],
    ["console.error(errors.map((x, i, all) => all.length), errors.map((x, ...rest) => rest.length));", 0],
    ["errors.reduce((n, x, i) => { console.error(n, i); return n; }, 0);", 0],
    ["screens.forEach((x, ...rest) => console.error(rest));", 0],
    ["console.error(screens.map(function (x, i, all) { return all; }));", 0],
    // T87b : `console`, `stderr` et `stdout` importés ou sous un autre nom.
    ['import { error } from "node:console"; error(x);', 1],
    ['import { warn as w, log } from "console";', 1],
    ['import journal from "node:console"; journal.error(x);', 1],
    ['import console from "node:console";', 1],
    ['import * as c from "node:console"; c.error(x);', 1],
    ['export { error } from "node:console";', 1],
    ['const { error } = require("node:console");', 1],
    ['const { error } = await import("node:console");', 1],
    ["const { error: journal, warn } = console;", 1],
    ['import type { Console } from "node:console";', 0],
    ['import { error } from "./textes"; error(x);', 0],
    ['import { stderr as sortie } from "node:process"; sortie.write(x);', 1],
    ['import { stdout as s } from "process";', 1],
    ['import { stderr } from "node:process"; stderr.write(String(error));', 1],
    ["const { stderr: sortie } = process; sortie.write(x);", 1],
    ["const { stdout: { write } } = globalThis.process;", 1],
    ['const { stderr: s } = await import("node:process");', 1],
    ['import p from "node:process"; const { stderr: s } = p;', 1],
    ["const sortie = process.stderr; sortie.write(x);", 1],
    ["flux.pipe(process.stdout);", 1],
    ['import { stderr } from "node:process"; stderr.write("Panne");', 0],
    ['const { stderr } = process; stderr.write("Panne");', 0],
    ["const { stderr: sortie } = await runTool(); lire(sortie);", 0],
    ["const sortie = child.stderr;", 0],
    ["if (process.stderr.isTTY) lire();", 0],
    ['vi.spyOn(process.stderr, "write");', 0],
    // T87b : noms en majuscules.
    ["console.error(DB_ERROR);", 1],
    ["console.error(DB_ERRORS);", 1],
    ["console.error(result.LAST_ERREUR);", 1],
    ["console.error(ERROR_DB);", 1],
    ["for (const x of DB_ERRORS) console.error(x);", 1],
    ["const DB_ERROR = String(x); console.error(DB_ERROR);", 1],
    ['const LOGIN_ERROR = translate("fr", "error.login.invalid"); console.error(LOGIN_ERROR);', 0],
    ['const SENT_ERROR =\n  "Envoi impossible."; console.error(SENT_ERROR);', 0],
    ["console.error(ERROR_CODES, DB_ERROR_CODE, ERROR_COUNT, DB_ERRORS.length);", 0],
    ["console.error(ERROR_PAGE_TEXTS.fr, CLIENT_TEXT_ERRORS.name, MIRROR, TERREUR);", 0],
  ])("%s → %i", (source, count) => {
    expect(rawErrorsInConsole("exemple.ts", source)).toHaveLength(count);
  });
});
