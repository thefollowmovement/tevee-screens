// T06c — QA : tentatives de contournement du verrou d'import
// (auth/internal, auth/repositories, base brute) défini dans eslint.config.mjs.
//
// Deux parties :
//  1. les contournements qui DOIVENT être refusés par le lint (rouges si trou) ;
//  2. les formes déjà bien bloquées et les imports légitimes (non-régression).
//
// Un chemin « détourné » n'est un vrai trou que s'il se résout réellement :
// la section 3 le prouve avec le résolveur de Vitest (même alias « @/ » que
// Next et TypeScript).
import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const eslint = new ESLint({ cwd: path.resolve(import.meta.dirname, "../../..") });
const BOUNDARY_RULES = new Set(["no-restricted-imports", "no-restricted-syntax"]);

/** Erreurs de la frontière d'import (règles restricted-*) pour un fichier. */
async function boundaryErrors(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.ruleId !== null && BOUNDARY_RULES.has(m.ruleId));
}

/** Toutes les erreurs (sévérité 2), toutes règles confondues. */
async function anyErrors(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.severity === 2);
}

const INTERNAL = "@/server/auth/internal/screens-assign";

// ---------------------------------------------------------------------------
// 1. Contournements qui doivent échouer au lint
// ---------------------------------------------------------------------------

describe("QA T06c — chemins détournés (// , /./ , x/../) : refusés", () => {
  // TypeScript, Vitest et les bundlers normalisent ces chemins vers le module
  // interdit (voir section 3) ; le motif gitignore ne les reconnaît pas.
  it.each([
    ["internal, double barre", `export * from "@/server/auth//internal/screens-assign";\n`],
    ["internal, /.//", `export * from "@/server/auth/.//internal/screens-assign";\n`],
    ["repositories, double barre", `export { assignInTx } from "@/server/auth//repositories/screens";\n`],
    ["db/client, double barre", `export * from "@/server/db//client";\n`],
    ["db/client, /./", `export * from "@/server/db/./client";\n`],
    ["db/unsafe-system, /./", `export * from "@/server/db/./unsafe-system";\n`],
    ["db/client, schema/../", `export * from "@/server/db/schema/../client";\n`],
    ["db/client relatif, /./", `export * from "../../server/db/./client";\n`],
    ["import() db/client, /./", `export const x = () => import("@/server/db/./client");\n`],
    ["import() db/unsafe-system, schema/../", `export const x = () => import("@/server/db/schema/../unsafe-system");\n`],
  ])("%s", async (_label, code) => {
    for (const file of ["src/app/admin/page.tsx", "src/lib/x.ts"]) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur de lint`).toBeGreaterThan(0);
    }
  }, 60_000);
});

describe("QA T06c — import() avec chaînes constantes découpées : refusé", () => {
  // Pas un chemin « entièrement calculé » : les bundlers évaluent la
  // concaténation de constantes et résolvent exactement le module.
  it.each([
    ["concaténation", `export const x = () => import("@/server/auth/" + "internal/screens-assign");\n`],
    ["gabarit coupé avant internal", 'export const x = () => import(`@/server/auth/${""}internal/screens-assign`);\n'],
    ["gabarit coupé dans auth", 'export const x = () => import(`@/server/au${"th"}/internal/screens-assign`);\n'],
    ["concaténation repositories", `export const x = () => import("@/server/auth/" + "repositories/screens");\n`],
    ["concaténation db/client", `export const x = () => import("@/server/db/" + "client");\n`],
  ])("%s", async (_label, code) => {
    for (const file of ["src/app/admin/page.tsx", "src/lib/x.ts"]) {
      expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur de lint`).toBeGreaterThan(0);
    }
  }, 60_000);
});

