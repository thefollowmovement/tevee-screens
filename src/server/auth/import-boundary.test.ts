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

  it("autorisé : la garde, le module base, le worker et les tests", async () => {
    const code = 'import { getSystemDatabase } from "@/server/db/unsafe-system";\nexport const x = getSystemDatabase;\n';
    for (const file of [
      "src/server/auth/repositories/x.ts",
      "src/worker/sync.ts",
      "src/server/db/autre.ts",
      "src/app/x.test.ts",
    ]) {
      expect(await restrictedImportErrors(file, code)).toEqual([]);
    }
  }, 30_000);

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
