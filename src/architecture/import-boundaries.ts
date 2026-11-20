/**
 * Verrou d'import par résolution réelle (T06d).
 *
 * Pour chaque fichier source du dépôt, on relève tous les modules chargés à
 * l'exécution (`import`, `export … from`, `import x = require()`, `import()`,
 * `require()`, `new Worker(new URL(…, import.meta.url))`), on les résout avec
 * TypeScript (mêmes options que `tsconfig.json`, donc l'alias `@/`), puis on
 * passe le chemin obtenu par `realpath` (liens symboliques neutralisés). Les
 * zones sont décidées sur ce chemin réel, jamais sur le texte de l'import :
 * échappements, antislashs, `//`, `/./`, `x/../`, relais par un autre dossier
 * ou lien symbolique aboutissent tous au même fichier réel.
 *
 * Chaque import est résolu avec plusieurs jeux de conditions (react-server,
 * node…) et chaque cible est contrôlée. Une cible dans le dépôt qui n'a pas été
 * parcourue (dossier généré, node_modules imbriqué…) est refusée.
 *
 * ESLint garde des règles équivalentes pour alerter dans l'éditeur, mais la
 * garantie, c'est ce contrôle (il ne lit aucun commentaire `eslint-disable`).
 * Voir docs/decisions.md (T06d).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

export type Violation = {
  /** Fichier importateur, relatif à la racine (séparateurs `/`). */
  file: string;
  line: number;
  /** Cible réelle (relative à la racine si elle est dans le dépôt), ou ce qui a été lu. */
  target: string;
  rule: string;
};

export type BoundaryOptions = {
  /** Motifs `include` de Vitest (fichiers de test réellement exécutés). */
  testInclude: readonly string[];
  /** Utilitaires de test nommés un par un (en plus de `src/test-utils/**`). */
  testHelpers?: readonly string[];
  /** Modules intégrés de Node sans préfixe `node:` (`fs`, `path`…), fournis par l'appelant. */
  builtinModules?: readonly string[];
};

/**
 * Utilitaires de test existants, exemptés un par un (en plus de
 * `src/test-utils/**`). Un nouvel utilitaire s'ajoute ici, en revue de code.
 */
export const EXISTING_TEST_HELPERS = [
  "src/server/auth/test-fixtures.ts",
  "src/server/xibo/test-utils.ts",
  "src/worker/test-utils.ts",
] as const;

const CODE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
/** Pure déclaration TypeScript (`x.d.ts`), lue seulement si un import l'atteint. */
const DECLARATION_FILE = /\.d\.(ts|mts|cts)$/;
/**
 * Extensions non-code connues : ces fichiers ne peuvent rien relayer (aucun
 * import). Un import qui atteint un fichier qui n'est ni du code analysé ni
 * l'un de ceux-ci (sans extension, extension inconnue) est refusé : un bundler
 * pourrait le charger comme du code. Un fichier que rien n'importe ne fait
 * jamais échouer le contrôle.
 */
const ASSET_FILE =
  /\.(css|scss|sass|less|png|jpe?g|gif|webp|avif|heic|heif|svg|ico|bmp|woff2?|ttf|otf|eot|json|md|txt|html|xml|webmanifest|sql|ya?ml|mp4|m4v|mov|webm|mp3|m4a|aac|wav|ogg|flac|vtt|pdf|csv|map|zip|gz)$/i;
/** Dossiers générés (voir .gitignore), non parcourus à la racine : une cible dedans est refusée. */
const SKIPPED_AT_ROOT = new Set([
  ".git",
  "node_modules",
  ".next",
  "out",
  "dist",
  "build",
  "coverage",
  "playwright-report",
  "test-results",
  ".pglite",
  ".storage",
]);

// ---------------------------------------------------------------------------
// Zones (chemins relatifs à la racine, séparateurs « / »)
// ---------------------------------------------------------------------------

/** Next publie ces fichiers comme des routes : jamais des tests, quel que soit leur nom. */
function isRouteTree(rel: string): boolean {
  return /^(src\/)?(app|pages)\//.test(rel);
}

/** Fichier exempté des frontières (test réellement exécuté ou utilitaire de test). */
export function isTestFile(rel: string, options: BoundaryOptions): boolean {
  if (isRouteTree(rel)) return false;
  if (rel.startsWith("src/test-utils/")) return true;
  if ((options.testHelpers ?? EXISTING_TEST_HELPERS).includes(rel)) return true;
  return options.testInclude.some((glob) => path.posix.matchesGlob(rel, glob));
}

