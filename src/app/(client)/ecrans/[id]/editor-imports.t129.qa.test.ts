// QA T129 (tour 1) : contre-vérification indépendante de ce que le composant
// client « Modifier un écran » (editor.tsx) emporte dans le navigateur.
//
// Le test du ticket (editor-imports.t129.test.ts) relève les imports avec
// `collectUsages` du verrou d'import et résout lui-même les chemins. Ici on
// refait le parcours avec la résolution de TypeScript (tsconfig du dépôt,
// alias `@/` compris) et un relevé plus large (`ts.preProcessFile` : imports
// d'exécution ET de type), pour ne pas dépendre du même code. On relit aussi
// le code atteint par l'arbre syntaxique, textes et noms DÉCODÉS (un
// `f\u0065tch` ou un `"X\u0069bo"` écrit avec échappement compte), avec une
// liste plus large d'appels réseau du navigateur.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DIR = import.meta.dirname;
const REPO = path.resolve(DIR, "../../../../..");
const EDITOR = path.join(DIR, "editor.tsx");
const ACTIONS = path.join(DIR, "actions.ts");

const relOf = (abs: string) => path.relative(REPO, abs).split(path.sep).join("/");

function compilerOptions(): ts.CompilerOptions {
  const configPath = path.join(REPO, "tsconfig.json");
  const read = ts.readConfigFile(configPath, (p) => ts.sys.readFile(p));
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  return ts.parseJsonConfigFileContent(read.config, ts.sys, REPO).options;
}

function packageOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") && !specifier.startsWith("@/") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

/**
 * Fichiers que la doc T129 (docs/decisions.md) annonce comme atteints depuis
 * editor.tsx. Le parcours indépendant doit trouver exactement ceux-là : un
 * nouveau fichier dans la cascade se relit et s'ajoute ici et dans la doc.
 */
const DOCUMENTED_FILES = [
  "src/app/(client)/ecrans/[id]/editor-state.ts",
  "src/app/(client)/ecrans/[id]/editor.tsx",
  "src/components/double-click.ts",
  "src/i18n/en.ts",
  "src/i18n/format.ts",
  "src/i18n/fr.ts",
  "src/i18n/index.ts",
  "src/i18n/locales.ts",
  "src/i18n/spaces.ts",
];

type Walk = { files: string[]; packages: string[]; problems: string[] };

/** Parcours indépendant : imports d'exécution et de type, résolus par TypeScript. */
function walkWithTypeScript(): Walk {
  const options = compilerOptions();
  const host = ts.createCompilerHost(options);
  const seen = new Set<string>();
  const packages = new Set<string>();
  const problems: string[] = [];
  const queue = [EDITOR];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const info = ts.preProcessFile(fs.readFileSync(file, "utf8"), true, true);
    const rel = relOf(file);
    for (const ref of info.importedFiles) {
      const spec = ref.fileName;
      if (file === EDITOR && spec === "./actions") continue;
      if (spec.startsWith("node:")) {
        problems.push(`${rel} : module intégré de Node « ${spec} »`);
        continue;
      }
      const resolved = ts.resolveModuleName(spec, file, options, host).resolvedModule;
      if (!resolved) {
        problems.push(`${rel} : « ${spec} » non résolu par TypeScript`);
        continue;
      }
      const target = path.resolve(resolved.resolvedFileName);
      const targetRel = relOf(target);
      // `fs`, `path`… sont résolus par TypeScript vers les déclarations de @types/node.
      if (targetRel.startsWith("node_modules/@types/node/")) {
        problems.push(`${rel} : module intégré de Node « ${spec} »`);
        continue;
      }
      if (resolved.isExternalLibraryImport || targetRel.startsWith("node_modules/")) {
        packages.add(packageOf(spec));
        continue;
      }
      if (!targetRel.startsWith("src/")) problems.push(`${rel} : « ${spec} » mène hors de src/ (${targetRel})`);
      else if (targetRel.startsWith("src/server/")) problems.push(`${rel} : « ${spec} » mène à ${targetRel}`);
      else queue.push(target);
    }
  }
  return { files: [...seen].map(relOf).sort(), packages: [...packages].sort(), problems };
}

/**
 * Appels réseau du navigateur (noms décodés, où qu'ils soient : appel, `?.(`,
 * `(0, fetch)`, propriété, ou texte comme dans `window["fetch"]`), plus
 * `require` (jamais utile dans le code du navigateur ; `require.resolve` n'est
 * pas suivi par `collectUsages` mais ferait embarquer le module).
 */
const NETWORK_NAMES = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon", "importScripts", "WebTransport", "require"]);
/** Seuls textes décodés contenant « xibo » permis (libellé du menu admin). */
const ALLOWED_XIBO_TEXT = ["src/i18n/en.ts : Differences with Xibo", "src/i18n/fr.ts : Écarts avec Xibo"];

