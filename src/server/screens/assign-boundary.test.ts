// L'attribution sans tâche de préparation Xibo n'est plus exposée par la garde
// (module interne src/server/auth/internal/screens-assign.ts). L'interface
// (src/app/) doit passer par assignScreen / unassignScreen. On vérifie que les
// règles ESLint bloquent l'import du module interne et toute écriture de
// `screens.assign`.
import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import type { Database } from "@/server/db";

const eslint = new ESLint({ cwd: path.resolve(import.meta.dirname, "../../..") });

async function restrictedSyntaxErrors(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.ruleId === "no-restricted-syntax");
}

describe("screens.assign interdit dans l'interface", () => {
  it.each([
    "export const f = (data, ctx) => data.screens.assign(ctx, 'id', null);\n",
    "export const f = ({ screens }, ctx) => screens.assign(ctx, 'id', null);\n",
    "export const f = (data) => data.screens.assign;\n",
    "export const f = (data, ctx) => data.screens?.assign(ctx, 'id', null);\n",
    "export const f = (data, ctx) => data.screens['assign'](ctx, 'id', null);\n",
    "export const f = (data, ctx) => data['screens']['assign'](ctx, 'id', null);\n",
    "export const f = (data, ctx) => { const { assign } = data.screens; return assign(ctx, 'id', null); };\n",
    "export const f = (data, ctx) => { const { assign: a } = data.screens; return a(ctx, 'id', null); };\n",
    "export const f = (data, ctx) => { const { ['assign']: a } = data['screens']; return a(ctx, 'id', null); };\n",
    "export const f = (data, ctx) => { const { screens: { assign } } = data; return assign(ctx, 'id', null); };\n",
    "export const f = ({ screens: { assign: a } }, ctx) => a(ctx, 'id', null);\n",
    "export const f = (data, ctx) => { let a; ({ assign: a } = data.screens); return a(ctx, 'id', null); };\n",
  ])("refusé dans src/app : %s", async (code) => {
    expect(await restrictedSyntaxErrors("src/app/admin/actions.ts", code)).toHaveLength(1);
  }, 30_000);

  it("autorisé : assignScreen, Object.assign, les tests et le code serveur", async () => {
    const ok =
      "export const f = (data, ctx) => { const { assign } = Object; const { assignWithXiboJob } = data.screens; return [assignWithXiboJob, assign({}, {}), data.media.assign, data.screens.assignWithXiboJob]; };\n";
    expect(await restrictedSyntaxErrors("src/app/admin/actions.ts", ok)).toEqual([]);
    const direct = "export const f = (data, ctx) => data.screens.assign(ctx, 'id', null);\n";
    for (const file of ["src/components/admin/actions.test.ts", "src/server/screens/x.ts", "src/worker/x.ts"]) {
      expect(await restrictedSyntaxErrors(file, direct)).toEqual([]);
    }
  }, 30_000);

  it.each([
    'import { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n',
    'import * as internal from "../../server/auth/internal/screens-assign";\nexport const f = internal;\n',
  ])("import du module interne refusé dans src/app : %s", async (code) => {
    const [result] = await eslint.lintText(code, { filePath: "src/app/admin/actions.ts" });
    const found = (result?.messages ?? []).filter((m) => m.ruleId === "no-restricted-imports");
    expect(found).toHaveLength(1);
  }, 30_000);

  it("l'import du module interne reste permis aux tests, au worker et au code serveur", async () => {
    const code =
      'import { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n';
    for (const file of ["src/components/admin/actions.test.ts", "src/server/screens/x.ts", "src/worker/x.ts"]) {
      const [result] = await eslint.lintText(code, { filePath: file });
      expect((result?.messages ?? []).filter((m) => m.ruleId === "no-restricted-imports")).toEqual([]);
    }
  }, 30_000);
});

// T06c : frontière inversée. Le module interne (`auth/internal*`) n'est
// importable que depuis src/server/auth, src/server/screens, le worker et les
// tests ; les dépôts (`auth/repositories*`, ex. `assignInTx`) seulement depuis
// src/server/auth et les tests. Import statique, réexport, `import()` et
// `require()` sont tous couverts.
const BOUNDARY_RULES = new Set(["no-restricted-imports", "no-restricted-syntax"]);

async function boundaryErrors(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.ruleId !== null && BOUNDARY_RULES.has(m.ruleId));
}

