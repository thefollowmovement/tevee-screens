// T129 — Ce que le composant client « Modifier un écran » (editor.tsx) emporte
// dans le navigateur. Le test QA T08b (modifier-ecran.qa.test.tsx) ne lit que
// les imports directs d'editor.tsx ; ici on suit toute la cascade de ce qui
// est chargé à l'exécution, sauf `./actions` (actions serveur : Next ne
// l'embarque jamais, il n'en envoie que des références). Voir
// docs/decisions.md (T129).
//
// Les imports sont relevés par `collectUsages` du verrou d'import
// (`import`, `export … from`, `export *`, `import()`, `require()` ; les
// `import type` / `export type` sont ignorés, `import { a, type B }` compte).
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { collectUsages } from "@/architecture/import-boundaries";

const DIR = import.meta.dirname;
const REPO = path.resolve(DIR, "../../../../..");
const SRC = path.join(REPO, "src");
const EDITOR = path.join(DIR, "editor.tsx");
const EDITOR_STATE = path.join(DIR, "editor-state.ts");
const ACTIONS = path.join(DIR, "actions.ts");

/** Imports d'exécution attendus d'editor-state.ts (liste exacte, triée). */
const EDITOR_STATE_IMPORTS = ["@/components/double-click", "@/i18n"];
/** Paquets de node_modules atteints par editor.tsx (liste exacte, triée). */
const PACKAGES = ["react"];
/**
 * Seules occurrences permises du mot « xibo » dans le code atteint (hors
 * commentaires) : le libellé admin « Écarts avec Xibo » des dictionnaires,
 * qui partent en entier dans le navigateur. Un texte, pas un appel.
 */
const ALLOWED_TEXT = ['src/i18n/en.ts : "Differences with Xibo"', 'src/i18n/fr.ts : "Écarts avec Xibo"'];

const FORBIDDEN_TEXT = /fetch\s*\(|XMLHttpRequest|xibo/i;

/** Fichiers simulés (chemin absolu → contenu), lus avant le disque. */
type Overlay = ReadonlyMap<string, string>;

const relOf = (abs: string) => path.relative(REPO, abs).split(path.sep).join("/");

function reader(overlay: Overlay): (abs: string) => string | null {
  return (abs) => {
    const simulated = overlay.get(abs);
    if (simulated !== undefined) return simulated;
    try {
      return fs.statSync(abs).isFile() ? fs.readFileSync(abs, "utf8") : null;
    } catch {
      return null;
    }
  };
}

/** Modules chargés à l'exécution par un fichier (triés, sans doublon). */
function runtimeImports(file: string, source: string): string[] {
  const specifiers = collectUsages(file, source).flatMap((u) => (u.kind === "module" ? [u.specifier] : []));
  return [...new Set(specifiers)].sort();
}

function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

function resolveLocal(fromFile: string, specifier: string, read: (abs: string) => string | null): string | null {
  const base = specifier.startsWith("@/") ? path.join(SRC, specifier.slice(2)) : path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    ...(/\.tsx?$/.test(base) ? [base] : []),
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  return candidates.find((c) => read(c) !== null) ?? null;
}

/**
 * Ce qui n'est pas lu par la recherche de texte : les commentaires et les
 * types (effacés à la compilation), et les déclarations `import … from` /
 * `export … from` et le chemin d'un `import("…")`, dont la cible est déjà
 * contrôlée par la résolution (un chemin `@/server/xibo/…` y est refusé).
 */
function isSkippedForText(node: ts.Node): boolean {
  if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return true;
  if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined)) return true;
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) return true;
  const parent = node.parent;
  if (parent && ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword && parent.arguments[0] === node) return true;
  if (ts.isExpressionWithTypeArguments(node)) return false;
  return ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node);
}

