// T06d — Tests du verrou d'import : dépôts miniatures générés dans un dossier
// temporaire (même alias `@/` que tsconfig.json), un par cas. Chaque
// contournement trouvé par la QA de T06c doit être refusé, et les imports
// légitimes acceptés.
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { ESLint } from "eslint";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { execFileSync } from "node:child_process";
import { checkImportBoundaries, formatViolations, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const INTERNAL = "@/server/auth/internal/screens-assign";

/** Dépôt miniature conforme : chaque cas y ajoute ses fichiers. */
const BASE: Record<string, string> = {
  "tsconfig.json": JSON.stringify({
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
  }),
  "package.json": JSON.stringify({ name: "fixture", private: true, type: "module" }),
  "src/server/auth/index.ts": 'export { getRawDatabase as _db } from "@/server/db/client";\nexport const getDataAccess = () => ({});\n',
  "src/server/auth/internal/screens-assign.ts": "export const assignScreenWithoutXiboJob = () => 1;\n",
  "src/server/auth/repositories/screens.ts": "export const assignInTx = () => 1;\n",
  "src/server/db/index.ts": "export type Database = { kind: string };\n",
  "src/server/db/schema.ts": "export const screens = {};\n",
  "src/server/db/client.ts": 'import postgres from "postgres";\nexport const getRawDatabase = () => postgres;\n',
  "src/server/db/unsafe-system.ts": 'export * from "./client";\n',
  "src/server/screens/assignment.ts": `import { assignScreenWithoutXiboJob } from "${INTERNAL}";\nexport const assignScreen = () => assignScreenWithoutXiboJob();\n`,
  "src/server/screens/index.ts": 'export { assignScreen } from "./assignment";\n',
  "src/worker/index.ts": 'import { getSystemDatabase } from "@/server/db/unsafe-system";\nexport const run = () => getSystemDatabase;\n',
  "src/server/xibo/test-utils.ts": 'import { startMockXibo } from "../../../mock-xibo/server";\nexport const start = startMockXibo;\n',
  "src/test-utils/helpers.ts": `export * from "${INTERNAL}";\n`,
  "src/app/layout.tsx": 'import "./globals.css";\nexport default function L() { return null; }\n',
  "src/app/globals.css": "body {}\n",
  "src/app/page.tsx": 'import { getDataAccess } from "@/server/auth";\nexport default function P() { void getDataAccess; return null; }\n',
  "mock-xibo/server.ts": 'import { getSystemDatabase } from "../src/server/db/unsafe-system";\nexport const startMockXibo = () => getSystemDatabase;\n',
  "scripts/seed.ts": 'import { getSystemDatabase } from "../src/server/db/unsafe-system";\nvoid getSystemDatabase;\n',
  "e2e/parcours.spec.ts": 'import { getDataAccess } from "../src/server/auth";\nvoid getDataAccess;\n',
  "src/server/auth/import.test.ts": `import { assignInTx } from "@/server/auth/repositories/screens";\nimport { assignScreenWithoutXiboJob } from "${INTERNAL}";\nimport { getRawDatabase } from "@/server/db/client";\nimport "@/test-utils/helpers";\nvoid [assignInTx, assignScreenWithoutXiboJob, getRawDatabase];\n`,
};
// Ajout aux fichiers sans `export` pour qu'ils restent des modules valides.
BASE["src/server/db/unsafe-system.ts"] += "export const getSystemDatabase = () => 1;\n";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Extra = Record<string, string> & { [symlink: `@link:${string}`]: string };

/** Crée un dépôt miniature (BASE + fichiers du cas) et renvoie ses violations. */
function check(extra: Extra = {}, beforeCheck?: (root: string) => void): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t06d-"));
  tempDirs.push(root);
  // node_modules du dépôt : next, postgres, @electric-sql/pglite résolus pour de vrai.
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...extra })) {
    if (rel.startsWith("@link:")) continue;
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  for (const [key, target] of Object.entries(extra)) {
    if (!key.startsWith("@link:")) continue;
    const link = path.join(root, key.slice("@link:".length));
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
  }
  beforeCheck?.(root);
  return checkImportBoundaries(root, { testInclude, builtinModules });
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;

/** Le fichier `file` a au moins une violation dont la règle correspond à `rule`. */
function expectRefused(violations: readonly Violation[], file: string, rule: RegExp) {
  const hits = violations.filter((v) => v.file === file && rule.test(v.rule));
  expect(hits.length, `${file} devait être refusé (${rule})${show(violations)}`).toBeGreaterThan(0);
}

const R_INTERNAL = /module interne de la garde/;
const R_REPOS = /dépôts de la garde/;
const R_RAW = /base brute/;
const R_TEST = /fichier de test importé/;
const R_COMPUTED = /chemin calculé/;
const R_REQUIRE = /`require` utilisé autrement/;
const R_LOADER = /chargement de module détourné/;
const R_EVAL = /eval \/ Function/;
const R_UNRESOLVED = /non résolu|introuvable/;
const R_RELAY = /point d'entrée hors application/;
const R_NOT_SCANNED = /cible non contrôlée/;
const R_NOT_CODE = /cible ni code analysé ni fichier non-code connu/;

describe("dépôt miniature de référence", () => {
  it("est conforme (aucune violation)", () => {
    const v = check();
    expect(v, show(v)).toEqual([]);
  });
});

describe("contournements de la QA T06c : refusés", () => {
  it.each([
    ["//", `export * from "@/server//auth/internal/screens-assign";\n`],
    ["/./", `export * from "@/server/./auth/internal/screens-assign";\n`],
    [".x/../", `export * from "@/server/.x/../auth/internal/screens-assign";\n`],
    ["dossier/../", `export * from "@/server/db/../auth/internal/screens-assign";\n`],
    ["\\x69 dans une chaîne", `export * from "@/server/auth/\\x69nternal/screens-assign";\n`],
    ["\\x69 dans un gabarit", "export const x = () => import(`@/server/auth/\\x69nternal/screens-assign`);\n"],
    ["\\u{69} dans un gabarit", "export const x = () => import(`@/server/auth/\\u{69}nternal/screens-assign`);\n"],
    ["\\u0069 dans un require gabarit", "export const x = () => require(`@/server/auth/\\u0069nternal/screens-assign`);\n"],
    ["continuation de ligne", "export const x = () => import(`@/server/auth/int\\\nernal/screens-assign`);\n"],
    ["require?.()", `export const x = () => require?.("${INTERNAL}");\n`],
    ["import() avec options", `export const x = () => import("${INTERNAL}", {});\n`],
    ["import x = require()", `import m = require("${INTERNAL}");\nexport const x = m;\n`],
    ["import { type X, valeur }", `import { type T, assignScreenWithoutXiboJob } from "${INTERNAL}";\nexport const x: T | 1 = assignScreenWithoutXiboJob as never;\n`],
    ["import pour effet de bord", `import "${INTERNAL}";\n`],
    ["chemin relatif", 'export * from "../server/auth/internal/screens-assign";\n'],
    ["extension .ts explicite", 'export * from "../server/auth/internal/screens-assign.ts";\n'],
  ])("%s : module interne refusé depuis src/lib", (_label, code) => {
    expectRefused(check({ "src/lib/a.ts": code }), "src/lib/a.ts", R_INTERNAL);
  });

  it("antislash dans le chemin : TypeScript le résout vers le module interne, refusé", () => {
    const v = check({ "src/lib/a.ts": 'export * from "@/server\\\\auth\\\\internal\\\\screens-assign";\n' });
    expectRefused(v, "src/lib/a.ts", R_INTERNAL);
  });

  it("page Next dans un dossier test-utils : pas un test, refusée", () => {
    const v = check({
      "src/app/test-utils/page.tsx": `import { assignScreenWithoutXiboJob } from "${INTERNAL}";\nexport default function P() { void assignScreenWithoutXiboJob; return null; }\n`,
    });
    expectRefused(v, "src/app/test-utils/page.tsx", R_INTERNAL);
  });

  it("route Pages Router src/pages/api/test-utils.ts : pas un test, refusée", () => {
    const v = check({
      "src/pages/api/test-utils.ts": 'import { assignInTx } from "@/server/auth/repositories/screens";\nexport default function h() { void assignInTx; }\n',
    });
    expectRefused(v, "src/pages/api/test-utils.ts", R_REPOS);
  });

  it.each([
    "src/app/x.test.tsx",
    "src/app/admin/test-fixtures.ts",
    "src/app/api/test-fixtures/route.ts",
    "src/pages/x.test.ts",
    "app/test-utils/page.tsx",
  ])("%s : jamais exempté (arborescence de routes Next)", (file) => {
    const v = check({ [file]: 'import { getRawDatabase } from "@/server/db/client";\nexport const x = getRawDatabase;\n' });
    expectRefused(v, file, R_RAW);
  });

  it("relais par un dossier racine lib/relay.ts : refusé", () => {
    const v = check({
      "lib/relay.ts": 'export * from "../src/server/auth/internal/screens-assign";\n',
      "src/app/page.tsx": 'import { assignScreenWithoutXiboJob } from "../../lib/relay";\nexport default function P() { void assignScreenWithoutXiboJob; return null; }\n',
    });
    expectRefused(v, "lib/relay.ts", R_INTERNAL);
  });

  it("relais par un dossier caché .relay/ : refusé", () => {
    const v = check({ ".relay/x.ts": 'export * from "../src/server/auth/internal/screens-assign";\n' });
    expectRefused(v, ".relay/x.ts", R_INTERNAL);
  });

  it("relais par scripts/ : module interne refusé dans scripts/, et scripts/ non importable par l'application", () => {
    const v = check({
      "scripts/relay.ts": `export * from "../src/server/auth/internal/screens-assign";\n`,
      "scripts/db.ts": 'export { getRawDatabase } from "../src/server/db/client";\n',
      "src/app/page.tsx": 'import { getRawDatabase } from "../../scripts/db";\nexport default function P() { void getRawDatabase; return null; }\n',
    });
    expectRefused(v, "scripts/relay.ts", R_INTERNAL);
    expectRefused(v, "src/app/page.tsx", R_RELAY);
  });

  it("mock-xibo/ et fichiers racine (code) non importables par l'application", () => {
    const v = check({
      "relay.config.ts": 'export const x = 1;\n',
      "src/lib/a.ts": 'export * from "../../mock-xibo/server";\n',
      "src/lib/b.ts": 'export * from "../../relay.config";\n',
    });
    expectRefused(v, "src/lib/a.ts", R_RELAY);
    expectRefused(v, "src/lib/b.ts", R_RELAY);
  });

  it.each([
    ["require!()", `export const x = () => require!("${INTERNAL}");\n`],
    ["(require as any)()", `export const x = () => (require as any)("${INTERNAL}");\n`],
    ["(require satisfies NodeRequire)()", `export const x = () => (require satisfies NodeRequire)("${INTERNAL}");\n`],
    ["(0, require)()", `export const x = () => (0, require)("${INTERNAL}");\n`],
    ["(require)()", `export const x = () => (require)("${INTERNAL}");\n`],
    ["const r = require", `const r = require;\nexport const x = () => r("${INTERNAL}");\n`],
    ["require.call", `export const x = () => require.call(null, "${INTERNAL}");\n`],
    ["require['resolve']", `export const x = require["resolve"];\n`],
    ["{ require } (raccourci)", "export const o = { require };\n"],
    ["require.main", "export const m = require.main;\n"],
    ["require.cache", "export const m = require.cache;\n"],
  ])("%s : refusé", (_label, code) => {
    const v = check({ "src/lib/a.ts": code });
    expectRefused(v, "src/lib/a.ts", /`require` utilisé autrement|chargement de module détourné/);
  });

  it("le cas require!() vise bien `require` (règle précise)", () => {
    expectRefused(check({ "src/lib/a.ts": `export const x = () => require!("${INTERNAL}");\n` }), "src/lib/a.ts", R_REQUIRE);
  });

  it.each([
    ["createRequire importé", 'import { createRequire } from "node:module";\nexport const r = createRequire(import.meta.url);\n'],
    ["createRequire par espace de noms", 'import * as m from "module";\nexport const r = m.createRequire(import.meta.url);\n'],
    ["module.require", `export const x = () => module.require("${INTERNAL}");\n`],
    ["module['require']", `export const x = () => module["require"]("${INTERNAL}");\n`],
    ["process.getBuiltinModule", 'export const m = process.getBuiltinModule("module");\n'],
    ["process.mainModule", "export const m = process.mainModule;\n"],
    ["__non_webpack_require__", `declare const __non_webpack_require__: NodeRequire;\nexport const x = () => __non_webpack_require__("${INTERNAL}");\n`],
    ["import de node:vm", 'import vm from "node:vm";\nexport const x = vm;\n'],
  ])("%s : refusé", (_label, code) => {
    expectRefused(check({ "src/lib/a.ts": code }), "src/lib/a.ts", R_LOADER);
  });

  it.each([
    ["concaténation", 'export const x = () => import("@/server/auth/" + "internal/screens-assign");\n'],
    ["gabarit avec ${}", 'export const x = () => import(`@/server/auth/${"internal"}/screens-assign`);\n'],
    ["gabarit avec ${} vide", "export const x = () => import(`@/server/auth/internal/screens-assign${``}`);\n"],
    ["variable", "const p = 'x';\nexport const x = () => import(p);\n"],
    ["require(variable)", "const p = 'x';\nexport const x = () => require(p);\n"],
    ["new Worker(new URL(variable))", "const p = 'x';\nexport const w = () => new Worker(new URL(p, import.meta.url));\n"],
  ])("%s : chemin calculé refusé", (_label, code) => {
    expectRefused(check({ "src/lib/a.ts": code }), "src/lib/a.ts", R_COMPUTED);
  });

  it("new Worker(new URL(fichier interne)) : refusé", () => {
    const v = check({
      "src/lib/a.ts": 'export const w = () => new Worker(new URL("../server/auth/internal/screens-assign.ts", import.meta.url));\n',
    });
    expectRefused(v, "src/lib/a.ts", R_INTERNAL);
  });

  it.each([
    ["eval", 'export const x = () => eval("1");\n'],
    ["(0, eval)", 'export const x = () => (0, eval)("1");\n'],
    ["globalThis.eval", 'export const x = () => globalThis.eval("1");\n'],
    ["new Function", 'export const x = () => new Function("return 1");\n'],
    ["Function()", 'export const x = () => Function("return 1");\n'],
  ])("%s : refusé", (_label, code) => {
    expectRefused(check({ "src/lib/a.ts": code }), "src/lib/a.ts", R_EVAL);
  });

  it("lien symbolique vers auth/internal : la cible réelle est le module interne", () => {
    const v = check({
      "@link:src/lib/link": "../server/auth/internal",
      "src/app/page.tsx": 'import { assignScreenWithoutXiboJob } from "@/lib/link/screens-assign";\nexport default function P() { void assignScreenWithoutXiboJob; return null; }\n',
    });
    const hit = v.find((x) => x.file === "src/app/page.tsx" && R_INTERNAL.test(x.rule));
    expect(hit?.target, show(v)).toBe("src/server/auth/internal/screens-assign.ts");
    expectRefused(v, "src/lib/link", /lien symbolique/);
  });

  it("lien symbolique vers un fichier de la base brute : refusé", () => {
    const v = check({
      "@link:src/lib/db.ts": "../server/db/client.ts",
      "src/app/page.tsx": 'import { getRawDatabase } from "@/lib/db";\nexport default function P() { void getRawDatabase; return null; }\n',
    });
    expectRefused(v, "src/app/page.tsx", R_RAW);
  });

  it(".cjs : require du module interne refusé", () => {
    const v = check({ "src/lib/a.cjs": 'module.exports = require("../server/auth/internal/screens-assign.ts");\n' });
    expectRefused(v, "src/lib/a.cjs", R_INTERNAL);
  });

  it(".cts : import x = require() du module interne refusé", () => {
    const v = check({ "src/lib/a.cts": 'import m = require("../server/auth/internal/screens-assign");\nexport = m;\n' });
    expectRefused(v, "src/lib/a.cts", R_INTERNAL);
  });

  it.each([
    [".mjs", "src/lib/a.mjs"],
    [".jsx", "src/lib/a.jsx"],
    [".js", "src/lib/a.js"],
    [".mts", "src/lib/a.mts"],
    [".tsx", "src/lib/a.tsx"],
  ])("fichier %s : refusé", (_label, file) => {
    expectRefused(check({ [file]: `export * from "${INTERNAL}";\n` }), file, R_INTERNAL);
  });

  it("alias #imports de package.json : résolu, puis refusé", () => {
    const v = check({
      "package.json": JSON.stringify({
        name: "fixture",
        type: "module",
        imports: { "#i": "./src/server/auth/internal/screens-assign.ts" },
      }),
      "src/lib/a.ts": 'export * from "#i";\n',
    });
    expectRefused(v, "src/lib/a.ts", R_INTERNAL);
  });

  it.each([
    ["majuscules (non résolu sous Linux)", 'export * from "@/server/Auth/Internal/screens-assign";\n'],
    ["chemin inexistant", 'export * from "./nexiste-pas";\n'],
    ["chemin depuis src/ sans alias", 'export * from "src/server/auth/internal/screens-assign";\n'],
    ["@/ inexistant", 'export * from "@/rien/du/tout";\n'],
  ])("%s : échec explicite (jamais ignoré en silence)", (_label, code) => {
    expectRefused(check({ "src/lib/a.ts": code }), "src/lib/a.ts", R_UNRESOLVED);
  });

  it.each([
    ["index de src/server/screens", "src/server/screens/index.ts"],
    ["index profond du worker", "src/worker/jobs/index.ts"],
    ["src/server/db", "src/server/db/x.ts"],
    ["src/server/xibo", "src/server/xibo/x.ts"],
    ["scripts/", "scripts/x.ts"],
    ["mock-xibo/", "mock-xibo/x.ts"],
    ["fichier racine", "x.config.mjs"],
    ["e2e/", "e2e/x.ts"],
  ])("module interne depuis %s : refusé", (_label, file) => {
    const rel = path.posix.relative(path.posix.dirname(file), "src/server/auth/internal/screens-assign");
    const spec = rel.startsWith(".") ? rel : `./${rel}`;
    expectRefused(check({ [file]: `export * from "${spec}";\n` }), file, R_INTERNAL);
  });

  it.each([
    ["src/server/screens", "src/server/screens/x.ts"],
    ["src/worker", "src/worker/x.ts"],
    ["src/server/db", "src/server/db/x.ts"],
    ["scripts/", "scripts/x.ts"],
  ])("dépôts de la garde depuis %s : refusés", (_label, file) => {
    const rel = path.posix.relative(path.posix.dirname(file), "src/server/auth/repositories/screens");
    expectRefused(check({ [file]: `export * from "${rel.startsWith(".") ? rel : `./${rel}`}";\n` }), file, R_REPOS);
  });

  it.each([
    ["src/app", "src/app/x.ts", 'export * from "@/server/db/unsafe-system";\n'],
    ["src/lib", "src/lib/x.ts", 'export * from "@/server/db/client";\n'],
    ["src/server/screens", "src/server/screens/x.ts", 'export * from "@/server/db/client";\n'],
    ["e2e/", "e2e/x.ts", 'export * from "../src/server/db/unsafe-system";\n'],
    ["pilote postgres", "src/lib/x.ts", 'export { default } from "postgres";\n'],
    ["pilote pglite, sous-chemin", "src/lib/x.ts", 'export * from "@electric-sql/pglite/vector";\n'],
    ["drizzle-orm/postgres-js", "src/lib/x.ts", 'export * from "drizzle-orm/postgres-js";\n'],
    ["drizzle-orm/pglite/migrator", "src/lib/x.ts", 'export * from "drizzle-orm/pglite/migrator";\n'],
  ])("base brute depuis %s : refusée", (_label, file, code) => {
    expectRefused(check({ [file]: code }), file, R_RAW);
  });

  it.each([
    ["utilitaire src/test-utils", "@/test-utils/helpers"],
    ["test-utils.ts d'un module", "@/server/xibo/test-utils"],
    ["fichier .test", "@/server/auth/import.test"],
    ["test-fixtures.ts inconnu", "@/lib/test-fixtures"],
  ])("fichier de test (%s) importé par l'application : refusé", (_label, spec) => {
    const v = check({ "src/lib/test-fixtures.ts": "export const f = 1;\n", "src/app/page.tsx": `import * as m from "${spec}";\nexport default function P() { void m; return null; }\n` });
    expectRefused(v, "src/app/page.tsx", R_TEST);
  });

  it("x.test.mts dans src/ (pas exécuté par Vitest) : pas exempté", () => {
    const v = check({ "src/lib/x.test.mts": `export * from "${INTERNAL}";\n` });
    expectRefused(v, "src/lib/x.test.mts", R_INTERNAL);
  });
});

describe("commentaires eslint-disable : sans effet sur le verrou", () => {
  const code = `/* eslint-disable */\n// eslint-disable-next-line no-restricted-imports, no-restricted-syntax\nimport { assignScreenWithoutXiboJob } from "${INTERNAL}"; // eslint-disable-line\nexport default function P() { void assignScreenWithoutXiboJob; return null; }\n`;

  it("ESLint, lui, est bien réduit au silence par ces commentaires", async () => {
    const eslint = new ESLint({ cwd: REPO });
    const [result] = await eslint.lintText(code, { filePath: path.join(REPO, "src/app/admin/page.tsx") });
    const boundary = (result?.messages ?? []).filter(
      (m) => m.ruleId === "no-restricted-imports" || m.ruleId === "no-restricted-syntax",
    );
    expect(boundary).toEqual([]);
  }, 60_000);

  it("le test d'architecture refuse quand même l'import", () => {
    expectRefused(check({ "src/app/admin/page.tsx": code }), "src/app/admin/page.tsx", R_INTERNAL);
  });
});

describe("imports légitimes : acceptés", () => {
  it.each([
    ["@/server/auth depuis une page", "src/app/x/page.tsx", 'import { getDataAccess } from "@/server/auth";\nexport default function P() { void getDataAccess; return null; }\n'],
    ["@/server/db (index, types)", "src/app/x.ts", 'import type { Database } from "@/server/db";\nimport * as db from "@/server/db";\nexport const x: Database | typeof db | null = null;\n'],
    ["@/server/db/schema", "src/app/x.ts", 'export { screens } from "@/server/db/schema";\n'],
    ["../ relatifs", "src/app/admin/x.ts", 'export { getDataAccess } from "../../server/auth";\n'],
    ["./.well-known", "src/app/x.ts", 'export * from "./.well-known/config";\n'],
    ["next/dynamic", "src/app/x.tsx", 'import dynamic from "next/dynamic";\nexport const D = dynamic(() => import("./y"));\n'],
    ["require.resolve", "src/app/x.ts", 'export const p = require.resolve("next");\n'],
    ["import type du module interne", "src/app/x.ts", `import type { T } from "${INTERNAL}";\nexport type X = T;\n`],
    ["export type du module interne", "src/app/x.ts", `export type { T } from "${INTERNAL}";\n`],
    ["typeof import() en type", "src/app/x.ts", `export type M = typeof import("${INTERNAL}");\n`],
    ["propriétés nommées require / eval", "src/app/x.ts", "const o = { require: 1, eval: 2 };\nexport const a = o.require + o.eval;\nexport type T = { require: number };\n"],
    ["modules Node", "src/app/x.ts", 'import fs from "fs";\nimport path from "node:path";\nexport const a = [fs, path];\n'],
    ["CSS relatif", "src/app/x.ts", 'import "./globals.css";\n'],
    ["module interne depuis src/server/screens", "src/server/screens/other.ts", `export * from "${INTERNAL}";\n`],
    ["module interne depuis le worker", "src/worker/jobs/prepare.ts", `export * from "${INTERNAL}";\n`],
    ["module interne et dépôts dans la garde", "src/server/auth/x.ts", `export * from "${INTERNAL}";\nexport * from "./repositories/screens";\n`],
    ["base brute dans le worker", "src/worker/x.ts", 'export * from "@/server/db/client";\nexport * from "@electric-sql/pglite";\n'],
    ["base brute dans scripts/", "scripts/x.ts", 'export * from "../src/server/db/client";\nimport postgres from "postgres";\nvoid postgres;\n'],
    ["base brute dans mock-xibo/", "mock-xibo/x.ts", 'export * from "../src/server/db/unsafe-system";\n'],
    ["configuration racine", "drizzle.config.ts", 'import { defineConfig } from "drizzle-kit";\nexport default defineConfig({ dialect: "postgresql", schema: "./src/server/db/schema.ts" });\n'],
    ["configuration racine .mjs", "x.config.mjs", 'import { defineConfig } from "eslint/config";\nexport default defineConfig([]);\n'],
    ["configuration racine .cjs", "x.config.cjs", 'module.exports = { p: require.resolve("postgres"), n: require("next/package.json") };\n'],
    ["test Vitest : tout permis", "src/lib/x.test.ts", `import { assignInTx } from "@/server/auth/repositories/screens";\nexport * from "${INTERNAL}";\nexport const r = (p: string) => import(p);\nvoid assignInTx;\n`],
    ["src/test-utils : tout permis", "src/test-utils/y.ts", 'import { createRequire } from "node:module";\nexport const r = createRequire(import.meta.url);\n'],
    ["mock-xibo/*.test.mts : tout permis", "mock-xibo/x.test.mts", `export * from "../src/server/auth/repositories/screens";\n`],
  ])("%s", (_label, file, code) => {
    const extra: Extra = { [file]: code };
    if (file === "src/app/x.ts" && code.includes(".well-known")) extra["src/app/.well-known/config.ts"] = "export const c = 1;\n";
    if (code.includes('import("./y")')) extra["src/app/y.tsx"] = "export default function Y() { return null; }\n";
    if (file === "src/app/x.ts" && code.includes("globals.css")) extra["src/app/globals.css"] = "body {}\n";
    const v = check(extra);
    expect(v, show(v)).toEqual([]);
  });
});

describe("tour 2 — relais en deux étapes par un dossier racine", () => {
  it("src/app → lib/relay → scripts/seed → base brute : refusé dans lib/relay", () => {
    const v = check({
      "scripts/seed.ts": 'export { getRawDatabase } from "../src/server/db/client";\n',
      "lib/relay.ts": 'export { getRawDatabase } from "../scripts/seed";\n',
      "src/app/page.tsx": 'import { getRawDatabase } from "../../lib/relay";\nexport default function P() { void getRawDatabase; return null; }\n',
    });
    expectRefused(v, "lib/relay.ts", R_RELAY);
  });

  it("lib/relay → relay.config.ts → db/client : refusé dans lib/relay", () => {
    const v = check({
      "relay.config.ts": 'export { getRawDatabase } from "./src/server/db/client";\n',
      "lib/relay.ts": 'export { getRawDatabase } from "../relay.config";\n',
    });
    expectRefused(v, "lib/relay.ts", R_RELAY);
  });

  it("scripts/, mock-xibo/, e2e/ et la racine peuvent s'importer entre eux", () => {
    const v = check({
      "scripts/x.ts": 'export * from "../mock-xibo/server";\nexport * from "../relay.config";\n',
      "relay.config.ts": 'export const c = 1;\n',
      "e2e/y.ts": 'export * from "../scripts/x";\n',
    });
    expect(v, show(v)).toEqual([]);
  });
});

describe("tour 2 — énumération : aucun fichier atteignable hors contrôle", () => {
  it.each(["build", "dist", "out", "coverage", ".next"])("cible dans %s/ (non parcouru) : refusée", (dir) => {
    const v = check({
      [`${dir}/relais.ts`]: "export const x = 1;\n",
      "src/lib/a.ts": `export * from "../../${dir}/relais";\n`,
    });
    expectRefused(v, "src/lib/a.ts", R_NOT_SCANNED);
  });

  it("fichier versionné dans drizzle/meta/ : analysé comme importateur (git ls-files)", () => {
    const v = check(
      { "drizzle/meta/relais.ts": 'export * from "../../src/server/auth/internal/screens-assign";\n' },
      (root) => {
        execFileSync("git", ["init", "-q"], { cwd: root });
        execFileSync("git", ["add", "drizzle/meta/relais.ts"], { cwd: root });
      },
    );
    expectRefused(v, "drizzle/meta/relais.ts", R_INTERNAL);
  });

  it("drizzle/meta/ parcouru même sans git : un relais y est analysé", () => {
    const v = check({ "drizzle/meta/relais.ts": 'export * from "../../src/server/auth/internal/screens-assign";\n' });
    expectRefused(v, "drizzle/meta/relais.ts", R_INTERNAL);
  });

  it("node_modules imbriqué et package.json imbriqué dans un dossier de code : refusés", () => {
    const v = check({
      "src/lib/node_modules/relais/index.js": "export const x = 1;\n",
      "src/app/qa/package.json": "{}",
      "src/app/qa/sous/route.ts": "export const x = 1;\n",
    });
    expectRefused(v, "src/lib/node_modules", /node_modules imbriqué/);
    expectRefused(v, "src/app/qa/package.json", /package\.json imbriqué/);
  });

  it("package.json imbriqué hors du code (.github/) : accepté", () => {
    const v = check({ ".github/actions/x/package.json": "{}", "docs/outil/package.json": "{}" });
    expect(v, show(v)).toEqual([]);
  });

  it.each(["imports", "exports"])("champ « %s » dans le package.json racine : refusé", (field) => {
    const v = check({
      "package.json": JSON.stringify({ name: "fixture", type: "module", [field]: { "./x": "./src/lib/x.ts" } }),
    });
    expectRefused(v, "package.json", new RegExp(`champ « ${field} » interdit`));
  });

  it("paquet dans un node_modules imbriqué : cible non contrôlée", () => {
    const v = check({
      "src/lib/node_modules/relais/package.json": JSON.stringify({ name: "relais", main: "index.js" }),
      "src/lib/node_modules/relais/index.js": "export const x = 1;\n",
      "src/lib/a.ts": 'export * from "relais";\n',
    });
    expectRefused(v, "src/lib/a.ts", R_NOT_SCANNED);
  });

  it.each(["relay.d.ts", "relay.d.x.ts", "relay.d.v1.ts"])("%s importé : analysé comme du code", (name) => {
    const v = check({
      [`src/lib/${name}`]: `export * from "${INTERNAL}";\n`,
      "src/lib/a.ts": `export * from "./${name.replace(/\.ts$/, "")}";\n`,
    });
    expectRefused(v, `src/lib/${name}`, R_INTERNAL);
  });

  it("fichier sans extension à côté d'un .ts : résolution ambiguë, cible ni code ni non-code", () => {
    const v = check({
      "src/lib/relais": `export * from "${INTERNAL}";\n`,
      "src/lib/relais.ts": "export const x = 1;\n",
      "src/lib/a.ts": 'export * from "./relais";\n',
    });
    expectRefused(v, "src/lib/a.ts", /résolution ambiguë/);
    expectRefused(v, "src/lib/a.ts", R_NOT_CODE);
  });

  it.each([
    ["src/lib/.relay", "src/lib/a.ts", 'export * from "./.relay";\n'],
    ["docs/relais", "src/lib/a.ts", 'export * from "../../docs/relais";\n'],
    [".github/relais", "src/lib/a.ts", 'export * from "../../.github/relais";\n'],
    [".claude/relais", "src/lib/a.ts", 'export * from "../../.claude/relais";\n'],
    ["src/lib/x.vue (extension inconnue)", "src/lib/a.ts", 'export * from "./x.vue";\n'],
    ["__snapshots__/x.snap", "src/lib/a.ts", 'export * from "./__snapshots__/x.snap";\n'],
  ])("cible %s importée : refusée (ni code analysé ni non-code connu)", (target, file, code) => {
    const real = target.replace(/ \(.*\)$/, "");
    const extra: Extra = { [file]: code };
    extra[real === "__snapshots__/x.snap" ? "src/lib/__snapshots__/x.snap" : real] = `export * from "${INTERNAL}";\n`;
    expectRefused(check(extra), file, R_NOT_CODE);
  });

  it("fichiers non importés (Dockerfile, .sh, LICENSE, sans extension, extension inconnue) : acceptés", () => {
    const v = check({
      "docs/relais": `export * from "${INTERNAL}";\n`,
      "src/lib/.relay": `export * from "${INTERNAL}";\n`,
      "src/lib/x.vue": "<template />\n",
      "mock-xibo/Dockerfile": "FROM node:22\n",
      "scripts/x.sh": "#!/bin/sh\n",
      "src/components/LICENSE": "MIT\n",
    });
    expect(v, show(v)).toEqual([]);
  });

  it("#imports conditionnels du package.json racine : chaque cible contrôlée", () => {
    const v = check({
      "package.json": JSON.stringify({
        name: "fixture",
        type: "module",
        imports: { "#relais": { "react-server": "./src/server/auth/internal/screens-assign.ts", default: "./src/lib/leurre.ts" } },
      }),
      "src/lib/leurre.ts": "export const x = 1;\n",
      "src/app/x.ts": 'export * from "#relais";\n',
    });
    expectRefused(v, "src/app/x.ts", R_INTERNAL);
    expectRefused(v, "src/app/x.ts", /dépend des conditions/);
    expectRefused(v, "package.json", /champ « imports » interdit/);
  });

  it("exports en auto-référence avec condition node : chaque cible contrôlée", () => {
    const v = check({
      "package.json": JSON.stringify({
        name: "fixture",
        type: "module",
        exports: { "./relais": { node: "./src/server/auth/internal/screens-assign.ts", default: "./src/lib/leurre.ts" } },
      }),
      "src/lib/leurre.ts": "export const x = 1;\n",
      "src/app/x.ts": 'export * from "fixture/relais";\n',
    });
    expectRefused(v, "src/app/x.ts", R_INTERNAL);
  });

  it("lien symbolique vers un fichier non-code (.env.local, ignoré par git) : accepté", () => {
    const v = check({ ".gitignore": ".env*\n", ".env.partage": "A=1\n", "@link:.env.local": ".env.partage" }, (root) => {
      execFileSync("git", ["init", "-q"], { cwd: root });
    });
    expect(v, show(v)).toEqual([]);
  });

  it("db/process-singleton relève de la base brute", () => {
    const v = check({
      "src/server/db/process-singleton.ts": "export const db = 1;\n",
      "src/app/x.ts": 'export * from "@/server/db/process-singleton";\n',
    });
    expectRefused(v, "src/app/x.ts", R_RAW);
  });
});

describe("tour 2 — appels masqués", () => {
  it.each([
    ["const { require: r } = module", `const { require: r } = module;\nexport const x = () => r("${INTERNAL}");\n`, R_LOADER],
    ["const { require } = module", `const { require } = module;\nexport const x = require;\n`, /`require` utilisé autrement|chargement de module détourné/],
    ["const { ['require']: r } = module", `const { ["require"]: r } = module;\nexport const x = r;\n`, R_LOADER],
    ["({ require: r } = module)", `let r: unknown;\n({ require: r } = module);\nexport const x = r;\n`, R_LOADER],
    ["const { eval: e } = globalThis", 'const { eval: e } = globalThis;\nexport const x = () => e("1");\n', R_EVAL],
    ["const { Function: F } = globalThis", 'const { Function: F } = globalThis;\nexport const x = () => new F("return 1");\n', R_EVAL],
    ["paramètre ({ require: r })", `export const f = ({ require: r }: { require: (s: string) => unknown }) => r("${INTERNAL}");\n`, R_LOADER],
    ["const { createRequire: c } = m", 'declare const m: { createRequire: unknown };\nconst { createRequire: c } = m;\nexport const x = c;\n', R_LOADER],
    ["(module as any).constructor._load", `export const x = () => (module as any).constructor._load("${INTERNAL}");\n`, R_LOADER],
    ["import de jiti", 'import createJiti from "jiti";\nexport const j = createJiti;\n', R_LOADER],
    ["import de tsx/esm/api", 'import { tsImport } from "tsx/esm/api";\nexport const t = tsImport;\n', R_LOADER],
  ])("%s : refusé", (_label, code, rule) => {
    expectRefused(check({ "src/lib/a.ts": code }), "src/lib/a.ts", rule);
  });

  it("déstructuration ordinaire : acceptée", () => {
    const v = check({ "src/lib/a.ts": "const { a, b: c } = { a: 1, b: 2 };\nexport const x = [a, c];\n" });
    expect(v, show(v)).toEqual([]);
  });
});

describe("tour 3 — next.config", () => {
  it("le next.config.ts du dépôt est accepté", () => {
    const v = check({ "next.config.ts": fs.readFileSync(path.join(REPO, "next.config.ts"), "utf8") });
    expect(v, show(v)).toEqual([]);
  });

  it.each([
    ["turbopack.resolveAlias", "next.config.ts", 'export default { turbopack: { resolveAlias: { "@/lib/x": "./src/server/auth/internal/screens-assign.ts" } } };\n', "resolveAlias"],
    ["webpack()", "next.config.mjs", "export default { webpack(config) { return config; } };\n", "webpack"],
    ["webpack: fonction", "next.config.js", "module.exports = { webpack: (c) => c };\n", "webpack"],
    ["conditionNames", "next.config.ts", 'const c = { conditionNames: ["production"] };\nexport default { turbopack: c };\n', "conditionNames"],
    ["resolveExtensions", "next.config.ts", 'export default { turbopack: { resolveExtensions: [".x", ".ts"] } };\n', "resolveExtensions"],
    ["experimental.turbo", "next.config.ts", "export default { experimental: { turbo: {} } };\n", "turbo"],
    ["affectation config.webpack", "next.config.ts", "const config: Record<string, unknown> = {};\nconfig.webpack = (c: unknown) => c;\nexport default config;\n", "webpack"],
    ["clé entre guillemets", "next.config.ts", 'export default { turbopack: { ["resolveAlias"]: {} } };\n', "resolveAlias"],
  ])("%s : refusé", (_label, file, code, key) => {
    expectRefused(check({ [file]: code }), file, new RegExp(`clé « ${key} » interdite`));
  });
});