const INTERNAL_IMPORTS: [string, string][] = [
  ["import @/", 'import { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n'],
  ["import avec extension", 'import { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign.ts";\nexport const f = assignScreenWithoutXiboJob;\n'],
  ["import du dossier", 'import * as m from "@/server/auth/internal";\nexport const f = m;\n'],
  ["import relatif", 'import { assignScreenWithoutXiboJob } from "../../server/auth/internal/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n'],
  ["réexport renommé", 'export { assignScreenWithoutXiboJob as assignQuick } from "@/server/auth/internal/screens-assign";\n'],
  ["réexport global", 'export * from "../auth/internal/screens-assign";\n'],
  ["import() @/", 'export async function f() { return (await import("@/server/auth/internal/screens-assign")).assignScreenWithoutXiboJob; }\n'],
  ["import() relatif avec extension", 'export async function f() { return (await import("../../server/auth/internal/screens-assign.ts")).assignScreenWithoutXiboJob; }\n'],
  ["import() gabarit sans expression", 'export async function f() { return import(`@/server/auth/internal/screens-assign`); }\n'],
  ["require gabarit sans expression", 'export const f = () => require(`@/server/auth/internal/screens-assign`);\n'],
  ["require", 'export const f = () => require("@/server/auth/internal/screens-assign");\n'],
];

describe("T06c — module interne de la garde : interdit hors zones autorisées", () => {
  const refused = [
    "src/app/admin/actions.ts",
    "src/actions/admin.ts",
    "src/lib/screens.ts",
    "src/server/admin/screens.ts",
    "src/server/xibo/x.ts",
    "src/server/db/x.ts",
    "src/components/ecran.tsx",
  ];
  it.each(INTERNAL_IMPORTS)("%s : refusé", async (_label, code) => {
    for (const file of refused) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur`).toBeGreaterThan(0);
    }
  }, 120_000);

  const allowed = [
    "src/server/auth/x.ts",
    "src/server/auth/repositories/x.ts",
    "src/server/screens/x.ts",
    "src/server/screens/sous-dossier/x.ts",
    "src/worker/x.ts",
    "src/worker/jobs/x.ts",
    "src/components/admin/actions.test.ts",
    "src/lib/screens.test.tsx",
    "src/worker/test-utils.ts",
    "src/test-utils/x.ts",
    "src/server/xibo/test-fixtures.ts",
  ];
  it.each(INTERNAL_IMPORTS)("%s : autorisé dans la garde, src/server/screens, le worker et les tests", async (_label, code) => {
    for (const file of allowed) {
      expect(await boundaryErrors(file, code), file).toEqual([]);
    }
  }, 120_000);
});

const REPOSITORY_IMPORTS: [string, string][] = [
  ["import @/", 'import { assignInTx } from "@/server/auth/repositories/screens";\nexport const f = assignInTx;\n'],
  ["import relatif", 'import { assignInTx } from "../auth/repositories/screens";\nexport const f = assignInTx;\n'],
  ["import du dossier", 'import * as r from "@/server/auth/repositories";\nexport const f = r;\n'],
  ["réexport renommé", 'export { assignInTx as assign } from "@/server/auth/repositories/screens.ts";\n'],
  ["import()", 'export async function f() { return (await import("@/server/auth/repositories/screens")).assignInTx; }\n'],
];

describe("T06c — dépôts de la garde (assignInTx…) : réservés à la garde et aux tests", () => {
  it.each(REPOSITORY_IMPORTS)("%s : refusé hors de src/server/auth, worker et src/server/screens compris", async (_label, code) => {
    for (const file of ["src/app/x.ts", "src/lib/x.ts", "src/server/screens/x.ts", "src/worker/x.ts", "src/server/db/x.ts"]) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur`).toBeGreaterThan(0);
    }
  }, 120_000);

  it.each(REPOSITORY_IMPORTS)("%s : autorisé dans la garde et les tests", async (_label, code) => {
    for (const file of ["src/server/auth/x.ts", "src/server/auth/internal/x.ts", "src/worker/x.test.ts", "src/components/x.test.tsx"]) {
      expect(await boundaryErrors(file, code), file).toEqual([]);
    }
  }, 120_000);
});

