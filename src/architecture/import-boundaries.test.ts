// T06d — Verrou d'import : contrôle du dépôt réel (fait partie de `npm run check`).
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, isTestFile, listSourceFiles, type Violation } from "./import-boundaries";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** Le fichier contient-il l'identifiant `name` dans son code (hors commentaires et chaînes) ? */
function citesIdentifier(rel: string, name: string): boolean {
  const sf = ts.createSourceFile(rel, fs.readFileSync(path.join(ROOT, rel), "utf8"), ts.ScriptTarget.Latest, true);
  const visit = (n: ts.Node): boolean => (ts.isIdentifier(n) && n.text === name) || (ts.forEachChild(n, visit) ?? false);
  return visit(sf);
}
const testInclude = vitestConfig.test?.include ?? [];

describe("frontières d'import du dépôt (résolution réelle)", () => {
  it("lit les motifs de test de vitest.config.mts", () => {
    expect(testInclude.length).toBeGreaterThan(0);
  });

  it("parcourt tout le dépôt (src, scripts, mock-xibo, e2e, racine)", () => {
    const { files } = listSourceFiles(ROOT);
    for (const expected of [
      "src/test-utils/screens-assign.ts",
      "src/app/layout.tsx",
      "scripts/seed.ts",
      "mock-xibo/server.ts",
      "e2e/connexion.spec.ts",
      "eslint.config.mjs",
      "vitest.config.mts",
    ]) {
      expect(files).toContain(expected);
    }
    expect(files.some((f) => f.startsWith("node_modules/") || f.startsWith(".next/"))).toBe(false);
  });

  it("ajoute les fichiers connus de git, même dans un dossier non parcouru (drizzle/meta)", () => {
    const { all } = listSourceFiles(ROOT);
    expect(all.has("drizzle/meta/_journal.json")).toBe(true);
    expect(all.has("src/app/favicon.ico")).toBe(true);
  });

  it("T06f : l'attribution sans tâche Xibo n'existe que dans les utilitaires de test", () => {
    // Protection structurelle : la fonction n'est définie nulle part dans le
    // code de l'application (seulement dans src/test-utils/, que le code
    // non-test ne peut pas importer). Le dossier src/server/auth/internal/ a
    // disparu ; s'il revenait, la famille « module interne » le protégerait.
    expect(fs.existsSync(path.join(ROOT, "src/server/auth/internal"))).toBe(false);
    const { files } = listSourceFiles(ROOT);
    // Seul le code compte (identifiants), pas les commentaires ni les chaînes :
    // un commentaire qui cite la fonction ne doit pas faire échouer le test.
    const definedIn = files.filter((f) => !f.startsWith("src/architecture/") && citesIdentifier(f, "assignScreenWithoutXiboJob"));
    expect(definedIn.filter((f) => !isTestFile(f, { testInclude }))).toEqual([]);
    expect(definedIn).toContain("src/test-utils/screens-assign.ts");
  });

  // T90b : l'analyse de tout le dépôt prend plusieurs secondes, bien plus sur une machine chargée.
  // Faite une seule fois, par le premier des deux tests qui en a besoin.
  let analysis: Violation[] | undefined;
  const repoViolations = () => (analysis ??= checkImportBoundaries(ROOT, { testInclude, builtinModules }));

  it("aucun import ne franchit une frontière", () => {
    const violations = repoViolations();
    expect(violations, `\n${formatViolations(violations)}\n`).toEqual([]);
  }, 120_000);

  it("aucun attribut d'import dans le dépôt (pas d'exception { type: \"json\" } à garder)", () => {
    const attribute = /attribut d'import interdit \(chargeur Turbopack possible\)/;
    expect(repoViolations().filter((x) => attribute.test(x.rule))).toEqual([]);
  }, 120_000);
});
