// T217 (QA) : le test « forme du code » de marques-bail.t167.test.ts lit le
// texte brut de video-loop-pass.ts. Un `run.writePayloadKey(` laissé dans un
// commentaire ou une chaîne le satisfait alors que `clearLoopMark` ne l'appelle
// plus, et une mise à jour directe de `jobs` importé sous un autre nom
// (`jobs as t` → `.update(t)`) lui échappe. Ce garde-fou lit l'arbre du code
// (TypeScript) : vrai appel `run.writePayloadKey(...)` dans `clearLoopMark`,
// aucun `.update(...)` sur la table `jobs` du schéma, quel que soit son nom.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(DIR, "jobs", "video-loop-pass.ts");

function parse(source: string) {
  return ts.createSourceFile(FILE, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function visit(node: ts.Node, fn: (n: ts.Node) => void) {
  fn(node);
  node.forEachChild((child) => visit(child, fn));
}

/** Appels réels `run.writePayloadKey(...)` (ni commentaire, ni chaîne) sous `node`. */
function writeCalls(node: ts.Node): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  visit(node, (n) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "writePayloadKey" &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === "run"
    ) {
      found.push(n);
    }
  });
  return found;
}

/** Noms locaux sous lesquels la table `jobs` du schéma est importée. */
function jobsNames(file: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const namespaces = new Set<string>();
  for (const st of file.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!/(^|\/)db\/schema$/.test(st.moduleSpecifier.text)) continue;
    const bindings = st.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    else
      for (const el of bindings.elements) if ((el.propertyName ?? el.name).text === "jobs") names.add(el.name.text);
  }
  for (const ns of namespaces) names.add(`${ns}.jobs`);
  return names;
}

/** Appels `.update(X)` où X désigne la table `jobs` du schéma. */
function directJobUpdates(file: ts.SourceFile): string[] {
  const names = jobsNames(file);
  const found: string[] = [];
  visit(file, (n) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "update" &&
      n.arguments.length === 1 &&
      names.has(n.arguments[0]!.getText(file).replace(/\s+/g, ""))
    ) {
      found.push(n.getText(file).slice(0, 80));
    }
  });
  return found;
}

function clearLoopMarkOf(file: ts.SourceFile): ts.FunctionDeclaration | undefined {
  return file.statements.find(
    (st): st is ts.FunctionDeclaration => ts.isFunctionDeclaration(st) && st.name?.text === "clearLoopMark",
  );
}

describe("clearLoopMark — forme du code, lue dans l'arbre (T217 QA)", () => {
  it("clearLoopMark appelle vraiment run.writePayloadKey(key, undefined), aucune mise à jour directe de jobs", () => {
    const file = parse(readFileSync(FILE, "utf8"));
    const fn = clearLoopMarkOf(file);
    expect(fn, "video-loop-pass.ts : fonction clearLoopMark introuvable").toBeDefined();
    const calls = writeCalls(fn!).map((c) => c.arguments.map((a) => a.getText(file)).join(", "));
    expect(calls, "clearLoopMark : aucun vrai appel run.writePayloadKey(key, undefined)").toContain("key, undefined");
    expect(directJobUpdates(file), "video-loop-pass.ts : mise à jour directe de jobs interdite").toEqual([]);
  });
});

describe("garde-fou lu dans l'arbre : il voit les défauts que le texte brut laisse passer", () => {
  const HEAD = 'import type { JobRun } from "./runner";\n';
  const clear = (body: string) => `export async function clearLoopMark(run: JobRun, key: string): Promise<void> {\n${body}\n}\n`;

  it("le code actuel de clearLoopMark, isolé, passe", () => {
    const file = parse(HEAD + clear("  await run.writePayloadKey(key, undefined);"));
    expect(writeCalls(clearLoopMarkOf(file)!)).toHaveLength(1);
    expect(directJobUpdates(file)).toEqual([]);
  });

  it("appel seulement dans un commentaire ou une chaîne → vu", () => {
    for (const body of [
      "  // run.writePayloadKey(key, undefined);",
      "  /* run.writePayloadKey(key, undefined); */",
      '  const note = "run.writePayloadKey(key, undefined)";\n  void note;',
      "  const note = `run.writePayloadKey(${key}, undefined)`;\n  void note;",
    ]) {
      const file = parse(HEAD + clear(body));
      expect(writeCalls(clearLoopMarkOf(file)!), body).toEqual([]);
    }
  });

  it("appel présent ailleurs dans le fichier mais plus dans clearLoopMark → vu", () => {
    const other = "export async function autre(run: JobRun, key: string) {\n  await run.writePayloadKey(key, undefined);\n}\n";
    const file = parse(HEAD + clear("  void run;\n  void key;") + other);
    expect(writeCalls(file)).toHaveLength(1);
    expect(writeCalls(clearLoopMarkOf(file)!)).toEqual([]);
  });

  it("mise à jour directe de jobs, même espacée, renommée ou par espace de noms → vue", () => {
    const direct = (imp: string, arg: string) =>
      parse(`${imp}\n${HEAD}${clear(`  await run.deps.db.update(${arg}).set({}).where(undefined);`)}`);
    expect(directJobUpdates(direct('import { jobs } from "@/server/db/schema";', "jobs"))).toHaveLength(1);
    expect(directJobUpdates(direct('import { jobs } from "@/server/db/schema";', " jobs "))).toHaveLength(1);
    expect(directJobUpdates(direct('import { jobs } from "@/server/db/schema";', "\n    jobs\n  "))).toHaveLength(1);
    expect(directJobUpdates(direct('import { jobs as t } from "@/server/db/schema";', "t"))).toHaveLength(1);
    expect(directJobUpdates(direct('import * as schema from "../../server/db/schema";', "schema.jobs"))).toHaveLength(1);
    // Une autre table n'est pas visée.
    expect(directJobUpdates(direct('import { media } from "@/server/db/schema";', "media"))).toEqual([]);
  });
});
