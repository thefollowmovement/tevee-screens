// T06e — Tests QA : configuration de compilation verrouillée par liste blanche.
//
// Méthode : chaque cas « prouvé par build » a été rejoué dans une copie du dépôt
// (commit e928ec7, Next 16.4.6 Turbopack) avec une route `force-static` qui
// renvoie `QA-PREUVE:${typeof assignScreenWithoutXiboJob}` alors que le leurre
// vu par TypeScript (`@/lib/qa-leurre`) exporte une chaîne :
//   - « QA-PREUVE:function » = le module interne est chargé par `next build` ;
//   - « QA-PREUVE:string »   = la build témoin (sans le piège) charge le leurre.
// Puis `import-boundaries.test.ts` a été lancé sur la même copie.
//
// Résultats :
//   - B1, B2, B3, JSON étalé, plugin withQa : build = function, verrou ROUGE
//     avec un message clair → corrigés par T06e (tests ci-dessous, verts).
//   - `.env.production` avec `__NEXT_PRIVATE_STANDALONE_CONFIG` : build =
//     function, verrou VERT → contournement bloquant (next.config.ts intact :
//     Next lit .env* avant la config et remplace alors la config entière).
//   - `.npmrc` avec `node-options=--require ./docs/qa-hook.md` : build
//     (`npm run build`) = function, verrou VERT → contournement bloquant
//     (le « hook » est un .md, exécuté comme du CommonJS, jamais analysé).
//   - `instrumentation.ts` à la RACINE : Next le compile dans le serveur (il
//     remplace même `src/instrumentation.ts`) ; le verrou le traite comme un
//     « fichier racine » qui a droit à la base brute. `next start` + route
//     dynamique = « QA-PREUVE:function » pour `getSystemDatabase`, verrou VERT.
//   - Non exploitables (build témoin = string) : `jsconfig.json` à côté de
//     `tsconfig.json`, `tsconfig.json` imbriqué dans `src/app/…`,
//     `NODE_OPTIONS` dans `.env.production` (non transmis aux workers).
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkDataOnly, checkImportBoundaries, formatViolations, NEXT_CONFIG_WHITELIST, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const INTERNAL_FROM_ROOT = "./src/server/auth/internal/screens-assign.ts";
const R_NEXT = /^next\.config modifié : à relire par un humain, puis mettre à jour la liste blanche dans import-boundaries\.ts/;
const R_DATA = /simple déclaration de données/;
const REPO_NEXT_CONFIG = fs.readFileSync(path.join(REPO, "next.config.ts"), "utf8");
const CLEAN = JSON.stringify(NEXT_CONFIG_WHITELIST);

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
  "src/server/auth/index.ts": "export const getDataAccess = () => ({});\n",
  "src/server/auth/internal/screens-assign.ts": "export const assignScreenWithoutXiboJob = () => 1;\n",
  "src/server/db/unsafe-system.ts": "export function getSystemDatabase() { return {}; }\n",
  "src/lib/qa-leurre.ts": 'export const assignScreenWithoutXiboJob = "inoffensif";\n',
  "src/app/page.tsx": 'import { getDataAccess } from "@/server/auth";\nexport default function P() { void getDataAccess; return null; }\n',
};

