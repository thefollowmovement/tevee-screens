// T162 — Verrou T06e : plusieurs fichiers de configuration lus par Next sont
// refusés, et `checkDataOnly` refuse un export nommé `__esModule` / `default`.
//
// Liste des noms lus par Next (NEXT_CONFIG_LOADED_NAMES) relevée dans
// `node_modules/next/dist/shared/lib/constants.js` (constante CONFIG_FILES) et
// comparée ici au Next installé.
//
// NON FAIT (docs/decisions.md, entrée T113, décision de Mehdi attendue) : exiger un fichier lu par Next
// (aucun fichier, `Next.config.ts`, `.cjs`… refusés). Une soixantaine de tests
// existants vérifient « aucune violation » sur un dossier de test sans
// next.config, et `build-config.test.ts` accepte `next.config.cjs` seul.
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { PHASE_PRODUCTION_BUILD } from "next/constants";
import loadConfig from "next/dist/server/config";
import { CONFIG_FILES } from "next/dist/shared/lib/constants";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkDataOnly, checkImportBoundaries, formatViolations, NEXT_CONFIG_LOADED_NAMES, NEXT_CONFIG_WHITELIST, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const R_SEVERAL = /^plusieurs fichiers de configuration lus par Next/;
const R_DATA = /^un fichier de configuration doit rester une simple déclaration de données/;

const BASE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", private: true }),
  "tsconfig.json": JSON.stringify({
    compilerOptions: { target: "ES2017", module: "esnext", moduleResolution: "bundler", strict: true, noEmit: true, paths: { "@/*": ["./src/*"] } },
  }),
  "src/app/page.tsx": "export default function P() { return null; }\n",
};
const GOOD = JSON.stringify(NEXT_CONFIG_WHITELIST);
const GOOD_TS = `export default ${GOOD};\n`;
const REAL_CONFIG = fs.readFileSync(path.join(REPO, "next.config.ts"), "utf8");

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t162-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;
const nextConfigViolations = (v: readonly Violation[]) => v.filter((x) => /^next\.config\./i.test(x.file));
const check = (files: Record<string, string>) => nextConfigViolations(checkImportBoundaries(fixture(files), { testInclude, builtinModules }));

function expectRefused(v: readonly Violation[], file: string, rule: RegExp) {
  expect(v.some((x) => x.file === file && rule.test(x.rule)), `${file} devait être refusé (${rule})${show(v)}`).toBe(true);
}

