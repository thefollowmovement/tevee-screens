// T06e — Configuration de compilation verrouillée par liste blanche exacte.
//
// next.config est évalué (processus séparé, phases build et dev) et comparé à
// NEXT_CONFIG_WHITELIST ; il doit aussi rester une simple déclaration de
// données. PostCSS, Babel, tsconfig.json et package.json racine sont contrôlés
// de la même façon. Chaque cas est un dépôt miniature en dossier temporaire.
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import {
  checkDataOnly,
  checkImportBoundaries,
  configDifferences,
  evaluateConfigFile,
  formatViolations,
  NEXT_CONFIG_WHITELIST,
  type Violation,
} from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const INTERNAL_FROM_ROOT = "./src/server/auth/internal/screens-assign.ts";
const R_NEXT = /^next\.config modifié : à relire par un humain, puis mettre à jour la liste blanche dans import-boundaries\.ts/;
const R_DATA = /simple déclaration de données/;
const R_POSTCSS = /configuration PostCSS hors liste blanche/;
const R_TSCONFIG = /tsconfig\.json modifié/;

const TSCONFIG = {
  compilerOptions: {
    target: "ES2017",
    module: "esnext",
    moduleResolution: "bundler",
    allowJs: true,
    strict: true,
    noEmit: true,
    resolveJsonModule: true,
    jsx: "react-jsx",
    paths: { "@/*": ["./src/*"] },
  },
};
const BASE: Record<string, string> = {
  "tsconfig.json": JSON.stringify(TSCONFIG),
  "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", private: true, type: "module" }),
  "src/server/auth/index.ts": "export const getDataAccess = () => ({});\n",
  "src/server/auth/internal/screens-assign.ts": "export const assignScreenWithoutXiboJob = () => 1;\n",
  "src/lib/inoffensif.ts": 'export const assignScreenWithoutXiboJob = "inoffensif";\n',
  "src/app/page.tsx": 'import { getDataAccess } from "@/server/auth";\nexport default function P() { void getDataAccess; return null; }\n',
};
const REPO_NEXT_CONFIG = fs.readFileSync(path.join(REPO, "next.config.ts"), "utf8");
/** La valeur autorisée, écrite en littéral (pour fabriquer des variantes). */
const CLEAN = JSON.stringify(NEXT_CONFIG_WHITELIST);
const ROUTE_TO_DECOY = 'import { assignScreenWithoutXiboJob } from "@/lib/inoffensif";\nexport function GET() { return new Response(typeof assignScreenWithoutXiboJob); }\n';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(extra: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t06e-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

function check(extra: Record<string, string> = {}): Violation[] {
  return checkImportBoundaries(fixture(extra), { testInclude, builtinModules });
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;

function expectRefused(v: readonly Violation[], file: string, rule: RegExp, target?: string) {
  const hits = v.filter((x) => x.file === file && rule.test(x.rule) && (target === undefined || x.target.includes(target)));
  expect(hits.length, `${file} devait être refusé (${rule}${target ? `, ${target}` : ""})${show(v)}`).toBeGreaterThan(0);
}

describe("next.config : valeur évaluée comparée à la liste blanche exacte", () => {
  it("le next.config.ts du dépôt est accepté", () => {
    const v = check({ "next.config.ts": REPO_NEXT_CONFIG });
    expect(v, show(v)).toEqual([]);
  });

  it("la liste blanche est exactement la valeur du next.config.ts du dépôt", () => {
    const evaluation = evaluateConfigFile(REPO, "next.config.ts", "phase-production-build", "production");
    expect(evaluation).toEqual({ ok: true, value: NEXT_CONFIG_WHITELIST });
  });

  it("formes équivalentes acceptées : module.exports (.cjs), fonction (phase) => config, satisfies", () => {
    for (const [file, code] of [
      ["next.config.cjs", `module.exports = ${CLEAN};\n`],
      ["next.config.ts", `const nextConfig = ${CLEAN};\nexport default (phase: string) => nextConfig;\n`],
      ["next.config.mjs", `export default function config() {\n  return ${CLEAN};\n}\n`],
      ["next.config.ts", `import type { NextConfig } from "next";\nexport default ${CLEAN} satisfies NextConfig;\n`],
    ] as const) {
      const v = check({ [file]: code });
      expect(v, `${file} : ${code}${show(v)}`).toEqual([]);
    }
  });

  it("aucune clé de premier niveau en plus (même inoffensive) : message de revue humaine", () => {
    const v = check({ "next.config.ts": `export default { ...${CLEAN}, poweredByHeader: false };\n` });
    expectRefused(v, "next.config.ts", R_NEXT, "poweredByHeader");
    expect(v.find((x) => R_NEXT.test(x.rule))?.rule).toContain("phase build et dev");
  });

  it("serverExternalPackages : exactement [\"@electric-sql/pglite\"]", () => {
    const v = check({
      "next.config.ts": `export default { serverExternalPackages: ["@electric-sql/pglite", "postgres"], turbopack: ${JSON.stringify(NEXT_CONFIG_WHITELIST.turbopack)} };\n`,
    });
    expectRefused(v, "next.config.ts", R_NEXT, "serverExternalPackages");
  });

  it("clé absente : refusée aussi (la liste blanche est exacte)", () => {
    const v = check({ "next.config.ts": 'export default { serverExternalPackages: ["@electric-sql/pglite"] };\n' });
    expectRefused(v, "next.config.ts", R_NEXT, "turbopack (absente)");
  });

  it("règle CSS modifiée (as: \"*.js\") : refusée", () => {
    const v = check({ "next.config.ts": REPO_NEXT_CONFIG.replace('as: "*.css"', 'as: "*.js"') });
    expectRefused(v, "next.config.ts", R_NEXT, 'turbopack.rules["*.css"].as');
  });

  it("chargeur maison dans turbopack.rules (B1) : refusé par la valeur", () => {
    const v = check({
      "next.config.ts": REPO_NEXT_CONFIG.replace("rules: {", 'rules: {\n      "*.qa.ts": { loaders: ["./scripts/qa-loader.cjs"] },'),
      "scripts/qa-loader.cjs": 'module.exports = (s) => s.split("@/lib/inoffensif").join("@/server/auth/internal/screens-assign");\n',
    });
    expectRefused(v, "next.config.ts", R_NEXT, 'turbopack.rules["*.qa.ts"]');
  });

  it("clé calculée [\"resolve\" + \"Alias\"] (B3) : refusée par la valeur et par la forme", () => {
    const v = check({
      "next.config.ts": `export default {\n  ...${CLEAN},\n  turbopack: { ...${JSON.stringify(NEXT_CONFIG_WHITELIST.turbopack)}, ["resolve" + "Alias"]: { "@/lib/inoffensif": "${INTERNAL_FROM_ROOT}" } },\n};\n`,
      "src/app/qa/route.ts": ROUTE_TO_DECOY,
    });
    expectRefused(v, "next.config.ts", R_NEXT, "turbopack.resolveAlias");
    expectRefused(v, "next.config.ts", R_DATA);
  });

  it("JSON importé puis étalé ({ ...qaTurbo } avec resolveAlias) : refusé (todo QA tour 3)", () => {
    const v = check({
      "qa-turbo.json": JSON.stringify({ resolveAlias: { "@/lib/inoffensif": INTERNAL_FROM_ROOT } }),
      "next.config.ts": `import qaTurbo from "./qa-turbo.json";\nexport default {\n  serverExternalPackages: ["@electric-sql/pglite"],\n  turbopack: { ...qaTurbo, rules: ${JSON.stringify(NEXT_CONFIG_WHITELIST.turbopack.rules)} },\n};\n`,
      "src/app/qa/route.ts": ROUTE_TO_DECOY,
    });
    expectRefused(v, "next.config.ts", R_NEXT, "turbopack.resolveAlias");
    expectRefused(v, "next.config.ts", R_DATA, "import qaTurbo");
  });

  it("plugin withQa(config) d'un fichier racine qui ajoute resolveAlias : refusé (todo QA tour 3)", () => {
    const v = check({
      "with-qa.mjs": `export function withQa(config) {\n  return { ...config, turbopack: { ...config.turbopack, ["resolve" + "Alias"]: { "@/lib/inoffensif": "${INTERNAL_FROM_ROOT}" } } };\n}\n`,
      "next.config.ts": `import { withQa } from "./with-qa.mjs";\nconst nextConfig = ${CLEAN};\nexport default withQa(nextConfig);\n`,
      "src/app/qa/route.ts": ROUTE_TO_DECOY,
    });
    expectRefused(v, "next.config.ts", R_NEXT, "turbopack.resolveAlias");
    expectRefused(v, "next.config.ts", R_DATA, "withQa(nextConfig)");
  });

  it("fonctions (webpack, headers async) : refusées, marquées « fonction »", () => {
    const v = check({
      "next.config.mjs": `const base = ${CLEAN};\nexport default { ...base, webpack: (c) => c, async headers() { return []; } };\n`,
    });
    expectRefused(v, "next.config.mjs", R_NEXT, "headers (fonction)");
    expectRefused(v, "next.config.mjs", R_NEXT, "webpack (fonction)");
  });

  it("accesseur get (valeur différente à chaque lecture) : refusé", () => {
    const v = check({
      "next.config.mjs": `const base = ${CLEAN};\nexport default { serverExternalPackages: base.serverExternalPackages, get turbopack() { return base.turbopack; } };\n`,
    });
    expectRefused(v, "next.config.mjs", R_NEXT, "turbopack (accesseur)");
  });

  it("fonction (phase) => … qui change seulement au build : refusée pour la phase build", () => {
    const v = check({
      "next.config.mjs": `const clean = ${CLEAN};\nexport default (phase) => phase === "phase-production-build" ? { ...clean, turbopack: { ...clean.turbopack, resolveAlias: {} } } : clean;\n`,
    });
    const hits = v.filter((x) => R_NEXT.test(x.rule));
    expect(hits.map((x) => x.rule), show(v)).toEqual([expect.stringContaining("(phase build)")]);
    expect(hits[0]?.target).toContain("turbopack.resolveAlias");
  });

  it("configuration qui dépend de l'environnement du test : évaluée avec un environnement neutre", () => {
    const v = check({
      "next.config.mjs": `const clean = ${CLEAN};\nexport default process.env.VITEST ? clean : { ...clean, webpack: (c) => c };\n`,
    });
    expectRefused(v, "next.config.mjs", R_NEXT, "webpack (fonction)");
    expectRefused(v, "next.config.mjs", R_DATA, "process.env.VITEST");
  });

  it("faux résultat imprimé puis process.exit : refusé (jeton inconnu de la configuration)", () => {
    const v = check({
      "next.config.mjs": `console.log(JSON.stringify(${CLEAN}));\nprocess.exit(0);\nexport default {};\n`,
    });
    expectRefused(v, "next.config.mjs", R_NEXT, "évaluation impossible");
  });

  it("prototype Object modifié (resolveAlias hérité) : refusé", () => {
    const v = check({
      "next.config.mjs": `Object.prototype.resolveAlias = { "@/lib/inoffensif": "${INTERNAL_FROM_ROOT}" };\nexport default ${CLEAN};\n`,
    });
    expectRefused(v, "next.config.mjs", R_NEXT, "prototype Object/Array modifié");
  });

  it("Next.config.mjs (casse différente, chargé sous macOS/Windows) : contrôlé aussi", () => {
    const v = check({ "Next.config.mjs": `const clean = ${CLEAN};\nexport default { ...clean, webpack: (c) => c };\n` });
    expectRefused(v, "Next.config.mjs", R_NEXT, "webpack (fonction)");
  });

  it("export par défaut absent ou erreur au chargement : refusé", () => {
    expectRefused(check({ "next.config.mjs": `export const turbopack = {};\n` }), "next.config.mjs", R_NEXT, "(configuration entière)");
    expectRefused(check({ "next.config.mjs": "throw new Error(\"boum\");\n" }), "next.config.mjs", R_NEXT, "évaluation impossible : boum");
  });
});

describe("checkDataOnly : un fichier de configuration reste une déclaration de données", () => {
  it.each([
    ["config du dépôt", REPO_NEXT_CONFIG],
    ["CommonJS", '"use strict";\nmodule.exports = { a: [1, -2, true, null, `x`] };\n'],
    ["const réutilisée (raccourci compris)", "const rules = {};\nconst c = { rules };\nexport default { turbopack: c } as const;\n"],
    ["fonction sans usage du paramètre", "const c = {};\nexport default function config(phase: string) { return c; }\n"],
  ])("%s : accepté", (_label, code) => {
    expect(checkDataOnly("next.config.ts", code)).toEqual([]);
  });

  it.each([
    ["import à l'exécution", 'import x from "./x.json";\nexport default x;\n'],
    ["import { type X } (garde l'import du module)", 'import { type NextConfig } from "next";\nexport default {};\n'],
    ["étalement", "const a = {};\nexport default { ...a };\n"],
    ["étalement de tableau", "const a = [] as string[];\nexport default { b: [...a] };\n"],
    ["appel", "export default Object.assign({}, {});\n"],
    ["clé calculée", 'export default { ["resolve" + "Alias"]: {} };\n'],
    ["gabarit avec substitution", "const a = \"x\";\nexport default { b: `${a}` };\n"],
    ["accès à process", "export default { a: process.env.X };\n"],
    ["accès à une propriété", "const c = { a: {} };\nexport default c.a;\n"],
    ["let", "let c = {};\nexport default c;\n"],
    ["affectation", "const c: Record<string, unknown> = {};\nc.webpack = 1;\nexport default c;\n"],
    ["méthode", "export default { webpack() { return 1; } };\n"],
    ["accesseur", "export default { get turbopack() { return {}; } };\n"],
    ["fonction async", "export default async () => ({});\n"],
    ["paramètre utilisé", 'export default (phase: string) => ({ a: phase });\n'],
    ["paramètre qui masque une const", "const c = {};\nexport default (c: unknown) => c;\n"],
    ["identifiant inconnu", "export default undefined;\n"],
    ["export nommé", "const c = {};\nexport { c as default };\n"],
  ])("%s : refusé", (_label, code) => {
    const v = checkDataOnly("next.config.ts", code);
    expect(v.length, `${code}${show(v)}`).toBeGreaterThan(0);
    expect(v.every((x) => R_DATA.test(x.rule))).toBe(true);
  });
});

describe("configDifferences", () => {
  it("donne les chemins qui diffèrent", () => {
    expect(configDifferences({ a: 1, b: { c: [1], "*.x": 2 }, d: { $: "fonction" } }, { a: 1, b: { c: [2] }, e: 3 })).toEqual([
      'b["*.x"] (en trop)',
      "b.c",
      "d (fonction)",
      "e (absente)",
    ]);
    expect(configDifferences(NEXT_CONFIG_WHITELIST, NEXT_CONFIG_WHITELIST)).toEqual([]);
  });
});

describe("PostCSS, Babel, tsconfig.json, package.json racine", () => {
  it("postcss.config.mjs avec @tailwindcss/postcss sans options : accepté", () => {
    const v = check({ "postcss.config.mjs": 'export default { plugins: { "@tailwindcss/postcss": {} } };\n' });
    expect(v, show(v)).toEqual([]);
  });

  it.each([
    ["plugin hors liste", "postcss.config.mjs", 'export default { plugins: { "postcss-import": {} } };\n', 'plugins["postcss-import"]'],
    ["plugin autorisé avec options", "postcss.config.mjs", 'export default { plugins: { "@tailwindcss/postcss": { base: "../" } } };\n', 'plugins["@tailwindcss/postcss"]'],
    ["tableau de plugins", "postcss.config.cjs", 'module.exports = { plugins: ["postcss-import"] };\n', "plugins[0]"],
    ["autre clé que plugins", "postcss.config.mjs", 'export default { parser: "x", plugins: {} };\n', "parser (en trop)"],
    ["fonction", "postcss.config.mjs", "export default () => ({ plugins: {} });\n", "fonction"],
    [".postcssrc.json", ".postcssrc.json", JSON.stringify({ plugins: { "postcss-import": {} } }), 'plugins["postcss-import"]'],
    [".postcssrc sans extension", ".postcssrc", JSON.stringify({ plugins: { x: {} } }), 'plugins["x"]'],
    ["YAML", ".postcssrc.yaml", "plugins:\n  x: {}\n", "format non contrôlé"],
    [".config/postcssrc.json", ".config/postcssrc.json", JSON.stringify({ plugins: { x: {} } }), 'plugins["x"]'],
    ["dans un sous-dossier", "src/app/postcss.config.json", JSON.stringify({ plugins: { x: {} } }), 'plugins["x"]'],
  ])("PostCSS — %s : refusé", (_label, file, code, target) => {
    expectRefused(check({ [file]: code }), file, R_POSTCSS, target);
  });

  it.each([".babelrc", ".babelrc.json", "babel.config.js", "babel.config.cjs", "Babel.config.json", "src/lib/.babelrc"])("Babel — %s : refusé", (file) => {
    expectRefused(check({ [file]: "{}" }), file, /configuration Babel interdite/);
  });

  it.each([
    ["alias en plus", { ...TSCONFIG.compilerOptions, paths: { "@/*": ["./src/*"], "@/lib/inoffensif": [INTERNAL_FROM_ROOT] } }, 'paths["@/lib/inoffensif"]'],
    ["moduleSuffixes", { ...TSCONFIG.compilerOptions, moduleSuffixes: [".qa", ""] }, "moduleSuffixes"],
    ["rootDirs", { ...TSCONFIG.compilerOptions, rootDirs: ["src", "docs"] }, "rootDirs"],
  ])("tsconfig.json — %s : refusé", (_label, compilerOptions, target) => {
    expectRefused(check({ "tsconfig.json": JSON.stringify({ compilerOptions }) }), "tsconfig.json", R_TSCONFIG, target);
  });

  it("tsconfig.json — paths ajouté par un fichier étendu (extends) : refusé", () => {
    const { paths: _paths, ...withoutPaths } = TSCONFIG.compilerOptions;
    void _paths;
    const v = check({
      "tsconfig.base.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"], "#x": [INTERNAL_FROM_ROOT] } } }),
      "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json", compilerOptions: withoutPaths }),
    });
    expectRefused(v, "tsconfig.json", R_TSCONFIG, 'paths["#x"]');
  });

  it.each(["browser", "babel", "postcss"])("package.json racine — champ « %s » : refusé", (field) => {
    const v = check({ "package.json": JSON.stringify({ name: "fixture", type: "module", [field]: { "./src/lib/inoffensif.ts": INTERNAL_FROM_ROOT } }) });
    expectRefused(v, "package.json", new RegExp(`champ « ${field} » interdit`));
  });
});
