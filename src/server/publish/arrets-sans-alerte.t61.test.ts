// T61 : toute publication arrêtée SANS alerte par le worker doit être connue de
// `STOPPED_WITHOUT_ALERT` (state.ts) ; sinon la page de l'écran dirait à tort
// « l'équipe Tevee est prévenue ». Le code du worker est lu (arbre syntaxique,
// pas du texte : commentaires et mise en page ne comptent pas).
// T124 : sont lus `src/worker/jobs/publish.ts` ET chaque module de `src/worker/`
// qu'il importe, directement ou de proche en proche (jamais `node_modules`,
// jamais `src/server` ni un autre dossier, jamais un fichier de test).
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import * as state from "./state";

const ENTRY = "src/worker/jobs/publish.ts";
const WORKER = "src/worker/";

/** Accès aux fichiers (le vrai disque, ou un dépôt fictif en mémoire pour les cas d'essai). */
interface Files {
  read(path: string): string;
  exists(path: string): boolean;
}

const disk: Files = { read: (path) => readFileSync(path, "utf8"), exists: (path) => existsSync(path) };

const parse = (code: string, fileName = "publish.ts") =>
  ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true);

/** Chemins importés par un module : `import`, `import type`, `export … from` et `import("…")`. */
function importSpecifiers(code: string, fileName: string): string[] {
  const specifiers: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [target] = node.arguments;
      if (target && ts.isStringLiteralLike(target)) specifiers.push(target.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(code, fileName));
  return specifiers;
}

/**
 * Module de `src/worker/` visé par un import de `from`, ou `null` s'il n'est pas à suivre
 * (paquet, `src/server`, autre dossier, fichier de test). Un import local de `src/worker/`
 * introuvable fait échouer le test : la liste des fichiers lus serait incomplète.
 */
function resolveWorkerImport(from: string, specifier: string, files: Files): string | null {
  let base: string;
  if (specifier === "@/worker" || specifier.startsWith("@/worker/")) base = posix.join("src", specifier.slice(2));
  else if (/^\.\.?(\/|$)/.test(specifier)) base = posix.join(posix.dirname(from), specifier);
  else return null;
  base = base.replace(/\/+$/, ""); // `posix.join` normalise déjà ; « ../ » et « @/worker/ » gardent une barre finale.
  if (base !== WORKER.slice(0, -1) && !base.startsWith(WORKER)) return null;
  const found = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find((candidate) => files.exists(candidate));
  if (!found) throw new Error(`import « ${specifier} » de ${from} introuvable : la résolution des imports est à revoir`);
  return /\.test\.tsx?$/.test(found) ? null : found;
}

/** `entry` et tous les modules de `src/worker/` qu'il importe de proche en proche, triés. */
function workerModules(entry: string, files: Files): string[] {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of importSpecifiers(files.read(file), file)) {
      const target = resolveWorkerImport(file, specifier, files);
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  return [...seen].sort();
}

const ASSIGNMENTS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

/** Enveloppes qui ne changent pas ce qui est lu ou écrit : `( … )`, `… !`, `… as T`, `<T> …`, `… satisfies T`. */
const isWrapper = (node: ts.Node) =>
  ts.isParenthesizedExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isTypeAssertionExpression(node) ||
  ts.isSatisfiesExpression(node);

/** `expression` avec les enveloppes qui l'entourent (`(x.alert as boolean)!` pour `x.alert`). */
const unwrapped = (expression: ts.Node) => {
  let node = expression;
  while (isWrapper(node.parent)) node = node.parent;
  return node;
};

/**
 * `expression` est la cible d'une affectation : `x.alert = …`, `alert ??= …`, sous une enveloppe
 * (`(x.alert) = …`, `x.alert! = …`, `(x.alert as boolean) = …`), par déstructuration
 * (`[x.alert] = …`, `({ a: x.alert } = …)`, `[...x.alert] = …`, `({ ...x.alert } = …)`)
 * ou par une boucle (`for (x.alert of …)`).
 */
function isAssigned(expression: ts.Node): boolean {
  const node = unwrapped(expression);
  const parent = node.parent;
  if (ts.isBinaryExpression(parent)) return parent.left === node && ASSIGNMENTS.has(parent.operatorToken.kind);
  if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === node) return true;
  if (ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent)) return isAssigned(parent);
  if (ts.isSpreadAssignment(parent)) return isAssigned(parent.parent);
  if (ts.isPropertyAssignment(parent) && parent.initializer === node) return isAssigned(parent.parent);
  return false;
}