describe("T06c — imports légitimes toujours permis", () => {
  it("l'interface importe la garde, le schéma et assignScreen ; un client voisin reste importable", async () => {
    const app =
      'import { getDataAccess, type Screen } from "@/server/auth";\nimport { schema } from "@/server/db";\nimport { assignScreen } from "@/server/screens/assignment";\nexport const x = [getDataAccess, schema, assignScreen];\nexport type S = Screen;\nexport const g = () => import("@/server/auth");\n';
    for (const file of ["src/app/admin/actions.ts", "src/lib/x.ts", "src/server/admin/x.ts"]) {
      expect(await boundaryErrors(file, app), file).toEqual([]);
    }
    const xibo = 'import { xibo } from "./client";\nexport const x = xibo;\nexport const g = () => import("./client");\n';
    expect(await boundaryErrors("src/server/xibo/x.ts", xibo)).toEqual([]);
  }, 60_000);
});

// T06c, tour 2 : une preuve de refus et une preuve d'autorisation par point.
describe("T06c tour 2 — chemins non normalisés refusés partout hors tests", () => {
  const codes = [
    'export * from "@/server/auth//internal/screens-assign";\n',
    'export * from "@/server/auth/.//internal/screens-assign";\n',
    'import * as m from "./a//b";\nexport const x = m;\n',
    'import x = require("../lib/x/../y");\nexport const y = x;\n',
    'export const x = () => import("@/server/auth//internal/screens-assign");\n',
    'export const x = () => require("./a/./b");\n',
    'export * from "./a/.";\n',
  ];
  const files = ["src/app/x.ts", "src/server/auth/x.ts", "src/server/screens/x.ts", "src/worker/x.ts", "scripts/x.ts", "mock-xibo/x.ts", "x.config.ts"];
  it.each(codes)("refusé : %s", async (code) => {
    for (const file of files) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur`).toBeGreaterThan(0);
    }
  }, 120_000);

  it("autorisé : les mêmes chemins dans un test ; ./ et ../ en tête, ./internal hors de auth", async () => {
    for (const code of codes) {
      expect(await boundaryErrors("src/components/x.test.ts", code)).toEqual([]);
    }
    const ok =
      'import { a } from "./internal";\nimport { b } from "../../lib/x";\nimport { c } from "../..";\nimport { d } from ".";\nexport * from "../internal/x";\nexport const x = [a, b, c, d, () => import("../y"), () => import("./internal/z")];\n';
    for (const file of ["src/lib/x/y.ts", "src/server/xibo/x.ts", "src/server/auth/x.ts", "scripts/x.ts"]) {
      expect(await boundaryErrors(file, ok), file).toEqual([]);
    }
  }, 60_000);
});

describe("T06c tour 2 — import() / require() avec un chemin calculé refusés hors tests", () => {
  const codes = [
    "export const x = (n: string) => import(n);\n",
    'export const x = () => import("@/server/auth/" + "internal/screens-assign");\n',
    'export const x = () => import(`@/server/auth/${""}internal/screens-assign`);\n',
    "export const x = (n: string) => require(n);\n",
    'export const x = () => require("./a" + "b");\n',
  ];
  it.each(codes)("refusé : %s", async (code) => {
    for (const file of ["src/app/x.ts", "src/lib/x.ts", "src/server/auth/x.ts", "src/worker/x.ts", "scripts/x.ts"]) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur`).toBeGreaterThan(0);
    }
  }, 120_000);

  it("gabarit sans expression : soumis aux familles (refusé vers auth/internal, permis ailleurs)", async () => {
    const internal = "export const x = () => require(`@/server/auth/internal/screens-assign`);\n";
    expect((await boundaryErrors("src/app/x.ts", internal)).length).toBeGreaterThan(0);
    expect(await boundaryErrors("src/worker/x.ts", internal)).toEqual([]);
    const ok = "export const x = () => [import(`./y`), import(`@/server/auth`)];\n";
    expect(await boundaryErrors("src/app/x.ts", ok)).toEqual([]);
  }, 60_000);

  it("autorisé dans un test", async () => {
    for (const code of codes) {
      expect(await boundaryErrors("src/lib/x.test.ts", code)).toEqual([]);
    }
  }, 60_000);
});

