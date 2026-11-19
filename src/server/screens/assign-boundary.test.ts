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
    for (const file of ["src/app/admin/actions.test.ts", "src/server/screens/x.ts", "src/worker/x.ts"]) {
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
    for (const file of ["src/app/admin/actions.test.ts", "src/server/screens/x.ts", "src/worker/x.ts"]) {
      const [result] = await eslint.lintText(code, { filePath: file });
      expect((result?.messages ?? []).filter((m) => m.ruleId === "no-restricted-imports")).toEqual([]);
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