function decodedScan(rel: string): { network: string[]; xibo: string[] } {
  const abs = path.join(REPO, rel);
  const kind = abs.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(abs, fs.readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true, kind);
  const network: string[] = [];
  const xibo: string[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const visit = (node: ts.Node): void => {
    // Les chemins d'import sont contrôlés par le parcours, pas comme textes.
    if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) return;
    let text: string | null = null;
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      text = node.text;
      if (NETWORK_NAMES.has(text)) network.push(`${rel} : ligne ${lineOf(node)} : ${text}`);
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node) || ts.isRegularExpressionLiteral(node)) {
      text = node.text;
      if (NETWORK_NAMES.has(text)) network.push(`${rel} : ligne ${lineOf(node)} : texte ${text}`);
    }
    if (text !== null && /xibo/i.test(text)) {
      const entry = `${rel} : ${text}`;
      xibo.push(ALLOWED_XIBO_TEXT.includes(entry) ? entry : `${entry} (ligne ${lineOf(node)})`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { network, xibo };
}

describe("QA T129 — parcours indépendant (résolution TypeScript, imports de type compris)", () => {
  const walk = walkWithTypeScript();

  it("aucun fichier de src/server/, aucun module de Node, tout import résolu", () => {
    expect(walk.problems).toEqual([]);
  });

  it("paquets atteints : exactement react (même liste que le test du ticket)", () => {
    expect(walk.packages).toEqual(["react"]);
  });

  it("fichiers atteints : exactement les 9 annoncés dans docs/decisions.md (T129)", () => {
    expect(walk.files).toEqual(DOCUMENTED_FILES);
    const decisions = fs.readFileSync(path.join(REPO, "docs/decisions.md"), "utf8");
    const section = decisions.slice(decisions.indexOf("## 2026-12-26 — T129"));
    expect(section).toContain(`${DOCUMENTED_FILES.length} fichiers atteints`);
  });

  it("actions.ts n'est jamais atteint autrement que par l'import `./actions` d'editor.tsx", () => {
    expect(walk.files).not.toContain(relOf(ACTIONS));
  });
});

describe("QA T129 — code atteint relu avec textes et noms décodés", () => {
  it("aucun appel réseau du navigateur ni require, même écrit autrement (`fetch?.(`, `(0, fetch)(`, `window[\"fetch\"]`, échappements, WebSocket…)", () => {
    const network = DOCUMENTED_FILES.flatMap((rel) => decodedScan(rel).network);
    expect(network).toEqual([]);
  });

  it("« xibo » (décodé, casse ignorée) : seulement les deux libellés permis, une fois chacun", () => {
    const xibo = DOCUMENTED_FILES.flatMap((rel) => decodedScan(rel).xibo).sort();
    expect(xibo).toEqual(ALLOWED_XIBO_TEXT);
  });

  it("les deux libellés permis sont ceux du menu admin (clé nav.admin.*), jamais un texte du commerçant", () => {
    for (const [file, label] of [
      ["src/i18n/fr.ts", "Écarts avec Xibo"],
      ["src/i18n/en.ts", "Differences with Xibo"],
    ] as const) {
      const abs = path.join(REPO, file);
      const sf = ts.createSourceFile(abs, fs.readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const keys: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAssignment(node) && ts.isStringLiteralLike(node.initializer) && node.initializer.text === label) {
          keys.push(ts.isStringLiteralLike(node.name) || ts.isIdentifier(node.name) ? node.name.text : node.name.getText(sf));
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      expect(keys, file).toEqual(["nav.admin.drifts"]);
    }
  });
});

describe("QA T129 — frontière client / actions serveur", () => {
  it("editor.tsx est bien un composant client (\"use client\" en tête)", () => {
    const sf = ts.createSourceFile(EDITOR, fs.readFileSync(EDITOR, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const first = sf.statements[0];
    expect(first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text).toBe("use client");
  });

  it("ce qu'editor.tsx prend dans ./actions : uniquement des fonctions async exportées par actions.ts", () => {
    const editor = ts.createSourceFile(EDITOR, fs.readFileSync(EDITOR, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const imported: string[] = [];
    for (const st of editor.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || st.moduleSpecifier.text !== "./actions") continue;
      const clause = st.importClause;
      expect(clause?.name, "pas d'import par défaut de ./actions").toBeUndefined();
      const bindings = clause?.namedBindings;
      expect(bindings && ts.isNamedImports(bindings), "import nommé de ./actions").toBe(true);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) if (!el.isTypeOnly) imported.push((el.propertyName ?? el.name).text);
      }
    }
    expect(imported.length).toBeGreaterThan(0);

    const actions = ts.createSourceFile(ACTIONS, fs.readFileSync(ACTIONS, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const asyncExports = new Set<string>();
    const otherExports: string[] = [];
    for (const st of actions.statements) {
      const exported = ts.canHaveModifiers(st) && ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (ts.isFunctionDeclaration(st) && exported && st.name) {
        const isAsync = ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
        if (isAsync) asyncExports.add(st.name.text);
        else otherExports.push(st.name.text);
      } else if (exported && !ts.isInterfaceDeclaration(st) && !ts.isTypeAliasDeclaration(st)) {
        otherExports.push(st.getText(actions).slice(0, 60));
      } else if (ts.isExportDeclaration(st) && !st.isTypeOnly) {
        otherExports.push(st.getText(actions).slice(0, 60));
      }
    }
    expect(otherExports, "actions.ts n'exporte que des fonctions async").toEqual([]);
    for (const name of imported) expect(asyncExports.has(name), name).toBe(true);
  });
});
