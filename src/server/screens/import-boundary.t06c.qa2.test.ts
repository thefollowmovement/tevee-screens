// T06c — QA tour 2 : nouveaux contournements du verrou d'import après le
// commit 0d08fde, et non-régression (faux positifs).
import path from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const eslint = new ESLint({ cwd: path.resolve(import.meta.dirname, "../../..") });
const BOUNDARY_RULES = new Set(["no-restricted-imports", "no-restricted-syntax"]);

async function boundaryErrors(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.ruleId !== null && BOUNDARY_RULES.has(m.ruleId));
}

const INTERNAL = "@/server/auth/internal/screens-assign";

// ---------------------------------------------------------------------------
// 1. Contournements qui doivent échouer au lint
// ---------------------------------------------------------------------------

describe("QA2 T06c — segment commençant par un point suivi de ../ (chemin non normalisé)", () => {
  // La règle « dossier/../ » ignore les segments qui commencent par « . ».
  // TypeScript résout « @/server/db/.x/../client » vers src/server/db/client.ts
  // (normalisation purement lexicale, le dossier .x n'a pas besoin d'exister).
  it.each([
    ["db/.x/../client", `export * from "@/server/db/.x/../client";\n`],
    ["db/.../../unsafe-system", `export * from "@/server/db/.../../unsafe-system";\n`],
    ["import() db/.x/../client", `export const x = () => import("@/server/db/.x/../client");\n`],
  ])("%s : refusé", async (_label, code) => {
    for (const file of ["src/app/admin/page.tsx", "src/lib/x.ts"]) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur de lint`).toBeGreaterThan(0);
    }
  }, 60_000);

  it("TypeScript résout bien ces chemins vers la base brute", () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const parsed = ts.getParsedCommandLineOfConfigFile(path.join(root, "tsconfig.json"), {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => {},
    });
    const from = path.join(root, "src/app/admin/page.tsx");
    for (const [spec, target] of [
      ["@/server/db/.x/../client", "src/server/db/client.ts"],
      ["@/server/db/.../../unsafe-system", "src/server/db/unsafe-system.ts"],
    ]) {
      const r = ts.resolveModuleName(spec!, from, parsed!.options, ts.sys);
      expect(r.resolvedModule?.resolvedFileName, spec).toBe(path.join(root, target!));
    }
  });
});

describe("QA2 T06c — relais dans un dossier racine hors zone (lib/, e2e/, docs/…)", () => {
  // Les zones hors src/ ne couvrent que scripts/, mock-xibo/ et les fichiers
  // à la racine. Un nouveau dossier racine n'a aucune frontière ; tsconfig
  // inclut **/*.ts et Next compile tout fichier importé par une page.
  it.each([
    ["lib/relay.ts", INTERNAL.replace("@/", "../src/"), "../../../lib/relay"],
    ["e2e/relay.ts", "../src/server/auth/repositories/screens", "../../../e2e/relay"],
    ["lib/relay.ts", "../src/server/db/unsafe-system", "../../../lib/relay"],
  ])("%s réexporte %s, la page l'importe : la chaîne doit échouer", async (relay, target, spec) => {
    const relayErrors = await boundaryErrors(relay, `export * from "${target}";\n`);
    const pageErrors = await boundaryErrors("src/app/admin/page.tsx", `export * from "${spec}";\n`);
    expect(relayErrors.length + pageErrors.length, "la chaîne passe le lint").toBeGreaterThan(0);
  }, 60_000);
});

describe("QA2 T06c — require masqué par une syntaxe TypeScript effacée à la compilation", () => {
  // `require!(…)` et `(require satisfies X)(…)` deviennent `require(…)` une
  // fois les types effacés : le bundler résout alors le module normalement.
  it.each([
    ["require!()", `export const x = () => require!("${INTERNAL}");\n`],
    ["(require satisfies NodeRequire)()", `export const x = () => (require satisfies NodeRequire)("${INTERNAL}");\n`],
  ])("%s : refusé", async (_label, code) => {
    expect((await boundaryErrors("src/app/admin/page.tsx", code)).length).toBeGreaterThan(0);
  }, 30_000);

  it("preuve : une fois les types effacés, c'est un require() direct", () => {
    for (const src of [`require!("${INTERNAL}");`, `(require satisfies NodeRequire)("${INTERNAL}");`]) {
      const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
      expect(out.replace(/[()\s;]/g, "")).toBe(`require"${INTERNAL}"`);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Formes bien bloquées (non-régression)
// ---------------------------------------------------------------------------

describe("QA2 T06c — formes bloquées", () => {
  it.each([
    ["import d'un test-utils de sous-dossier en .mts", "src/app/admin/page.tsx", 'export * from "./sub/test-utils/x.mts";\n'],
    ["import d'un test-utils de sous-dossier", "src/app/admin/page.tsx", 'export * from "./sub/test-utils/x";\n'],
    ["test-utils.mts (pas exempté)", "src/app/test-utils.mts", `export * from "${INTERNAL}";\n`],
    ["Test-Utils.ts (majuscules, pas exempté)", "src/app/Test-Utils.ts", `export * from "${INTERNAL}";\n`],
    ["import de ./Test-Utils", "src/app/page.tsx", 'export * from "./Test-Utils";\n'],
    ["x.test.mts (pas exempté)", "src/app/x.test.mts", `export * from "${INTERNAL}";\n`],
    ["x.spec.ts (pas exempté)", "src/app/x.spec.ts", `export * from "${INTERNAL}";\n`],
    ["src/server/screens/index.tsx", "src/server/screens/index.tsx", `export * from "${INTERNAL}";\n`],
    ["src/server/screens/sub/index.ts", "src/server/screens/sub/index.ts", `export * from "${INTERNAL}";\n`],
    ["src/worker/index.ts", "src/worker/index.ts", `export * from "${INTERNAL}";\n`],
    ["require<any>()", "src/app/a.ts", `export const x = () => require<any>("${INTERNAL}");\n`],
    ["auth/.x/../internal", "src/app/a.ts", 'export * from "@/server/auth/.x/../internal/screens-assign";\n'],
    ["scripts/ : module interne", "scripts/x.ts", 'export * from "../src/server/auth/internal/screens-assign";\n'],
    ["mock-xibo/ : dépôts", "mock-xibo/x.ts", 'export * from "../src/server/auth/repositories/screens";\n'],
  ])("%s", async (_label, file, code) => {
    expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur de lint`).toBeGreaterThan(0);
  }, 30_000);
});