/** Morceaux de code d'un fichier, hors commentaires, types et chemins d'import (voir isSkippedForText). */
function codeTokens(file: string, source: string): { text: string; line: number }[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const tokens: { text: string; line: number }[] = [];
  const walk = (node: ts.Node): void => {
    if (isSkippedForText(node)) return;
    const children = node.getChildren(sf);
    if (children.length === 0) {
      if (node.kind !== ts.SyntaxKind.EndOfFileToken) {
        tokens.push({ text: node.getText(sf), line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
      }
      return;
    }
    children.forEach(walk);
  };
  walk(sf);
  return tokens;
}

type TreeReport = {
  /** Fichiers parcourus, relatifs au dépôt, triés. */
  files: string[];
  /** Paquets de node_modules atteints (non parcourus), triés. */
  packages: string[];
  /** Problèmes, chacun commençant par le fichier fautif. */
  problems: string[];
  /** Occurrences permises de ALLOWED_TEXT effectivement rencontrées. */
  allowedText: string[];
};

/** Parcourt tout ce que `entry` charge à l'exécution (sauf `./actions` depuis `entry`). */
function checkBrowserTree(entry: string, overlay: Overlay = new Map()): TreeReport {
  const read = reader(overlay);
  const seen = new Set<string>();
  const packages = new Set<string>();
  const problems: string[] = [];
  const allowedText: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const abs = queue.shift()!;
    if (seen.has(abs)) continue;
    seen.add(abs);
    const rel = relOf(abs);
    const source = read(abs);
    if (source === null) {
      problems.push(`${rel} : fichier illisible`);
      continue;
    }
    for (const usage of collectUsages(abs, source)) {
      const at = `${rel} : ligne ${usage.line}`;
      if (usage.kind === "syntax") {
        problems.push(`${at} : ${usage.rule}`);
        continue;
      }
      if (usage.kind === "url") {
        problems.push(`${at} : new URL(« ${usage.specifier} », import.meta.url) non suivi par ce contrôle`);
        continue;
      }
      const spec = usage.specifier;
      if (abs === entry && spec === "./actions") continue;
      if (spec.startsWith("node:")) {
        problems.push(`${at} : module intégré de Node « ${spec} »`);
        continue;
      }
      const local = spec.startsWith("@/") || spec.startsWith(".") || spec.startsWith("/");
      if (!local) {
        const name = packageName(spec);
        // Un module intégré de Node (`fs`, `path`…) n'est jamais dans node_modules.
        if (!fs.existsSync(path.join(REPO, "node_modules", name, "package.json"))) {
          problems.push(`${at} : « ${spec} » n'est pas un paquet installé (module intégré de Node ?)`);
        } else {
          packages.add(name);
        }
        continue;
      }
      const target = spec.startsWith("/") ? null : resolveLocal(abs, spec, read);
      if (target === null) {
        problems.push(`${at} : import local « ${spec} » introuvable (essayé .ts, .tsx, index.ts, index.tsx)`);
        continue;
      }
      const targetRel = relOf(target);
      if (!targetRel.startsWith("src/")) {
        problems.push(`${at} : « ${spec} » mène hors de src/ (${targetRel})`);
        continue;
      }
      if (targetRel.startsWith("src/server/")) {
        problems.push(`${at} : « ${spec} » mène à ${targetRel} (src/server/ ne doit jamais partir dans le navigateur)`);
        continue;
      }
      queue.push(target);
    }
    const tokens = codeTokens(abs, source);
    tokens.forEach((token, i) => {
      const splitFetch = /^fetch$/i.test(token.text) && tokens[i + 1]?.text === "(";
      if (!FORBIDDEN_TEXT.test(token.text) && !splitFetch) return;
      const entryText = `${rel} : ${token.text}`;
      if (ALLOWED_TEXT.includes(entryText)) allowedText.push(entryText);
      else problems.push(`${rel} : ligne ${token.line} : contient ${token.text.slice(0, 60)} (fetch(, XMLHttpRequest et xibo interdits dans le code du navigateur)`);
    });
  }
  return { files: [...seen].map(relOf).sort(), packages: [...packages].sort(), problems, allowedText: allowedText.sort() };
}

const realState = fs.readFileSync(EDITOR_STATE, "utf8");
const STATE_REL = relOf(EDITOR_STATE);
const FAKE_SERVER = path.join(SRC, "server", "xibo", "faux-t129.ts");
const FAKE_SERVER_REL = relOf(FAKE_SERVER);

/** Faux editor-state : le vrai, plus `extra` ; `files` ajoute d'autres fichiers simulés. */
function withState(extra: string, files: Record<string, string> = {}): Overlay {
  return new Map([
    [EDITOR_STATE, `${realState}\n${extra}\n`],
    [FAKE_SERVER, "export const secret = 1;\nexport type Secret = number;\n"],
    ...Object.entries(files),
  ]);
}

const problemsOf = (overlay: Overlay) => checkBrowserTree(EDITOR, overlay).problems;

describe("T129 — ce que le composant client de « Modifier un écran » charge dans le navigateur", () => {
  it("editor-state.ts : imports d'exécution exacts", () => {
    expect(runtimeImports(EDITOR_STATE, realState)).toEqual(EDITOR_STATE_IMPORTS);
  });

  it("cascade depuis editor.tsx : aucun fichier serveur, aucun module de Node, aucun appel réseau, paquets exacts", () => {
    const report = checkBrowserTree(EDITOR);
    expect(report.problems).toEqual([]);
    expect(report.packages).toEqual(PACKAGES);
    // Le parcours descend bien (sinon il ne contrôlerait rien).
    expect(report.files).toEqual(
      expect.arrayContaining([relOf(EDITOR), STATE_REL, "src/components/double-click.ts", "src/i18n/index.ts", "src/i18n/fr.ts", "src/i18n/en.ts"]),
    );
    expect(report.files).not.toContain(relOf(ACTIONS));
    // Les exceptions de texte sont exactes : retirées du code, à retirer de la liste.
    expect(report.allowedText).toEqual(ALLOWED_TEXT);
  });

  it("./actions, seul fichier non parcouru, est bien un fichier d'actions serveur", () => {
    const source = fs.readFileSync(ACTIONS, "utf8");
    const sf = ts.createSourceFile(ACTIONS, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const first = sf.statements[0];
    expect(first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text).toBe("use server");
  });
});

describe("T129 — le contrôle mord (faux editor-state en mémoire)", () => {
  it("(a) ré-export d'un module de src/server/ : refusé, editor-state.ts nommé", () => {
    const problems = problemsOf(withState('export { secret } from "@/server/xibo/faux-t129";'));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`${STATE_REL} : ligne`);
    expect(problems[0]).toContain(FAKE_SERVER_REL);
  });

  it("(a') même chose par un chemin relatif, par import() ou par `import { x, type Y }`", () => {
    const relative = path.relative(DIR, FAKE_SERVER.replace(/\.ts$/, "")).split(path.sep).join("/");
    for (const line of [
      `export * from "${relative}";`,
      'export const charger = () => import("@/server/xibo/faux-t129");',
      'import { secret, type Secret } from "@/server/xibo/faux-t129";\nexport const s: Secret = secret;',
    ]) {
      const problems = problemsOf(withState(line));
      expect(problems, line).toHaveLength(1);
      expect(problems[0], line).toContain(`${STATE_REL} : ligne`);
      expect(problems[0], line).toContain(FAKE_SERVER_REL);
    }
  });

  it("(b) export * from \"node:fs\" : refusé, editor-state.ts nommé, et la liste exacte change", () => {
    const overlay = withState('export * from "node:fs";');
    const problems = problemsOf(overlay);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(new RegExp(`^${STATE_REL.replace(/[[\]().]/g, "\\$&")} : ligne \\d+ : module intégré de Node « node:fs »$`));
    expect(runtimeImports(EDITOR_STATE, overlay.get(EDITOR_STATE)!)).toEqual([...EDITOR_STATE_IMPORTS, "node:fs"]);
  });

  it("(b') modules intégrés sans préfixe (fs, path, fs/promises) : refusés", () => {
    for (const spec of ["fs", "path", "fs/promises"]) {
      const problems = problemsOf(withState(`import "${spec}";`));
      expect(problems, spec).toHaveLength(1);
      expect(problems[0], spec).toContain(`${STATE_REL} : ligne`);
      expect(problems[0], spec).toContain(`« ${spec} »`);
    }
  });

  it("(c) cascade : un module local qui importe src/server/ est refusé en son nom", () => {
    const helper = path.join(DIR, "aide-t129.ts");
    const problems = problemsOf(
      withState('export { aide } from "./aide-t129";', {
        [helper]: 'import { secret } from "@/server/xibo/faux-t129";\nexport const aide = secret + 1;\n',
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`${relOf(helper)} : ligne 1`);
    expect(problems[0]).toContain(FAKE_SERVER_REL);
  });

  it("(c') cascade sur deux niveaux, par index.ts d'un dossier", () => {
    const first = path.join(SRC, "components", "aide-t129", "index.ts");
    const second = path.join(SRC, "components", "aide-t129", "fond.tsx");
    const problems = problemsOf(
      withState('export * from "@/components/aide-t129";', {
        [first]: 'export { fond } from "./fond";\n',
        [second]: 'export const fond = () => fetch("/api/ecrans");\n',
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^src\/components\/aide-t129\/fond\.tsx : ligne 1 : contient fetch/);
  });

  it("(d) fetch( dans editor-state.ts : refusé, editor-state.ts nommé (aussi XMLHttpRequest et xibo)", () => {
    for (const line of [
      'export function envoyer() { return fetch("/api/ecrans"); }',
      "export const envoyer = () => globalThis.fetch ( '/api' );",
      "export const requete = () => new XMLHttpRequest();",
      'export const serveur = "Serveur Xibo";',
    ]) {
      const problems = problemsOf(withState(line));
      expect(problems, line).toHaveLength(1);
      expect(problems[0], line).toMatch(new RegExp(`^${STATE_REL.replace(/[[\]().]/g, "\\$&")} : ligne \\d+ : contient`));
    }
  });

  it("import local introuvable : refusé en nommant le fichier", () => {
    const problems = problemsOf(withState('export * from "./absent-t129";'));
    expect(problems).toEqual([expect.stringMatching(/ : ligne \d+ : import local « \.\/absent-t129 » introuvable/)]);
    expect(problems[0]!.startsWith(`${STATE_REL} : `)).toBe(true);
  });

  it("nouveau paquet : la liste exacte des paquets change", () => {
    const report = checkBrowserTree(EDITOR, withState('import "react-dom";'));
    expect(report.problems).toEqual([]);
    expect(report.packages).not.toEqual(PACKAGES);
    expect(report.packages).toEqual(["react", "react-dom"]);
  });

  it("import type / export type d'un module serveur seuls, ou un commentaire : acceptés", () => {
    for (const line of [
      'import type { Secret } from "@/server/xibo/faux-t129";\nexport type S = Secret;',
      'export type { Secret } from "@/server/xibo/faux-t129";',
      "// Commentaire : jamais de fetch( vers Xibo ici.",
    ]) {
      const overlay = withState(line);
      expect(problemsOf(overlay), line).toEqual([]);
      expect(runtimeImports(EDITOR_STATE, overlay.get(EDITOR_STATE)!), line).toEqual(EDITOR_STATE_IMPORTS);
    }
  });
});