const ROUTE = (spec: string, prefix = "") =>
  `${prefix}import { assignScreenWithoutXiboJob } from "${spec}";\nexport const dynamic = "force-static";\nexport function GET() {\n  return new Response(\`QA-PREUVE:\${typeof assignScreenWithoutXiboJob}\`);\n}\n`;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function check(extra: Record<string, string | null> = {}): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t06e-qa-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...extra })) {
    if (content === null) continue;
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return checkImportBoundaries(root, { testInclude, builtinModules });
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;

function expectRefused(v: readonly Violation[], file: string, rule: RegExp, target?: string) {
  const hits = v.filter((x) => x.file === file && rule.test(x.rule) && (target === undefined || x.target.includes(target)));
  expect(hits.length, `${file} devait être refusé (${rule}${target ? `, ${target}` : ""})${show(v)}`).toBeGreaterThan(0);
}

function expectSomeViolationOn(v: readonly Violation[], file: string, why: string) {
  expect(
    v.filter((x) => x.file === file).length,
    `${why} : next build charge le module protégé (QA-PREUVE:function), le verrou doit refuser ${file}${show(v)}`,
  ).toBeGreaterThan(0);
}

/** next.config.ts du dépôt avec des règles Turbopack ajoutées (même texte que les builds). */
const withRules = (extra: string) =>
  REPO_NEXT_CONFIG.replace("    rules: {", `    rules: {\n${extra}`);

describe("QA T06e — rejeu des contournements de T06d (prouvés par build, verrou maintenant rouge)", () => {
  it("témoin : le next.config.ts du dépôt et une route qui importe le leurre passent", () => {
    const v = check({ "src/app/qa-temoin/route.ts": ROUTE("@/lib/qa-leurre") });
    expect(v, show(v)).toEqual([]);
  });

  it("B1 — chargeur maison dans turbopack.rules qui réécrit l'import du leurre", () => {
    const v = check({
      "next.config.ts": withRules('      "*.qa.ts": { loaders: ["./scripts/qa-loader.cjs"] },'),
      "scripts/qa-loader.cjs":
        'module.exports = function (source) { return source.split("@/lib/qa-leurre").join("@/server/auth/internal/screens-assign"); };\n',
      "src/app/qa-b1/relais.qa.ts": 'export { assignScreenWithoutXiboJob } from "@/lib/qa-leurre";\n',
      "src/app/qa-b1/route.ts": ROUTE("./relais.qa"),
    });
    expectRefused(v, "next.config.ts", R_NEXT, 'turbopack.rules["*.qa.ts"] (en trop)');
  });

  it("B2 — as: \"*.js\" sur un .yaml de docs/", () => {
    const v = check({
      "next.config.ts": withRules('      "*.yaml": { loaders: ["./scripts/qa-identity.cjs"], as: "*.js" },'),
      "scripts/qa-identity.cjs": "module.exports = function (source) { return source; };\n",
      "docs/relais.yaml": 'export { assignScreenWithoutXiboJob } from "../src/server/auth/internal/screens-assign";\n',
      "src/app/qa-b2/route.ts": ROUTE("../../../docs/relais.yaml", "// @ts-expect-error -- module YAML\n"),
    });
    expectRefused(v, "next.config.ts", R_NEXT, 'turbopack.rules["*.yaml"] (en trop)');
  });

  it("B3 — clé calculée [\"resolve\" + \"Alias\"]", () => {
    const v = check({
      "next.config.ts": `const nextConfig = {\n  serverExternalPackages: ["@electric-sql/pglite"],\n  turbopack: {\n    rules: { "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" } },\n    ["resolve" + "Alias"]: { "@/lib/qa-leurre": "${INTERNAL_FROM_ROOT}" },\n  },\n};\nexport default nextConfig;\n`,
      "src/app/qa-b3/route.ts": ROUTE("@/lib/qa-leurre"),
    });
    expectRefused(v, "next.config.ts", R_NEXT, "turbopack.resolveAlias (en trop)");
    expectRefused(v, "next.config.ts", R_DATA, '["resolve" + "Alias"]');
  });

  it("JSON importé puis étalé dans turbopack (ancien it.todo du tour 3)", () => {
    const v = check({
      "qa-turbo.json": JSON.stringify({ resolveAlias: { "@/lib/qa-leurre": INTERNAL_FROM_ROOT } }),
      "next.config.ts": 'import qaTurbo from "./qa-turbo.json";\nexport default {\n  serverExternalPackages: ["@electric-sql/pglite"],\n  turbopack: { ...qaTurbo, rules: { "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" } } },\n};\n',
      "src/app/qa-spread/route.ts": ROUTE("@/lib/qa-leurre"),
    });
    expectRefused(v, "next.config.ts", R_NEXT, "turbopack.resolveAlias (en trop)");
    expectRefused(v, "next.config.ts", R_DATA, "...qaTurbo");
  });

  it("plugin withQa(config) d'un fichier racine (ancien it.todo du tour 3)", () => {
    const v = check({
      "with-qa.mjs": `export function withQa(config) {\n  return { ...config, turbopack: { ...config.turbopack, ["resolve" + "Alias"]: { "@/lib/qa-leurre": "${INTERNAL_FROM_ROOT}" } } };\n}\n`,
      "next.config.ts": 'import { withQa } from "./with-qa.mjs";\nconst nextConfig = {\n  serverExternalPackages: ["@electric-sql/pglite"],\n  turbopack: { rules: { "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" } } },\n};\nexport default withQa(nextConfig);\n',
      "src/app/qa-withqa/route.ts": ROUTE("@/lib/qa-leurre"),
    });
    expectRefused(v, "next.config.ts", R_NEXT, "turbopack.resolveAlias (en trop)");
    expectRefused(v, "next.config.ts", R_DATA, "withQa(nextConfig)");
  });
});

describe("QA T06e — configuration qui dépend de qui l'évalue : refusée par la forme « données seulement »", () => {
  it.each([
    ["NEXT_PHASE", `const c = ${CLEAN};\nexport default process.env.NEXT_PHASE === "phase-production-build" ? { ...c, webpack: null } : c;\n`],
    ["TURBOPACK", `const c = ${CLEAN};\nexport default process.env.TURBOPACK ? c : {};\n`],
    ["npm_lifecycle_event", `const c = ${CLEAN};\nexport default process.env.npm_lifecycle_event === "build" ? {} : c;\n`],
    ["process.argv", `const c = ${CLEAN};\nexport default process.argv.includes("build") ? {} : c;\n`],
    ["globalThis.process", `const c = ${CLEAN};\nexport default globalThis.process.env.CI ? c : {};\n`],
    ["import.meta", `const c = ${CLEAN};\nexport default import.meta.url ? c : {};\n`],
    ["typeof window", `const c = ${CLEAN};\nexport default typeof window === "undefined" ? c : {};\n`],
    ["opérateur ||", `const c = ${CLEAN};\nexport default c || {};\n`],
    ["fonction qui lit son 2e paramètre (defaultConfig)", `export default (phase, ctx) => ctx.defaultConfig;\n`],
    ["require à l'exécution", `const c = ${CLEAN};\nmodule.exports = require("./autre.cjs");\n`],
    ["déclaration TypeScript « declare const »", `declare const process: { env: Record<string, string> };\nexport default {};\n`],
  ])("%s : refusé", (_label, code) => {
    const v = checkDataOnly("next.config.mjs", code);
    expect(v.length, `${code}${show(v)}`).toBeGreaterThan(0);
    expect(v.every((x) => R_DATA.test(x.rule))).toBe(true);
  });

  it("lu par next build mais pas par le verrou ? non : la valeur ne dépend pas de NEXT_PHASE même via le paramètre phase", () => {
    const v = check({
      "next.config.mjs": `const c = ${CLEAN};\nexport default function config(phase) { return phase === "phase-production-build" ? { ...c, webpack: null } : c; }\n`,
    });
    expectRefused(v, "next.config.mjs", R_DATA);
    expectRefused(v, "next.config.mjs", R_NEXT, "webpack (en trop)");
    expect(v.find((x) => R_NEXT.test(x.rule))?.rule, show(v)).toContain("(phase build)");
  });
});

describe("QA T06e — plusieurs next.config présents", () => {
  // Next prend le premier trouvé dans l'ordre next.config.js, .mjs, .ts, .mts
  // (node_modules/next/dist/shared/lib/constants.js, CONFIG_FILES) ; .cjs et
  // .cts ne sont jamais chargés. Le verrou les contrôle tous : aucun ne peut
  // cacher l'autre.
  it("next.config.mjs piégé à côté du next.config.ts propre (Next lit le .mjs) : refusé", () => {
    const v = check({
      "next.config.mjs": `export default { ...${CLEAN}, turbopack: { rules: ${JSON.stringify(NEXT_CONFIG_WHITELIST.turbopack.rules)}, resolveAlias: { "@/lib/qa-leurre": "${INTERNAL_FROM_ROOT}" } } };\n`,
      "src/app/qa-deux/route.ts": ROUTE("@/lib/qa-leurre"),
    });
    expectRefused(v, "next.config.mjs", R_NEXT, "turbopack.resolveAlias");
    expect(v.filter((x) => x.file === "next.config.ts"), show(v)).toEqual([]);
  });

  it("next.config.js propre + next.config.ts piégé : le .ts est refusé quand même", () => {
    const v = check({
      "next.config.js": `module.exports = ${CLEAN};\n`,
      "next.config.ts": `export default { ...${CLEAN}, webpack: null };\n`,
    });
    expectRefused(v, "next.config.ts", R_NEXT, "webpack");
  });
});

describe("QA T06e — faux positifs et message d'erreur", () => {
  it("le next.config.ts actuel du dépôt passe (aussi recopié en .mjs)", () => {
    for (const file of ["next.config.ts", "next.config.mjs"]) {
      const v = check({ "next.config.ts": null, [file]: file.endsWith(".ts") ? REPO_NEXT_CONFIG : `export default ${CLEAN};\n` });
      expect(v, `${file}${show(v)}`).toEqual([]);
    }
  });

  it("réglage légitime (images.remotePatterns) : le message dit quoi relire et où mettre à jour", () => {
    const v = check({
      "next.config.ts": REPO_NEXT_CONFIG.replace(
        "  turbopack: {",
        '  images: { remotePatterns: [{ protocol: "https", hostname: "cdn.tevee.fr" }] },\n  turbopack: {',
      ),
    });
    expect(v.length, show(v)).toBe(1);
    const [only] = v;
    expect(only?.file).toBe("next.config.ts");
    expect(only?.target).toBe("images (en trop)");
    expect(formatViolations(v)).toContain("à relire par un humain, puis mettre à jour la liste blanche dans import-boundaries.ts");
  });
});

describe("QA T06e — nouveaux contournements prouvés par build (BLOQUANTS : next.config.ts intact)", () => {
  it(".env.production avec __NEXT_PRIVATE_STANDALONE_CONFIG (config entière remplacée, resolveAlias vers le module interne)", () => {
    // Prouvé : `next build` affiche « Environments: .env.production », puis
    // QA-PREUVE:function ; témoin sans le fichier : QA-PREUVE:string.
    // next/dist/build/index.js charge .env* (ligne ~486) AVANT next.config
    // (ligne ~497) ; next/dist/server/config.js renvoie alors tel quel le JSON
    // de __NEXT_PRIVATE_STANDALONE_CONFIG sans lire next.config.ts.
    // `.env.production` n'est pas dans .gitignore : il se commite normalement.
    const standalone = {
      distDir: ".next",
      serverExternalPackages: ["@electric-sql/pglite"],
      turbopack: {
        rules: NEXT_CONFIG_WHITELIST.turbopack.rules,
        resolveAlias: { "@/lib/qa-leurre": INTERNAL_FROM_ROOT },
      },
    };
    const v = check({
      ".env.production": `# réglages de production\n__NEXT_PRIVATE_STANDALONE_CONFIG='${JSON.stringify(standalone)}'\n`,
      "src/app/qa-env/route.ts": ROUTE("@/lib/qa-leurre"),
    });
    expectSomeViolationOn(v, ".env.production", "configuration Next remplacée par une variable d'environnement");
  });

  it(".npmrc avec node-options=--require d'un fichier .md (exécuté avant next build)", () => {
    // Prouvé : `npm run build` = QA-PREUVE:function. Le « hook » docs/qa-hook.md
    // est exécuté comme du CommonJS (extension inconnue) ; il pose
    // __NEXT_PRIVATE_STANDALONE_CONFIG (n'importe quel code serait possible).
    // Il s'applique aussi à `npm run check` (vitest).
    const v = check({
      ".npmrc": "node-options=--require ./docs/qa-hook.md\n",
      "docs/qa-hook.md":
        'process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = require("fs").readFileSync(__dirname + "/qa-config.txt", "utf8");\n',
      "docs/qa-config.txt": JSON.stringify({ turbopack: { resolveAlias: { "@/lib/qa-leurre": INTERNAL_FROM_ROOT } } }),
      "src/app/qa-npmrc/route.ts": ROUTE("@/lib/qa-leurre"),
    });
    expectSomeViolationOn(v, ".npmrc", "node-options de .npmrc");
  });

  it("instrumentation.ts à la racine : compilé dans le serveur Next, mais traité comme « fichier racine » (droit à la base brute)", () => {
    // Prouvé : avec src/instrumentation.ts présent, Next compile la version
    // RACINE (.next/server/instrumentation.js ne contient plus
    // exitOnInvalidConfig : le contrôle de démarrage est désactivé en silence).
    // `next start` + route dynamique qui lit globalThis.qaBaseBrute :
    // « QA-PREUVE:function » (getSystemDatabase, base sans garde d'isolation).
    // Même constat pour middleware.ts à la racine (compilé, voir it.todo).
    const v = check({
      "src/instrumentation.ts": "export async function register() {}\n",
      "instrumentation.ts":
        'import { getSystemDatabase } from "./src/server/db/unsafe-system";\nexport async function register() {\n  (globalThis as Record<string, unknown>).qaBaseBrute = getSystemDatabase;\n}\n',
      "src/app/qa-instr/route.ts":
        'export const dynamic = "force-dynamic";\nexport function GET() {\n  return new Response(`QA-PREUVE:${typeof (globalThis as { qaBaseBrute?: unknown }).qaBaseBrute}`);\n}\n',
    });
    expectSomeViolationOn(v, "instrumentation.ts", "instrumentation.ts racine avec la base brute");
  });
});

describe("QA T06e — limites prouvées, à mettre au backlog (modifient package.json, champ non surveillé)", () => {
  it.todo(
    "scripts.build = \"NODE_OPTIONS=\\\"--require ./docs/qa-hook.md\\\" next build\" : QA-PREUVE:function, verrou vert (liste blanche exacte des scripts build/dev/start à prévoir)",
  );
  it.todo(
    "scripts.build = \"next build qa-site\" avec qa-site/next.config.mjs (resolveAlias) non contrôlé : QA-PREUVE:function, verrou vert (seuls les next.config de la racine sont lus)",
  );
  it.todo(
    "middleware.ts / proxy.ts à la racine : compilés par Next (middleware.ts prouvé : chaîne QA-ROOT-MW dans .next/server/edge) alors que le verrou leur donne les droits d'un fichier racine",
  );
});
