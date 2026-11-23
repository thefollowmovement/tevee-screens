// T06a — QA tour 3 : contournements de la frontière « attribution sans tâche
// Xibo » (module interne src/server/auth/internal/screens-assign.ts) depuis
// l'interface. Le lint doit échouer quelle que soit la forme de l'import.
import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const eslint = new ESLint({ cwd: path.resolve(import.meta.dirname, "../../..") });

async function errors(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.severity === 2);
}

const APP_FILES = ["src/app/admin/actions.ts", "src/app/admin/ecrans/page.tsx", "src/app/api/screens/route.ts"];

describe("QA3 — import du module interne depuis src/app/ : le lint échoue", () => {
  it.each([
    ["alias @/", 'import { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n'],
    ["alias @/ avec extension", 'import { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign.ts";\nexport const f = assignScreenWithoutXiboJob;\n'],
    ["dossier", 'import * as m from "@/server/auth/internal";\nexport const f = m;\n'],
    ["relatif", 'import { assignScreenWithoutXiboJob } from "../../../server/auth/internal/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n'],
    ["relatif depuis src", 'import { assignScreenWithoutXiboJob } from "../../server/auth/../auth/internal/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n'],
    ["réexport nommé", 'export { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign";\n'],
    ["réexport global", 'export * from "@/server/auth/internal/screens-assign";\n'],
    ["action serveur", '"use server";\nimport { assignScreenWithoutXiboJob as a } from "@/server/auth/internal/screens-assign";\nexport async function f(ctx: never) { return a(ctx, ctx, "id", null); }\n'],
    ["require", 'const m = require("@/server/auth/internal/screens-assign");\nexport const f = m;\n'],
    ["import dynamique", 'export async function f() { const m = await import("@/server/auth/internal/screens-assign"); return m.assignScreenWithoutXiboJob; }\n'],
    ["import dynamique relatif", 'export async function f() { return (await import("../../../server/auth/internal/screens-assign")).assignScreenWithoutXiboJob; }\n'],
  ])("%s", async (_label, code) => {
    for (const file of APP_FILES) {
      const found = await errors(file, code);
      expect(found.length, `${file} : aucune erreur de lint`).toBeGreaterThan(0);
    }
  }, 60_000);
});

describe("QA3 — module serveur hors de src/app qui réexpose l'attribution sans tâche", () => {
  // Une action serveur ("use server") placée hors de src/app/ est appelable
  // depuis le navigateur exactement comme une action de src/app/ ; un module
  // « utilitaire » qui réexporte la fonction la rend importable par src/app/
  // sans que la règle ne le voie.
  it.each([
    ["action serveur hors src/app", "src/actions/admin.ts", '"use server";\nimport { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign";\nexport async function f() { return assignScreenWithoutXiboJob; }\n'],
    ["réexport par un module utilitaire", "src/lib/screens.ts", 'export { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign";\n'],
    ["réexport par un module serveur admin", "src/server/admin/screens.ts", 'export { assignScreenWithoutXiboJob as assignQuick } from "@/server/auth/internal/screens-assign";\n'],
  ])("%s (%s) : le lint échoue", async (_label, file, code) => {
    const found = await errors(file, code);
    expect(found.length, `${file} : aucune erreur de lint`).toBeGreaterThan(0);
  }, 60_000);
});