/** Lectures d'une variable `alert` (`!alert`, `alert && …`, `f(alert)`…) : jamais un arrêt. */
const isRead = (identifier: ts.Identifier) => {
  if (isAssigned(identifier)) return false;
  const node = unwrapped(identifier);
  const parent = node.parent;
  if (ts.isPropertyAssignment(parent)) return parent.initializer === node;
  return (
    ts.isPrefixUnaryExpression(parent) ||
    ts.isBinaryExpression(parent) ||
    ts.isConditionalExpression(parent) ||
    ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression !== node) ||
    ts.isIfStatement(parent) ||
    ts.isReturnStatement(parent)
  );
};

/**
 * `alert` qui n'est PAS un arrêt, reconnu par le type de nœud : membre d'une interface ou d'un
 * type (`alert?: false`), paramètre ou variable sans valeur par défaut autre que `true`,
 * lecture (`outcome.alert !== false`, `!alert`). Tout le reste compte comme un arrêt.
 */
function notAStop(node: ts.Identifier | ts.StringLiteral): boolean {
  const parent = node.parent;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  if ((ts.isParameter(parent) || ts.isBindingElement(parent) || ts.isVariableDeclaration(parent)) && parent.name === node) {
    return !parent.initializer || parent.initializer.kind === ts.SyntaxKind.TrueKeyword;
  }
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return !isAssigned(parent);
  if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) return !isAssigned(parent);
  return ts.isIdentifier(node) && isRead(node);
}