/** Fichier qui ressemble à un test : jamais importable par le code de l'application. */
function looksLikeTestFile(rel: string, options: BoundaryOptions): boolean {
  if (isTestFile(rel, options)) return true;
  const base = path.posix.basename(rel);
  return /\.test(\.|$)/i.test(base) || /(^|\/)(test-utils|test-fixtures)/i.test(rel);
}

function isRootFile(rel: string): boolean {
  return !rel.includes("/");
}

function isIndexFile(rel: string): boolean {
  return /^index\./.test(path.posix.basename(rel));
}

const under = (rel: string, dir: string) => rel.startsWith(`${dir}/`);

function isEntryPoint(rel: string): boolean {
  return ["scripts", "mock-xibo", "e2e"].some((d) => under(rel, d)) || isRootFile(rel);
}

type Family = {
  rule: string;
  /** La cible réelle appartient-elle à cette famille ? (`rel` = null si hors du dépôt) */
  matches: (rel: string | null, abs: string) => boolean;
  /** Le fichier importateur (pas un test) a-t-il le droit de l'atteindre ? */
  allowedFrom: (importer: string) => boolean;
};

const FAMILIES: Family[] = [
  {
    rule:
      "base brute (db/unsafe-system, db/client, db/process-singleton, pilotes) : réservée à src/server/db, src/server/auth, src/worker, scripts/, mock-xibo/, fichiers racine et tests",
    matches: (rel, abs) => {
      const p = abs.split(path.sep).join("/");
      return (
        (rel !== null && /^src\/server\/db\/(unsafe-system|client|process-singleton)(\.|\/|$)/.test(rel)) ||
        /\/node_modules\/(postgres|@electric-sql\/pglite)(\/|$)/.test(p) ||
        /\/node_modules\/drizzle-orm\/(pglite|postgres-js)(\/|$)/.test(p) ||
        /\/node_modules\/drizzle-orm\/[^/]+\/migrator/.test(p)
      );
    },
    allowedFrom: (f) =>
      ["src/server/db", "src/server/auth", "src/worker", "scripts", "mock-xibo"].some((d) => under(f, d)) ||
      isRootFile(f),
  },
  {
    rule:
      "module interne de la garde (src/server/auth/internal) : réservé à src/server/auth, src/server/screens et src/worker (sauf fichiers index.*) et aux tests",
    matches: (rel) => rel !== null && /^src\/server\/auth\/internal/.test(rel),
    allowedFrom: (f) =>
      under(f, "src/server/auth") ||
      ((under(f, "src/server/screens") || under(f, "src/worker")) && !isIndexFile(f)),
  },
  {
    rule: "dépôts de la garde (src/server/auth/repositories) : réservés à src/server/auth et aux tests",
    matches: (rel) => rel !== null && /^src\/server\/auth\/repositories/.test(rel),
    allowedFrom: (f) => under(f, "src/server/auth"),
  },
  {
    // scripts/, mock-xibo/ et les fichiers racine ont droit à la base brute :
    // importés depuis un autre dossier (src/, lib/…), ils la relaieraient.
    rule:
      "point d'entrée hors application (scripts/, mock-xibo/, e2e/, fichiers racine) : importable seulement depuis scripts/, mock-xibo/, e2e/, les fichiers racine et les tests (relais)",
    matches: (rel) => rel !== null && isEntryPoint(rel),
    allowedFrom: (f) => isEntryPoint(f),
  },
];

/**
 * Modules qui chargent du code sans import visible : `createRequire` et
 * `Module._load` (`module`), `vm`, et les chargeurs TypeScript à la volée
 * (`jiti`, `tsx/esm/api`, `ts-node`…). Sous-chemins compris.
 */
const FORBIDDEN_MODULES = /^(node:)?(module|vm)$|^(jiti|tsx|ts-node|esbuild-register|@swc\/register)(\/|$)/;

// ---------------------------------------------------------------------------
// Lecture des fichiers
// ---------------------------------------------------------------------------