describe("QA T06c — blanchiment par un fichier « test-utils » / « test-fixtures » hors des zones autorisées", () => {
  // Ces fichiers sont exemptés de toute frontière ; rien n'interdit ensuite à
  // une page de les importer. La chaîne réexport + import doit échouer quelque
  // part (dans l'utilitaire OU dans la page).
  it.each([
    ["src/app/admin/test-utils.ts", "./test-utils"],
    ["src/app/admin/test-utils/index.ts", "./test-utils"],
    ["src/app/admin/test-fixtures.ts", "./test-fixtures"],
  ])("%s réexporte l'attribution sans Xibo, la page l'importe", async (helper, spec) => {
    const helperErrors = await boundaryErrors(helper, `export { assignScreenWithoutXiboJob } from "${INTERNAL}";\n`);
    const pageErrors = await boundaryErrors(
      "src/app/admin/page.tsx",
      `import { assignScreenWithoutXiboJob } from "${spec}";\nexport const f = assignScreenWithoutXiboJob;\n`,
    );
    expect(helperErrors.length + pageErrors.length, "la chaîne passe le lint").toBeGreaterThan(0);
  }, 60_000);

  it("src/lib/test-utils.ts réexporte assignInTx et la base brute, un module lib l'importe", async () => {
    const helperErrors = await boundaryErrors(
      "src/lib/test-utils.ts",
      'export { assignInTx } from "@/server/auth/repositories/screens";\nexport { getSystemDatabase } from "@/server/db/unsafe-system";\n',
    );
    const userErrors = await boundaryErrors(
      "src/lib/screens.ts",
      'import { assignInTx, getSystemDatabase } from "@/lib/test-utils";\nexport const x = [assignInTx, getSystemDatabase];\n',
    );
    expect(helperErrors.length + userErrors.length, "la chaîne passe le lint").toBeGreaterThan(0);
  }, 60_000);
});

