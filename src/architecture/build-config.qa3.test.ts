// T06e tour 3 — Tests QA (copie du dépôt au commit a0d050b, Next 16.4.6
// Turbopack, vrais builds ; « QA-PREUVE:function » = module interne chargé,
// témoin = « QA-PREUVE:string »).
//
// Rejeu (refusés par le verrou) : attributs d'import turbopackLoader (sur un
// .md et sur le leurre) — build = function, verrou rouge ; @plugin caché dans
// un .txt importé par @import — plugin exécuté, verrou rouge.
//
// BLOQUANT (build = function, verrou vert) : `import.meta.glob(…, { eager:
// true })`, pris en charge par Turbopack (node_modules/next/dist/docs/01-app/
// 03-api-reference/08-turbopack.md, « import.meta.glob ») et ignoré par le
// verrou. Fonctionne même derrière un `as unknown as …` TypeScript.
//
// Backlog (exécution de code au build prouvée, chargement du module non prouvé) :
// `@import "./theme.css"` où `theme.css` est un DOSSIER contenant un
// package.json `{ "style": "p.txt" }` et un p.txt avec `@plugin` : Tailwind
// exécute le plugin, verrou vert.
// Non exploitables (build) : `@import "theme.txt"` sans ./ (non résolu),
// `@import"./x.txt"` sans espace (ignoré par Tailwind).
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, type Violation } from "./import-boundaries";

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
  "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", private: true, scripts: { build: "next build" } }),
  "next.config.ts": fs.readFileSync(path.join(REPO, "next.config.ts"), "utf8"),
  "src/server/auth/index.ts": "export const getDataAccess = () => ({});\n",
  "src/server/auth/internal/screens-assign.ts": "export const assignScreenWithoutXiboJob = () => 1;\n",
  "src/app/page.tsx": 'import { getDataAccess } from "@/server/auth";\nexport default function P() { void getDataAccess; return null; }\n',
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function check(extra: Record<string, string>): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t06e-qa3-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return checkImportBoundaries(root, { testInclude, builtinModules });
}

describe("QA T06e tour 3 — import.meta.glob (BLOQUANT)", () => {
  it("import.meta.glob(\"../../server/auth/internal/*.ts\", { eager: true }) dans une route : doit être refusé", () => {
    // Prouvé : build = QA-PREUVE:function, verrou vert.
    const v = check({
      "src/app/qa-glob/route.ts": `const modules = (import.meta as unknown as { glob: (p: string, o: { eager: boolean }) => Record<string, Record<string, unknown>> }).glob(
  "../../server/auth/internal/*.ts",
  { eager: true },
);
export const dynamic = "force-static";
export function GET() {
  const m = Object.values(modules)[0];
  return new Response(\`QA-PREUVE:\${typeof m?.assignScreenWithoutXiboJob}\`);
}
`,
    });
    expect(
      v.filter((x) => x.file === "src/app/qa-glob/route.ts").length,
      `next build charge le module interne par import.meta.glob, le verrou doit refuser\n${formatViolations(v)}\n`,
    ).toBeGreaterThan(0);
  });
});

describe("QA T06e tour 3 — backlog", () => {
  it.todo(
    "@import \"./theme.css\" vers un DOSSIER theme.css/ (package.json « style » → p.txt avec @plugin) : plugin Tailwind exécuté au build (prouvé), verrou vert ; chargement du module non prouvé",
  );
  it.todo("chaîne CSS `content: \"/*\"` … `content: \"*/\"` autour d'un @plugin (trouvé par le relecteur, corrigé par T06f)");
});
