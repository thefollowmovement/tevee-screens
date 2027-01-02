// QA T189 : l'aide `currentXiboError` (src/test-utils/xibo-error.ts) et ses
// deux copies dans les tests de src/app (la règle d'import de src/app refuse
// tout fichier de test, src/test-utils compris : voir
// src/architecture/import-boundaries.ts). Lecture du texte des fichiers, sans
// base ni réseau ; aucun import de src/app.
// - Les deux copies restent identiques à l'aide, jeton par jeton (TypeScript
//   les découpe : commentaires, retours à la ligne et virgule finale ne
//   comptent pas ; le texte des chaînes compte au caractère près).
// - Chaque copie porte le commentaire « Copie de src/test-utils/xibo-error.ts ».
// - overview.test.ts importe l'aide et n'en garde pas de copie.
// - Les replis « … aucune erreur » de ces trois fichiers (y compris celui de
//   `currentCaptureTimeout`) ont l'insécable avant « : ».
// - Aucun autre fichier de src ne déclare sa propre `currentXiboError`.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const HELPER = "src/test-utils/xibo-error.ts";
const COPIES = ["src/app/ecrans-tour3.qa.test.tsx", "src/app/(client)/ecrans/capture-button.t14k.qa.test.tsx"];
const IMPORTERS = ["src/server/screens/overview.test.ts"];

function read(file: string): string {
  return readFileSync(path.join(ROOT, file), "utf8");
}

/** Jetons de la déclaration `currentXiboError` du fichier (sans `export`, sans JSDoc, sans virgule finale). */
function tokens(file: string): string[] {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = source.statements.filter(
    (s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "currentXiboError",
  );
  expect(found, `${file} : une seule déclaration de currentXiboError`).toHaveLength(1);
  const leaves: ts.Node[] = [];
  const walk = (node: ts.Node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = node.getChildren(source);
    if (children.length === 0) {
      if (node.kind !== ts.SyntaxKind.EndOfFileToken && node.getWidth(source) > 0) leaves.push(node);
      return;
    }
    children.forEach(walk);
  };
  walk(found[0]!);
  const kept = leaves.filter((node, i) => {
    if (node.kind === ts.SyntaxKind.ExportKeyword) return false;
    const next = leaves[i + 1]?.kind;
    const closing =
      next === ts.SyntaxKind.CloseParenToken ||
      next === ts.SyntaxKind.CloseBraceToken ||
      next === ts.SyntaxKind.CloseBracketToken;
    return !(node.kind === ts.SyntaxKind.CommaToken && closing);
  });
  return kept.map((node) => node.getText(source));
}

function codeFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir)).flatMap((name) => {
    const rel = path.posix.join(dir, name);
    if (statSync(path.join(ROOT, rel)).isDirectory()) return codeFiles(rel);
    return /\.(ts|tsx)$/.test(name) ? [rel] : [];
  });
}

describe("QA T189 — aide currentXiboError partagée et ses deux copies de src/app", () => {
  const reference = tokens(HELPER);

  it("l'aide se lit et porte bien le texte d'aujourd'hui (insécable avant « : »)", () => {
    expect(read(HELPER)).toMatch(/^export async function currentXiboError\(/m);
    expect(reference).toContain("new");
    expect(reference).toContain("XiboHttp");
    expect(reference).toContain("}\\u00a0: aucune erreur`");
    expect(reference.length).toBeGreaterThan(80);
  });

  it.each(COPIES)("%s : copie identique à l'aide, jeton par jeton", (file) => {
    expect(tokens(file)).toEqual(reference);
  });

  it.each(COPIES)("%s : commentaire « Copie de… » juste au-dessus de la fonction, aucun import de src/test-utils", (file) => {
    const text = read(file);
    expect(text).toMatch(
      /\* Copie de src\/test-utils\/xibo-error\.ts(?:(?!\*\/)[\s\S])*\*\/\nasync function currentXiboError\(/,
    );
    expect(text).not.toMatch(/from\s+["'](@\/test-utils|[./]+test-utils)\//);
  });

  it.each(IMPORTERS)("%s importe l'aide et n'en garde pas de copie", (file) => {
    const text = read(file);
    expect(text).toContain('import { currentXiboError } from "@/test-utils/xibo-error";');
    expect(text).not.toMatch(/function currentXiboError\(/);
    expect(text).not.toMatch(/\bXiboHttp\b/);
    expect(text.split("currentXiboError(").length - 1, "aide utilisée").toBeGreaterThan(0);
  });

  it.each([HELPER, ...COPIES])("%s : chaque repli « … aucune erreur » a l'insécable avant « : »", (file) => {
    const text = read(file);
    const replis = text.match(/.{0,12}: aucune erreur/g) ?? [];
    expect(replis.length, "au moins un repli").toBeGreaterThan(0);
    for (const repli of replis) expect(repli, repli).toMatch(/\\u00a0: aucune erreur$/);
  });

  it("aucun autre fichier de src ne déclare sa propre currentXiboError", () => {
    const declaring = codeFiles("src")
      .filter((file) => /function currentXiboError\(|const currentXiboError\s*=/.test(read(file)))
      .sort();
    expect(declaring).toEqual([HELPER, ...COPIES].sort());
  });
});