describe("T06c tour 2 — le code de l'application n'importe pas un fichier de test (relais)", () => {
  const codes = [
    'import { assignScreenWithoutXiboJob } from "./test-utils";\nexport const f = assignScreenWithoutXiboJob;\n',
    'export * from "@/lib/test-fixtures";\n',
    'export * from "./test-utils/index";\n',
    'export * from "./x.test";\n',
    'export * from "../a.test.ts";\n',
    'export const x = () => import("./test-utils");\n',
  ];
  it.each(codes)("refusé : %s", async (code) => {
    for (const file of ["src/app/admin/page.tsx", "src/lib/x.ts", "src/server/auth/x.ts", "src/server/screens/x.ts", "src/worker/x.ts"]) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur`).toBeGreaterThan(0);
    }
  }, 120_000);

  it("autorisé : un test importe un utilitaire de test ; un module au nom proche reste importable", async () => {
    for (const code of codes) {
      expect(await boundaryErrors("src/components/admin/page.test.tsx", code)).toEqual([]);
      expect(await boundaryErrors("src/worker/test-utils.ts", code)).toEqual([]);
    }
    const ok = 'export * from "@/lib/contest";\nexport * from "./testing";\nexport * from "./latest.x";\n';
    expect(await boundaryErrors("src/app/admin/page.tsx", ok)).toEqual([]);
  }, 60_000);
});

describe("T06c tour 2 — scripts/, mock-xibo/ et racine : ni module interne ni dépôts", () => {
  it.each([
    ["scripts/relay.ts", 'export * from "../src/server/auth/internal/screens-assign";\n'],
    ["scripts/relay.ts", 'export { assignInTx } from "../src/server/auth/repositories/screens";\n'],
    ["mock-xibo/relay.ts", 'export * from "@/server/auth/internal/screens-assign";\n'],
    ["mock-xibo/relay.ts", 'export const x = () => import("../src/server/auth/repositories/screens");\n'],
    ["relay.config.mts", 'export * from "./src/server/auth/internal/screens-assign";\n'],
  ])("refusé dans %s : %s", async (file, code) => {
    expect((await boundaryErrors(file, code)).length).toBeGreaterThan(0);
  }, 60_000);

  it("autorisé : la base brute dans scripts/, le module interne dans un test de mock-xibo", async () => {
    const raw = 'import { createDatabase } from "../src/server/db/unsafe-system";\nexport const x = createDatabase;\n';
    expect(await boundaryErrors("scripts/seed.ts", raw)).toEqual([]);
    const internal = 'export * from "../src/server/auth/internal/screens-assign";\n';
    expect(await boundaryErrors("mock-xibo/x.test.ts", internal)).toEqual([]);
  }, 60_000);
});

describe("T06c tour 2 — extensions .cts et .cjs couvertes par les frontières", () => {
  it("refusé par la frontière elle-même (pas seulement no-require-imports)", async () => {
    expect((await boundaryErrors("src/app/admin/x.cts", 'export * from "@/server/auth/internal/screens-assign";\n')).length).toBeGreaterThan(0);
    const cjs = 'module.exports = require("../server/auth/internal/screens-assign");\n';
    expect((await boundaryErrors("src/lib/x.cjs", cjs)).length).toBeGreaterThan(0);
  }, 60_000);

  it("autorisé dans les zones permises", async () => {
    expect(await boundaryErrors("src/worker/x.cts", 'export * from "@/server/auth/internal/screens-assign";\n')).toEqual([]);
    expect(await boundaryErrors("src/lib/x.cjs", 'module.exports = require("./y");\n')).toEqual([]);
  }, 60_000);
});

describe("T06c tour 2 — fichiers index de src/server/screens et du worker : pas de module interne", () => {
  it.each(["src/server/screens/index.ts", "src/server/screens/sous/index.tsx", "src/worker/index.ts", "src/worker/jobs/index.ts"])(
    "refusé dans %s",
    async (file) => {
      for (const code of [
        'export * from "@/server/auth/internal/screens-assign";\n',
        'export { assignScreenWithoutXiboJob as a } from "../auth/internal/screens-assign";\n',
        'export const x = () => import("@/server/auth/internal/screens-assign");\n',
      ]) {
        expect((await boundaryErrors(file, code)).length, code).toBeGreaterThan(0);
      }
    },
    60_000,
  );

  it("autorisé : un autre fichier de src/server/screens ; le worker garde la base brute dans son index", async () => {
    expect(await boundaryErrors("src/server/screens/x.ts", 'export * from "@/server/auth/internal/screens-assign";\n')).toEqual([]);
    expect(await boundaryErrors("src/worker/index.ts", 'export * from "@/server/db/unsafe-system";\n')).toEqual([]);
  }, 60_000);
});

// T06c, tour 3 : une preuve de refus et une preuve d'autorisation par point.
describe("T06c tour 3 — segment « .. » après un segment qui commence par un point", () => {
  it.each([
    'export * from "@/server/db/.x/../client";\n',
    'export * from "@/server/db/.../../unsafe-system";\n',
    'export * from "@/server/auth/.x/../internal/screens-assign";\n',
    'export * from "./.x/../y";\n',
    'export * from "../a/../b";\n',
    'export const x = () => import("@/server/auth/.../../auth/internal/screens-assign");\n',
    'export const x = () => require("./a/.b/../c");\n',
  ])("refusé partout hors tests : %s", async (code) => {
    for (const file of ["src/app/x.ts", "src/server/auth/x.ts", "src/worker/x.ts", "scripts/x.ts", "lib/x.ts"]) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur`).toBeGreaterThan(0);
    }
    expect(await boundaryErrors("src/components/x.test.ts", code)).toEqual([]);
  }, 60_000);

  it("autorisé : la suite de ./ et ../ en tête, « .. », « . », dossiers cachés, noms à points", async () => {
    const ok =
      'export * from "../../x";\nexport * from "./../x";\nexport * from "..";\nexport * from ".";\nexport * from "../..";\nexport * from "./..";\nexport * from "./.well-known/route";\nexport * from "../.x/y";\nexport * from "./...";\nexport * from "chart.js";\nexport const z = () => import("../../../y");\n';
    for (const file of ["src/app/a/b/x.ts", "src/server/xibo/x.ts", "scripts/x.ts", "lib/x.ts"]) {
      expect(await boundaryErrors(file, ok), file).toEqual([]);
    }
  }, 60_000);
});

