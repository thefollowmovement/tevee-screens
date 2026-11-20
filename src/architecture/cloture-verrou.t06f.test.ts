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
    ["url", 'export const u = new URL("./x", import.meta.url);\n'],
    ["dirname", "export const d = import.meta.dirname;\n"],
    ["filename", "export const f = import.meta.filename;\n"],
    ["url en chaînage optionnel", "export const u = import.meta?.url;\n"],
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
