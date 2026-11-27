// T14b — QA tour 1 : cas limites de la liste blanche d'import.meta.url.
//
// Ce que la QA a cherché : contournements restants (autres extensions sous
// src/app, décorateur, argument par défaut, fileURLToPath réexporté ou tiré
// d'un espace de noms, require("node:url"), échappements unicode, URL masqué
// par des formes de déclaration moins courantes…) et faux positifs sur des
// formes légitimes.
//
// Le bloc final « non bloquant — backlog » contient des `it.fails` : ce sont
// des trous de la liste blanche, signalés au Chef, NON exploitables au build
// (Turbopack lit le code statiquement : `URL.parse(…)` ou un `URL` membre
// d'enum ne donnent jamais la valeur `import.meta.url` à son analyseur). Ils
// devront repasser en `it` le jour où ils sont fermés.
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ESLint } from "eslint";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, collectUsages, formatViolations, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const R_URL = /import\.meta\.url hors liste blanche/;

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
  // Module local qui RÉEXPORTE le vrai fileURLToPath de node:url.
  "src/app/qa/reexport.ts": 'export { fileURLToPath } from "node:url";\nexport * as url from "node:url";\n',
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function check(extra: Record<string, string>): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t14b-qa-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return checkImportBoundaries(root, { testInclude, builtinModules });
}
const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;

/** Le test d'architecture signale-t-il `import.meta.url` hors liste blanche ? */
function archRefuses(file: string, code: string): boolean {
  return collectUsages(file, code).some((u) => u.kind === "syntax" && R_URL.test(u.rule));
}
/** Toutes les règles de syntaxe relevées (pour vérifier qu'une forme acceptée ne lève rien). */
function archSyntax(file: string, code: string): string[] {
  return collectUsages(file, code)
    .filter((u) => u.kind === "syntax")
    .map((u) => (u.kind === "syntax" ? u.rule : ""));
}

const eslint = new ESLint({ cwd: REPO });
async function lintRefuses(file: string, code: string): Promise<boolean> {
  const [result] = await eslint.lintText(code, { filePath: path.join(REPO, file) });
  return (result?.messages ?? []).some((m) => m.ruleId === "no-restricted-syntax" && R_URL.test(m.message));
}
async function lintSyntax(file: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(REPO, file) });
  return (result?.messages ?? [])
    .filter((m) => m.ruleId === "no-restricted-syntax" || m.ruleId === "no-restricted-imports" || m.fatal)
    .map((m) => m.message);
}

const W = 'import { Worker as W } from "node:worker_threads";\n';
const GET_TS = 'export function GET() { new W(new URL("../../server/auth/repositories/screens.ts", base)); return new Response("x"); }\n';

// ---------------------------------------------------------------------------
// Autres extensions sous src/app : la fonction maison reste refusée partout
// (dépôt miniature complet : le fichier est bien parcouru).
// ---------------------------------------------------------------------------