describe("T06c tour 3 — zone par défaut : tout dossier du dépôt hors des zones connues", () => {
  it.each([
    ["lib/relay.ts", 'export * from "../src/server/auth/internal/screens-assign";\n'],
    ["e2e/relay.ts", 'export { assignInTx } from "../src/server/auth/repositories/screens";\n'],
    ["lib/relay.ts", 'export * from "../src/server/db/unsafe-system";\n'],
    ["docs/exemples/x.mjs", 'export * from "../../src/server/db/client";\n'],
    ["e2e/parcours.spec.ts", 'export * from "../src/worker/test-utils";\n'],
    ["lib/x.ts", "export const x = (n: string) => import(n);\n"],
  ])("refusé dans %s : %s", async (file, code) => {
    expect((await boundaryErrors(file, code)).length).toBeGreaterThan(0);
  }, 60_000);

  it("autorisé : un spec Playwright et les fichiers de configuration habituels", async () => {
    const cases: [string, string][] = [
      ["e2e/connexion.spec.ts", 'import { test, expect } from "@playwright/test";\ntest("x", async ({ page }) => { await page.goto("/"); expect(1).toBe(1); });\n'],
      ["playwright.config.ts", 'import { defineConfig } from "@playwright/test";\nexport default defineConfig({ testDir: "./e2e" });\n'],
      ["drizzle.config.ts", 'import { defineConfig } from "drizzle-kit";\nexport default defineConfig({ schema: "./src/server/db/schema.ts", dialect: "postgresql" });\n'],
      ["next.config.ts", 'import type { NextConfig } from "next";\nconst c: NextConfig = {};\nexport default c;\n'],
      ["vitest.config.mts", 'import { defineConfig } from "vitest/config";\nexport default defineConfig({ resolve: { alias: { "server-only": "./src/test-utils/server-only-vide.ts" } } });\n'],
      ["scripts/seed.ts", 'import { seed } from "@/server/db/seed";\nimport { getSystemDatabase } from "@/server/db/unsafe-system";\nexport const x = [seed, getSystemDatabase];\n'],
      ["mock-xibo/server.ts", 'import { createServer } from "node:http";\nexport const s = createServer;\n'],
      ["lib/x.ts", 'export { getDataAccess } from "../src/server/auth";\nexport const p = require.resolve("next");\n'],
    ];
    for (const [file, code] of cases) {
      expect(await boundaryErrors(file, code), file).toEqual([]);
    }
  }, 60_000);
});