type Listing = {
  /** Tous les fichiers parcourus (toutes extensions), chemins relatifs. */
  all: Set<string>;
  /** Fichiers de code à analyser (hors pures déclarations `.d.ts`). */
  files: string[];
  /** Problèmes trouvés pendant le parcours (liens, node_modules ou package.json imbriqués…). */
  problems: Violation[];
};

const SYMLINK_RULE = "lien symbolique vers un dossier ou un fichier de code : interdit (il masquerait le vrai chemin d'un module)";

/** Fichiers connus de git (suivis + non suivis non ignorés), ou rien hors d'un dépôt git. */
function gitFiles(root: string): string[] {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Parcourt le dépôt (dossiers générés exceptés) et y ajoute tout ce que git
 * connaît. Contrôle au passage les entrées qui ne doivent pas exister.
 */
export function listSourceFiles(root: string): Listing {
  const all = new Set<string>();
  const problems: Violation[] = [];
  const problem = (file: string, target: string, rule: string) => problems.push({ file, line: 0, target, rule });

  const visitFile = (rel: string) => {
    if (all.has(rel)) return;
    const abs = path.join(root, rel);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(abs);
    } catch {
      return; // supprimé du disque mais encore connu de git
    }
    const parts = rel.split("/");
    if (parts.slice(0, -1).includes("node_modules")) return; // signalé au niveau du dossier
    if (lst.isSymbolicLink()) {
      const real = realpath(abs);
      const isDir = real !== null && fs.statSync(real).isDirectory();
      if (isDir || CODE_FILE.test(rel) || (real !== null && CODE_FILE.test(real)) || real === null) {
        problem(rel, real ? relOrAbs(root, real).label : "(cible absente)", SYMLINK_RULE);
      }
      if (!isDir) all.add(rel);
      return;
    }
    if (!lst.isFile()) return;
    all.add(rel);
  };

  const walk = (dir: string, rel: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (!rel && SKIPPED_AT_ROOT.has(entry.name)) continue;
      if (entry.name === "node_modules") {
        problem(childRel, childRel, "node_modules imbriqué : interdit (paquets locaux non contrôlés)");
        continue;
      }
      if (entry.isDirectory()) walk(path.join(dir, entry.name), childRel);
      else visitFile(childRel);
    }
  };
  walk(root, "");
  for (const rel of gitFiles(root)) {
    const parts = rel.split("/");
    if (parts[0] === "node_modules" || parts[0] === ".git") continue;
    const nested = parts.indexOf("node_modules");
    if (nested > 0) {
      const dir = parts.slice(0, nested + 1).join("/");
      if (!problems.some((p) => p.file === dir)) problem(dir, dir, "node_modules imbriqué : interdit (paquets locaux non contrôlés)");
      continue;
    }
    visitFile(rel);
  }
  const files = [...all].filter((f) => CODE_FILE.test(f) && !DECLARATION_FILE.test(f)).sort();
  // package.json imbriqué : ses champs `imports`, `exports`, `type` changent la
  // résolution des fichiers de son dossier. Refusé dès que ce dossier (sous-
  // dossiers compris) contient du code ; permis ailleurs (ex. .github/).
  for (const rel of [...all].sort()) {
    if (!/(^|\/)package\.json$/.test(rel) || !rel.includes("/")) continue;
    const scope = rel.slice(0, -"package.json".length);
    if (files.some((f) => f.startsWith(scope))) {
      problem(rel, rel, "package.json imbriqué dans un dossier de code : interdit (ses champs imports / exports / type changent la résolution des modules)");
    }
  }
  // package.json racine : pas de champ `imports` ni `exports`. Leurs conditions
  // (production, module, development…) ne sont pas toutes connues du verrou.
  const rootPackage = path.join(root, "package.json");
  if (fs.existsSync(rootPackage)) {
    let pkg: unknown;
    try {
      pkg = JSON.parse(fs.readFileSync(rootPackage, "utf8"));
    } catch {
      problem("package.json", "package.json", "package.json racine illisible");
    }
    for (const field of ["imports", "exports"]) {
      if (pkg && typeof pkg === "object" && field in pkg) {
        problem("package.json", `"${field}"`, `champ « ${field} » interdit dans le package.json racine (ses conditions ne sont pas toutes contrôlables par le verrou)`);
      }
    }
  }
  problems.push(...checkNextConfig(root));
  return { all, files, problems };
}

/**
 * Clés de next.config qui changent la résolution des modules sans que
 * TypeScript le sache (alias, conditions, extensions, configuration webpack).
 */
