// T06a — QA tour 2 : `screens.assign` appelé depuis src/app/ doit faire
// échouer le lint, quelle que soit l'écriture courante de l'appel.
import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const eslint = new ESLint({ cwd: path.resolve(import.meta.dirname, "../../..") });

async function errors(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.severity === 2);
}

describe("QA2 — screens.assign interdit dans src/app/", () => {
  it.each([
    ["appel direct", "export const f = (data: any, ctx: any) => data.screens.assign(ctx, 'id', null);\n"],
    ["chaînage optionnel", "export const f = (data: any, ctx: any) => data.screens?.assign(ctx, 'id', null);\n"],
    ["avec await dans une action serveur", "'use server';\nexport async function f(data: any, ctx: any) { await data.screens.assign(ctx, 'id', null); }\n"],
    ["destructuration de screens", "export const f = (data: any, ctx: any) => { const { screens } = data; return screens.assign(ctx, 'id', null); };\n"],
    ["destructuration de assign", "export const f = (data: any, ctx: any) => { const { assign } = data.screens; return assign(ctx, 'id', null); };\n"],
    ["accès par crochets", "export const f = (data: any, ctx: any) => data.screens['assign'](ctx, 'id', null);\n"],
  ])("%s : le lint échoue", async (_label, code) => {
    for (const file of ["src/app/admin/actions.ts", "src/app/admin/ecrans/page.tsx", "src/app/api/screens/route.ts"]) {
      const found = await errors(file, code);
      expect(found.some((m) => /screens\.assign/.test(m.message)), `${file} : ${JSON.stringify(found.map((m) => m.message))}`).toBe(true);
    }
  }, 60_000);
});
