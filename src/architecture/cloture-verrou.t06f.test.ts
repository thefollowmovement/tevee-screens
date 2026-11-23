// T06f — Clôture du verrou d'attribution.
//
// 1. Protection structurelle : l'attribution sans tâche Xibo n'existe que dans
//    src/test-utils/, que le code de l'application ne peut pas importer.
// 2. CSS : les commentaires sont retirés en sautant les chaînes
//    (`content: "/*"` … `content: "*/"` ne cache plus un @plugin).
// 3. import.meta : seulement .url, .dirname, .filename hors des tests.
// 4. @import CSS : la cible doit être un fichier .css ordinaire ; aucun
//    package.json sous src/.
// Chaque cas est un dépôt miniature en dossier temporaire.
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { ESLint } from "eslint";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, cssVisibleTexts, formatViolations, type Violation } from "./import-boundaries";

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
  "src/test-utils/screens-assign.ts":
    'import { assignInTx } from "@/server/auth/repositories/screens";\nexport const assignScreenWithoutXiboJob = () => assignInTx();\n',
  "src/app/page.tsx": 'import { getDataAccess } from "@/server/auth";\nexport default function P() { void getDataAccess; return null; }\n',
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(extra: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t06f-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

const check = (extra: Record<string, string> = {}): Violation[] =>
  checkImportBoundaries(fixture(extra), { testInclude, builtinModules });
const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;

function expectRefused(v: readonly Violation[], file: string, rule: RegExp, target?: string) {
  const hits = v.filter((x) => x.file === file && rule.test(x.rule) && (target === undefined || x.target.includes(target)));
  expect(hits.length, `${file} devait être refusé (${rule}${target ? `, ${target}` : ""})${show(v)}`).toBeGreaterThan(0);
}

const eslint = new ESLint({ cwd: REPO });
async function lintErrors(file: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath: path.join(REPO, file) });
  return (result?.messages ?? []).filter((m) => m.ruleId === "no-restricted-syntax" || m.ruleId === "no-restricted-imports");
}

// ---------------------------------------------------------------------------
// 1. Protection structurelle
// ---------------------------------------------------------------------------