describe("T162 — liste des noms lus par Next", () => {
  it("NEXT_CONFIG_LOADED_NAMES est exactement CONFIG_FILES du Next installé (même Node)", () => {
    expect([...NEXT_CONFIG_LOADED_NAMES]).toEqual(CONFIG_FILES);
  });

  it("loadConfig de Next cherche bien CONFIG_FILES (code de Next installé, à relire après une mise à jour)", () => {
    const code = fs.readFileSync(path.join(REPO, "node_modules/next/dist/server/config.js"), "utf8");
    expect(code).toMatch(/\(0, _findup\.default\)\(_constants\.CONFIG_FILES, \{/);
  });

  it("témoin : Next charge chaque nom de la liste, et ignore Next.config.ts / next.config.TS (poweredByHeader: true)", async () => {
    const reads = async (name: string) => {
      const content = name === "next.config.js" ? `module.exports = ${GOOD};\n` : GOOD_TS;
      const c = (await loadConfig(PHASE_PRODUCTION_BUILD, fixture({ [name]: content }), { silent: true })) as unknown as Record<string, unknown>;
      return c.poweredByHeader;
    };
    for (const name of NEXT_CONFIG_LOADED_NAMES) expect(await reads(name), name).toBe(false);
    for (const name of ["Next.config.ts", "next.config.TS"]) expect(await reads(name), name).toBe(true);
  });
});

describe("T162 — un seul fichier lu par Next à la racine", () => {
  it.each([
    ["next.config.ts", "next.config.mjs"],
    ["next.config.js", "next.config.ts"],
  ])("%s + %s, tous deux corrects : refusé (Next n'en charge qu'un)", (a, b) => {
    const content = (n: string) => (n.endsWith(".js") ? `module.exports = ${GOOD};\n` : GOOD_TS);
    const v = check({ [a]: content(a), [b]: content(b) });
    const extra = a === "next.config.ts" ? b : a;
    expectRefused(v, extra, R_SEVERAL);
    expect(v.filter((x) => x.file === "next.config.ts"), show(v)).toEqual([]);
  });

  it("next.config.js + next.config.mjs (sans .ts), corrects : les deux sont refusés", () => {
    const v = check({ "next.config.js": `module.exports = ${GOOD};\n`, "next.config.mjs": GOOD_TS });
    expectRefused(v, "next.config.js", R_SEVERAL);
    expectRefused(v, "next.config.mjs", R_SEVERAL);
  });

  it("next.config.ts + next.config.cjs / Next.config.ts : pas « plusieurs » (Next ne lit que le .ts)", () => {
    for (const other of ["next.config.cjs", "Next.config.ts"]) {
      const v = check({ "next.config.ts": GOOD_TS, [other]: other.endsWith(".cjs") ? `module.exports = ${GOOD};\n` : GOOD_TS });
      expect(v.filter((x) => R_SEVERAL.test(x.rule)), `${other}${show(v)}`).toEqual([]);
    }
  });

  it("un fichier que Next ne lit pas reste contrôlé (forme et valeur), comme avant", () => {
    const form = check({ "next.config.ts": GOOD_TS, "Next.config.ts": `export default { ...${GOOD}, poweredByHeader: process.env.X === "1" };\n` });
    expectRefused(form, "Next.config.ts", R_DATA);
    const value = check({ "next.config.ts": GOOD_TS, "NEXT.CONFIG.TS": `export default ${JSON.stringify({ ...NEXT_CONFIG_WHITELIST, poweredByHeader: true })};\n` });
    expectRefused(value, "NEXT.CONFIG.TS", /^next\.config modifié/);
  });

  it("le next.config.ts du dépôt, copié tel quel : accepté", () => {
    const v = check({ "next.config.ts": REAL_CONFIG });
    expect(v, show(v)).toEqual([]);
  });

  it("le vrai dépôt : aucune violation sur next.config", () => {
    const v = nextConfigViolations(checkImportBoundaries(REPO, { testInclude, builtinModules }));
    expect(v, show(v)).toEqual([]);
  });
});

describe("T162 — checkDataOnly refuse un export nommé __esModule / default", () => {
  it.each([
    ["export const __esModule = true", `export const __esModule = true;\nexport default ${GOOD};\n`],
    ["export const __esModule en identifiant échappé", `export const \\u005f_esModule = true;\nexport default ${GOOD};\n`],
    ["export const a, __esModule (plusieurs déclarations)", `export const a = 1, __esModule = true;\nexport default ${GOOD};\n`],
    ["export let __esModule", `export let __esModule = true;\nexport default ${GOOD};\n`],
    ["export var __esModule", `export var __esModule = true;\nexport default ${GOOD};\n`],
    ["export { x as __esModule }", `const x = true;\nexport { x as __esModule };\nexport default ${GOOD};\n`],
    ["export { x as \"__esModule\" }", `const x = true;\nexport { x as "__esModule" };\nexport default ${GOOD};\n`],
    ["export { x as default } seul", `const x = ${GOOD};\nexport { x as default };\n`],
    ["export { x as default } à côté d'un export default", `const x = ${GOOD};\nconst y = { poweredByHeader: true };\nexport default x;\nexport { y as default };\n`],
    ["export function __esModule", `export function __esModule() { return true; }\nexport default ${GOOD};\n`],
  ])("%s : refusé", (_label, source) => {
    const v = checkDataOnly("next.config.ts", source);
    expect(v.some((x) => R_DATA.test(x.rule)), show(v)).toBe(true);
  });

  it("export const __esModule dans un fichier du verrou : refusé", () => {
    const v = check({ "next.config.ts": `export const __esModule = true;\nexport default ${GOOD};\n` });
    expectRefused(v, "next.config.ts", R_DATA);
  });

  it("le next.config.ts du dépôt reste accepté par checkDataOnly", () => {
    expect(checkDataOnly("next.config.ts", REAL_CONFIG)).toEqual([]);
  });
});
