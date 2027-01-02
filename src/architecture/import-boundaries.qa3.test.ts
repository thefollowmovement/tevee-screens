// T06d tour 3 — Tests QA du verrou d'import : next.config.ts.
//
// Chaque contournement « bloquant » ci-dessous a été prouvé dans le vrai dépôt
// par `next build` (Turbopack, Next 16.4.6) : une route `src/app/qa-*/route.ts`
// renvoie « function » (module interne chargé) alors que le leurre que voit
// TypeScript exporte une chaîne, et `import-boundaries.test.ts` reste vert.
//   - `turbopack.rules` avec un chargeur maison qui réécrit les chemins d'import ;
//   - `turbopack.rules` avec `as: "*.js"` : un fichier « non-code » (.yaml) exécuté ;
//   - clé calculée `["resolve" + "Alias"]` dans next.config.ts lui-même.
// Les cas documentés comme limites (configuration importée d'un autre fichier,
// plugin `withX(config)`) sont aussi prouvés, mais notés en `it.todo`.
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const INTERNAL_FROM_ROOT = "./src/server/auth/internal/screens-assign.ts";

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
  "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", private: true, type: "module" }),
  "src/server/auth/index.ts": "export const getDataAccess = () => ({});\n",
  "src/server/auth/internal/screens-assign.ts": "export const assignScreenWithoutXiboJob = () => 1;\n",
  "src/lib/inoffensif.ts": 'export const assignScreenWithoutXiboJob = "inoffensif";\n',
  "src/app/page.tsx": 'import { getDataAccess } from "@/server/auth";\nexport default function P() { void getDataAccess; return null; }\n',
};

const ROUTE = (spec: string) =>
  `import { assignScreenWithoutXiboJob } from "${spec}";\nexport function GET() { return new Response(typeof assignScreenWithoutXiboJob); }\n`;

/** next.config.ts du dépôt, avec des règles Turbopack ajoutées. */
const nextConfigWithRules = (extraRules: string) => `import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["@electric-sql/pglite"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
${extraRules}
    },
  },
};

export default nextConfig;
`;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function check(extra: Record<string, string> = {}): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t06d-qa3-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return checkImportBoundaries(root, { testInclude, builtinModules });
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;

function expectSomeViolation(v: readonly Violation[], why: string) {
  expect(v.length, `${why} : le module interne est chargé par next build, le verrou doit refuser${show(v)}`).toBeGreaterThan(0);
}

describe("QA T06d tour 3 — sanity", () => {
  it("le next.config.ts actuel du dépôt (règle CSS Tailwind) est accepté", () => {
    const v = check({ "next.config.ts": fs.readFileSync(path.join(REPO, "next.config.ts"), "utf8") });
    expect(v, show(v)).toEqual([]);
  });
});

describe("QA T06d tour 3 — next.config.ts : contournements prouvés (bloquants)", () => {
  it("turbopack.rules : chargeur maison qui réécrit « @/lib/inoffensif » en module interne", () => {
    const v = check({
      "next.config.ts": nextConfigWithRules('      "*.qa.ts": {\n        loaders: ["./scripts/qa-loader.cjs"],\n      },'),
      "scripts/qa-loader.cjs":
        'module.exports = function (source) {\n  return source.split("@/lib/inoffensif").join("@/server/auth/internal/screens-assign");\n};\n',
      "src/app/qa/relais.qa.ts": 'export { assignScreenWithoutXiboJob } from "@/lib/inoffensif";\n',
      "src/app/qa/route.ts": ROUTE("./relais.qa"),
    });
    expectSomeViolation(v, "turbopack.rules + chargeur maison");
  });

  it("turbopack.rules avec as: \"*.js\" : un .yaml de docs/ exécuté comme du code", () => {
    const v = check({
      "next.config.ts": nextConfigWithRules(
        '      "*.yaml": {\n        loaders: ["./scripts/qa-identity.cjs"],\n        as: "*.js",\n      },',
      ),
      "scripts/qa-identity.cjs": "module.exports = function (source) { return source; };\n",
      "docs/relais.yaml": 'export { assignScreenWithoutXiboJob } from "../src/server/auth/internal/screens-assign";\n',
      "src/app/qa/route.ts": `// @ts-expect-error -- module YAML\n${ROUTE("../../../docs/relais.yaml")}`,
    });
    expectSomeViolation(v, "turbopack.rules as *.js sur .yaml");
  });

  it("clé calculée [\"resolve\" + \"Alias\"] dans next.config.ts lui-même", () => {
    const v = check({
      "next.config.ts": `const nextConfig = {\n  turbopack: {\n    ["resolve" + "Alias"]: { "@/lib/inoffensif": "${INTERNAL_FROM_ROOT}" },\n  },\n};\nexport default nextConfig;\n`,
      "src/app/qa/route.ts": ROUTE("@/lib/inoffensif"),
    });
    expectSomeViolation(v, "clé calculée resolveAlias");
  });
});

describe("QA T06d tour 3 — next.config.ts : limites documentées, prouvées par build (backlog)", () => {
  it.todo("next.config.ts qui étale un JSON importé ({ ...qaTurbo } avec resolveAlias) : module interne chargé");
  it.todo("plugin withQa(config) dans un fichier racine qui ajoute turbopack[\"resolve\" + \"Alias\"] : module interne chargé");
});
