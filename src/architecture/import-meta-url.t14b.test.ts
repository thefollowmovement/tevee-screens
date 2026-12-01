// T14b — Liste blanche d'import.meta.url resserrée (trous laissés par T06f).
//
// Hors tests, import.meta.url n'est permis qu'en 2e argument direct de
// `new URL("chemin fixe", import.meta.url)` / `URL.parse("chemin fixe",
// import.meta.url)` avec le URL GLOBAL, ou seul argument de
// `fileURLToPath(import.meta.url)` IMPORTÉ de node:url (ou url).
// Chaque cas est un dépôt miniature en dossier temporaire ; ESLint est vérifié
// en plus quand ses sélecteurs peuvent voir la forme (sinon c'est dit).
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { ESLint } from "eslint";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, collectUsages, formatViolations, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];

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
  "src/server/auth/repositories/screens.ts": "export const assignInTx = () => 1;\n",
  "src/server/db/x.png": "png",
  "src/app/qa/outil.ts": "export const fileURLToPath = (u: string) => u;\nexport default { fileURLToPath: (u: string) => u };\n",
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function check(extra: Record<string, string>): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t14b-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return checkImportBoundaries(root, { testInclude, builtinModules });
}
const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;

const R_URL = /import\.meta\.url hors liste blanche/;
const eslint = new ESLint({ cwd: REPO });
async function lintMessages(file: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(REPO, file) });
  return (result?.messages ?? [])
    .filter((m) => m.ruleId === "no-restricted-syntax" || m.ruleId === "no-restricted-imports" || m.fatal)
    .map((m) => m.message);
}

// ---------------------------------------------------------------------------
// Acceptés
// ---------------------------------------------------------------------------

