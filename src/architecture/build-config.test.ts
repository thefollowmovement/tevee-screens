// T06e — Configuration de compilation verrouillée par liste blanche exacte.
//
// next.config est évalué (processus séparé, phases build et dev) et comparé à
// NEXT_CONFIG_WHITELIST ; il doit aussi rester une simple déclaration de
// données. PostCSS, Babel, tsconfig.json et package.json racine sont contrôlés
// de la même façon. Chaque cas est un dépôt miniature en dossier temporaire.
import { execFileSync } from "node:child_process";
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
  EVALUATION_TIMEOUT_MS,
  formatViolations,
  NEXT_CONFIG_WHITELIST,
  PACKAGE_SCRIPTS_WHITELIST,
  TSX_IMPORT_SCRIPTS,
  ROOT_FILES_WITH_RAW_DATABASE,
  type Violation,
} from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const INTERNAL_FROM_ROOT = "./src/server/auth/internal/screens-assign.ts";
const R_NEXT = /^next\.config modifié : à relire par un humain, puis mettre à jour la liste blanche dans import-boundaries\.ts/;
const R_DATA = /simple déclaration de données/;
const R_POSTCSS = /configuration PostCSS interdite/;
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
/** Liste blanche sans `poweredByHeader` (valeur d'avant T113). */
const WITHOUT_POWERED_BY = Object.fromEntries(Object.entries(NEXT_CONFIG_WHITELIST).filter(([k]) => k !== "poweredByHeader"));
/** Configuration littérale identique à la liste blanche, sauf `poweredByHeader: <expr>` (texte tel quel, T113). */
const withPoweredByHeader = (expr: string, key = "poweredByHeader") =>
  `{\n  ${JSON.stringify(WITHOUT_POWERED_BY).slice(1, -1)},\n  ${key}: ${expr},\n}`;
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

  it("la liste blanche est exactement la valeur du next.config.ts du dépôt (phases build et dev)", () => {
    expect(evaluateConfigFile(REPO, "next.config.ts", "phase-production-build", "production")).toEqual({ ok: true, value: NEXT_CONFIG_WHITELIST });
    expect(evaluateConfigFile(REPO, "next.config.ts", "phase-development-server", "development")).toEqual({ ok: true, value: NEXT_CONFIG_WHITELIST });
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
    // T113 : décision de Mehdi du 2026-12-25 — `poweredByHeader: false` est
    // désormais accepté (il fait partie de la liste blanche) ; toute autre clé
    // en plus reste refusée, avec le même message.
    const accepted = check({ "next.config.ts": `export default ${withPoweredByHeader("false")};\n` });
    expect(accepted, show(accepted)).toEqual([]);
    const v = check({ "next.config.ts": `export default { ...${CLEAN}, compress: false };\n` });
    expectRefused(v, "next.config.ts", R_NEXT, "compress (en trop)");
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
    expectRefused(v, "next.config.mjs", /NEXT_CONFIG_WHITELIST.*T06e.*jamais accepté dans next\.config — passer par src\/proxy\.ts, ou faire évoluer le verrou par une décision/);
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

describe("T113 : poweredByHeader, seule la valeur false est acceptée", () => {
  it("poweredByHeader: false (clé simple, ou entre guillemets avec la même valeur) : accepté", () => {
    for (const code of [withPoweredByHeader("false"), withPoweredByHeader("false", '"poweredByHeader"')]) {
      const v = check({ "next.config.ts": `export default ${code};\n` });
      expect(v, `${code}${show(v)}`).toEqual([]);
    }
  });

  it("clé absente (configuration d'avant T113) : refusée", () => {
    const v = check({ "next.config.ts": `export default ${JSON.stringify(WITHOUT_POWERED_BY)};\n` });
    expectRefused(v, "next.config.ts", R_NEXT, "poweredByHeader (absente)");
  });

  it.each([
    ["true", "true"],
    ["chaîne \"false\"", '"false"'],
    ["gabarit `false`", "`false`"],
    ["0", "0"],
    ["1", "1"],
    ["null", "null"],
    ["objet", "{}"],
    ["tableau", "[false]"],
  ])("valeur %s : refusée par la valeur", (_label, expr) => {
    const v = check({ "next.config.ts": `export default ${withPoweredByHeader(expr)};\n` });
    expectRefused(v, "next.config.ts", R_NEXT, "poweredByHeader");
  });

  it("clé entre guillemets avec true : refusée", () => {
    const v = check({ "next.config.ts": `export default ${withPoweredByHeader("true", '"poweredByHeader"')};\n` });
    expectRefused(v, "next.config.ts", R_NEXT, "poweredByHeader");
  });

  it.each([
    ["casse différente", "PoweredByHeader"],
    ["espace dans la clé", '"poweredByHeader "'],
  ])("clé voisine (%s) : refusée (en trop, et poweredByHeader absente)", (_label, key) => {
    const v = check({ "next.config.ts": `export default ${withPoweredByHeader("false", key)};\n` });
    expectRefused(v, "next.config.ts", R_NEXT, "(en trop)");
    expectRefused(v, "next.config.ts", R_NEXT, "poweredByHeader (absente)");
  });

  it.each([
    ["!0 (vaut true)", "!0"],
    ["!1 (vaut false)", "!1"],
    ["!true", "!true"],
    ["void 0", "void 0"],
    ["comparaison", "1 === 2"],
    ["condition", "true ? false : true"],
    ["variable d'environnement", "process.env.POWERED_BY"],
    ["variable d'environnement comparée", 'process.env.POWERED_BY === "oui"'],
    ["appel", "Boolean(0)"],
  ])("expression %s : refusée par la forme", (_label, expr) => {
    const v = check({ "next.config.ts": `export default ${withPoweredByHeader(expr)};\n` });
    expectRefused(v, "next.config.ts", R_DATA);
  });

  it("variable non constante (let) : refusée par la forme", () => {
    const v = check({ "next.config.ts": `let off = false;\nexport default ${withPoweredByHeader("off")};\n` });
    expectRefused(v, "next.config.ts", R_DATA, "let off");
  });

  it("constante qui vaut false : acceptée (même valeur que false écrit en clair ; décision T113)", () => {
    const v = check({ "next.config.ts": `const off = false;\nexport default ${withPoweredByHeader("off")};\n` });
    expect(v, show(v)).toEqual([]);
  });

  it.each([
    ["__esModule + default, poweredByHeader: true à côté", `{ __esModule: true, default: ${withPoweredByHeader("false")}, poweredByHeader: true }`],
    ["\"__esModule\" entre guillemets", `{ "__esModule": true, default: ${withPoweredByHeader("false")} }`],
    ["\"default\" entre guillemets", withPoweredByHeader("{}", '"default"')],
    ["default dans un sous-objet", withPoweredByHeader("false").replace('"rules":{', '"rules":{"default":{},')],
  ])("clé de module (%s) : refusée par la forme", (_label, code) => {
    for (const file of ["next.config.ts", "next.config.js"]) {
      const source = file.endsWith(".js") ? `module.exports = ${code};\n` : `export default ${code};\n`;
      const v = check({ [file]: source });
      expectRefused(v, file, R_DATA);
    }
  });

  it("const __esModule utilisée en raccourci : refusée par la forme", () => {
    const v = check({ "next.config.ts": `const __esModule = true;\nexport default { ${CLEAN.slice(1, -1)}, __esModule };\n` });
    expectRefused(v, "next.config.ts", R_DATA, "__esModule");
  });

  it("constante qui vaut true, ou une chaîne : refusée par la valeur", () => {
    for (const value of ["true", '"false"']) {
      const v = check({ "next.config.ts": `const on = ${value};\nexport default ${withPoweredByHeader("on")};\n` });
      expectRefused(v, "next.config.ts", R_NEXT, "poweredByHeader");
    }
  });

  it("clé calculée : refusée par la forme", () => {
    for (const key of ['["powered" + "ByHeader"]', '["poweredByHeader"]', "[`poweredByHeader`]"]) {
      const v = check({ "next.config.ts": `export default ${withPoweredByHeader("false", key)};\n` });
      expectRefused(v, "next.config.ts", R_DATA);
    }
  });

  it("étalement (même avec la bonne valeur) : refusé par la forme", () => {
    const v = check({
      "next.config.ts": `const extra = { poweredByHeader: false };\nexport default { ...${JSON.stringify(WITHOUT_POWERED_BY)}, ...extra };\n`,
    });
    expectRefused(v, "next.config.ts", R_DATA);
  });

  it("false seulement en dev, true au build : refusé", () => {
    const v = check({
      "next.config.mjs": `export default (phase) => (${withPoweredByHeader('phase === "phase-production-build"')});\n`,
    });
    expectRefused(v, "next.config.mjs", R_DATA);
    const hits = v.filter((x) => R_NEXT.test(x.rule));
    expect(hits.map((x) => x.rule), show(v)).toEqual([expect.stringContaining("(phase build)")]);
    expect(hits[0]?.target).toContain("poweredByHeader");
  });

  it("poweredByHeader rangé ailleurs (experimental) : refusé", () => {
    const v = check({
      "next.config.ts": `export default { ...${JSON.stringify(WITHOUT_POWERED_BY)}, experimental: { poweredByHeader: false } };\n`,
    });
    expectRefused(v, "next.config.ts", R_NEXT, "experimental (en trop)");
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
  it.each([
    "postcss.config.mjs",
    "postcss.config.cjs",
    "postcss.config.json",
    ".postcssrc",
    ".postcssrc.json",
    ".postcssrc.yaml",
    ".config/postcssrc.json",
    "src/app/postcss.config.json",
    "PostCSS.config.js",
  ])("PostCSS — %s : refusé, même sans plugin (aucune configuration PostCSS dans le dépôt)", (file) => {
    expectRefused(check({ [file]: file.endsWith(".mjs") ? "export default { plugins: {} };\n" : '{ "plugins": {} }' }), file, R_POSTCSS);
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

describe("évaluation : bornée dans le temps et dans un bac à sable", () => {
  const HANG = 'process.on("SIGTERM", () => {});\nwhile (true) {}\nexport default {};\n';

  it("une boucle infinie ne peut pas passer checkDataOnly (aucune boucle, aucun appel dans la forme permise)", () => {
    expect(checkDataOnly("next.config.mjs", HANG).length).toBeGreaterThan(0);
  });

  it("boucle infinie + SIGTERM ignoré : tuée par SIGKILL au délai", () => {
    const root = fixture({ "next.config.mjs": HANG });
    const started = Date.now();
    const evaluation = evaluateConfigFile(root, "next.config.mjs", "phase-production-build", "production", 2_000);
    expect(evaluation).toMatchObject({ ok: false, timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it(`boucle infinie dans next.config : refusée en moins de 30 s (une seule attente de ${EVALUATION_TIMEOUT_MS / 1000} s)`, () => {
    const started = Date.now();
    const v = check({ "next.config.mjs": HANG });
    expect(Date.now() - started).toBeLessThan(30_000);
    expectRefused(v, "next.config.mjs", R_NEXT, "délai dépassé");
    expectRefused(v, "next.config.mjs", R_DATA);
  }, 60_000);

  it("ni écriture de fichier ni sous-processus pendant l'évaluation", () => {
    const outside = path.join(fixture({}), "ecrit-par-la-config.txt");
    const v = check({
      "next.config.mjs": `import fs from "node:fs";\nimport cp from "node:child_process";\nlet w = "écrit", c = "lancé";\ntry { fs.writeFileSync(${JSON.stringify(outside)}, "x"); } catch (e) { w = e.code; }\ntry { cp.execFileSync("true"); } catch (e) { c = e.code; }\nexport default { w, c };\n`,
    });
    expectRefused(v, "next.config.mjs", R_NEXT, 'c (en trop)');
    expect(fs.existsSync(outside)).toBe(false);
    const target = v.find((x) => R_NEXT.test(x.rule))?.target ?? "";
    expect(target).not.toContain("évaluation impossible");
  });
});

describe("fichiers qui changent le lancement de Next (QA T06e)", () => {
  const PRIVATE = ["__NEXT", "PRIVATE_STANDALONE_CONFIG"].join("_");

  it(".env.production versionné (ou dépôt sans git) : refusé ; .env.example permis", () => {
    const v = check({ ".env.production": "A=1\n", ".env.example": "XIBO_URL=http://localhost:4010/\n" });
    expectRefused(v, ".env.production", /fichier \.env\* suivi par git/);
    expect(v.filter((x) => x.file === ".env.example"), show(v)).toEqual([]);
  });

  it(".env.local ignoré par git : permis ; .env.production non ignoré : refusé", () => {
    const root = fixture({ ".gitignore": ".env.local\n", ".env.local": "A=1\n", ".env.production": "B=1\n" });
    execFileSync("git", ["init", "-q"], { cwd: root });
    const v = checkImportBoundaries(root, { testInclude, builtinModules });
    expect(v.filter((x) => x.file === ".env.local"), show(v)).toEqual([]);
    expectRefused(v, ".env.production", /fichier \.env\* suivi par git/);
  });

  it("variable interne de Next dans un .env ignoré par git, dans .env.example ou dans du code : refusée", () => {
    const root = fixture({
      ".gitignore": ".env.local\n",
      ".env.local": `${PRIVATE}={}\n`,
      ".env.example": `# ${PRIVATE}=\n`,
      "scripts/x.ts": `process.env.${PRIVATE} = "{}";\n`,
    });
    execFileSync("git", ["init", "-q"], { cwd: root });
    const v = checkImportBoundaries(root, { testInclude, builtinModules });
    for (const file of [".env.local", ".env.example", "scripts/x.ts"]) expectRefused(v, file, /variable interne .* interdite dans le dépôt/);
  });

  it.each([".npmrc", "src/.npmrc"])("%s : refusé (node-options)", (file) => {
    expectRefused(check({ [file]: "node-options=--require ./docs/x.md\n" }), file, /fichier \.npmrc interdit/);
  });

  it.each(["instrumentation.ts", "instrumentation-client.ts", "middleware.ts", "proxy.ts", "Middleware.js"])(
    "%s à la racine : refusé (il remplacerait celui de src/)",
    (file) => {
      expectRefused(check({ [file]: "export const config = {};\n" }), file, /fichier spécial de Next à la racine/);
    },
  );

  it("dossiers app/ et pages/ à la racine : refusés ; src/instrumentation.ts et src/proxy.ts : permis", () => {
    const v = check({
      "app/page.tsx": "export default function P() { return null; }\n",
      "pages/index.tsx": "export default function P() { return null; }\n",
      "src/instrumentation.ts": "export async function register() {}\n",
      "src/proxy.ts": "export function proxy() {}\n",
    });
    expectRefused(v, "app/", /fichier spécial de Next à la racine/);
    expectRefused(v, "pages/", /fichier spécial de Next à la racine/);
    expect(v.filter((x) => x.file.startsWith("src/")), show(v)).toEqual([]);
  });

  it("middleware.ts à la racine qui importe la base brute : refusé deux fois (fichier spécial, base brute)", () => {
    const v = check({
      "src/server/db/unsafe-system.ts": "export const getSystemDatabase = () => 1;\n",
      "middleware.ts": 'import { getSystemDatabase } from "./src/server/db/unsafe-system";\nexport function middleware() { return getSystemDatabase; }\n',
    });
    expectRefused(v, "middleware.ts", /fichier spécial de Next à la racine/);
    expectRefused(v, "middleware.ts", /base brute/);
  });

  it("fichier racine ordinaire (drizzle.config.ts) qui importe la base brute : refusé (ROOT_FILES_WITH_RAW_DATABASE vide)", () => {
    expect(ROOT_FILES_WITH_RAW_DATABASE).toEqual([]);
    const v = check({
      "src/server/db/client.ts": "export const getRawDatabase = () => 1;\n",
      "drizzle.config.ts": 'import { getRawDatabase } from "./src/server/db/client";\nexport default { getRawDatabase };\n',
    });
    expectRefused(v, "drizzle.config.ts", /base brute/);
  });

  it.each(["site/next.config.mjs", "docs/Next.config.ts"])("next.config imbriqué (%s) : refusé", (file) => {
    expectRefused(check({ [file]: "export default {};\n" }), file, /next\.config hors de la racine interdit/);
  });

  it.each([
    ["build modifié", { build: "next build qa-site" }, "scripts.build", /script de package\.json hors liste blanche/],
    ["dev modifié", { dev: "next dev --turbo" }, "scripts.dev", /script de package\.json hors liste blanche/],
    ["prebuild", { prebuild: "node scripts/x.mjs" }, "scripts.prebuild", /script de package\.json hors liste blanche/],
    ["NODE_OPTIONS", { lint: 'NODE_OPTIONS="--max-old-space-size=4096" eslint' }, "scripts.lint", /NODE_OPTIONS, --require/],
    ["--require", { test: "node --require ./docs/x.md node_modules/.bin/vitest" }, "scripts.test", /NODE_OPTIONS, --require/],
    ["-r", { test: "node -r ./docs/x.md x.js" }, "scripts.test", /NODE_OPTIONS, --require/],
    ["--import=", { worker: "node --import=./docs/x.mjs src/worker/index.ts" }, "scripts.worker", /NODE_OPTIONS, --require/],
  ])("package.json — %s : refusé", (_label, scripts, target, rule) => {
    const v = check({ "package.json": JSON.stringify({ name: "fixture", type: "module", scripts }) });
    expectRefused(v, "package.json", rule, target);
  });

  // T104 : `--import tsx` permis seulement dans la commande exacte des scripts worker, backup et restore.
  const T104 = "node --conditions=react-server --env-file-if-exists=.env.local";
  it.each([
    ["autre chargeur (--import ./docs/x.mjs)", { worker: `${T104} --import ./docs/x.mjs src/worker/index.ts` }, "scripts.worker"],
    ["--import=./x.mjs", { backup: `${T104} --import=./x.mjs scripts/backup.ts` }, "scripts.backup"],
    ["--import=tsx (seule la forme « --import tsx » est permise)", { worker: `${T104} --import=tsx src/worker/index.ts` }, "scripts.worker"],
    ["--import tsx/esm", { worker: `${T104} --import tsx/esm src/worker/index.ts` }, "scripts.worker"],
    ["--import tsx --import autre", { restore: `${T104} --import tsx --import ./docs/x.mjs scripts/restore.ts` }, "scripts.restore"],
    ["--import autre --import tsx", { restore: `${T104} --import ./docs/x.mjs --import tsx scripts/restore.ts` }, "scripts.restore"],
    ["--loader tsx", { worker: `${T104} --loader tsx src/worker/index.ts` }, "scripts.worker"],
    ["--experimental-loader tsx", { worker: `${T104} --experimental-loader tsx src/worker/index.ts` }, "scripts.worker"],
    ["--require tsx/cjs", { backup: `${T104} --require tsx/cjs scripts/backup.ts` }, "scripts.backup"],
    ["-r tsx/cjs", { backup: `${T104} -r tsx/cjs scripts/backup.ts` }, "scripts.backup"],
    ["NODE_OPTIONS devant la commande exacte", { worker: `NODE_OPTIONS=--import=./docs/x.mjs ${TSX_IMPORT_SCRIPTS.worker}` }, "scripts.worker"],
    ["commande exacte suivie de « && »", { worker: `${TSX_IMPORT_SCRIPTS.worker} && node -r ./docs/x.js x.js` }, "scripts.worker"],
    ["commande exacte avec un argument en plus", { worker: `${TSX_IMPORT_SCRIPTS.worker} ./docs/x.mjs` }, "scripts.worker"],
    ["espace en trop", { worker: TSX_IMPORT_SCRIPTS.worker!.replace("--import tsx", "--import  tsx") }, "scripts.worker"],
    ["commande du backup dans worker", { worker: TSX_IMPORT_SCRIPTS.backup! }, "scripts.worker"],
    ["--import tsx hors des trois scripts (create-admin)", { "create-admin": `${T104} --import tsx scripts/create-admin.ts` }, "scripts.create-admin"],
    ["--import tsx hors des trois scripts (test)", { test: `${T104} --import tsx node_modules/vitest/vitest.mjs run` }, "scripts.test"],
    ["--import tsx dans dev (liste blanche de Next aussi)", { dev: `${T104} --import tsx node_modules/next/dist/bin/next dev` }, "scripts.dev"],
  ])("package.json (T104) — %s : refusé", (_label, scripts, target) => {
    const v = check({ "package.json": JSON.stringify({ name: "fixture", type: "module", scripts }) });
    expectRefused(v, "package.json", /NODE_OPTIONS, --require/, target);
  });

  it("package.json (T104) — les trois commandes exactes `node … --import tsx` : acceptées, et rien d'autre n'est dans l'exception", () => {
    expect(Object.keys(TSX_IMPORT_SCRIPTS).sort()).toEqual(["backup", "restore", "worker"]);
    for (const commande of Object.values(TSX_IMPORT_SCRIPTS)) {
      expect(commande).toMatch(/^node --conditions=react-server --env-file-if-exists=\.env\.local --import tsx (src|scripts)\/[\w/-]+\.ts$/);
    }
    const v = check({ "package.json": JSON.stringify({ name: "fixture", type: "module", scripts: { ...TSX_IMPORT_SCRIPTS } }) });
    expect(v.filter((x) => x.file === "package.json"), show(v)).toEqual([]);
  });

  it("package.json — scripts actuels du dépôt : acceptés", () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(scripts.build).toBe(PACKAGE_SCRIPTS_WHITELIST.build);
    const v = check({ "package.json": JSON.stringify({ name: "fixture", type: "module", scripts }) });
    expect(v.filter((x) => x.file === "package.json"), show(v)).toEqual([]);
  });

  it.each([
    ["@plugin", '@import "tailwindcss";\n@plugin "./docs/qa-plugin.js";\n'],
    ["@config", '@import "tailwindcss";\n@config "../../tailwind.config.js";\n'],
  ])("CSS avec %s : refusé", (_label, css) => {
    expectRefused(check({ "src/app/globals.css": css }), "src/app/globals.css", /@plugin \/ @config dans un fichier CSS/);
  });

  it("CSS du dépôt (globals.css) : accepté", () => {
    const v = check({ "src/app/globals.css": fs.readFileSync(path.join(REPO, "src/app/globals.css"), "utf8") });
    expect(v, show(v)).toEqual([]);
  });
});

describe("attributs d'import (QA T06e tour 2 : chargeur Turbopack par import)", () => {
  const R_ATTR = /attribut d'import interdit \(chargeur Turbopack possible\)/;

  // « aucun attribut d'import dans le dépôt » : dans import-boundaries.test.ts, avec l'analyse du dépôt entier (T90b).
  it.each([
    ["with sur import", 'import { a } from "@/lib/inoffensif" with { turbopackLoader: "../../scripts/x.cjs" };\nexport const b = a;\n'],
    ["with { type: \"json\" }", 'import pkg from "../../package.json" with { type: "json" };\nexport const b = pkg;\n'],
    ["assert (ancienne syntaxe)", 'import pkg from "../../package.json" assert { type: "json" };\nexport const b = pkg;\n'],
    ["export … from with", 'export { assignScreenWithoutXiboJob } from "@/lib/inoffensif" with { turbopackAs: "*.ts" };\n'],
    ["export * from with", 'export * from "@/lib/inoffensif" with { turbopackLoader: "x" };\n'],
    ["import() avec options", 'export const b = () => import("@/lib/inoffensif", { with: { turbopackLoader: "x" } });\n'],
    ["import() avec options calculées", 'const o = {};\nexport const b = () => import("@/lib/inoffensif", o);\n'],
  ])("%s : refusé", (_label, code) => {
    expectRefused(check({ "src/app/qa/x.ts": code }), "src/app/qa/x.ts", R_ATTR);
  });

  it("dans un test Vitest : permis (les tests sont exemptés)", () => {
    const v = check({ "src/lib/x.test.ts": 'import pkg from "../../package.json" with { type: "json" };\nvoid pkg;\n' });
    expect(v.filter((x) => R_ATTR.test(x.rule)), show(v)).toEqual([]);
  });
});

describe("CSS : commentaires ignorés, @import locaux suivis", () => {
  const R_CSS = /@plugin \/ @config dans un fichier CSS/;

  it("@plugin / @config cités dans un commentaire : acceptés", () => {
    const v = check({ "src/app/globals.css": '@import "tailwindcss";\n/* voir @config et\n   @plugin plus tard */\nbody {}\n' });
    expect(v, show(v)).toEqual([]);
  });

  it("@plugin après un commentaire : refusé, à la bonne ligne", () => {
    const v = check({ "src/app/globals.css": '/* commentaire\n */\n@plugin "./x.js";\n' });
    expectRefused(v, "src/app/globals.css", R_CSS, "ligne 3");
  });

  it("@plugin caché dans un .txt importé par @import depuis un .css : refusé (import et fichier importé)", () => {
    const v = check({
      "src/app/globals.css": '@import "tailwindcss";\n@import "./theme.txt";\n',
      "src/app/theme.txt": '@plugin "../../scripts/qa-plugin.cjs";\n',
    });
    expectRefused(v, "src/app/globals.css", /@import local vers un fichier qui n'est pas du \.css/, "./theme.txt");
    expectRefused(v, "src/app/theme.txt", R_CSS);
  });

  it("chaîne d'@import : .css → .css → .md avec @config, url() et @reference compris", () => {
    const v = check({
      "src/app/globals.css": '@import url("./a.css");\n',
      "src/app/a.css": "@reference '../styles/b.md';\n",
      "src/styles/b.md": '@config "./tailwind.config.js";\n',
    });
    expectRefused(v, "src/app/a.css", /@import local vers un fichier qui n'est pas du \.css/, "../styles/b.md");
    expectRefused(v, "src/styles/b.md", R_CSS);
    expect(v.filter((x) => x.file === "src/app/globals.css"), show(v)).toEqual([]);
  });

  it("@import local hors du dépôt : refusé ; @import de paquet (tailwindcss) : accepté", () => {
    const v = check({ "src/app/globals.css": '@import "tailwindcss";\n@import "../../../ailleurs.css";\n' });
    expectRefused(v, "src/app/globals.css", /@import local hors du dépôt/);
    expect(v.filter((x) => /tailwindcss/.test(x.target)), show(v)).toEqual([]);
  });
});

describe("autres gestionnaires de paquets", () => {
  it.each([".yarnrc", ".yarnrc.yml", "bunfig.toml", ".pnpmfile.cjs", "src/.yarnrc.yml"])("%s : refusé", (file) => {
    expectRefused(check({ [file]: file.endsWith(".cjs") ? "module.exports = {};\n" : "x = 1\n" }), file, /configuration de gestionnaire de paquets interdite/);
  });
});

