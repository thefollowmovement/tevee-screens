// Le client Drizzle brut ne doit pas être importable par le code applicatif :
// on vérifie que la règle ESLint bloque bien ces imports hors de la garde.
import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const eslint = new ESLint({ cwd: path.resolve(import.meta.dirname, "../../..") });

async function restrictedImportErrors(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.ruleId === "no-restricted-imports");
}

describe("frontière d'import de la base", () => {
  it.each([
    'import { getSystemDatabase } from "@/server/db/unsafe-system";',
    'import { createDatabase } from "@/server/db/client";',
    'import { createDatabase } from "../server/db/unsafe-system";',
    'import { PGlite } from "@electric-sql/pglite";',
    'import postgres from "postgres";',
    'import { drizzle } from "drizzle-orm/pglite";',
  ])("refusé dans une page : %s", async (code) => {
    expect(await restrictedImportErrors("src/app/page-test.tsx", `${code}\nexport {};\n`)).toHaveLength(1);
  }, 30_000);

  // T06c : les imports dynamiques et les chemins avec extension sont couverts.
  it.each([
    'import { createDatabase } from "@/server/db/client.ts";\nexport const x = createDatabase;\n',
    'export const x = () => import("@/server/db/unsafe-system");\n',
    'export const x = () => import("../server/db/client.ts");\n',
    'export const x = () => import("postgres");\n',
    'export const x = () => import("@electric-sql/pglite");\n',
    'export const x = () => import("drizzle-orm/postgres-js/migrator");\n',
    'export const x = () => require("drizzle-orm/pglite");\n',
    // tour 2 : chemins non normalisés, chemin calculé, gabarit sans expression
    'export * from "@/server/db//unsafe-system";\n',
    'export * from "@/server/db/./client";\n',
    'export * from "@/server/db/schema/../client";\n',
    'export const x = () => import("@/server/db/" + "client");\n',
    "export const x = () => require(`@/server/db/unsafe-system`);\n",
    // tour 3 : segment « .. » après un segment à point, require masqué
    'export * from "@/server/db/.x/../client";\n',
    'export * from "@/server/db/.../../unsafe-system";\n',
    'export const x = () => (require as any)("@/server/db/unsafe-system");\n',
  ])("refusé dans une page et un module utilitaire (T06c) : %s", async (code) => {
    for (const file of ["src/app/page-test.tsx", "src/lib/x.ts", "src/server/screens/x.ts"]) {
      const [result] = await eslint.lintText(code, { filePath: file });
      const found = (result?.messages ?? []).filter(
        (m) => m.ruleId === "no-restricted-imports" || m.ruleId === "no-restricted-syntax",
      );
      expect(found.length, file).toBeGreaterThan(0);
    }
  }, 60_000);

  it("import dynamique autorisé : la garde, le module base, le worker et les tests (T06c)", async () => {
    const code = 'export const x = () => import("@/server/db/unsafe-system");\n';
    for (const file of ["src/server/auth/x.ts", "src/server/db/x.ts", "src/worker/x.ts", "src/components/x.test.ts", "scripts/x.ts"]) {
      const [result] = await eslint.lintText(code, { filePath: file });
      expect((result?.messages ?? []).filter((m) => m.ruleId === "no-restricted-syntax"), file).toEqual([]);
    }
    const ok = 'export const x = () => [import("@/server/db"), import("@/server/db/schema"), import("drizzle-orm")];\n';
    const [result] = await eslint.lintText(ok, { filePath: "src/app/page-test.tsx" });
    expect((result?.messages ?? []).filter((m) => m.ruleId === "no-restricted-syntax")).toEqual([]);
  }, 60_000);

  it("autorisé : la garde, le module base, le worker et les tests", async () => {
    const code = 'import { getSystemDatabase } from "@/server/db/unsafe-system";\nexport const x = getSystemDatabase;\n';
    for (const file of [
      "src/server/auth/repositories/x.ts",
      "src/worker/sync.ts",
      "src/server/db/autre.ts",
      "src/components/x.test.ts",
    ]) {
      expect(await restrictedImportErrors(file, code)).toEqual([]);
    }
  }, 30_000);

  it("zone par défaut (T06c tour 3) : un dossier racine hors zone ne relaie pas la base brute", async () => {
    for (const file of ["lib/relay.ts", "e2e/relay.ts"]) {
      for (const code of ['export * from "../src/server/db/unsafe-system";\n', 'export * from "postgres";\n']) {
        expect((await restrictedImportErrors(file, code)).length, file).toBeGreaterThan(0);
      }
    }
    const scripts = 'import { getSystemDatabase } from "../src/server/db/unsafe-system";\nexport const x = getSystemDatabase;\n';
    expect(await restrictedImportErrors("scripts/x.ts", scripts)).toEqual([]);
  }, 60_000);

  it("autorisé : un module voisin nommé client.ts (ex. client Xibo de T02)", async () => {
    for (const code of ['import "./client";\n', 'import { xibo } from "./client";\nexport const x = xibo;\n']) {
      expect(await restrictedImportErrors("src/server/xibo/x.ts", code)).toEqual([]);
    }
  }, 30_000);

  it("autorisé dans une page : la garde et le schéma", async () => {
    const code = 'import { getDataAccess } from "@/server/auth";\nimport { schema } from "@/server/db";\nexport const x = [getDataAccess, schema];\n';
    expect(await restrictedImportErrors("src/app/page-test.tsx", code)).toEqual([]);
  }, 30_000);
});

describe("ressources uniques du processus (globalThis) : réservées à la base et à la garde", () => {
  async function errors(filePath: string, code: string) {
    const [result] = await eslint.lintText(code, { filePath });
    return (result?.messages ?? []).filter((m) => m.ruleId === "no-restricted-imports" || m.ruleId === "no-restricted-syntax");
  }

  it.each([
    'import { processSingleton } from "@/server/db/process-singleton";\nexport const x = processSingleton;\n',
    'import { processSingleton } from "../server/db/process-singleton";\nexport const x = processSingleton;\n',
    'export const db = (globalThis as Record<symbol, unknown>)[Symbol.for("tevee.systemDb")];\n',
    "export const k = Symbol.for('tevee.loginLimiter');\n",
    "export const k = Symbol.for(`tevee.systemDb`);\n",
    'const name = "systemDb";\nexport const k = Symbol.for(`tevee.${name}`);\n',
  ])("refusé dans une page : %s", async (code) => {
    for (const file of ["src/app/page-test.tsx", "src/app/(client)/ecrans/route-test.ts", "src/components/x.tsx"]) {
      // Depuis T06c, un import refusé est signalé par deux règles (imports et syntaxe).
      expect((await errors(file, code)).length, file).toBeGreaterThan(0);
    }
  }, 30_000);

  it("autorisé : dans src/server/db/, src/server/auth/ et les tests", async () => {
    const code =
      'import { processSingleton } from "@/server/db/process-singleton";\nexport const x = [processSingleton, Symbol.for("tevee.systemDb"), Symbol.for(`tevee.${"x"}`)];\n';
    // Sous src/app/, rien n'est exempté comme test (T06d) : test pris dans src/components/.
    for (const file of ["src/server/db/autre.ts", "src/server/auth/next.ts", "src/components/x.test.ts"]) {
      expect(await errors(file, code), file).toEqual([]);
    }
  }, 30_000);

  it("autorisé partout : un Symbol.for qui ne vise pas nos ressources", async () => {
    expect(await errors("src/app/page-test.tsx", 'export const k = Symbol.for("react.element");\n')).toEqual([]);
  }, 30_000);
});
