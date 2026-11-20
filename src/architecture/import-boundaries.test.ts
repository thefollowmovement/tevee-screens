// T06d — Verrou d'import : contrôle du dépôt réel (fait partie de `npm run check`).
import { builtinModules } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, listSourceFiles } from "./import-boundaries";

const ROOT = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];

describe("frontières d'import du dépôt (résolution réelle)", () => {
  it("lit les motifs de test de vitest.config.mts", () => {
    expect(testInclude.length).toBeGreaterThan(0);
  });

  it("parcourt tout le dépôt (src, scripts, mock-xibo, e2e, racine)", () => {
    const { files } = listSourceFiles(ROOT);
    for (const expected of [
      "src/server/auth/internal/screens-assign.ts",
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

  it("aucun import ne franchit une frontière", () => {
    const violations = checkImportBoundaries(ROOT, { testInclude, builtinModules });
    expect(violations, `\n${formatViolations(violations)}\n`).toEqual([]);
  }, 120_000);
});