/** Constante `message` de chaque objet qui porte `alert` ; « ligne N » si ce n'est pas une constante simple. */
function stopsWithoutAlert(code: string, fileName?: string): string[] {
  const file = parse(code, fileName);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isIdentifier(node) || ts.isStringLiteral(node)) && node.text === "alert" && !notAStop(node)) {
      const object = node.parent.parent;
      const message = ts.isObjectLiteralExpression(object)
        ? object.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === "message")
        : undefined;
      found.push(
        message && ts.isIdentifier(message.initializer)
          ? message.initializer.text
          : `ligne ${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Arrêts sans alerte que la page de l'écran ne reconnaît pas. */
const unknownStops = (code: string, fileName?: string) =>
  stopsWithoutAlert(code, fileName).filter((name) => {
    const error = (state as Record<string, unknown>)[name];
    if (typeof error !== "string") return true;
    const job = { id: "j", status: "failed" as const, steps: [], createdAt: new Date(0), finishedAt: null, error };
    return state.publicationState(job).messageRef.key !== "publication.interrupted";
  });

/** Arrêts inconnus de chaque module lu, sous la forme « fichier : constante » ou « fichier : ligne N ». */
const unknownStopsIn = (modules: string[], files: Files) =>
  modules.flatMap((file) => unknownStops(files.read(file), file).map((stop) => `${file} : ${stop}`));

const modules = workerModules(ENTRY, disk);

it("lit publish.ts et les modules de src/worker qu'il importe", () => {
  expect(modules, "publish.ts n'est plus lu").toContain(ENTRY);
  // video-loop.ts : module que publish.ts importe directement depuis T19a (boucle vidéo) ; s'il
  // manque, la résolution des imports est cassée (ou publish.ts a changé : choisir un autre témoin).
  expect(modules, "aucun module importé lu : la résolution des imports est cassée").toContain("src/worker/jobs/video-loop.ts");
  expect(modules.length).toBeGreaterThan(1);
  expect(modules.every((file) => file.startsWith(WORKER) && !/\.test\.tsx?$/.test(file))).toBe(true);
  expect(modules).toEqual([...modules].sort());
});

it("chaque arrêt sans alerte de publish.ts et de ses modules figure dans STOPPED_WITHOUT_ALERT", () => {
  expect(
    modules.flatMap((file) => stopsWithoutAlert(disk.read(file), file)),
    "plus aucun `alert: false` trouvé : ce test ne vérifie plus rien",
  ).not.toEqual([]);
  expect(unknownStopsIn(modules, disk), "à ajouter à STOPPED_WITHOUT_ALERT (src/server/publish/state.ts)").toEqual([]);
});

it.each([
  ["constante inconnue", `return { status: "failed", message: NOUVELLE_RAISON, alert: false };`, ["NOUVELLE_RAISON"]],
  ["constante qui a une alerte", `return { alert: false, status: "failed", message: SCREEN_NOT_READY };`, ["SCREEN_NOT_READY"]],
  ["texte écrit sur place", `return { status: "failed", message: "Arrêt.", "alert": false };`, ["ligne 1"]],
  ["sur plusieurs lignes", `return {\n  status: "failed",\n  message: raison(),\n  alert:\n    false,\n};`, ["ligne 4"]],
  ["ajouté après coup", `outcome.alert = false;`, ["ligne 1"]],
  ["ajouté après coup, entre crochets", `outcome["alert"] = false;`, ["ligne 1"]],
  ["ajouté après coup, entre parenthèses", `(outcome.alert) = false;`, ["ligne 1"]],
  ["ajouté par déstructuration de tableau", `[outcome.alert] = [false];`, ["ligne 1"]],
  ["ajouté par déstructuration d'objet", `({ a: outcome.alert } = { a: false });`, ["ligne 1"]],
  ["ajouté par étalement dans une déstructuration d'objet", `({ ...outcome.alert } = o);`, ["ligne 1"]],
  ["ajouté par une boucle", `for (outcome.alert of [false]) {}`, ["ligne 1"]],
  ["ajouté sous « ! »", `outcome.alert! = false;`, ["ligne 1"]],
  ["ajouté sous « as »", `(outcome.alert as boolean) = false;`, ["ligne 1"]],
  ["ajouté sous « <T> »", `(<boolean>outcome.alert) = false;`, ["ligne 1"]],
  ["ajouté sous « satisfies »", `(outcome.alert satisfies boolean) = false;`, ["ligne 1"]],
  ["ajouté entre crochets sous « as »", `(outcome["alert"] as boolean) = false;`, ["ligne 1"]],
  ["ajouté sous « as » dans un tableau", `[(outcome.alert as boolean)] = [false];`, ["ligne 1"]],
  ["ajouté sous « ! » dans un objet", `({ a: outcome.alert! } = { a: false });`, ["ligne 1"]],
  ["ajouté sous « as » par une boucle", `for ((outcome.alert as boolean) of [false]) {}`, ["ligne 1"]],
  ["variable mise à false sous « ! »", `alert! = false;`, ["ligne 1"]],
  ["raccourci", `return { status: "failed", message, alert };`, ["ligne 1"]],
  ["paramètre « false » par défaut", `const fail = (message: string, alert = false) => {};`, ["ligne 1"]],
  ["commentaire", `// alert: false\nreturn { status: "failed", message: X };`, []],
])("le contrôle voit un nouvel arrêt : %s", (_case, code, expected) => {
  expect(unknownStops(code)).toEqual(expected);
});

it.each([
  ["membre d'un type", `type Outcome = { status: "failed"; message: string; alert?: false };`],
  ["membre d'une interface", `interface Outcome { "alert"?: boolean }`],
  ["paramètre d'un type de fonction", `type Fail = (message: string, alert?: boolean) => void;`],
  ["paramètre « true » par défaut, puis lu", `const fail = (alert = true) => { if (leaseLost || !alert) return; };`],
  ["lecture d'une propriété", `await fail(outcome.message, outcome.alert !== false);\nconst a = outcome["alert"];`],
  ["lecture entre parenthèses ou dans un tableau", `const a = (outcome.alert);\nsend([outcome.alert], { a: outcome.alert });`],
  ["lecture sous « as », « ! » ou « satisfies »", `const a = outcome.alert as boolean;\nconst b = outcome.alert!;\nconst c = (alert satisfies boolean) && alert!;`],
])("le contrôle ignore ce qui n'est pas un arrêt : %s", (_case, code) => {
  expect(stopsWithoutAlert(code)).toEqual([]);
});

/** Dépôt fictif en mémoire : aucun fichier du dépôt n'est lu ni modifié. */
const memory = (tree: Record<string, string>): Files => ({
  read: (path) => {
    if (!(path in tree)) throw new Error(`lecture inattendue : ${path}`);
    return tree[path];
  },
  exists: (path) => path in tree,
});