const FORBIDDEN_NEXT_CONFIG_KEYS = new Set(["resolveAlias", "webpack", "conditionNames", "resolveExtensions", "turbo"]);

/** Contrôle de next.config.* à la racine : aucune clé qui détourne la résolution. */
export function checkNextConfig(root: string): Violation[] {
  const violations: Violation[] = [];
  for (const name of fs.readdirSync(root).sort()) {
    if (!/^next\.config\.(ts|mts|cts|js|mjs|cjs)$/.test(name)) continue;
    const sf = ts.createSourceFile(name, fs.readFileSync(path.join(root, name), "utf8"), ts.ScriptTarget.Latest, true, scriptKind(name));
    const visit = (node: ts.Node): void => {
      let key: string | undefined;
      if (
        ts.isPropertyAssignment(node) ||
        ts.isShorthandPropertyAssignment(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isPropertySignature(node)
      ) {
        key = keyText(node.name);
      } else if (ts.isPropertyAccessExpression(node)) {
        key = node.name.text;
      } else if (ts.isElementAccessExpression(node) && isFixedString(node.argumentExpression)) {
        key = node.argumentExpression.text;
      } else if (ts.isBindingElement(node)) {
        key = keyText(node.propertyName ?? node.name);
      }
      if (key !== undefined && FORBIDDEN_NEXT_CONFIG_KEYS.has(key)) {
        violations.push({
          file: name,
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          target: key,
          rule: `clé « ${key} » interdite dans next.config (alias, conditions ou extensions de résolution invisibles pour le verrou)`,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return violations;
}

type Usage =
  | { kind: "module"; specifier: string; line: number; mode: ts.ResolutionMode }
  | { kind: "worker-url"; specifier: string; line: number }
  | { kind: "syntax"; line: number; rule: string; text: string };

const NON_LITERAL =
  "import() / require() / new Worker(new URL()) avec un chemin calculé : interdit hors des tests (écrivez le chemin en toutes lettres)";
const REQUIRE_MISUSE =
  "`require` utilisé autrement qu'en appel direct avec un chemin fixe ou en `require.resolve` : interdit hors des tests";
const LOADER_TRICK =
  "chargement de module détourné (createRequire, module.require, Module._load, getBuiltinModule, mainModule, require interne du bundler, chargeur à la volée) : interdit hors des tests";
const EVAL = "eval / Function() : exécution de code construit à la volée, interdite hors des tests";

const SENSITIVE_NAMES = new Set([
  "createRequire",
  "getBuiltinModule",
  "mainModule",
  "_load",
  "_compile",
  "_resolveFilename",
]);
/** Clés dont l'extraction par déstructuration masquerait un chargement ou un eval. */
const DESTRUCTURED_KEYS = new Set(["require", "eval", "Function", ...SENSITIVE_NAMES]);

/** Texte d'une clé de propriété (identifiant, chaîne, `["chaîne"]`), sinon undefined. */
function keyText(key: ts.Node | undefined): string | undefined {
  if (!key) return undefined;
  if (ts.isIdentifier(key) || ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) return key.text;
  if (ts.isComputedPropertyName(key) && isFixedString(key.expression)) return key.expression.text;
  return undefined;
}

/** Littéral objet à gauche d'une affectation (`({ require: r } = module)`), même imbriqué. */
function isDestructuringTarget(node: ts.Node): boolean {
  let child = node;
  let p = node.parent;
  while (
    p &&
    (ts.isObjectLiteralExpression(p) ||
      ts.isArrayLiteralExpression(p) ||
      ts.isParenthesizedExpression(p) ||
      ts.isSpreadAssignment(p) ||
      ts.isSpreadElement(p) ||
      (ts.isPropertyAssignment(p) && p.initializer === child))
  ) {
    child = p;
    p = p.parent;
  }
  if (!p) return false;
  if (ts.isBinaryExpression(p)) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === child;
  if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return p.initializer === child;
  return false;
}
const BUNDLER_REQUIRE = /^__\w*require\w*__$/i;

function scriptKind(file: string): ts.ScriptKind {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.(ts|mts|cts)$/.test(file)) return ts.ScriptKind.TS;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

function isFixedString(node: ts.Node | undefined): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
}

function stripWrappers(node: ts.Expression): ts.Expression {
  let n = node;
  while (
    ts.isParenthesizedExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isSatisfiesExpression(n) ||
    ts.isTypeAssertionExpression(n)
  ) {
    n = n.expression;
  }
  return n;
}

/** Nom d'une déclaration ou d'une propriété (pas une lecture de variable). */
function isNamePosition(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p)) return p.name === id;
  if (ts.isQualifiedName(p)) return p.right === id;
  if (
    ts.isPropertyAssignment(p) ||
    ts.isPropertyDeclaration(p) ||
    ts.isMethodDeclaration(p) ||
    ts.isPropertySignature(p) ||
    ts.isMethodSignature(p) ||
    ts.isGetAccessorDeclaration(p) ||
    ts.isSetAccessorDeclaration(p) ||
    ts.isEnumMember(p) ||
    ts.isJsxAttribute(p)
  ) {
    return p.name === id;
  }
  if (ts.isBindingElement(p)) return p.propertyName === id;
  if (ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) return p.label === id;
  return false;
}

/** Type pur (effacé à l'exécution) : on n'y descend pas. */
function isTypeOnlyNode(node: ts.Node): boolean {
  if (ts.isExpressionWithTypeArguments(node)) return false;
  return (
    ts.isTypeNode(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) // `declare module "x"`
  );
}

/** Relève tous les modules chargés et les formes interdites d'un fichier. */
export function collectUsages(fileName: string, code: string): Usage[] {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  const usages: Usage[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const isCjsFile = /\.(cjs|cts)$/.test(fileName);
  const esm: ts.ResolutionMode = isCjsFile ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext;
  const syntax = (n: ts.Node, rule: string) =>
    usages.push({ kind: "syntax", line: lineOf(n), rule, text: n.getText(sf).slice(0, 80) });
  const moduleUse = (n: ts.Node, specifier: string, mode: ts.ResolutionMode) =>
    usages.push({ kind: "module", specifier, line: lineOf(n), mode });

  const visit = (node: ts.Node): void => {
    if (isTypeOnlyNode(node)) return;

    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly && isFixedString(node.moduleSpecifier)) {
        moduleUse(node, node.moduleSpecifier.text, esm);
      }
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !node.isTypeOnly && isFixedString(node.moduleSpecifier)) {
        moduleUse(node, node.moduleSpecifier.text, esm);
      }
      if (!node.moduleSpecifier) ts.forEachChild(node, visit);
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference)) {
        if (!node.isTypeOnly && isFixedString(node.moduleReference.expression)) {
          moduleUse(node, node.moduleReference.expression.text, ts.ModuleKind.CommonJS);
        }
        return;
      }
    }

    if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (isFixedString(arg)) moduleUse(node, arg.text, esm);
        else syntax(node, NON_LITERAL);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        if (isFixedString(arg)) moduleUse(node, arg.text, ts.ModuleKind.CommonJS);
        else syntax(node, NON_LITERAL);
      }
      const callee = stripWrappers(node.expression);
      if (
        (ts.isIdentifier(callee) && callee.text === "Function") ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "Function")
      ) {
        syntax(node, EVAL);
      }
    }

    if (ts.isNewExpression(node)) {
      const callee = stripWrappers(node.expression);
      if (
        (ts.isIdentifier(callee) && callee.text === "Function") ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "Function")
      ) {
        syntax(node, EVAL);
      }
      // new Worker(new URL("./x", import.meta.url)) : le bundler en fait un point d'entrée.
      const calleeName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      const first = node.arguments?.[0] && stripWrappers(node.arguments[0]);
      if (/Worker$/.test(calleeName) && first && ts.isNewExpression(first)) {
        const urlCallee = stripWrappers(first.expression);
        if (ts.isIdentifier(urlCallee) && urlCallee.text === "URL") {
          const urlArg = first.arguments?.[0];
          if (isFixedString(urlArg)) {
            usages.push({ kind: "worker-url", specifier: urlArg.text, line: lineOf(node) });
          } else {
            syntax(node, NON_LITERAL);
          }
        }
      }
    }

    // `const { require: r } = module`, `({ eval: e } = globalThis)`…
    if (ts.isBindingElement(node) || ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && isDestructuringTarget(node))) {
      const key = ts.isBindingElement(node)
        ? keyText(node.propertyName ?? node.name)
        : keyText(node.name);
      if (key !== undefined && DESTRUCTURED_KEYS.has(key)) {
        syntax(node, key === "eval" || key === "Function" ? EVAL : LOADER_TRICK);
      }
    }
    if (ts.isIdentifier(node) && !isNamePosition(node)) {
      const name = node.text;
      const p = node.parent;
      if (name === "require") {
        const directCall = ts.isCallExpression(p) && p.expression === node;
        const resolve = ts.isPropertyAccessExpression(p) && p.expression === node && p.name.text === "resolve";
        if (!directCall && !resolve) syntax(p ?? node, REQUIRE_MISUSE);
      } else if (name === "eval") {
        syntax(p ?? node, EVAL);
      }
    }
    if (ts.isIdentifier(node) && (SENSITIVE_NAMES.has(node.text) || BUNDLER_REQUIRE.test(node.text))) {
      syntax(node.parent ?? node, LOADER_TRICK);
    }
    if (ts.isPropertyAccessExpression(node)) {
      const obj = stripWrappers(node.expression);
      const objName = ts.isIdentifier(obj) ? obj.text : "";
      const globalObject = ["module", "globalThis", "global", "self", "window"].includes(objName);
      if (node.name.text === "eval" && globalObject) syntax(node, EVAL);
      if (node.name.text === "require" && globalObject) syntax(node, LOADER_TRICK);
      // (module as any).constructor._load(…) : le chargeur interne de Node.
      if (node.name.text === "constructor" && objName === "module") syntax(node, LOADER_TRICK);
    }
    if (ts.isElementAccessExpression(node) && isFixedString(node.argumentExpression)) {
      const key = node.argumentExpression.text;
      if (DESTRUCTURED_KEYS.has(key) || key === "constructor" || BUNDLER_REQUIRE.test(key)) {
        syntax(node, LOADER_TRICK);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return usages;
}

// ---------------------------------------------------------------------------
// Résolution
// ---------------------------------------------------------------------------

function loadCompilerOptions(root: string): ts.CompilerOptions {
  const configPath = path.join(root, "tsconfig.json");
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(`tsconfig.json illisible : ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
    },
  });
  if (!parsed) throw new Error(`tsconfig.json introuvable dans ${root}`);
  return parsed.options;
}

/**
 * Jeux de conditions essayés pour chaque import (`imports` / `exports` des
 * package.json) : Next charge `react-server` côté serveur, `node`, `import` ou
 * `require` selon le cas. Chaque cible obtenue est contrôlée.
 */
const CONDITION_SETS: readonly (readonly string[])[] = [
  [],
  ["react-server"],
  ["node"],
  ["react-server", "node"],
  ["import"],
  ["require"],
  ["default"],
  ["browser"],
];

type Resolution =
  | { ok: true; targets: string[]; warnings: string[] }
  | { ok: false; reason: string };

/** Paquet sans types : on retrouve au moins son dossier dans node_modules. */
function findPackageDir(fromDir: string, specifier: string, root: string): string | null {
  const parts = specifier.split("/");
  const pkg = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, "node_modules", pkg);
    if (fs.existsSync(candidate)) return path.join(candidate, ...parts.slice(pkg.split("/").length));
    if (dir === root || path.dirname(dir) === dir) return null;
    dir = path.dirname(dir);
  }
}

function realpath(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/** Chemin réel d'un fichier existant (pas un dossier), sinon null. */
function existingFile(p: string): string | null {
  const real = realpath(p);
  if (!real) return null;
  try {
    return fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

const ok = (targets: string[], warnings: string[] = []): Resolution => ({ ok: true, targets, warnings });

function makeResolver(root: string, options: ts.CompilerOptions, builtins: ReadonlySet<string>) {
  const variants = CONDITION_SETS.map((set) => {
    const o: ts.CompilerOptions = { ...options, customConditions: [...(options.customConditions ?? []), ...set] };
    return { o, cache: ts.createModuleResolutionCache(root, (x) => x, o) };
  });
  const pathsBase =
    (options as ts.CompilerOptions & { pathsBasePath?: string }).pathsBasePath ?? options.baseUrl ?? root;

  /** Fichier visé tel quel (sans deviner d'extension) : ce que prend un bundler s'il existe. */
  const exactCandidates = (specifier: string, importerAbs: string): string[] => {
    if (/^\.\.?(\/|$)/.test(specifier) || specifier.startsWith("/")) {
      return [path.resolve(path.dirname(importerAbs), specifier)];
    }
    const out: string[] = [];
    for (const [pattern, substitutions] of Object.entries(options.paths ?? {})) {
      const star = pattern.indexOf("*");
      let captured: string | null = null;
      if (star === -1) {
        if (specifier === pattern) captured = "";
      } else {
        const pre = pattern.slice(0, star);
        const post = pattern.slice(star + 1);
        if (specifier.startsWith(pre) && specifier.endsWith(post) && specifier.length >= pre.length + post.length) {
          captured = specifier.slice(pre.length, specifier.length - post.length);
        }
      }
      if (captured === null) continue;
      for (const sub of substitutions) out.push(path.resolve(pathsBase, sub.replace("*", captured)));
    }
    return out;
  };

  return (specifier: string, importerAbs: string, mode: ts.ResolutionMode): Resolution => {
    if (/^node:/.test(specifier) || builtins.has(specifier)) {
      return ok([`node:${specifier.replace(/^node:/, "")}`]);
    }
    const looksLocal = /^(\.|\/|@\/|#)/.test(specifier) || specifier.includes("\\");
    const targets: string[] = [];
    for (const { o, cache } of variants) {
      const resolved = ts.resolveModuleName(specifier, importerAbs, o, ts.sys, cache, undefined, mode).resolvedModule
        ?.resolvedFileName;
      if (!resolved) continue;
      const real = realpath(resolved);
      if (!real) return { ok: false, reason: `résolu vers ${resolved}, fichier illisible` };
      if (!targets.includes(real)) targets.push(real);
    }
    const exact = exactCandidates(specifier, importerAbs)
      .map(existingFile)
      .filter((f): f is string => f !== null);

    if (targets.length === 0) {
      // Fichier que TypeScript ne résout pas (CSS, image, fichier sans extension…) :
      // seulement s'il existe au chemin exact.
      if (exact.length > 0) return ok([...new Set(exact)]);
      if (looksLocal) return { ok: false, reason: "chemin local non résolu par TypeScript" };
      const pkgPath = findPackageDir(path.dirname(importerAbs), specifier, root);
      const real = pkgPath ? (realpath(pkgPath) ?? realpath(path.dirname(pkgPath))) : null;
      if (real) return ok([real]);
      return { ok: false, reason: "module introuvable (ni résolu par TypeScript, ni dans node_modules)" };
    }

    const warnings: string[] = [];
    // Un fichier existe au chemin exact mais TypeScript en a choisi un autre
    // (ex. « relais » sans extension et « relais.ts ») : le bundler prend le
    // fichier exact. On contrôle les deux et on refuse l'ambiguïté.
    for (const file of exact) {
      if (!targets.includes(file)) {
        warnings.push("résolution ambiguë : un fichier existe au chemin exact et TypeScript en choisit un autre");
        targets.push(file);
      }
    }
    // Un chemin local qui mène à des fichiers différents selon les conditions
    // (`imports` conditionnels) : suspect, refusé.
    const inRepo = targets.filter((t) => {
      const rel = path.relative(root, t);
      return !rel.startsWith("..") && !rel.split(path.sep).includes("node_modules");
    });
    if (looksLocal && new Set(inRepo).size > 1 && warnings.length === 0) {
      warnings.push("résolution qui dépend des conditions (react-server, node, import…) : refusée pour un chemin local");
    }
    return ok(targets, warnings);
  };
}

// ---------------------------------------------------------------------------
// Contrôle
// ---------------------------------------------------------------------------

function relOrAbs(root: string, abs: string): { rel: string | null; label: string } {
  if (abs.startsWith("node:")) return { rel: null, label: abs };
  const rel = path.relative(root, abs).split(path.sep).join("/");
  if (rel.startsWith("../") || rel === ".." || path.isAbsolute(rel)) return { rel: null, label: abs };
  return { rel, label: rel };
}

const NOT_CODE_NOR_ASSET =
  "cible ni code analysé ni fichier non-code connu : interdite (un bundler pourrait la charger comme du code)";
const NOT_SCANNED =
  "cible non contrôlée par le verrou (dossier non parcouru, node_modules imbriqué…) : interdite";

/**
 * Contrôle complet d'un dépôt (ou d'un dossier de fixtures) : renvoie la liste
 * des violations, vide si tout est conforme.
 */
export function checkImportBoundaries(rootDir: string, options: BoundaryOptions): Violation[] {
  const root = fs.realpathSync.native(rootDir);
  const compilerOptions = loadCompilerOptions(root);
  const resolve = makeResolver(root, compilerOptions, new Set(options.builtinModules ?? []));
  const listing = listSourceFiles(root);
  const violations: Violation[] = [...listing.problems];

  // node_modules racine (lien symbolique compris) : paquets installés.
  const rootNodeModules = [path.join(root, "node_modules"), realpath(path.join(root, "node_modules"))].filter(
    (d): d is string => d !== null,
  );
  const inRootNodeModules = (abs: string) =>
    rootNodeModules.some((d) => {
      const rel = path.relative(d, abs);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });

  // File de travail : une pure déclaration `.d.ts` atteinte par un import est
  // un fichier que le bundler compilera ; on l'ajoute à la liste à analyser.
  const queue = [...listing.files];
  const queued = new Set(queue);

  for (let i = 0; i < queue.length; i++) {
    const file = queue[i]!;
    if (isTestFile(file, options)) continue;
    const abs = path.join(root, file);
    const usages = collectUsages(file, fs.readFileSync(abs, "utf8"));
    for (const usage of usages) {
      if (usage.kind === "syntax") {
        violations.push({ file, line: usage.line, target: usage.text, rule: usage.rule });
        continue;
      }
      const { specifier, line } = usage;
      if (usage.kind === "module" && FORBIDDEN_MODULES.test(specifier)) {
        violations.push({ file, line, target: specifier, rule: LOADER_TRICK });
        continue;
      }
      let resolution: Resolution;
      if (usage.kind === "worker-url") {
        const real = /^\.\.?\//.test(specifier) ? realpath(path.resolve(path.dirname(abs), specifier)) : null;
        resolution = real ? ok([real]) : { ok: false, reason: "URL de worker non résolue" };
      } else {
        resolution = resolve(specifier, abs, usage.mode);
      }
      if (!resolution.ok) {
        violations.push({ file, line, target: `"${specifier}"`, rule: resolution.reason });
        continue;
      }
      for (const warning of resolution.warnings) {
        violations.push({ file, line, target: `"${specifier}"`, rule: warning });
      }
      for (const targetAbs of resolution.targets) {
        if (targetAbs.startsWith("node:")) continue;
        const target = relOrAbs(root, targetAbs);
        const packaged = inRootNodeModules(targetAbs);
        if (!packaged) {
          if (target.rel === null) {
            violations.push({ file, line, target: target.label, rule: "cible hors du dépôt (ni dans node_modules)" });
            continue;
          }
          if (!listing.all.has(target.rel)) {
            violations.push({ file, line, target: target.label, rule: NOT_SCANNED });
            continue;
          }
          if (DECLARATION_FILE.test(target.rel) && !queued.has(target.rel)) {
            queue.push(target.rel);
            queued.add(target.rel);
          }
          // Fichier non-code (CSS, image, JSON…) : il n'importe rien, ne relaie rien.
          if (ASSET_FILE.test(target.rel)) continue;
          // Ni code analysé ni non-code connu (sans extension, extension
          // inconnue, où qu'il soit : docs/, .github/, fichier caché…) : un
          // bundler pourrait le charger comme du code sans qu'on l'ait lu.
          if (!CODE_FILE.test(target.rel) || !queued.has(target.rel)) {
            violations.push({ file, line, target: target.label, rule: NOT_CODE_NOR_ASSET });
            continue;
          }
        }
        for (const family of FAMILIES) {
          if (family.matches(packaged ? null : target.rel, targetAbs) && !family.allowedFrom(file)) {
            violations.push({ file, line, target: target.label, rule: family.rule });
          }
        }
        if (!packaged && target.rel !== null && looksLikeTestFile(target.rel, options)) {
          violations.push({
            file,
            line,
            target: target.label,
            rule: "fichier de test importé par du code qui n'est pas un test (il échappe aux frontières)",
          });
        }
      }
    }
  }
  return violations;
}

export function formatViolations(violations: readonly Violation[]): string {
  return violations.map((v) => `${v.file}:${v.line} → ${v.target} → ${v.rule}`).join("\n");
}