describe("QA T14b — fonction maison dans un fichier .mjs / .cjs / .js / .mts / .jsx sous src/app", () => {
  it.each([
    ["src/app/qa/route.mjs", `${W}const id = (_a, b) => b;\nconst base = id("x", import.meta.url);\nexport function GET() { new W(new URL("../../server/auth/repositories/screens.ts", base)); }\n`],
    ["src/app/qa/route.js", `${W}function pick(_a, b) { return b; }\nconst base = pick("x", import.meta.url);\nexport function GET() { new W(new URL("../../server/auth/repositories/screens.ts", base)); }\n`],
    ["src/app/qa/route.mts", `${W}const id = (_a: string, b: string) => b;\nconst base = id("x", import.meta.url);\n${GET_TS}`],
    ["src/app/qa/route.cjs", 'const { Worker: W } = require("node:worker_threads");\nconst id = (_a, b) => b;\nconst base = id("x", import.meta.url);\nexports.GET = () => new W(new URL("../../server/auth/repositories/screens.ts", base));\n'],
    ["src/app/qa/page.jsx", `${W}const URL = function (_a, b) { return new String(b); };\nconst base = new URL("x", import.meta.url);\nexport default function P() { new W(new globalThis.URL("../../server/auth/repositories/screens.ts", String(base))); return <p />; }\n`],
  ])("%s : refusé (test d'architecture et ESLint)", async (file, code) => {
    const v = check({ [file]: code });
    expect(v.filter((x) => x.file === file && R_URL.test(x.rule)).length, show(v)).toBeGreaterThan(0);
    expect(await lintRefuses(file, code), code).toBe(true);
  }, 60_000);

  it.each([
    ["src/app/qa/ok.mjs", 'export const dossier = new URL("./", import.meta.url);\n'],
    ["src/app/qa/ok.js", 'import { fileURLToPath } from "node:url";\nexport const ici = fileURLToPath(import.meta.url);\n'],
  ])("%s : forme légitime acceptée (test d'architecture et ESLint)", async (file, code) => {
    const v = check({ [file]: code });
    expect(v.filter((x) => x.file === file), show(v)).toEqual([]);
    expect(await lintSyntax(file, code)).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// fileURLToPath : provenance détournée
// ---------------------------------------------------------------------------

describe("QA T14b — fileURLToPath dont la provenance n'est pas un import direct de node:url", () => {
  const FILE = "src/app/qa/a.ts";

  it("fileURLToPath réexporté par un module local (export { fileURLToPath } from \"node:url\") : refusé (dépôt complet)", async () => {
    const code = `${W}import { fileURLToPath } from "./reexport";\nconst base = fileURLToPath(import.meta.url);\n${GET_TS}`;
    const v = check({ [FILE]: code });
    expect(v.filter((x) => x.file === FILE && R_URL.test(x.rule)).length, show(v)).toBeGreaterThan(0);
    expect(await lintRefuses(FILE, code)).toBe(true);
  }, 60_000);

  it("espace de noms réexporté par un module local (import { url } from \"./reexport\" puis url.fileURLToPath) : refusé", async () => {
    const code = 'import { url } from "./reexport";\nexport const f = url.fileURLToPath(import.meta.url);\n';
    expect(archRefuses(FILE, code)).toBe(true);
    expect(await lintRefuses(FILE, code)).toBe(true);
  });

  it.each([
    ["const { fileURLToPath } = url (espace de noms de node:url)", 'import * as url from "node:url";\nconst { fileURLToPath } = url;\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["const f = url.fileURLToPath puis f(import.meta.url)", 'import * as url from "node:url";\nconst f = url.fileURLToPath;\nexport const p = f(import.meta.url);\n'],
    ["require(\"node:url\").fileURLToPath(import.meta.url)", 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.dirname);\nexport const f = require("node:url").fileURLToPath(import.meta.url);\n'],
    ["url.default.fileURLToPath", 'import * as url from "node:url";\nexport const f = url.default.fileURLToPath(import.meta.url);\n'],
    ["import fileURLToPath from \"node:url\" (défaut, pas la fonction)", 'import fileURLToPath from "node:url";\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["import * as fileURLToPath from \"node:url\" (espace de noms appelé)", 'import * as fileURLToPath from "node:url";\nexport const f = (fileURLToPath as never as (u: string) => string)(import.meta.url);\n'],
    ["import { \"pathToFileURL\" as fileURLToPath } (nom d'export en chaîne)", 'import { "pathToFileURL" as fileURLToPath } from "node:url";\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["import url = require(\"node:url\")", 'import url = require("node:url");\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["fileURLToPath.call(null, import.meta.url)", 'import { fileURLToPath } from "node:url";\nexport const f = fileURLToPath.call(null, import.meta.url);\n'],
    ["fileURLToPath.call(\"x\", import.meta.url)", 'import { fileURLToPath } from "node:url";\nexport const f = fileURLToPath.call("x", import.meta.url);\n'],
    ["fileURLToPath(import.meta.url) importé de \"node:url?x\"", 'import { fileURLToPath } from "node:url?x";\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["fileURLToPath(import.meta.url) importé de \"url/\"", 'import { fileURLToPath } from "url/";\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["class fileURLToPath locale", 'class fileURLToPath { constructor(public u: string) {} }\nexport const f = new fileURLToPath(import.meta.url);\n'],
    ["\\u0066ileURLToPath local (échappement unicode)", 'const \\u0066ileURLToPath = (u: string) => u;\nexport const f = fileURLToPath(import.meta.url);\n'],
  ])("%s : refusé (test d'architecture et ESLint)", async (_label, code) => {
    expect(archRefuses(FILE, code), code).toBe(true);
    expect(await lintRefuses(FILE, code), code).toBe(true);
  });

  it("const { fileURLToPath } = require(\"node:url\") dans un .cjs : refusé", async () => {
    const file = "src/app/qa/a.cjs";
    const code = 'const { fileURLToPath } = require("node:url");\nmodule.exports = fileURLToPath(import.meta.url);\n';
    expect(archRefuses(file, code)).toBe(true);
    expect(await lintRefuses(file, code)).toBe(true);
  });

  // Le test d'architecture voit ces masquages ; ESLint (sans portée) non : limite documentée.
  it.each([
    ["catch (url) masque l'espace de noms", 'import * as url from "node:url";\ntry { void 0; } catch (url) { void url; }\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["(url as any)[\"fileURLToPath\"] = … (crochets)", 'import url from "node:url";\n(url as never as Record<string, unknown>)["fileURLToPath"] = (u: string) => u;\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["for (fileURLToPath of …) réaffecte l'import", 'import { fileURLToPath } from "node:url";\nfor (fileURLToPath of [] as never[]) void 0;\nexport const f = fileURLToPath(import.meta.url);\n'],
  ])("%s : refusé par le test d'architecture", (_label, code) => {
    expect(archRefuses(FILE, code), code).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// URL masqué ou détourné
// ---------------------------------------------------------------------------

describe("QA T14b — URL masqué par des déclarations moins courantes", () => {
  const FILE = "src/app/qa/a.ts";

  it.each([
    ["catch (URL)", 'try { void 0; } catch (URL) { void URL; }\nexport const f = new URL("x", import.meta.url);\n'],
    ["paramètre d'une fonction fléchée en champ de classe", 'export class K { m = (URL: never) => new URL("x", import.meta.url); }\n'],
    ["paramètre de méthode d'objet", 'export const o = { m(URL: never) { return new URL("x", import.meta.url); } };\n'],
    ["paramètre d'accesseur set", 'export const o = { set m(URL: never) { void new URL("x", import.meta.url); } };\n'],
    ["using URL = …", 'export function g() { using URL = { [Symbol.dispose]() {} } as never; return new URL("x", import.meta.url); }\n'],
    ["namespace fusionné qui exporte URL", 'namespace N { export const URL = function (_a: string, b: string) { return new String(b); } as never; }\nnamespace N { export const u = new URL("x", import.meta.url); }\nexport { N };\n'],
    ["\\u0055RL déclaré (échappement unicode)", 'const \\u0055RL = function (_a: string, b: string) { return new String(b); } as never;\nexport const u = new URL("x", import.meta.url);\n'],
    ["paramètre URL dans la clause extends d'une classe", 'export class A extends ((URL: never) => Object)(0 as never) {}\nexport const f = new URL("x", import.meta.url);\n'],
    ["déstructuration en affectation ({ URL } = …)", '({ URL } = { URL: class {} } as never);\nexport const f = new URL("x", import.meta.url);\n'],
    ["URL.parse.call(URL, \"x\", import.meta.url)", 'export const f = URL.parse.call(URL, "x", import.meta.url);\n'],
    ["URL[\"parse\"](\"x\", import.meta.url)", 'export const f = URL["parse"]("x", import.meta.url);\n'],
    ["URL.canParse(\"x\", import.meta.url)", 'export const f = URL.canParse("x", import.meta.url);\n'],
    ["décorateur @dec(\"x\", import.meta.url)", 'const dec = (_a: string, _b: string) => (c: unknown) => c;\n@dec("x", import.meta.url) class C {}\nexport { C };\n'],
    ["argument par défaut base = import.meta.url", "export function f(base = import.meta.url) { return base; }\n"],
    ["import.meta.u\\u0072l (échappement) passé à une fonction maison", 'const id = (_a: string, b: string) => b;\nexport const u = id("x", import.meta.u\\u0072l);\n'],
    ["new URL(\"x\", import.meta.url satisfies string)", 'export const f = new URL("x", import.meta.url satisfies string);\n'],
  ])("%s : refusé (test d'architecture et ESLint)", async (_label, code) => {
    expect(archRefuses(FILE, code), code).toBe(true);
    expect(await lintRefuses(FILE, code), code).toBe(true);
  });

  // ESLint ne voit pas ces formes (pas de portée / pas de TSDeclareFunction) ; le test d'architecture, si.
  it.each([
    ["for (URL of …) réaffecte URL", 'for (URL of [class {} as never]) void 0;\nexport const u = new URL("x", import.meta.url);\n'],
    ["paramètre URL d'une surcharge (déclaration sans corps)", 'export function g(URL: string): void;\nexport function g(_u: string) {}\nexport const f = new URL("x", import.meta.url);\n'],
  ])("%s : refusé par le test d'architecture", (_label, code) => {
    expect(archRefuses(FILE, code), code).toBe(true);
  });

  it("with (…) dans une fonction imbriquée : refusé par le test d'architecture", () => {
    const code = 'export function f(o) { with (o) { return (() => new URL("x", import.meta.url))(); } }\n';
    expect(archRefuses("src/app/qa/a.js", code)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Pas de faux positif : formes légitimes
// ---------------------------------------------------------------------------

describe("QA T14b — formes légitimes acceptées (pas de faux positif)", () => {
  const FILE = "src/server/db/x.ts";

  it.each([
    ["new URL(…) en argument par défaut", 'export function f(base = new URL("./", import.meta.url)) { return base; }\n'],
    ["fileURLToPath(…) en argument par défaut", 'import { fileURLToPath } from "node:url";\nexport const f = (p = fileURLToPath(import.meta.url)) => p;\n'],
    ["fileURLToPath réexporté sous un autre nom après usage", 'import { fileURLToPath } from "node:url";\nexport { fileURLToPath as toPath };\nexport const p = fileURLToPath(import.meta.url);\n'],
    ["URL seulement dans un type de fonction", 'export const f = new URL("x", import.meta.url) as unknown as (URL: string) => void;\n'],
    ["url seulement en paramètre d'un type", 'import * as url from "node:url";\nexport type T = (url: string) => void;\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["fileURLToPath en paramètre d'une signature d'interface", 'import { fileURLToPath } from "node:url";\nexport interface I { m(fileURLToPath: string): void }\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["déclaration globale d'interface URL (types seulement)", 'declare global { interface URL { qa?: 1 } }\nexport const f = new URL("x", import.meta.url);\n'],
    ["propriété et méthode nommées URL, étiquette URL", 'export const o = { URL: 1 };\nexport class K { URL() { return 1; } }\nURL: for (;;) { break URL; }\nexport const f = new URL("./x", import.meta.url);\n'],
    ["new \\u0055RL (le URL global, écrit avec échappement)", 'export const u = new \\u0055RL("./x", import.meta.url);\n'],
    ["new URL(`./x`, import.meta.url) (gabarit sans substitution)", "export const f = new URL(`./x`, import.meta.url);\n"],
    ["new URL((\"./x\"), import.meta.url) (1er argument entre parenthèses)", 'export const f = new URL(("./x"), import.meta.url);\n'],
    ["node\\u003aurl écrit avec échappement (c'est bien node:url)", 'import { fileURLToPath } from "node\\u003aurl";\nexport const f = fileURLToPath(import.meta.url);\n'],
  ])("%s : accepté (test d'architecture et ESLint)", async (_label, code) => {
    expect(archSyntax(FILE, code), code).toEqual([]);
    expect(await lintSyntax(FILE, code), code).toEqual([]);
  });

  // ESLint est ici plus strict que le test d'architecture (refus sans danger).
  it.each([
    ["import { default as url } from \"node:url\"", 'import { default as url } from "node:url";\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["import { \"fileURLToPath\" as f } (nom d'export en chaîne)", 'import { "fileURLToPath" as f } from "node:url";\nexport const p = f(import.meta.url);\n'],
  ])("%s : accepté par le test d'architecture", (_label, code) => {
    expect(archSyntax(FILE, code), code).toEqual([]);
  });

  it("le vrai dépôt : aucun fichier suivi par git (hors tests) n'a d'import.meta.url hors liste blanche", () => {
    const files = execFileSync("git", ["ls-files", "-z"], { cwd: REPO, encoding: "utf8" })
      .split("\0")
      .filter((f) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f) && !/\.d\.(ts|mts|cts)$/.test(f))
      .filter((f) => !/\.test\.(ts|tsx)$/.test(f) && !f.startsWith("node_modules/"));
    const offenders: string[] = [];
    let seen = 0;
    for (const f of files) {
      const abs = path.join(REPO, f);
      if (!fs.existsSync(abs)) continue;
      const code = fs.readFileSync(abs, "utf8");
      if (!code.includes("import.meta.url")) continue;
      seen++;
      for (const u of collectUsages(f, code)) if (u.kind === "syntax" && R_URL.test(u.rule)) offenders.push(`${f}:${u.line}`);
    }
    // Garde-fou : au moins src/server/db/client.ts et vitest.config.mts sont lus.
    expect(seen).toBeGreaterThanOrEqual(2);
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Non bloquant — backlog (trous signalés au Chef, NON exploitables au build)
// ---------------------------------------------------------------------------

describe("QA T14b — non bloquant / backlog : trous restants de la liste blanche", () => {
  const FILE = "src/app/qa/a.ts";

  // `url.fileURLToPath = …` est refusé, mais l'équivalent pour `URL.parse`
  // ne l'est pas : `written` ne retient que le nom de la propriété (`parse`),
  // et `isGlobalUrl` ne regarde que `URL`. À l'exécution, `base` vaut
  // import.meta.url ; Turbopack, lui, ne relie pas `URL.parse(…)` à
  // import.meta.url (appel inconnu) : rien n'est compilé.
  it.fails("URL.parse = (a, b) => b puis URL.parse(\"x\", import.meta.url) : devrait être refusé", () => {
    const code = `${W}URL.parse = ((_a: string, b: string) => b) as never;\nconst base = URL.parse("x", import.meta.url);\n${GET_TS}`;
    expect(archRefuses(FILE, code)).toBe(true);
  });
  it.fails("URL[\"parse\"] = … : devrait être refusé", () => {
    const code = 'URL["parse"] = ((_a: string, b: string) => b) as never;\nexport const base = URL.parse("x", import.meta.url);\n';
    expect(archRefuses(FILE, code)).toBe(true);
  });

  // Un membre d'enum est visible par son nom nu dans le corps de l'enum
  // (TypeScript réécrit `URL` en `E.URL`) ; `collectFileBindings` ne compte
  // pas les membres d'enum. TypeScript refuse `new` sur un membre d'enum
  // (il faut un @ts-expect-error) et Turbopack n'y voit pas import.meta.url.
  it.fails("membre d'enum URL utilisé dans l'enum : devrait être refusé", () => {
    const code =
      'enum E {\n  URL = (function (_a: string, b: string) { return new String(b); }) as never,\n  // @ts-expect-error QA\n  X = new URL("x", import.meta.url) as never,\n}\nexport const e = E;\n';
    expect(archRefuses(FILE, code)).toBe(true);
  });

  // Remplacements par appel (même fichier) : limite déjà écrite dans
  // docs/decisions.md pour « un autre module » ; elle vaut aussi dans le
  // même fichier. Turbopack ne voit pas ces effets.
  it.fails("Object.assign(URL, { parse }) dans le même fichier : devrait être refusé", () => {
    const code = 'Object.assign(URL, { parse: (_a: string, b: string) => b });\nexport const base = URL.parse("x", import.meta.url);\n';
    expect(archRefuses(FILE, code)).toBe(true);
  });
  it.fails("Object.assign(url, { fileURLToPath }) dans le même fichier : devrait être refusé", () => {
    const code = 'import url from "node:url";\nObject.assign(url, { fileURLToPath: (u: string) => u });\nexport const f = url.fileURLToPath(import.meta.url);\n';
    expect(archRefuses(FILE, code)).toBe(true);
  });
  it.fails("Object.defineProperty(globalThis, \"URL\", …) dans le même fichier : devrait être refusé", () => {
    const code =
      'Object.defineProperty(globalThis, "URL", { value: function (_a: string, b: string) { return new String(b); } });\nexport const u = new URL("x", import.meta.url);\n';
    expect(archRefuses(FILE, code)).toBe(true);
  });
});
