// T14b — QA tour 2 : ESLint sur les 6 trous fermés au tour 2, variantes des
// modificateurs (Object.assign, Reflect.set…) et faux positifs.
//
// Règle de blocage (docs/MODE-AUTONOME.md) : seul un contournement PROUVÉ au
// build, qui charge un module protégé sans modifier un fichier surveillé, est
// bloquant. Les formes ci-dessous ne changent `URL` / `URL.parse` /
// `fileURLToPath` qu'à l'EXÉCUTION : Turbopack lit le code statiquement et ne
// relie jamais `URL.parse(…)` ou un `URL` remplacé à import.meta.url. Les
// trous restants sont donc des `it.fails` NON bloquants (bloc final).
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { builtinModules } from "node:module";
import { ESLint } from "eslint";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, collectUsages, formatViolations, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const R_URL = /import\.meta\.url hors liste blanche/;
const FILE = "src/app/qa/a.ts";
const testInclude = vitestConfig.test?.include ?? [];

/** Le test d'architecture signale-t-il `import.meta.url` hors liste blanche ? */
function archRefuses(file: string, code: string): boolean {
  return collectUsages(file, code).some((u) => u.kind === "syntax" && R_URL.test(u.rule));
}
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

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});
/** Dépôt miniature complet (le fichier est bien parcouru par checkImportBoundaries). */
function check(extra: Record<string, string>): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t14b-qa2-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  const base: Record<string, string> = {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { target: "ES2017", module: "esnext", moduleResolution: "bundler", allowJs: true, strict: true, noEmit: true, jsx: "react-jsx", paths: { "@/*": ["./src/*"] } },
    }),
    "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", private: true, type: "module" }),
    "src/server/auth/index.ts": "export const getDataAccess = () => ({});\n",
    "src/server/auth/repositories/screens.ts": "export const assignInTx = () => 1;\n",
  };
  for (const [rel, content] of Object.entries({ ...base, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return checkImportBoundaries(root, { testInclude, builtinModules });
}
const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;

const W = 'import { Worker as W } from "node:worker_threads";\n';
const GET_TS = 'export function GET() { new W(new URL("../../server/auth/repositories/screens.ts", base)); return new Response("x"); }\n';

// ---------------------------------------------------------------------------
// 1. ESLint sur les 6 cas fermés au tour 2 (ils n'étaient vérifiés que par le
//    test d'architecture).
// ---------------------------------------------------------------------------

describe("QA T14b tour 2 — les 6 trous du tour 1 sont aussi refusés par ESLint", () => {
  it.each([
    ["URL.parse = (a, b) => b puis URL.parse(\"x\", import.meta.url)", `${W}URL.parse = ((_a: string, b: string) => b) as never;\nconst base = URL.parse("x", import.meta.url);\n${GET_TS}`],
    ["URL[\"parse\"] = …", 'URL["parse"] = ((_a: string, b: string) => b) as never;\nexport const base = URL.parse("x", import.meta.url);\n'],
    ["membre d'enum URL utilisé dans l'enum", 'enum E {\n  URL = (function (_a: string, b: string) { return new String(b); }) as never,\n  // @ts-expect-error QA\n  X = new URL("x", import.meta.url) as never,\n}\nexport const e = E;\n'],
    ["Object.assign(URL, { parse })", 'Object.assign(URL, { parse: (_a: string, b: string) => b });\nexport const base = URL.parse("x", import.meta.url);\n'],
    ["Object.assign(url, { fileURLToPath })", 'import url from "node:url";\nObject.assign(url, { fileURLToPath: (u: string) => u });\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["Object.defineProperty(globalThis, \"URL\", …)", 'Object.defineProperty(globalThis, "URL", { value: function (_a: string, b: string) { return new String(b); } });\nexport const u = new URL("x", import.meta.url);\n'],
  ])("%s : refusé par ESLint (et toujours par le test d'architecture)", async (_label, code) => {
    expect(archRefuses(FILE, code), code).toBe(true);
    expect(await lintRefuses(FILE, code), code).toBe(true);
  });

  it("URL.parse réaffecté : refusé aussi dans un dépôt miniature complet", () => {
    const code = `${W}URL.parse = ((_a: string, b: string) => b) as never;\nconst base = URL.parse("x", import.meta.url);\n${GET_TS}`;
    const v = check({ "src/app/qa/route.ts": code });
    expect(v.filter((x) => x.file === "src/app/qa/route.ts" && R_URL.test(x.rule)).length, show(v)).toBeGreaterThan(0);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 2. Variantes des modificateurs : refusées par les deux.
// ---------------------------------------------------------------------------

describe("QA T14b tour 2 — variantes des modificateurs refusées (test d'architecture et ESLint)", () => {
  it.each([
    ["Reflect.defineProperty(globalThis, \"URL\", …)", 'Reflect.defineProperty(globalThis, "URL", { value: function (_a: string, b: string) { return new String(b); } });\nexport const u = new URL("x", import.meta.url);\n'],
    ["Reflect.set(globalThis, \"URL\", …)", 'Reflect.set(globalThis, "URL", function (_a: string, b: string) { return new String(b); });\nexport const u = new URL("x", import.meta.url);\n'],
    ["Reflect.set(URL, \"parse\", …)", 'Reflect.set(URL, "parse", (_a: string, b: string) => b);\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["Object.defineProperties(window, { URL: … })", 'Object.defineProperties(window, { URL: { value: function (_a: string, b: string) { return new String(b); } } });\nexport const u = new URL("x", import.meta.url);\n'],
    ["Object.assign(self, { URL })", 'Object.assign(self, { URL: function (_a: string, b: string) { return new String(b); } });\nexport const u = new URL("x", import.meta.url);\n'],
    ["Object.assign(global, { URL })", 'Object.assign(global, { URL: function (_a: string, b: string) { return new String(b); } });\nexport const u = new URL("x", import.meta.url);\n'],
    ["Object.setPrototypeOf(URL, …) puis URL.parse", 'Object.setPrototypeOf(URL, { parse: (_a: string, b: string) => b });\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["Object.defineProperty(URL, \"parse\", …)", 'Object.defineProperty(URL, "parse", { value: (_a: string, b: string) => b });\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["(Object.assign)(URL, …) entre parenthèses", '(Object.assign)(URL, { parse: (_a: string, b: string) => b });\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["Object.assign((globalThis), { URL })", 'Object.assign((globalThis), { URL: function (_a: string, b: string) { return new String(b); } });\nexport const u = new URL("x", import.meta.url);\n'],
    ["Object?.assign(URL, …) (chaînage optionnel)", 'Object?.assign(URL, { parse: (_a: string, b: string) => b });\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["modificateur dans une fonction jamais appelée (analyse prudente)", 'export function piege() { Object.assign(globalThis, { URL: class {} }); }\nexport const u = new URL("x", import.meta.url);\n'],
    ["Object.assign(url, …) sur un espace de noms import * as url", 'import * as url from "node:url";\nObject.assign(url, { fileURLToPath: (u: string) => u });\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["Reflect.set(url, \"fileURLToPath\", …)", 'import url from "node:url";\nReflect.set(url, "fileURLToPath", (u: string) => u);\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["URL.parse ??= … (affectation logique)", 'URL.parse ??= ((_a: string, b: string) => b) as never;\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["URL réaffecté dans un fichier .js", 'Object.assign(globalThis, { URL: function (_a, b) { return new String(b); } });\nexport const u = new URL("x", import.meta.url);\n'],
  ])("%s : refusé", async (label, code) => {
    const file = label.includes(".js") ? "src/app/qa/a.js" : FILE;
    expect(archRefuses(file, code), code).toBe(true);
    expect(await lintRefuses(file, code), code).toBe(true);
  });

  // Le test d'architecture voit ces formes ; ESLint (sélecteurs sur
  // `callee.property.name`, `Identifier` direct, `object.name='URL'`) non.
  it.each([
    ["Object[\"assign\"](URL, …) (clé en chaîne)", 'Object["assign"](URL, { parse: (_a: string, b: string) => b });\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["Reflect[\"set\"](self, \"URL\", …)", 'Reflect["set"](self, "URL", function (_a: string, b: string) { return new String(b); });\nexport const u = new URL("x", import.meta.url);\n'],
    ["Object.assign(globalThis as never, { URL })", 'Object.assign(globalThis as never, { URL: function (_a: string, b: string) { return new String(b); } });\nexport const u = new URL("x", import.meta.url);\n'],
    ["Object.assign(URL!, { parse })", 'Object.assign(URL!, { parse: (_a: string, b: string) => b });\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["globalThis.URL.parse = …", 'globalThis.URL.parse = ((_a: string, b: string) => b) as never;\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["Function.prototype.parse = … puis delete URL.parse", 'delete (URL as { parse?: unknown }).parse;\n(Function.prototype as never as Record<string, unknown>).parse = (_a: string, b: string) => b;\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["membre d'enum \"URL\" écrit en chaîne", 'enum E {\n  "URL" = (function (_a: string, b: string) { return new String(b); }) as never,\n  // @ts-expect-error QA\n  X = new URL("x", import.meta.url) as never,\n}\nexport const e = E;\n'],
    ["Object.assign(url as never, { fileURLToPath })", 'import url from "node:url";\nObject.assign(url as never, { fileURLToPath: (u: string) => u });\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["Object[\"assign\"](url, { fileURLToPath })", 'import url from "node:url";\nObject["assign"](url, { fileURLToPath: (u: string) => u });\nexport const f = url.fileURLToPath(import.meta.url);\n'],
  ])("%s : refusé par le test d'architecture", (_label, code) => {
    expect(archRefuses(FILE, code), code).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Pas de faux positif
// ---------------------------------------------------------------------------

describe("QA T14b tour 2 — formes légitimes acceptées (pas de faux positif)", () => {
  const OK = "src/server/db/x.ts";

  it.each([
    ["Object.assign({}, x) + new URL", 'const x = { a: 1 };\nexport const copie = Object.assign({}, x);\nexport const u = new URL("./x", import.meta.url);\n'],
    ["Object.assign({}, x) + URL.parse", 'const x = { a: 1 };\nexport const copie = Object.assign({}, x);\nexport const u = URL.parse("./x", import.meta.url);\n'],
    ["Object.assign({}, x) + fileURLToPath nommé", 'import { fileURLToPath } from "node:url";\nexport const copie = Object.assign({}, { a: 1 });\nexport const p = fileURLToPath(import.meta.url);\n'],
    ["Object.assign({}, x) + url.fileURLToPath (espace de noms)", 'import * as url from "node:url";\nexport const copie = Object.assign({}, { a: 1 });\nexport const p = url.fileURLToPath(import.meta.url);\n'],
    ["Object.assign(o, …) sur un objet local + new URL", 'const o: Record<string, number> = {};\nObject.assign(o, { a: 1 });\nexport const u = new URL("./x", import.meta.url);\n'],
    ["Object.defineProperty(exports, …) + new URL", 'const exp = {};\nObject.defineProperty(exp, "__esModule", { value: true });\nexport const u = new URL("./x", import.meta.url);\n'],
    ["obj.parse = … + new URL (parse ne concerne que URL.parse)", 'const obj = { parse: (s: string) => s };\nobj.parse = (s: string) => s.trim();\nexport const u = new URL("./x", import.meta.url);\n'],
    ["const parse déclaré (pas réaffecté) + URL.parse", 'const parse = (s: string) => JSON.parse(s) as unknown;\nexport const v = parse("1");\nexport const u = URL.parse("./x", import.meta.url);\n'],
    ["Object.freeze(URL), Object.keys(globalThis) (lecture seule)", 'Object.freeze({ URL });\nexport const k = Object.keys(globalThis);\nexport const u = new URL("./x", import.meta.url);\n'],
    ["Object.assign({}, URL) (URL en source, pas en cible)", 'export const copie = Object.assign({}, URL);\nexport const u = new URL("./x", import.meta.url);\n'],
    ["membre d'enum Url (autre nom)", 'export enum E { Url = 1, Autre = 2 }\nexport const u = new URL("./x", import.meta.url);\n'],
    ["Reflect.get(globalThis, \"URL\") (lecture)", 'export const g = Reflect.get(globalThis, "URL");\nexport const u = new URL("./x", import.meta.url);\n'],
  ])("%s : accepté (test d'architecture et ESLint)", async (_label, code) => {
    expect(archSyntax(OK, code), code).toEqual([]);
    expect(await lintSyntax(OK, code), code).toEqual([]);
  });

  // ESLint, sans relier les noms, refuse par prudence tout objet nommé passé
  // à un modificateur dans un fichier qui écrit `x.fileURLToPath(…)` (limite
  // documentée) ; le test d'architecture accepte.
  it("Object.assign(o, …) sur un objet local + url.fileURLToPath : accepté par le test d'architecture, refusé par ESLint (prudence documentée)", async () => {
    const code = 'import * as url from "node:url";\nconst o: Record<string, number> = {};\nObject.assign(o, { a: 1 });\nexport const p = url.fileURLToPath(import.meta.url);\n';
    expect(archSyntax(OK, code), code).toEqual([]);
    expect(await lintRefuses(OK, code)).toBe(true);
  });

  // Refus prudent attendu : n'importe quel `x.parse = …` du fichier rend
  // `URL.parse(…, import.meta.url)` suspect pour le test d'architecture.
  it("obj.parse = … sans rapport + URL.parse : refus prudent du test d'architecture", () => {
    const code = 'const obj = { parse: (s: string) => s };\nobj.parse = (s: string) => s.trim();\nexport const u = URL.parse("./x", import.meta.url);\n';
    expect(archRefuses(OK, code)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. Non bloquant — backlog : trous restants (exécution seulement ; Turbopack
//    ne voit pas ces remplacements, aucun chargement de module au build).
// ---------------------------------------------------------------------------

describe("QA T14b tour 2 — non bloquant / backlog : trous restants", () => {
  // Objet cible écrit par une expression (`globalThis.URL`, `window.URL`,
  // `Function.prototype`, `url.default`) : `collectFileBindings` ne retient
  // que les identifiants nus en 1er argument.
  it.fails("Object.assign(globalThis.URL, { parse }) puis URL.parse : devrait être refusé (test d'architecture)", () => {
    const code = 'Object.assign(globalThis.URL, { parse: (_a: string, b: string) => b });\nexport const u = URL.parse("x", import.meta.url);\n';
    expect(archRefuses(FILE, code)).toBe(true);
  });
  it.fails("Object.assign(window.URL, { parse }) puis URL.parse : devrait être refusé (test d'architecture)", () => {
    const code = 'Object.assign(window.URL, { parse: (_a: string, b: string) => b });\nexport const u = URL.parse("x", import.meta.url);\n';
    expect(archRefuses(FILE, code)).toBe(true);
  });
  it.fails("delete URL.parse + Object.assign(Function.prototype, { parse }) : devrait être refusé (test d'architecture)", () => {
    const code = 'delete (URL as { parse?: unknown }).parse;\nObject.assign(Function.prototype, { parse: (_a: string, b: string) => b });\nexport const u = URL.parse("x", import.meta.url);\n';
    expect(archRefuses(FILE, code)).toBe(true);
  });
  it.fails("Object.assign(url.default, { fileURLToPath }) (import * as url) : devrait être refusé (test d'architecture)", () => {
    const code = 'import * as url from "node:url";\nObject.assign(url.default, { fileURLToPath: (u: string) => u });\nexport const f = url.fileURLToPath(import.meta.url);\n';
    expect(archRefuses(FILE, code)).toBe(true);
  });
  // Alias de l'objet global : non relié (pas d'analyse de flux).
  it.fails("const g = globalThis; Object.assign(g, { URL }) : devrait être refusé (test d'architecture)", () => {
    const code = 'const g = globalThis;\nObject.assign(g, { URL: function (_a: string, b: string) { return new String(b); } });\nexport const u = new URL("x", import.meta.url);\n';
    expect(archRefuses(FILE, code)).toBe(true);
  });

  // ESLint moins aligné que le test d'architecture (qui, lui, refuse ces
  // formes, voir bloc 2) : sélecteurs sur `callee.property.name` (pas la clé
  // en chaîne), 1er argument `Identifier` direct (pas `as` / `!`),
  // `object.name='URL'` pour `.parse =`, `TSEnumMember > Identifier` (pas
  // `Literal`). Alignement facile, à faire si on y revient.
  it.fails.each([
    ["Object[\"assign\"](URL, …)", 'Object["assign"](URL, { parse: (_a: string, b: string) => b });\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["Reflect[\"set\"](self, \"URL\", …)", 'Reflect["set"](self, "URL", function (_a: string, b: string) { return new String(b); });\nexport const u = new URL("x", import.meta.url);\n'],
    ["Object.assign(globalThis as never, …)", 'Object.assign(globalThis as never, { URL: function (_a: string, b: string) { return new String(b); } });\nexport const u = new URL("x", import.meta.url);\n'],
    ["Object.assign(URL!, …)", 'Object.assign(URL!, { parse: (_a: string, b: string) => b });\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["globalThis.URL.parse = …", 'globalThis.URL.parse = ((_a: string, b: string) => b) as never;\nexport const u = URL.parse("x", import.meta.url);\n'],
    ["membre d'enum \"URL\" en chaîne", 'enum E {\n  "URL" = (function (_a: string, b: string) { return new String(b); }) as never,\n  // @ts-expect-error QA\n  X = new URL("x", import.meta.url) as never,\n}\nexport const e = E;\n'],
    ["Object.assign(url as never, { fileURLToPath })", 'import url from "node:url";\nObject.assign(url as never, { fileURLToPath: (u: string) => u });\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["Object[\"assign\"](url, { fileURLToPath })", 'import url from "node:url";\nObject["assign"](url, { fileURLToPath: (u: string) => u });\nexport const f = url.fileURLToPath(import.meta.url);\n'],
  ])("%s : devrait être refusé par ESLint", async (_label, code) => {
    expect(await lintRefuses(FILE, code), code).toBe(true);
  });
});