describe("QA T06c — extensions non couvertes par les zones", () => {
  it("un fichier .cts de src/app réexporte le module interne : refusé", async () => {
    const code = `export * from "${INTERNAL}";\n`;
    expect((await boundaryErrors("src/app/admin/x.cts", code)).length).toBeGreaterThan(0);
  }, 30_000);

  it("un fichier .cjs qui fait require du module interne échoue au lint (aujourd'hui grâce à no-require-imports seulement)", async () => {
    const code = 'module.exports = require("../../server/auth/internal/screens-assign");\n';
    expect((await anyErrors("src/lib/x.cjs", code)).length).toBeGreaterThan(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2. Formes bien bloquées et imports légitimes (non-régression)
// ---------------------------------------------------------------------------

describe("QA T06c — formes bloquées", () => {
  it.each([
    ["export *", "src/lib/a.ts", `export * from "${INTERNAL}";\n`],
    ["export * as", "src/lib/a.ts", `export * as m from "${INTERNAL}";\n`],
    ["export { default as x }", "src/lib/a.ts", `export { default as x } from "${INTERNAL}";\n`],
    ["import type", "src/app/a.ts", `import type { AccessContext } from "${INTERNAL}";\nexport type X = AccessContext;\n`],
    ["import { type X }", "src/app/a.ts", `import { type AccessContext } from "${INTERNAL}";\nexport type X = AccessContext;\n`],
    ["chemin index", "src/app/a.ts", 'import * as m from "@/server/auth/internal/index";\nexport const x = m;\n'],
    ["import() chemin index", "src/app/a.ts", 'export const x = () => import("@/server/auth/internal/index");\n'],
    ["majuscules (import statique)", "src/app/a.ts", 'import * as m from "@/server/Auth/Internal/screens-assign";\nexport const x = m;\n'],
    ["chemin depuis src/", "src/app/a.ts", 'export * from "src/server/auth/internal/screens-assign";\n'],
    ["import m = require()", "src/lib/a.ts", `import m = require("${INTERNAL}");\nexport const x = m;\n`],
    ["import() entre parenthèses", "src/app/a.ts", `export const x = () => import(("${INTERNAL}"));\n`],
    ["import() avec options", "src/app/a.ts", `export const x = () => import("${INTERNAL}", {});\n`],
    ["fichier .tsx", "src/app/a.tsx", `export * from "${INTERNAL}";\n`],
    ["fichier .mts", "src/app/a.mts", `export * from "${INTERNAL}";\n`],
    ["fichier .jsx", "src/lib/a.jsx", 'export * from "../server/auth/internal/screens-assign";\n'],
    ["fichier .mjs", "src/lib/a.mjs", 'export * from "../server/auth/internal/screens-assign";\n'],
    ["require dans un .js", "src/lib/a.js", 'module.exports = require("../server/auth/internal/screens-assign");\n'],
    ["test-utils.mts (pas exempté)", "src/app/test-utils.mts", `export * from "${INTERNAL}";\n`],
    ["dossier screens ailleurs : src/app/screens", "src/app/screens/x.ts", `export * from "${INTERNAL}";\n`],
    ["dossier screens ailleurs : src/lib/server/screens", "src/lib/server/screens/x.ts", `export * from "${INTERNAL}";\n`],
    ["fichier src/server/screens.ts", "src/server/screens.ts", `export * from "${INTERNAL}";\n`],
    ["dossier src/server/screens-x", "src/server/screens-x/x.ts", `export * from "${INTERNAL}";\n`],
    ["dossier worker ailleurs : src/app/worker", "src/app/worker/x.ts", `export * from "${INTERNAL}";\n`],
    ["dossier auth ailleurs : src/lib/server/auth", "src/lib/server/auth/x.ts", `export * from "${INTERNAL}";\n`],
    ["repositories via auth/./", "src/server/screens/x.ts", 'export * from "@/server/auth/./repositories/screens";\n'],
    ["repositories via internal/../", "src/server/screens/x.ts", 'export * from "../auth/internal/../repositories/screens";\n'],
    ["db/../db/client", "src/app/a.ts", 'export * from "@/server/db/../db/client";\n'],
    ["@/server//db/client", "src/app/a.ts", 'export * from "@/server//db/client";\n'],
    ["pilote pglite, sous-chemin", "src/app/a.ts", 'export * from "@electric-sql/pglite/vector";\n'],
    ["import() pilote postgres, sous-chemin", "src/app/a.ts", 'export const x = () => import("postgres/cf/src/index.js");\n'],
  ])("%s (%s)", async (_label, file, code) => {
    expect((await boundaryErrors(file, code)).length, `${file} : aucune erreur de lint`).toBeGreaterThan(0);
  }, 30_000);
});

describe("QA T06c — imports légitimes", () => {
  it.each([
    ["src/app/a.ts", 'export { getDataAccess } from "@/server/auth";\n'],
    ["src/app/a.ts", 'export { assignScreen, unassignScreen } from "@/server/screens/assignment";\n'],
    ["src/app/a.ts", 'export * from "@/lib/internal-links";\n'],
    ["src/app/a.ts", 'export * from "@/lib/oauth/internal";\n'],
    ["src/app/a.ts", 'export * from "@/lib/db/clients";\n'],
    ["src/app/a.ts", 'export const x = () => import("@/server/db/schema");\n'],
    ["src/server/screens/x.ts", `export * from "${INTERNAL}";\n`],
    ["src/worker/jobs/x.ts", `export * from "${INTERNAL}";\n`],
    ["src/server/auth/x.ts", 'export * from "./repositories/screens";\n'],
    ["src/worker/x.ts", 'export * from "@/server/db/unsafe-system";\n'],
  ])("%s : %s", async (file, code) => {
    expect(await boundaryErrors(file, code), file).toEqual([]);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3. Preuve que les chemins détournés se résolvent vraiment
// ---------------------------------------------------------------------------

describe("QA T06c — les chemins détournés se résolvent vers le module interdit", () => {
  it("auth//repositories, db/./client et db/schema/../client chargent les vrais modules", async () => {
    // T06f : le module interne n'existe plus (fonction déplacée dans
    // src/test-utils/) ; la preuve « // se résout » porte sur un autre module
    // protégé qui existe, les dépôts de la garde.
    const internal = await import("@/server/auth//repositories/screens");
    expect(typeof internal.assignInTx).toBe("function");
    const viaDot = await import("@/server/db/./client");
    const viaParent = await import("@/server/db/schema/../client");
    const direct = await import("@/server/db/client");
    expect(viaDot).toBe(direct);
    expect(viaParent).toBe(direct);
  }, 30_000);
});
