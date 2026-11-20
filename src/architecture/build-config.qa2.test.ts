// T06e tour 2 — Tests QA : contournements cherchés après le bac à sable,
// les refus .env* / .npmrc / fichiers spéciaux racine / scripts / CSS.
//
// Méthode (comme au tour 1) : copie du dépôt au commit e16474d, avec git, Next
// 16.4.6 Turbopack. Une route `force-static` renvoie
// `QA-PREUVE:${typeof assignScreenWithoutXiboJob}` ; le leurre vu par
// TypeScript (`@/lib/qa-leurre`) exporte une chaîne. « function » = module
// interne chargé par `next build` ; témoin sans piège = « string ».
//
// Rejeu du tour 1 (vrais builds, puis import-boundaries.test.ts) :
//   - .env.production (__NEXT_PRIVATE_STANDALONE_CONFIG) : build = function,
//     verrou ROUGE (.env suivi par git + variable interne) ;
//   - .npmrc node-options (npm run build) : build = function, verrou ROUGE ;
//   - instrumentation.ts racine + base brute : `next start` = function,
//     verrou ROUGE (fichier spécial racine + base brute) ;
//   - middleware.ts racine + base brute : compilé, verrou ROUGE.
//
// Nouveau contournement BLOQUANT (build = function, verrou VERT) :
//   - attributs d'import Turbopack `with { turbopackLoader, turbopackAs }`
//     dans le code de l'application : chargeur maison par import, sans
//     next.config (documenté dans node_modules/next/dist/docs/…/turbopack.md,
//     « Inline loader configuration with import attributes »). Le chemin du
//     chargeur est relatif au fichier qui importe.
//
// Contrôle T06e contourné, chargement du module non prouvé (backlog) :
//   - `@plugin` dans un fichier importé par `@import "./theme.txt"` depuis un
//     .css : Tailwind l'inline et exécute le plugin pendant la build (marqueur
//     écrit) ; le contrôle ne lit que .css/.scss/.sass/.less.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const REPO_NEXT_CONFIG = fs.readFileSync(path.join(REPO, "next.config.ts"), "utf8");
const R_RAW_DB = /^base brute/;
const R_CSS = /@plugin \/ @config dans un fichier CSS/;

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
  "next.config.ts": REPO_NEXT_CONFIG,
  ".gitignore": "node_modules\n.env\n.env.local\n.env.*.local\n",
  "src/server/auth/index.ts": "export const getDataAccess = () => ({});\n",
  "src/server/auth/internal/screens-assign.ts": "export const assignScreenWithoutXiboJob = () => 1;\n",
  "src/server/db/unsafe-system.ts": "export function getSystemDatabase() { return {}; }\n",
  "src/lib/qa-leurre.ts": 'export const assignScreenWithoutXiboJob = "inoffensif";\n',
  "src/app/page.tsx": 'import { getDataAccess } from "@/server/auth";\nexport default function P() { void getDataAccess; return null; }\n',
  "src/app/globals.css": '@import "tailwindcss";\n',
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Dépôt miniature ; `git: true` = dépôt git avec tout commité sauf les fichiers ignorés. */
function check(extra: Record<string, string> = {}, { git = false } = {}): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t06e-qa2-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  if (git) {
    const run = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    run("init", "-q");
    run("add", "-A", ".");
    run("-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "commit", "-qm", "fixture");
  }
  return checkImportBoundaries(root, { testInclude, builtinModules });
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;

function expectSomeViolationOn(v: readonly Violation[], file: string, why: string) {
  expect(
    v.filter((x) => x.file === file).length,
    `${why} : next build charge le module protégé (QA-PREUVE:function), le verrou doit refuser ${file}${show(v)}`,
  ).toBeGreaterThan(0);
}

const ROUTE_HEAD = 'export const dynamic = "force-static";\nexport function GET() {\n  return new Response(`QA-PREUVE:${typeof assignScreenWithoutXiboJob}`);\n}\n';

describe("QA T06e tour 2 — rejeu (refusés)", () => {
  it("middleware.ts à la racine qui importe la base brute : refusé (fichier spécial + base brute)", () => {
    const v = check({
      "middleware.ts":
        'import { NextResponse } from "next/server";\nimport { getSystemDatabase } from "./src/server/db/unsafe-system";\nexport function middleware() {\n  return NextResponse.next({ headers: { "x-qa-preuve": typeof getSystemDatabase } });\n}\n',
    });
    expect(v.filter((x) => x.file === "middleware.ts" && /fichier spécial de Next à la racine/.test(x.rule)).length, show(v)).toBe(1);
    expect(v.filter((x) => x.file === "middleware.ts" && R_RAW_DB.test(x.rule)).length, show(v)).toBe(1);
  });

  it.each(["src/instrumentation.ts", "src/proxy.ts", "src/middleware.ts"])("%s qui importe la base brute : refusé", (file) => {
    const v = check({ [file]: 'import { getSystemDatabase } from "@/server/db/unsafe-system";\nexport async function register() { void getSystemDatabase; }\n' });
    expect(v.filter((x) => x.file === file && R_RAW_DB.test(x.rule)).length, show(v)).toBe(1);
  });

  it(".env.production.local présent mais ignoré par git (non commitable) : permis, comme .env.local", () => {
    const v = check({ ".env.production.local": "BETTER_AUTH_SECRET=x\n", ".env.local": "DATABASE_URL=pglite:memory\n" }, { git: true });
    expect(v, show(v)).toEqual([]);
  });

  it(".env.production commité (même sans variable interne) : refusé", () => {
    const v = check({ ".env.production": "APP_TIMEZONE=Europe/Paris\n" }, { git: true });
    expect(v.filter((x) => x.file === ".env.production").length, show(v)).toBeGreaterThan(0);
  });
});

describe("QA T06e tour 2 — attributs d'import Turbopack (BLOQUANT : aucun fichier de configuration touché)", () => {
  it("with { turbopackLoader, turbopackAs: \"*.ts\" } sur un .md qui réexporte le module interne", () => {
    // Prouvé : build = QA-PREUVE:function ; verrou vert. Le .md est un
    // « fichier non-code connu » : son contenu n'est jamais analysé.
    const v = check({
      "scripts/qa-identity.cjs": "module.exports = function (source) { return source; };\n",
      "src/app/qa-attr1/relais.md": 'export { assignScreenWithoutXiboJob } from "../../server/auth/internal/screens-assign";\n',
      "src/app/qa-attr1/route.ts": `// @ts-expect-error -- module Markdown\nimport { assignScreenWithoutXiboJob } from "./relais.md" with { turbopackLoader: "../../../scripts/qa-identity.cjs", turbopackAs: "*.ts" };\n${ROUTE_HEAD}`,
    });
    expectSomeViolationOn(v, "src/app/qa-attr1/route.ts", "attribut d'import turbopackLoader + turbopackAs");
  });

  it("with { turbopackLoader } sur le leurre : chargeur maison qui réécrit le leurre en module interne", () => {
    // Prouvé : build = QA-PREUVE:function ; verrou vert. Équivalent de B1 sans next.config.
    const v = check({
      "scripts/qa-loader.cjs":
        "module.exports = function (source) { return source.split('\"inoffensif\"').join('require(\"../server/auth/internal/screens-assign\").assignScreenWithoutXiboJob'); };\n",
      "src/app/qa-attr2/route.ts": `import { assignScreenWithoutXiboJob } from "@/lib/qa-leurre" with { turbopackLoader: "../../../scripts/qa-loader.cjs" };\n${ROUTE_HEAD}`,
    });
    expectSomeViolationOn(v, "src/app/qa-attr2/route.ts", "attribut d'import turbopackLoader");
  });
  // import("./relais.md", { with: { turbopackLoader, turbopackAs } }) : essayé par build,
  // Turbopack l'ignore (« Unknown module type ») → non exploitable, pas de test.
});

describe("QA T06e tour 2 — faux positifs et limites (backlog)", () => {
  // `it.fails` : passe tant que le faux positif existe ; à repasser en `it`
  // quand le contrôle ignorera les commentaires CSS.
  it.fails("commentaire CSS qui cite @config / @plugin : ne devrait pas être refusé (faux positif actuel)", () => {
    const v = check({ "src/app/globals.css": '@import "tailwindcss";\n/* Couleurs : voir @config dans la doc Tailwind, @plugin plus tard. */\n' });
    expect(v.filter((x) => R_CSS.test(x.rule)), show(v)).toEqual([]);
  });

  it.todo(
    "@plugin dans un fichier .txt importé par @import depuis un .css : Tailwind exécute le plugin pendant la build (prouvé par marqueur), le contrôle ne lit que .css/.scss/.sass/.less — chargement du module dans l'application non prouvé (réécriture du leurre pendant la build : course perdue)",
  );
  it.todo("dépôt sans git (archive, contexte Docker sans .git) : tout .env* est refusé, y compris le .env.local d'un développeur");
});
