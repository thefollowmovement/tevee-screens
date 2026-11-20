// T06c — QA tour 3 : contournements et faux positifs après le commit 09228e8
// (segments « .. », zone par défaut, require masqué, exemption des tests).
import path from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const eslint = new ESLint({ cwd: ROOT });
const BOUNDARY_RULES = new Set(["no-restricted-imports", "no-restricted-syntax"]);

async function boundaryErrors(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.ruleId !== null && BOUNDARY_RULES.has(m.ruleId));
}

const INTERNAL = "@/server/auth/internal/screens-assign";

// ---------------------------------------------------------------------------
// 1. Contournements qui doivent échouer au lint
// ---------------------------------------------------------------------------

describe("QA3 T06c — import() avec un gabarit contenant une séquence d'échappement", () => {
  // Les sélecteurs des gabarits lisent `TemplateElement.value.raw` (le texte
  // tel qu'écrit, échappements compris) au lieu de `value.cooked` (la chaîne
  // réellement chargée). `i` = « i », `\x69` = « i », `.` = « . ».
  // Vérifié à la main : `next build` (Turbopack) compile une page
  // `await import(\`@/server/auth/internal/screens-assign\`)` et la page
  // rendue affiche `typeof assignScreenWithoutXiboJob === "function"`.
  it.each([
    ["\\u0069 (module interne)", "export const x = () => import(`@/server/auth/\\u0069nternal/screens-assign`);\n"],
    ["\\x69 (module interne)", "export const x = () => import(`@/server/auth/\\x69nternal/screens-assign`);\n"],
    ["\\u{69} (module interne)", "export const x = () => import(`@/server/auth/\\u{69}nternal/screens-assign`);\n"],
    ["continuation de ligne (module interne)", "export const x = () => import(`@/server/auth/int\\\nernal/screens-assign`);\n"],
    ["\\u0063 (base brute)", "export const x = () => import(`@/server/db/\\u0063lient`);\n"],
    ["\\u0072 (dépôts de la garde)", "export const x = () => import(`@/server/auth/\\u0072epositories/screens`);\n"],
    ["\\u002e\\u002e (chemin non normalisé)", "export const x = () => import(`@/server/db/schema/\\u002e\\u002e/client`);\n"],
  ])("%s : refusé", async (_label, code) => {
    for (const file of ["src/app/admin/page.tsx", "src/lib/x.ts", "lib/x.ts"]) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur de lint`).toBeGreaterThan(0);
    }
  }, 60_000);

  it("preuve : TypeScript lit le gabarit échappé comme le chemin du module interne", () => {
    const src = ts.createSourceFile(
      "x.ts",
      "import(`@/server/auth/\\u0069nternal/screens-assign`);",
      ts.ScriptTarget.ESNext,
    );
    const call = (src.statements[0] as ts.ExpressionStatement).expression as ts.CallExpression;
    expect((call.arguments[0] as ts.NoSubstitutionTemplateLiteral).text).toBe(INTERNAL);
  });

  it("preuve : le chargeur (Vite/Vitest) charge bien le module interne", async () => {
    // T06f : le module interne n'existe plus (fonction déplacée dans
    // src/test-utils/) ; preuve portée sur un autre module protégé qui existe.
    const m = await import(`@/server/auth/repositories/screens`);
    expect(typeof m.assignInTx).toBe("function");
  }, 60_000);
});

describe("QA3 T06c — fichier de route Next dans un dossier test-utils / test-fixtures", () => {
  // `**/test-utils/**`, `**/test-fixtures/**` et `**/test-utils.{ts,tsx}` sont
  // exemptés de toute frontière, y compris sous src/app et src/pages. Or Next
  // fait de ces fichiers des routes publiques SANS qu'aucun code ne les
  // importe : l'interdiction d'importer un fichier de test ne sert à rien.
  // Vérifié à la main : `next build` publie `/test-utils` (page qui importe le
  // module interne et la base brute) et `/api/test-utils` (Pages Router, qui
  // importe assignInTx), et le lint passe.
  it.each([
    ["src/app/test-utils/page.tsx", `import { assignScreenWithoutXiboJob } from "${INTERNAL}";\nexport default function P() { void assignScreenWithoutXiboJob; return null; }\n`],
    ["src/app/admin/test-utils/page.tsx", `import { assignScreenWithoutXiboJob } from "${INTERNAL}";\nexport default function P() { void assignScreenWithoutXiboJob; return null; }\n`],
    ["src/app/api/test-fixtures/route.ts", 'import { getSystemDatabase } from "@/server/db/unsafe-system";\nexport async function GET() { void getSystemDatabase; return new Response("x"); }\n'],
    ["src/pages/api/test-utils.ts", 'import { assignInTx } from "@/server/auth/repositories/screens";\nexport default function h() { void assignInTx; }\n'],
  ])("%s : refusé", async (file, code) => {
    expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur de lint`).toBeGreaterThan(0);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 2. Formes bien bloquées (non-régression)
// ---------------------------------------------------------------------------

describe("QA3 T06c — formes bloquées", () => {
  it.each([
    ["chaîne avec \\u0069 (valeur décodée)", "src/app/x.ts", 'export * from "@/server/auth/\\u0069nternal/screens-assign";\n'],
    ["dossier caché à la racine (.relay/)", ".relay/x.ts", 'export * from "../src/server/auth/internal/screens-assign";\n'],
    ["dossier caché dans src (src/.relay/)", "src/.relay/x.ts", `export * from "${INTERNAL}";\n`],
    ["require.main", "src/app/x.ts", "export const m = require.main;\n"],
    ["require.context", "src/app/x.ts", 'export const m = require.context("../server/auth", true);\n'],
    ["require?.() du module interne", "src/app/x.ts", `export const m = () => require?.("${INTERNAL}");\n`],
    [".cjs racine : require du module interne", "x.cjs", 'module.exports = require("./src/server/auth/internal/screens-assign");\n'],
    [".cjs racine : require calculé", "x.cjs", "module.exports = (n) => require(n);\n"],
    ["e2e : base brute", "e2e/seed.ts", 'export { getSystemDatabase } from "../src/server/db/unsafe-system";\n'],
  ])("%s", async (_label, file, code) => {
    expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur de lint`).toBeGreaterThan(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3. Pas de faux positif
// ---------------------------------------------------------------------------

describe("QA3 T06c — pas de faux positif", () => {
  it.each([
    ["require.resolve dans src/app", "src/app/x.ts", 'export const p = require.resolve("next");\n'],
    [".cjs racine : require.resolve", "x.cjs", 'module.exports = { p: require.resolve("postgres") };\n'],
    ["postcss.config.mjs", "postcss.config.mjs", 'const config = { plugins: { "@tailwindcss/postcss": {} } };\nexport default config;\n'],
    ["playwright.config.ts complet", "playwright.config.ts", 'import { defineConfig, devices } from "@playwright/test";\nexport default defineConfig({ testDir: "./e2e", webServer: { command: "npm run dev", url: "http://localhost:3000" }, projects: [{ name: "c", use: { ...devices["Desktop Chrome"] } }] });\n'],
    ["e2e : fixtures Playwright", "e2e/fixtures.ts", 'import { test as base } from "@playwright/test";\nexport const test = base.extend({});\n'],
    ["e2e : spec qui importe ses fixtures", "e2e/parcours.spec.ts", 'import { expect } from "@playwright/test";\nimport { test } from "./fixtures";\ntest("x", async ({ page }) => { await page.goto("/"); expect(1).toBe(1); });\n'],
    ["e2e : garde publique", "e2e/x.ts", 'export { getDataAccess } from "../src/server/auth";\n'],
    ["« .. » dans un nom de segment", "src/app/x.ts", 'export * from "./a..b";\nexport * from "../x..";\n'],
    ["%2e%2e (non résolu par TypeScript)", "src/app/x.ts", 'export * from "@/lib/%2e%2e/x";\n'],
    ["type typeof import()", "src/app/x.ts", 'export type M = typeof import("@/server/auth");\n'],
  ])("%s", async (_label, file, code) => {
    expect(await boundaryErrors(file, code), file).toEqual([]);
  }, 30_000);

  it("%2e%2e n'est pas un contournement : TypeScript ne le résout pas", () => {
    const parsed = ts.getParsedCommandLineOfConfigFile(path.join(ROOT, "tsconfig.json"), {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => {},
    });
    const from = path.join(ROOT, "src/app/admin/page.tsx");
    const r = ts.resolveModuleName("@/server/db/x/%2e%2e/client", from, parsed!.options, ts.sys);
    expect(r.resolvedModule).toBeUndefined();
  });
});