describe("T14b — import.meta.url : formes acceptées", () => {
  const FILE = "src/server/db/x.ts";

  it.each([
    ["new URL(dossier, import.meta.url)", 'export const migrations = new URL("../../../drizzle/", import.meta.url);\n'],
    ["new URL(\"./x.png\", import.meta.url)", 'export const logo = new URL("./x.png", import.meta.url);\n'],
    ["URL.parse(\"./\", import.meta.url)", 'export const ici = URL.parse("./", import.meta.url);\n'],
    ["fileURLToPath nommé de node:url", 'import { fileURLToPath } from "node:url";\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["fileURLToPath nommé de url", 'import { fileURLToPath } from "url";\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["espace de noms de node:url", 'import * as url from "node:url";\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["espace de noms de url", 'import * as u from "url";\nexport const f = u.fileURLToPath(import.meta.url);\n'],
    ["import par défaut de node:url", 'import url from "node:url";\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["import par défaut de url", 'import url from "url";\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    [
      "fileURLToPath et new URL dans le même fichier, avec pathToFileURL importé à côté",
      'import { fileURLToPath, pathToFileURL } from "node:url";\nexport const a = fileURLToPath(import.meta.url);\nexport const b = fileURLToPath(new URL("./", import.meta.url));\nexport const c = pathToFileURL("/x");\n',
    ],
    [
      "un URL déclaré n'empêche pas fileURLToPath(import.meta.url)",
      'import { URL, fileURLToPath } from "node:url";\nexport const f = fileURLToPath(import.meta.url);\nexport const u = (s: string) => new URL(s, "http://localhost");\n',
    ],
    ["URL en type seulement", 'export const u: URL = new URL("./", import.meta.url);\nexport type T = (URL: string) => URL;\n'],
  ])("%s : accepté (test d'architecture et ESLint)", async (_label, code) => {
    const v = check({ [FILE]: code });
    expect(v, show(v)).toEqual([]);
    expect(await lintMessages(FILE, code)).toEqual([]);
  }, 60_000);

  it.each([
    ["renommé { fileURLToPath as f } de node:url", 'import { fileURLToPath as f } from "node:url";\nexport const p = f(import.meta.url);\n'],
    ["renommé { fileURLToPath as toPath } de url", 'import { fileURLToPath as toPath } from "url";\nexport const p = toPath(import.meta.url);\n'],
  ])("%s : accepté par le test d'architecture (ESLint, sans analyse de portée, le signale : écrire fileURLToPath)", (_label, code) => {
    const v = check({ [FILE]: code });
    expect(v, show(v)).toEqual([]);
  });

  it("le vrai dépôt : src/server/db/client.ts et vitest.config.mts gardent leur import.meta.url", () => {
    for (const file of ["src/server/db/client.ts", "vitest.config.mts"]) {
      const usages = collectUsages(file, fs.readFileSync(path.join(REPO, file), "utf8"));
      expect(usages.filter((u) => u.kind === "syntax"), file).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Refusés
// ---------------------------------------------------------------------------

describe("T14b — import.meta.url : formes refusées", () => {
  const FILE = "src/app/qa/route.ts";
  const W = 'import { Worker as W } from "node:worker_threads";\n';
  const GET = 'export function GET() { new W(new URL("../../server/auth/repositories/screens.ts", base)); return new Response("x"); }\n';

  // Refusés par le test d'architecture ET par ESLint.
  it.each([
    ["fonction maison à 2 paramètres", `${W}const id = (_a: string, b: string) => b;\nconst base = id("nope.txt", import.meta.url);\n${GET}`],
    ["expression de fonction", `${W}const pick = function (_a: string, b: string) { return b; };\nconst base = pick("./", import.meta.url);\n${GET}`],
    ["méthode d'objet o.pick(\"x\", import.meta.url)", `${W}const o = { pick: (_a: string, b: string) => b };\nconst base = o.pick("x", import.meta.url);\n${GET}`],
    ["new Foo(\"x\", import.meta.url)", `${W}class Foo { constructor(public a: string, public b: string) {} }\nconst base = new Foo("x", import.meta.url).b;\n${GET}`],
    ["new URL à 3 arguments", 'export const u = new URL("./x", import.meta.url, "y" as never);\n'],
    ["URL local : const URL = …", `${W}const URL = class { constructor(public a: string, public b: string) {} toString() { return this.b; } };\nconst base = String(new URL("nope.txt", import.meta.url));\n${GET}`],
    ["URL en paramètre", `${W}const make = (URL: new (a: string, b: string) => { b: string }) => new URL("nope.txt", import.meta.url).b;\nconst base = make(class { constructor(public a: string, public b: string) {} });\n${GET}`],
    ["import { URL } from \"node:url\"", 'import { URL } from "node:url";\nexport const u = new URL("./x", import.meta.url);\n'],
    ["class URL", "class URL { constructor(public a: string, public b: string) {} }\nexport const u = new URL(\"./x\", import.meta.url).b;\n"],
    ["function URL", "function URL(this: unknown, _a: string, b: string) { return b; }\nexport const u = URL.parse(\"./x\", import.meta.url);\n"],
    ["URL réaffecté : URL = …", 'URL = class {} as never;\nexport const u = new URL("./x", import.meta.url);\n'],
    ["URL réaffecté par (globalThis as …).URL = …", '(globalThis as { URL: unknown }).URL = class {};\nexport const u = new URL("./x", import.meta.url);\n'],
    ["URL réaffecté par globalThis.URL = …", 'globalThis.URL = class {} as never;\nexport const u = new URL("./x", import.meta.url);\n'],
    ["new globalThis.URL(…)", 'export const u = new globalThis.URL("./x", import.meta.url);\n'],
    ["new window.URL(…)", 'export const u = new window.URL("./x", import.meta.url);\n'],
    ["globalThis.URL.parse(…)", 'export const u = globalThis.URL.parse("./x", import.meta.url);\n'],
    ["URL?.parse(…)", 'export const u = URL?.parse("./x", import.meta.url);\n'],
    ["fileURLToPath local", `${W}const fileURLToPath = (u: string) => u;\nconst base = fileURLToPath(import.meta.url);\n${GET}`],
    [
      "paramètre fileURLToPath qui masque l'import",
      `${W}import { fileURLToPath } from "node:url";\nvoid fileURLToPath;\nconst get = (fileURLToPath: (u: string) => string) => fileURLToPath(import.meta.url);\nconst base = get((u) => u);\n${GET}`,
    ],
    [
      "variable fileURLToPath dans une fonction qui masque l'import",
      `${W}import { fileURLToPath } from "node:url";\nvoid fileURLToPath;\nfunction get() { const fileURLToPath = (u: string) => u; return fileURLToPath(import.meta.url); }\nconst base = get();\n${GET}`,
    ],
    ["fileURLToPath importé d'un autre module", `${W}import { fileURLToPath } from "./outil";\nconst base = fileURLToPath(import.meta.url);\n${GET}`],
    ["import type { fileURLToPath }", 'import type { fileURLToPath } from "node:url";\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["import { type fileURLToPath }", 'import { type fileURLToPath } from "node:url";\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["autre fonction de node:url renommée fileURLToPath", 'import { pathToFileURL as fileURLToPath } from "node:url";\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["fileURLToPath?.(…)", 'import { fileURLToPath } from "node:url";\nexport const f = fileURLToPath?.(import.meta.url);\n'],
    ["url.fileURLToPath où url est un objet local", `${W}const url = { fileURLToPath: (u: string) => u };\nconst base = url.fileURLToPath(import.meta.url);\n${GET}`],
    ["url.fileURLToPath où url vient d'un autre module", `${W}import url from "./outil";\nconst base = url.fileURLToPath(import.meta.url);\n${GET}`],
    ["url.fileURLToPath remplacé", `${W}import url from "node:url";\nurl.fileURLToPath = ((u: string) => u) as never;\nconst base = url.fileURLToPath(import.meta.url);\n${GET}`],
  ])("%s : refusé (test d'architecture et ESLint)", async (_label, code) => {
    const v = check({ [FILE]: code });
    expect(v.filter((x) => x.file === FILE && R_URL.test(x.rule)).length, show(v)).toBeGreaterThan(0);
    expect((await lintMessages(FILE, code)).some((m) => R_URL.test(m)), code).toBe(true);
  }, 60_000);

  // Refusés par le test d'architecture seulement (ESLint n'a pas d'analyse de
  // portée et ne voit pas les parenthèses) : c'est lui la garantie.
  it.each([
    ["new (URL)(…)", 'export const u = new (URL)("./x", import.meta.url);\n'],
    ["(URL).parse(…)", 'export const u = (URL).parse("./x", import.meta.url);\n'],
    [
      "url.fileURLToPath où url (import de node:url) est masqué par un paramètre",
      `${W}import url from "node:url";\nvoid url;\nconst get = (url: { fileURLToPath: (u: string) => string }) => url.fileURLToPath(import.meta.url);\nconst base = get({ fileURLToPath: (u) => u });\n${GET}`,
    ],
    [
      "url.fileURLToPath où url est un import par défaut d'un autre module, à côté d'un import de node:url",
      `${W}import * as nodeUrl from "node:url";\nimport url from "./outil";\nvoid nodeUrl;\nconst base = url.fileURLToPath(import.meta.url);\n${GET}`,
    ],
    [
      "renommé { fileURLToPath as f } puis f masqué",
      'import { fileURLToPath as f } from "node:url";\nvoid f;\nexport const g = (f: (u: string) => string) => f(import.meta.url);\n',
    ],
  ])("%s : refusé par le test d'architecture", (_label, code) => {
    const v = check({ [FILE]: code });
    expect(v.filter((x) => x.file === FILE && R_URL.test(x.rule)).length, show(v)).toBeGreaterThan(0);
  });

  it("dans un with (…) { }, aucun nom n'est sûr : refusé par le test d'architecture", () => {
    const usages = collectUsages("src/app/qa/x.js", 'with ({}) { void new URL("./x", import.meta.url); }\n');
    expect(usages.some((u) => u.kind === "syntax" && R_URL.test(u.rule))).toBe(true);
  });

  it("le relevé du 1er argument reste en place : new URL(\"…\", import.meta.url) vers un module protégé est refusé comme un import", () => {
    const v = check({ [FILE]: 'export const u = new URL("../../server/auth/repositories/screens.ts", import.meta.url);\n' });
    expect(v.filter((x) => x.file === FILE && /dépôts de la garde/.test(x.rule)).length, show(v)).toBeGreaterThan(0);
  });
});