describe("T06c tour 3 — `require` masqué ou indirect", () => {
  it.each([
    'export const x = () => require!("@/lib/x");\n',
    'export const x = () => (require satisfies NodeRequire)("@/lib/x");\n',
    'export const x = () => (require as any)("@/lib/x");\n',
    'export const x = () => (0, require)("@/lib/x");\n',
    'const r = require;\nexport const x = () => r("@/lib/x");\n',
    'export const x = () => require.call(null, "@/lib/x");\n',
    'export const x = () => require.apply(null, ["@/lib/x"]);\n',
    "export const x = () => [require][0]('@/lib/x');\n",
    "export const x = () => require['resolve']('@/lib/x');\n",
  ])("refusé hors tests : %s", async (code) => {
    for (const file of ["src/app/x.ts", "src/server/auth/x.ts", "scripts/x.ts", "lib/x.ts"]) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur`).toBeGreaterThan(0);
    }
    expect(await boundaryErrors("src/lib/x.test.ts", code)).toEqual([]);
  }, 60_000);

  it("autorisé : appel direct à chemin fixe, require.resolve, propriété ou clé nommée require", async () => {
    const ok =
      'export const a = () => require("@/lib/x");\nexport const b = () => require(`@/lib/y`);\nexport const c = () => require<unknown>("@/lib/z");\nexport const d = require.resolve("next");\nexport const e = (o: { require: () => void }) => o.require();\nexport const f = { require: true };\nexport class G { require = 1; require2() {} }\nexport interface H { require(): void; }\n';
    for (const file of ["src/app/x.ts", "scripts/x.ts", "lib/x.ts"]) {
      expect(await boundaryErrors(file, ok), file).toEqual([]);
    }
  }, 60_000);
});

describe("T06c tour 3 — fichiers de test exemptés = ceux que Vitest exécute", () => {
  const code = 'export * from "@/server/auth/internal/screens-assign";\nexport const x = (n: string) => import(n);\n';
  it("autorisé : mock-xibo/**/*.test.mts (inclus par Vitest)", async () => {
    expect(await boundaryErrors("mock-xibo/x.test.mts", code)).toEqual([]);
    expect(await boundaryErrors("mock-xibo/sous/x.test.mts", code)).toEqual([]);
  }, 30_000);

  it("refusé : un .test.mts / .test.js de src/ (Vitest ne l'exécute pas)", async () => {
    for (const file of ["src/app/x.test.mts", "src/lib/x.test.js", "src/lib/x.test.mjs", "lib/x.test.cts"]) {
      expect((await boundaryErrors(file, code)).length, file).toBeGreaterThan(0);
    }
  }, 30_000);
});

describe("screens.assign n'est plus exposé par la garde", () => {
  it("createDataAccess(...).screens n'a pas de méthode assign", () => {
    // Pas besoin de base : on ne fait qu'inspecter l'objet construit.
    const data = createDataAccess({} as Database);
    expect("assign" in data.screens).toBe(false);
    expect(typeof data.screens.assignWithXiboJob).toBe("function");
  });
});

// T06d : sous src/app et src/pages (routes publiées par Next), aucun fichier
// n'est exempté comme test, quel que soit son nom. Les assertions « autorisé
// dans un test » ci-dessus utilisent donc des tests hors de ces dossiers
// (src/components/…), et on vérifie ici que les mêmes noms dans src/app ou
// src/pages sont refusés.
describe("T06d — routes Next : un nom de test n'exempte de rien", () => {
  const codes = [
    'import { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n',
    'import { assignInTx } from "@/server/auth/repositories/screens";\nexport const f = assignInTx;\n',
    'import { getSystemDatabase } from "@/server/db/unsafe-system";\nexport const f = getSystemDatabase;\n',
    'export * from "@/test-utils/server-only-vide";\n',
  ];
  it.each(codes)("refusé : %s", async (code) => {
    for (const file of [
      "src/app/admin/actions.test.ts",
      "src/app/x.test.tsx",
      "src/app/admin/page.test.tsx",
      "src/app/test-utils/page.tsx",
      "src/app/test-fixtures.ts",
      "src/pages/api/test-utils.ts",
      "src/pages/x.test.ts",
    ]) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur`).toBeGreaterThan(0);
    }
  }, 120_000);
});
