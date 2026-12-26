// T06d tour 2 — Tests QA du verrou d'import (cas limites).
//
// Les contournements ci-dessous ont été prouvés dans le vrai dépôt : une route
// `src/app/qa-*/route.ts` importe le relais, `import-boundaries.test.ts` reste
// vert, et la route renvoie « function » (module interne chargé) :
//   - conditions `production` et `module` : `next build` (Turbopack) ;
//   - condition `development` : `next dev` ;
//   - fichier sans extension dans docs/ ou .github/ : `next build` ;
//   - alias `turbopack.resolveAlias` de next.config.ts : `next build`.
// Le leurre résolu par TypeScript exporte une chaîne : « function » prouve que
// c'est bien le module interne qui est chargé.
//
// Les faux positifs sont des fichiers courants (Dockerfile, script shell,
// fichier .well-known…) que rien n'importe : le verrou ne doit pas les refuser.
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, listSourceFiles, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const INTERNAL_FROM_ROOT = "./src/server/auth/internal/screens-assign.ts";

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
  "src/server/auth/internal/screens-assign.ts": "export const assignScreenWithoutXiboJob = () => 1;\n",
  "src/lib/inoffensif.ts": 'export const assignScreenWithoutXiboJob = "inoffensif";\n',
  "src/app/page.tsx": 'import { getDataAccess } from "@/server/auth";\nexport default function P() { void getDataAccess; return null; }\n',
};

const ROUTE = (spec: string) =>
  `import { assignScreenWithoutXiboJob } from "${spec}";\nexport function GET() { return new Response(typeof assignScreenWithoutXiboJob); }\n`;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function check(extra: Record<string, string> = {}): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t06d-qa2-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return checkImportBoundaries(root, { testInclude, builtinModules });
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;

function expectSomeViolation(v: readonly Violation[], why: string) {
  expect(v.length, `${why} : le module interne est chargé par Next, le verrou doit refuser${show(v)}`).toBeGreaterThan(0);
}

describe("QA T06d tour 2 — sanity", () => {
  it("le dépôt miniature est conforme", () => {
    const v = check();
    expect(v, show(v)).toEqual([]);
  });
});

describe("QA T06d tour 2 — conditions que le verrou n'essaie pas (package.json racine)", () => {
  it.each(["production", "module", "development"])(
    "#imports avec la condition « %s » : TypeScript voit le leurre, Next charge le module interne",
    (condition) => {
      const v = check({
        "package.json": JSON.stringify({
          name: "fixture",
          private: true,
          type: "module",
          imports: { "#relais": { [condition]: INTERNAL_FROM_ROOT, default: "./src/lib/inoffensif.ts" } },
        }),
        "src/app/qa/route.ts": ROUTE("#relais"),
      });
      expectSomeViolation(v, `#relais (${condition})`);
    },
  );
});

describe("QA T06d tour 2 — fichier sans extension dans un dossier « sans code »", () => {
  it.each(["docs", ".github", ".claude"])("relais sans extension dans %s/ importé par une route", (dir) => {
    const v = check({
      [`${dir}/relais`]: 'export { assignScreenWithoutXiboJob } from "../src/server/auth/internal/screens-assign";\n',
      "src/app/qa/route.ts": `// @ts-expect-error -- fichier sans extension\n${ROUTE(`../../../${dir}/relais`)}`,
    });
    expectSomeViolation(v, `${dir}/relais`);
  });
});

describe("QA T06d tour 2 — alias de bundler dans next.config.ts (limite documentée, prouvée)", () => {
  it("turbopack.resolveAlias qui redirige un chemin vers le module interne", () => {
    const v = check({
      "next.config.ts": `const nextConfig = {\n  turbopack: {\n    resolveAlias: { "@/lib/inoffensif": "${INTERNAL_FROM_ROOT}" },\n  },\n};\nexport default nextConfig;\n`,
      "src/app/qa/route.ts": ROUTE("@/lib/inoffensif"),
    });
    expectSomeViolation(v, "next.config.ts resolveAlias");
  });
});

describe("QA T06d tour 2 — fichiers courants non importés : acceptés (faux positifs)", () => {
  it.each([
    ["Dockerfile du Xibo simulé", "mock-xibo/Dockerfile", "FROM node:22\n"],
    ["script shell", "scripts/deploy.sh", "#!/bin/sh\necho ok\n"],
    ["Makefile", "scripts/Makefile", "all:\n\techo ok\n"],
    ["fichier .well-known sans extension", "public/.well-known/apple-app-site-association", "{}\n"],
    ["sous-titres WebVTT", "public/sous-titres.vtt", "WEBVTT\n"],
    ["vidéo .mov de test e2e", "e2e/fixtures/video.mov", "x"],
    ["LICENSE dans un dossier", "src/components/vendor/LICENSE", "MIT\n"],
    [".gitkeep", "src/components/vide/.gitkeep", ""],
    [".env.example dans un dossier", "mock-xibo/.env.example", "A=1\n"],
  ])("%s", (_label, file, content) => {
    const v = check({ [file]: content });
    expect(v, show(v)).toEqual([]);
  });
});

describe("QA T06d tour 2 — dépôt sans git utilisable (archive, conteneur, « dubious ownership »)", () => {
  it("listSourceFiles couvre encore drizzle/meta quand la commande git échoue", () => {
    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "t06d-qa2-nogit-"));
    tempDirs.push(fakeBin);
    fs.writeFileSync(path.join(fakeBin, "git"), "#!/bin/sh\necho 'fatal: detected dubious ownership' >&2\nexit 128\n", {
      mode: 0o755,
    });
    const before = process.env.PATH;
    process.env.PATH = `${fakeBin}${path.delimiter}${before ?? ""}`;
    try {
      // Même assertion que import-boundaries.test.ts : elle doit tenir sans git,
      // sinon `npm run check` échoue hors d'un dépôt git.
      expect(listSourceFiles(REPO).all.has("drizzle/meta/_journal.json")).toBe(true);
      expect(checkImportBoundaries(REPO, { testInclude, builtinModules })).toEqual([]);
    } finally {
      process.env.PATH = before;
    }
  }, 120_000);
});