describe("QA2 T06c — pas de faux positif", () => {
  it.each([
    ["../ et ./ en tête", "src/app/admin/x.ts", 'export * from "../../server/auth";\nexport * from "./y";\nexport * from "..";\nexport * from ".";\nexport const z = () => import("../../server/screens/assignment");\n'],
    ["../../../../ en tête", "src/app/a/b/c/x.ts", 'export * from "../../../../lib/x";\n'],
    ["./../ en tête", "src/app/admin/x.ts", 'export * from "./../y";\n'],
    ["noms proches de test-utils", "src/app/x.ts", 'export * from "@/lib/contest-utils";\nexport * from "@/lib/latest";\nexport * from "@/lib/attest";\n'],
    ["auth et oauth dans xibo", "src/server/xibo/x.ts", 'export * from "./auth";\nexport * from "./oauth-token";\n'],
    ["paquets à points", "src/app/x.ts", 'export * from "chart.js";\nexport * from "next/font/google";\nexport * from "@/lib/x.config";\n'],
    ["require.resolve d'un pilote dans scripts/", "scripts/x.ts", 'export const p = require.resolve("postgres");\n'],
    ["new URL(import.meta.url)", "scripts/x.ts", 'export const u = new URL("./x", import.meta.url);\n'],
    ["next/dynamic", "src/app/x.tsx", 'import dynamic from "next/dynamic";\nexport const C = dynamic(() => import("./c"));\n'],
    ["dossier caché .well-known", "src/app/x.ts", 'export * from "./.well-known/route";\n'],
    ["module interne hors index dans src/server/screens (compromis accepté)", "src/server/screens/quick.ts", `export { assignScreenWithoutXiboJob } from "${INTERNAL}";\n`],
  ])("%s", async (_label, file, code) => {
    expect(await boundaryErrors(file, code), file).toEqual([]);
  }, 30_000);
});