describe("T06f — l'attribution sans tâche Xibo n'existe que pour les tests", () => {
  it("le dépôt miniature (fonction dans src/test-utils/) passe le verrou", () => {
    const v = check({
      "src/server/auth/rules.test.ts": 'import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";\nvoid assignScreenWithoutXiboJob;\n',
    });
    expect(v, show(v)).toEqual([]);
  });

  it.each(["src/app/admin/page.tsx", "src/server/screens/assignment.ts", "src/worker/jobs/x.ts", "src/server/auth/x.ts"])(
    "%s importe src/test-utils/screens-assign : refusé par le test d'architecture",
    (file) => {
      const v = check({
        [file]: 'import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n',
      });
      expectRefused(v, file, /fichier de test importé par du code qui n'est pas un test/);
    },
  );

  it.each(["src/app/admin/page.tsx", "src/server/screens/assignment.ts", "src/worker/jobs/x.ts", "src/server/auth/x.ts"])(
    "%s importe src/test-utils/screens-assign : refusé par ESLint",
    async (file) => {
      const errors = await lintErrors(file, 'import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n');
      expect(errors.length, file).toBeGreaterThan(0);
    },
    60_000,
  );

  it("la famille « module interne » protège toujours un futur src/server/auth/internal/", () => {
    const v = check({
      "src/server/auth/internal/x.ts": "export const x = 1;\n",
      "src/app/admin/page.tsx": 'import { x } from "@/server/auth/internal/x";\nexport default function P() { void x; return null; }\n',
    });
    expectRefused(v, "src/app/admin/page.tsx", /module interne de la garde/);
  });
});

// ---------------------------------------------------------------------------
// 2. CSS : commentaires retirés en sautant les chaînes
// ---------------------------------------------------------------------------

describe("T06f — CSS : une chaîne qui contient /* ou */ n'ouvre ni ne ferme de commentaire", () => {
  const R_CSS = /@plugin \/ @config dans un fichier CSS/;

  it.each([
    ["guillemets (motif du relecteur)", '@import "tailwindcss";\n.a { content: "/*"; }\n@plugin "../../scripts/x.cjs";\n.b { content: "*/"; }\n'],
    ["apostrophes", "@import \"tailwindcss\";\n.a { content: '/*'; }\n@plugin '../../scripts/x.cjs';\n.b { content: '*/'; }\n"],
    ["guillemet échappé dans la chaîne", '.a { content: "\\"/*"; }\n@config "../../x.js";\n.b { content: "*/"; }\n'],
    ["apostrophe dans une chaîne entre guillemets", '.a { content: "\'/*"; }\n@plugin "x";\n.b { content: "*/\'"; }\n'],
    ["antislash hors d'une chaîne avant le guillemet", '.a\\"b { content: "/*"; }\n@plugin "x";\n.b { content: "*/"; }\n'],
    ["antislash dans un commentaire (Tailwind ne ferme pas sur \\*/)", '/* \\*/\n@plugin "x";\n'],
    ["url() sans guillemets qui contient /*", '.a { background: url(/*); }\n@plugin "x";\n.b { background: url(*/); }\n'],
    ["chaîne coupée par un retour à la ligne", '.a { content: "abc\n"/*"; }\n@plugin "x";\n.b { content: "*/"; }\n'],
  ])("%s : @plugin / @config refusé", (_label, css) => {
    const v = check({ "src/app/globals.css": css });
    expectRefused(v, "src/app/globals.css", R_CSS);
  });

  it("même motif dans un fichier atteint par @import : refusé", () => {
    const v = check({
      "src/app/globals.css": '@import "tailwindcss";\n@import "./theme.css";\n',
      "src/app/theme.css": '.a { content: "/*"; }\n@plugin "x";\n.b { content: "*/"; }\n',
    });
    expectRefused(v, "src/app/theme.css", R_CSS);
  });

  it("un vrai commentaire après une chaîne qui contient /* reste un commentaire (pas de faux positif)", () => {
    const v = check({ "src/app/globals.css": '@import "tailwindcss";\n.a { content: "/*"; }\n/* voir @plugin plus tard */\nbody {}\n' });
    expect(v, show(v)).toEqual([]);
  });

  it("chaque lecture garde la position des lignes", () => {
    for (const text of cssVisibleTexts('/* a\nb */\n.a { content: "/*"; }\n')) {
      expect(text.split("\n")).toHaveLength(4);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. import.meta : seulement .url, .dirname, .filename
// ---------------------------------------------------------------------------

describe("T06f — import.meta hors des tests", () => {
  const R_META = /import\.meta autre que \.url, \.dirname, \.filename/;

  it.each([
    ["glob", 'export const m = import.meta.glob("../../server/auth/internal/*.ts", { eager: true });\n'],
    ["glob derrière as unknown as", 'export const m = (import.meta as unknown as { glob: (p: string) => unknown }).glob("./*.ts");\n'],
    ["glob entre parenthèses", "export const m = (import.meta).glob(\"./*.ts\");\n"],
    ["glob en chaînage optionnel", "export const m = import.meta?.glob(\"./*.ts\");\n"],
    ["glob par crochets", 'export const m = (import.meta as any)["glob"]("./*.ts");\n'],
    ["webpackContext", 'export const m = import.meta.webpackContext("./", { recursive: true });\n'],
    ["resolve", 'export const p = import.meta.resolve("./x");\n'],
    ["import.meta seul", "export const m = import.meta;\n"],
    ["déstructuration", "export const { glob } = import.meta;\n"],
    ["passé à une fonction", "const f = (x: unknown) => x;\nexport const m = f(import.meta);\n"],
    ["non-null puis glob", "export const m = import.meta!.glob(\"./*.ts\");\n"],
    ["satisfies puis glob", "export const m = (import.meta satisfies object as any).glob(\"./*.ts\");\n"],
  ])("%s : refusé (test d'architecture et ESLint)", async (_label, code) => {
    const file = "src/app/qa/route.ts";
    expectRefused(check({ [file]: code }), file, R_META);
    expect((await lintErrors(file, code)).some((m) => /import\.meta autre que/.test(m.message)), code).toBe(true);
  }, 60_000);

  it.each([
    ["url en 2e argument direct de new URL", 'export const u = new URL("./x", import.meta.url);\n'],
    ["dirname", "export const d = import.meta.dirname;\n"],
    ["filename", "export const f = import.meta.filename;\n"],
    ["fileURLToPath(import.meta.url)", 'import { fileURLToPath } from "node:url";\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["new.target n'est pas visé", "export class A { constructor() { void new.target; } }\n"],
  ])("%s : permis", async (_label, code) => {
    const file = "src/server/db/x.ts";
    const v = check({ [file]: code });
    expect(v.filter((x) => R_META.test(x.rule)), show(v)).toEqual([]);
    expect((await lintErrors(file, code)).filter((m) => /import\.meta/.test(m.message))).toEqual([]);
  }, 60_000);

  it("dans un test Vitest : permis (les tests sont exemptés)", () => {
    const v = check({ "src/lib/x.test.ts": 'export const m = import.meta.glob("./*.ts");\n' });
    expect(v.filter((x) => R_META.test(x.rule)), show(v)).toEqual([]);
  });

  it("dans un fichier racine ou scripts/ : refusé aussi", () => {
    const v = check({ "x.config.ts": "export const m = import.meta.glob;\n", "scripts/x.ts": "export const m = import.meta.env;\n" });
    expectRefused(v, "x.config.ts", R_META);
    expectRefused(v, "scripts/x.ts", R_META);
  });
});

// ---------------------------------------------------------------------------
// 4. @import CSS vers un dossier ; package.json sous src/
// ---------------------------------------------------------------------------

describe("T06f — @import CSS : cible = fichier .css ordinaire", () => {
  const R_NOT_FILE = /@import local dont la cible n'est pas un fichier \.css ordinaire/;
  const R_NESTED = /package\.json imbriqué sous src\//;

  it("@import \"./theme.css\" vers un DOSSIER theme.css/ (package.json « style » → p.txt avec @plugin) : refusé (QA T06e tour 3)", () => {
    const v = check({
      "src/app/globals.css": '@import "tailwindcss";\n@import "./theme.css";\n',
      "src/app/theme.css/package.json": JSON.stringify({ style: "p.txt" }),
      "src/app/theme.css/p.txt": '@plugin "../../../scripts/qa-plugin.cjs";\n',
    });
    expectRefused(v, "src/app/globals.css", R_NOT_FILE, "./theme.css");
    expectRefused(v, "src/app/theme.css/package.json", R_NESTED);
  });

  it("@import local vers un fichier absent : refusé", () => {
    const v = check({ "src/app/globals.css": '@import "./absent.css";\n' });
    expectRefused(v, "src/app/globals.css", R_NOT_FILE, "./absent.css");
  });

  it("@import local vers un lien symbolique : refusé", () => {
    const root = fixture({ "src/app/globals.css": '@import "./lien.css";\n', "src/styles/vrai.css": "body {}\n" });
    fs.symlinkSync(path.join(root, "src/styles/vrai.css"), path.join(root, "src/app/lien.css"));
    const v = checkImportBoundaries(root, { testInclude, builtinModules });
    expectRefused(v, "src/app/globals.css", R_NOT_FILE, "./lien.css");
  });

  it("package.json sous src/, même sans code à côté : refusé ; hors de src/ sans code : accepté", () => {
    const v = check({ "src/app/styles/package.json": "{}", "src/app/styles/a.txt": "x\n", ".github/actions/x/package.json": "{}" });
    expectRefused(v, "src/app/styles/package.json", R_NESTED);
    expect(v.filter((x) => x.file.startsWith(".github/")), show(v)).toEqual([]);
  });

  it("@import local vers un vrai fichier .css : accepté", () => {
    const v = check({ "src/app/globals.css": '@import "tailwindcss";\n@import "./theme.css";\n', "src/app/theme.css": "body {}\n" });
    expect(v, show(v)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. new URL("…", import.meta.url) = import de sa cible, quel que soit l'appel
// ---------------------------------------------------------------------------

describe("T06f tour 2 — new URL(…, import.meta.url) contrôlé comme un import", () => {
  const R_REPO = /dépôts de la garde/;
  const R_RAW = /base brute/;
  const R_TEST = /fichier de test importé par du code qui n'est pas un test/;
  const R_NON_LITERAL = /chemin calculé/;
  const route = (body: string) => `export const dynamic = "force-static";\nexport async function GET() {\n${body}\n  return new Response("x");\n}\n`;
  const FILE = "src/app/qa/route.ts";

  it.each([
    ["Worker renommé", R_REPO, `import { Worker as W } from "node:worker_threads";\n${route('  new W(new URL("../../server/auth/repositories/screens.ts", import.meta.url));')}`],
    ["URL dans une constante puis new Worker(u)", R_REPO, `import { Worker } from "node:worker_threads";\n${route('  const u = new URL("../../server/auth/repositories/screens.ts", import.meta.url);\n  new Worker(u);')}`],
    ["Worker déstructuré vers la base brute", R_RAW, `import * as wt from "node:worker_threads";\nconst { Worker: W4 } = wt;\n${route('  new W4(new URL("../../server/db/unsafe-system.ts", import.meta.url));')}`],
    ["new URL seul vers src/test-utils/screens-assign.ts", R_TEST, route('  void new URL("../../test-utils/screens-assign.ts", import.meta.url);')],
    ["… .href", R_TEST, route('  void new URL("../../test-utils/screens-assign.ts", import.meta.url).href;')],
    ["base rangée dans une constante", /import\.meta\.url hors liste blanche/, `const base = import.meta.url;\n${route('  void new URL("../../server/auth/repositories/screens.ts", base);')}`],
    ["base new URL(import.meta.url)", R_REPO, route('  void new URL("../../server/auth/repositories/screens.ts", new URL(import.meta.url));')],
    ["base import.meta.url derrière as", R_REPO, route('  void new URL("../../server/auth/repositories/screens.ts", import.meta.url as string);')],
    ["chemin avec %72 (r encodé)", R_REPO, route('  void new URL("../../server/auth/%72epositories/screens.ts", import.meta.url);')],
    ["chemin avec ?requête#ancre", R_REPO, route('  void new URL("../../server/auth/repositories/screens.ts?x=1#y", import.meta.url);')],
    ["URL.parse", R_REPO, route('  void URL.parse("../../server/auth/repositories/screens.ts", import.meta.url);')],
    ["gabarit sans ${}", R_REPO, route("  void new URL(`../../server/auth/repositories/screens.ts`, import.meta.url);")],
    ["chemin calculé", R_NON_LITERAL, route('  const n = "screens";\n  void new URL("../../server/auth/repositories/" + n + ".ts", import.meta.url);')],
    ["chemin calculé (gabarit)", R_NON_LITERAL, route('  const n = "screens";\n  void new URL(`../../server/auth/repositories/${n}.ts`, import.meta.url);')],
    ["casse différente (trouvé sous macOS/Windows)", R_REPO, route('  void new URL("../../server/Auth/Repositories/screens.ts", import.meta.url);')],
  ])("%s : refusé", (_label, rule, code) => {
    expectRefused(check({ "src/server/db/unsafe-system.ts": "export const rawDb = 1;\n", [FILE]: code }), FILE, rule);
  });

  it("ESLint refuse aussi new URL(<calculé>, import.meta.url)", async () => {
    const errors = await lintErrors(FILE, 'export const f = (n: string) => new URL(n, import.meta.url);\n');
    expect(errors.some((m) => /chemin calculé/.test(m.message))).toBe(true);
  }, 60_000);

  it("permis : dossier (même absent), fichier absent, URL absolue, base qui n'est pas import.meta, fichier non-code, utilitaire de test depuis vitest.config.mts", () => {
    const v = check({
      "src/worker/chemins.ts": 'export const migrations = new URL("../../drizzle/", import.meta.url);\nexport const autre = new URL("../../absent/", import.meta.url);\n',
      "src/assets/logo.png": "png",
      "src/app/qa/route.ts": route(
        '  void new URL("../../assets/logo.png", import.meta.url);\n  void new URL("./absent.ts", import.meta.url);\n  void new URL("https://example.com/x", import.meta.url);\n  void new URL("data:text/plain,x", import.meta.url);\n  void new URL("/connexion", "http://localhost");',
      ),
      "src/proxy.ts": 'export function proxy(request: Request) { return Response.redirect(new URL("/connexion", request.url)); }\n',
      "vitest.config.mts": 'export const vide = new URL("./src/test-utils/screens-assign.ts", import.meta.url);\nexport default {};\n',
    });
    expect(v, show(v)).toEqual([]);
  });

  it("un point d'entrée peut désigner un utilitaire de test par URL, mais pas un module protégé", () => {
    const v = check({ "vitest.config.mts": 'export const x = new URL("./src/server/auth/repositories/screens.ts", import.meta.url);\nexport default {};\n' });
    expectRefused(v, "vitest.config.mts", R_REPO);
  });
});

// ---------------------------------------------------------------------------
// 6. import.meta.url en liste blanche (tour 3)
// ---------------------------------------------------------------------------

describe("T06f tour 3 — import.meta.url seulement en 2e argument direct ou dans fileURLToPath", () => {
  const R_URL = /import\.meta\.url hors liste blanche/;
  const FILE = "src/app/qa/route.ts";
  const W = 'import { Worker as W } from "node:worker_threads";\nexport const dynamic = "force-static";\n';
  const T = '"../../server/auth/repositories/screens.ts"';

  it.each([
    ["fonction fléchée (cas du relecteur)", `${W}const base = () => import.meta.url;\nexport function GET() { new W(new URL(${T}, base())); return new Response("x"); }\n`],
    ["fonction fléchée, chemin en constante", `${W}const base = () => import.meta.url;\nconst p = ${T};\nexport function GET() { new W(new URL(p, base())); return new Response("x"); }\n`],
    ["return dans une fonction", `${W}function base() { return import.meta.url; }\nexport function GET() { new W(new URL(${T}, base())); return new Response("x"); }\n`],
    ["variable", `${W}const base = import.meta.url;\nexport function GET() { new W(new URL(${T}, base)); return new Response("x"); }\n`],
    ["variable réaffectée", `${W}let base = "";\nbase = import.meta.url;\nexport function GET() { new W(new URL(${T}, base)); return new Response("x"); }\n`],
    ["propriété d'objet", `${W}export function GET() { new W(new URL(${T}, { u: import.meta.url }.u)); return new Response("x"); }\n`],
    ["gabarit", `${W}export function GET() { new W(new URL(${T}, \`\${import.meta.url}\`)); return new Response("x"); }\n`],
    ["concaténation", `${W}export function GET() { new W(new URL(${T}, import.meta.url + "")); return new Response("x"); }\n`],
    ["ternaire", `${W}export function GET() { new W(new URL(${T}, true ? import.meta.url : "")); return new Response("x"); }\n`],
    ["new URL(import.meta.url)", `${W}export function GET() { new W(new URL(${T}, new URL(import.meta.url))); return new Response("x"); }\n`],
    ["import.meta?.url", `${W}export function GET() { new W(new URL(${T}, import.meta?.url)); return new Response("x"); }\n`],
    ["import.meta.url as string", `${W}export function GET() { new W(new URL(${T}, import.meta.url as string)); return new Response("x"); }\n`],
    ["fileURLToPath avec 2 arguments", 'import { fileURLToPath } from "node:url";\nexport const f = fileURLToPath(import.meta.url, {});\n'],
    ["autre fonction à un argument", "export const f = String(import.meta.url);\n"],
    ["seul", "export const u = import.meta.url;\n"],
  ])("%s : refusé (test d'architecture et ESLint)", async (_label, code) => {
    expectRefused(check({ [FILE]: code }), FILE, R_URL);
    expect((await lintErrors(FILE, code)).some((m) => /import\.meta\.url hors liste blanche/.test(m.message)), code).toBe(true);
  }, 60_000);

  it("(import.meta).url : refusé par le test d'architecture (ESLint ne voit pas les parenthèses, sans effet ici)", () => {
    const code = `${W}export function GET() { new W(new URL(${T}, (import.meta).url)); return new Response("x"); }\n`;
    expectRefused(check({ [FILE]: code }), FILE, R_URL);
  });

  it.each([
    ["new URL(fixe, import.meta.url)", 'export const u = new URL("../../assets/", import.meta.url);\n'],
    ["fileURLToPath(import.meta.url)", 'import { fileURLToPath } from "node:url";\nexport const f = fileURLToPath(import.meta.url);\n'],
    ["url.fileURLToPath(import.meta.url)", 'import url from "node:url";\nexport const f = url.fileURLToPath(import.meta.url);\n'],
    ["imbriqué dans path.dirname", 'import path from "node:path";\nimport { fileURLToPath } from "node:url";\nexport const d = path.dirname(fileURLToPath(import.meta.url));\n'],
    ["fileURLToPath(new URL(fixe, import.meta.url)) (vitest.config.mts)", 'import { fileURLToPath } from "node:url";\nexport const d = fileURLToPath(new URL("../../assets/", import.meta.url));\n'],
    ["new URL(\"/connexion\", request.url)", 'export const f = (request: Request) => new URL("/connexion", request.url);\n'],
    ["import.meta.dirname et filename libres", "export const x = [import.meta.dirname, import.meta.filename, `${import.meta.dirname}/x`];\n"],
  ])("%s : permis", async (_label, code) => {
    const v = check({ "src/server/db/x.ts": code });
    expect(v, show(v)).toEqual([]);
    expect(await lintErrors("src/server/db/x.ts", code)).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 7. Trous connus (relecteur, tour 3) : fusion acceptée par Mehdi
// ---------------------------------------------------------------------------

describe("T06f — trous connus de la liste blanche d'import.meta.url (backlog T14)", () => {
  const FILE = "src/app/qa/route.ts";
  const route = (decl: string) => `import { Worker as W } from "node:worker_threads";
${decl}
export const dynamic = "force-static";
export function GET() { new W(new URL("../../server/auth/repositories/screens.ts", base)); return new Response("x"); }
`;

  // Exception Mehdi 2026-11-23 : trou connu, fusion acceptée ; à corriger (backlog T14, 1er point : n'accepter import.meta.url qu'en 2e argument de `new URL` global, et `fileURLToPath` importé de node:url). Repasser en `it` une fois corrigé.
  it.fails("id(\"nope.txt\", import.meta.url) : fonction maison qui renvoie son 2e argument — doit être refusé", () => {
    const v = check({ [FILE]: route('const id = (_a: string, b: string) => b;\nconst base = id("nope.txt", import.meta.url);') });
    expect(v.filter((x) => x.file === FILE).length, show(v)).toBeGreaterThan(0);
  });

  // Exception Mehdi 2026-11-23 : trou connu, fusion acceptée ; à corriger (backlog T14, 1er point : n'accepter import.meta.url qu'en 2e argument de `new URL` global, et `fileURLToPath` importé de node:url). Repasser en `it` une fois corrigé.
  it.fails("const fileURLToPath = (u) => u : fonction locale qui porte le nom permis — doit être refusé", () => {
    const v = check({ [FILE]: route("const fileURLToPath = (u: string) => u;\nconst base = fileURLToPath(import.meta.url);") });
    expect(v.filter((x) => x.file === FILE).length, show(v)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 8. Exceptions exactes (intégration de develop)
// ---------------------------------------------------------------------------

describe("T06f — EXACT_IMPORT_EXCEPTIONS reste exacte", () => {
  const R_ENTRY = /point d'entrée hors application/;
  const MOCK = "export const startMockXibo = () => 1;\n";

  it("le couple listé passe ; un autre test de src/app ou une autre cible restent refusés", () => {
    const v = check({
      "mock-xibo/server.ts": MOCK,
      "scripts/x.ts": "export const x = 1;\n",
      "src/app/ecrans.test.tsx": 'import { startMockXibo } from "../../mock-xibo/server";\nimport { x } from "../../scripts/x";\nvoid startMockXibo; void x;\n',
      "src/app/autre.test.tsx": 'import { startMockXibo } from "../../mock-xibo/server";\nvoid startMockXibo;\n',
      "src/app/(client)/ecrans/page.tsx": 'import { startMockXibo } from "../../../../mock-xibo/server";\nexport default function P() { void startMockXibo; return null; }\n',
    });
    expect(v.filter((x) => x.file === "src/app/ecrans.test.tsx" && x.target === "mock-xibo/server.ts"), show(v)).toEqual([]);
    expectRefused(v, "src/app/ecrans.test.tsx", R_ENTRY, "scripts/x.ts");
    expectRefused(v, "src/app/autre.test.tsx", R_ENTRY, "mock-xibo/server.ts");
    expectRefused(v, "src/app/(client)/ecrans/page.tsx", R_ENTRY, "mock-xibo/server.ts");
  });
});
