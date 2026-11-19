// `screens.assign` ne crée pas la tâche de préparation Xibo : l'interface
// (src/app/) doit passer par assignScreen / unassignScreen. On vérifie que la
// règle ESLint bloque bien l'appel direct.
import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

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
  ])("refusé dans src/app : %s", async (code) => {
    expect(await restrictedSyntaxErrors("src/app/admin/actions.ts", code)).toHaveLength(1);
  }, 30_000);

  it("autorisé : assignScreen, Object.assign, les tests et le code serveur", async () => {
    const ok = "export const f = (data, ctx) => [data.screens.assignWithXiboJob, Object.assign({}, {})];\n";
    expect(await restrictedSyntaxErrors("src/app/admin/actions.ts", ok)).toEqual([]);
    const direct = "export const f = (data, ctx) => data.screens.assign(ctx, 'id', null);\n";
    for (const file of ["src/app/admin/actions.test.ts", "src/server/screens/x.ts", "src/worker/x.ts"]) {
      expect(await restrictedSyntaxErrors(file, direct)).toEqual([]);
    }
  }, 30_000);
});