const fictitious = memory({
  [ENTRY]: [
    `import { a } from "./fictif";`,
    `import type { B } from "@/worker/autre/fictif-b";`,
    `import { c } from "../outils";`,
    `import { d } from "@/server/publish/state";`,
    `import { e } from "../../server/xibo";`,
    `import { and } from "drizzle-orm";`,
    `import { readFileSync } from "node:fs";`,
    `export { f } from "./reexport";`,
    `import { racine } from "..";`,
    `import { racine2 } from "@/worker";`,
    `const dyn = await import("./dynamique");`,
    `import { Vue } from "./vue";`,
    `return { status: "failed", message: PUBLISH_CLIENT_INACTIVE, alert: false };`,
  ].join("\n"),
  "src/worker/jobs/fictif.ts": `import { a } from "./publish";\nexport const a = 1;\n\nreturn { status: "failed", message: RAISON_FICTIVE, alert: false };`,
  "src/worker/autre/fictif-b.tsx": `export interface B { alert?: false }\nexport const x = (o: B) => o.alert !== false;`,
  "src/worker/outils/index.ts": `import { g } from "./profond";`,
  "src/worker/outils/profond.ts": `outcome.alert = false;`,
  "src/worker/jobs/reexport.ts": `export const f = 1;`,
  "src/worker/index.ts": `import { p } from ".";`,
  "src/worker/jobs/dynamique.ts": `return { status: "failed", message: RAISON_DYNAMIQUE, alert: false };`,
  "src/worker/jobs/vue/index.tsx": `export const Vue = () => <p>{"<"}</p>;\nexport const essai = { status: "failed", message: RAISON_VUE, alert: false };`,
  "src/server/publish/state.ts": `return { status: "failed", message: RAISON_SERVEUR, alert: false };`,
  "src/server/xibo.ts": `return { status: "failed", message: RAISON_XIBO, alert: false };`,
});

it("suit les imports relatifs (dont « . » et « .. »), @/worker et import() de proche en proche, jamais ailleurs que dans src/worker", () => {
  expect(workerModules(ENTRY, fictitious)).toEqual([
    "src/worker/autre/fictif-b.tsx",
    "src/worker/index.ts",
    "src/worker/jobs/dynamique.ts",
    "src/worker/jobs/fictif.ts",
    ENTRY,
    "src/worker/jobs/reexport.ts",
    "src/worker/jobs/vue/index.tsx",
    "src/worker/outils/index.ts",
    "src/worker/outils/profond.ts",
  ]);
});

it("voit un arrêt sans alerte inconnu dans un module importé, avec le nom du module", () => {
  expect(unknownStopsIn(workerModules(ENTRY, fictitious), fictitious)).toEqual([
    "src/worker/jobs/dynamique.ts : RAISON_DYNAMIQUE",
    "src/worker/jobs/fictif.ts : RAISON_FICTIVE",
    "src/worker/jobs/vue/index.tsx : RAISON_VUE",
    "src/worker/outils/profond.ts : ligne 1",
  ]);
});

it("échoue si un import local de src/worker est introuvable", () => {
  const broken = memory({ [ENTRY]: `import { a } from "./disparu";` });
  expect(() => workerModules(ENTRY, broken)).toThrow(/disparu/);
});

it("lit une seule fois un module importé avec une barre finale (« ../ », « @/worker/ »)", () => {
  const trailing = memory({
    [ENTRY]: `import { a } from "../";\nimport { b } from "@/worker/";\nimport { c } from "./";`,
    "src/worker/index.ts": `outcome.alert = false;`,
    "src/worker/jobs/index.ts": "",
  });
  const read = workerModules(ENTRY, trailing);
  expect(read).toEqual(["src/worker/index.ts", "src/worker/jobs/index.ts", ENTRY]);
  expect(unknownStopsIn(read, trailing)).toEqual(["src/worker/index.ts : ligne 1"]);
});

it("ne suit pas un fichier de test importé", () => {
  const withTest = memory({ [ENTRY]: `import { a } from "./outil.test";`, "src/worker/jobs/outil.test.ts": `outcome.alert = false;` });
  expect(workerModules(ENTRY, withTest)).toEqual([ENTRY]);
});
