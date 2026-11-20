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
 * ESLint garde des règles équivalentes pour alerter dans l'éditeur, mais la
 * garantie, c'est ce contrôle (il ne lit aucun commentaire `eslint-disable`).
 * Voir docs/decisions.md (T06d).
 */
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
const DECLARATION_FILE = /\.d\.(ts|mts|cts)$|\.d\.[^/]+\.ts$/;
/** Dossiers jamais parcourus, où qu'ils soient. */
const SKIPPED_ANYWHERE = new Set(["node_modules", ".git"]);
/** Dossiers générés (voir .gitignore), ignorés seulement à la racine. */
const SKIPPED_AT_ROOT = new Set([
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
const SKIPPED_PATHS = new Set(["drizzle/meta"]);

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
      "base brute (db/unsafe-system, db/client, pilotes) : réservée à src/server/db, src/server/auth, src/worker, scripts/, mock-xibo/, fichiers racine et tests",
    matches: (rel, abs) => {
      const p = abs.split(path.sep).join("/");
      return (
        (rel !== null && /^src\/server\/db\/(unsafe-system|client)(\.|\/|$)/.test(rel)) ||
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
    // scripts/ et mock-xibo/ ont droit à la base brute : importés par
    // l'application, ils la lui relaieraient.
    rule:
      "point d'entrée hors application (scripts/, mock-xibo/, e2e/, fichiers racine) : non importable depuis src/ hors tests (relais)",
    matches: (rel) =>
      rel !== null && (["scripts", "mock-xibo", "e2e"].some((d) => under(rel, d)) || isRootFile(rel)),
    allowedFrom: (f) => !under(f, "src"),
  },
];

/** Modules qui chargent du code sans import visible (`createRequire`, `vm`…). */
const FORBIDDEN_MODULES = new Set(["module", "node:module", "vm", "node:vm"]);

// ---------------------------------------------------------------------------
// Lecture des fichiers
// ---------------------------------------------------------------------------

type Listing = { files: string[]; symlinks: string[] };

/** Tous les fichiers de code du dépôt (chemins relatifs), et les liens symboliques rencontrés. */
export function listSourceFiles(root: string): Listing {
  const files: string[] = [];
  const symlinks: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (SKIPPED_ANYWHERE.has(entry.name)) continue;
      if (!rel && SKIPPED_AT_ROOT.has(entry.name)) continue;
      if (SKIPPED_PATHS.has(childRel)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        symlinks.push(childRel);
        continue;
      }
      if (entry.isDirectory()) walk(abs, childRel);
      else if (entry.isFile() && CODE_FILE.test(entry.name) && !DECLARATION_FILE.test(entry.name)) {
        files.push(childRel);
      }
    }
  };
  walk(root, "");
  return { files: files.sort(), symlinks: symlinks.sort() };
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
  "chargement de module détourné (createRequire, module.require, getBuiltinModule, mainModule, require interne du bundler) : interdit hors des tests";
const EVAL = "eval / Function() : exécution de code construit à la volée, interdite hors des tests";

const SENSITIVE_NAMES = new Set(["createRequire", "getBuiltinModule", "mainModule"]);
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
    }
    if (ts.isElementAccessExpression(node) && isFixedString(node.argumentExpression)) {
      const key = node.argumentExpression.text;
      if (key === "require" || key === "eval" || key === "Function" || SENSITIVE_NAMES.has(key) || BUNDLER_REQUIRE.test(key)) {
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

type Resolution = { ok: true; abs: string } | { ok: false; reason: string };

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

function makeResolver(root: string, options: ts.CompilerOptions, builtins: ReadonlySet<string>) {
  const cache = ts.createModuleResolutionCache(root, (s) => s, options);
  return (specifier: string, importerAbs: string, mode: ts.ResolutionMode): Resolution => {
    const looksLocal = /^(\.|\/|@\/|#)/.test(specifier) || specifier.includes("\\");
    const result = ts.resolveModuleName(specifier, importerAbs, options, ts.sys, cache, undefined, mode);
    const resolved = result.resolvedModule?.resolvedFileName;
    if (resolved) {
      const real = realpath(resolved);
      return real ? { ok: true, abs: real } : { ok: false, reason: `résolu vers ${resolved}, fichier illisible` };
    }
    if (/^node:/.test(specifier) || builtins.has(specifier)) return { ok: true, abs: `node:${specifier.replace(/^node:/, "")}` };
    if (looksLocal) {
      // Fichier sans équivalent TypeScript (CSS, image…) : chemin exact seulement.
      if (/^(\.|\/)/.test(specifier) && !specifier.includes("\\")) {
        const real = realpath(path.resolve(path.dirname(importerAbs), specifier));
        if (real && fs.statSync(real).isFile()) return { ok: true, abs: real };
      }
      return { ok: false, reason: "chemin local non résolu par TypeScript" };
    }
    const pkgPath = findPackageDir(path.dirname(importerAbs), specifier, root);
    const real = pkgPath ? realpath(pkgPath) ?? realpath(path.dirname(pkgPath)) : null;
    if (real) return { ok: true, abs: real };
    return { ok: false, reason: "module introuvable (ni résolu par TypeScript, ni dans node_modules)" };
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

/**
 * Contrôle complet d'un dépôt (ou d'un dossier de fixtures) : renvoie la liste
 * des violations, vide si tout est conforme.
 */
export function checkImportBoundaries(rootDir: string, options: BoundaryOptions): Violation[] {
  const root = fs.realpathSync.native(rootDir);
  const compilerOptions = loadCompilerOptions(root);
  const resolve = makeResolver(root, compilerOptions, new Set(options.builtinModules ?? []));
  const { files, symlinks } = listSourceFiles(root);
  const violations: Violation[] = [];

  for (const link of symlinks) {
    const real = realpath(path.join(root, link));
    violations.push({
      file: link,
      line: 0,
      target: real ? relOrAbs(root, real).label : "(cible absente)",
      rule: "lien symbolique dans le dépôt : interdit (il masquerait le vrai chemin d'un module)",
    });
  }

  for (const file of files) {
    if (isTestFile(file, options)) continue;
    const abs = path.join(root, file);
    const usages = collectUsages(file, fs.readFileSync(abs, "utf8"));
    for (const usage of usages) {
      if (usage.kind === "syntax") {
        violations.push({ file, line: usage.line, target: usage.text, rule: usage.rule });
        continue;
      }
      const { specifier, line } = usage;
      if (usage.kind === "module" && FORBIDDEN_MODULES.has(specifier)) {
        violations.push({ file, line, target: specifier, rule: LOADER_TRICK });
        continue;
      }
      let resolution: Resolution;
      if (usage.kind === "worker-url") {
        const real = /^\.\.?\//.test(specifier) ? realpath(path.resolve(path.dirname(abs), specifier)) : null;
        resolution = real ? { ok: true, abs: real } : { ok: false, reason: "URL de worker non résolue" };
      } else {
        resolution = resolve(specifier, abs, usage.mode);
      }
      if (!resolution.ok) {
        violations.push({ file, line, target: `"${specifier}"`, rule: resolution.reason });
        continue;
      }
      const target = relOrAbs(root, resolution.abs);
      const inNodeModules = resolution.abs.split(path.sep).includes("node_modules");
      if (target.rel === null && !inNodeModules && !resolution.abs.startsWith("node:")) {
        violations.push({ file, line, target: target.label, rule: "cible hors du dépôt (ni dans node_modules)" });
        continue;
      }
      for (const family of FAMILIES) {
        if (family.matches(target.rel, resolution.abs) && !family.allowedFrom(file)) {
          violations.push({ file, line, target: target.label, rule: family.rule });
        }
      }
      if (target.rel !== null && !inNodeModules && looksLikeTestFile(target.rel, options)) {
        violations.push({
          file,
          line,
          target: target.label,
          rule: "fichier de test importé par du code qui n'est pas un test (il échappe aux frontières)",
        });
      }
    }
  }
  return violations;
}

export function formatViolations(violations: readonly Violation[]): string {
  return violations.map((v) => `${v.file}:${v.line} → ${v.target} → ${v.rule}`).join("\n");
}
