// T06d — Tests QA du verrou d'import (cas limites).
//
// Chaque contournement ci-dessous a été vérifié par un vrai `next build`
// (Turbopack, Next 16.4.6) dans le dépôt : une route `force-static` qui importe
// le relais renvoie « function » (le module interne est bien chargé), alors
// que `import-boundaries.test.ts` reste vert. Ils doivent donc être refusés.
//
// Les faux positifs listés à la fin sont du code accepté par `tsc` et `next
// build` : le verrou ne doit pas les refuser.
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];

/** Dépôt miniature conforme (même alias `@/` que tsconfig.json). */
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
  "src/app/layout.tsx": 'import "./globals.css";\nexport default function L() { return null; }\n',
  "src/app/globals.css": "body {}\n",
  "src/app/page.tsx": 'import { getDataAccess } from "@/server/auth";\nexport default function P() { void getDataAccess; return null; }\n',
};

const ROUTE = (spec: string) =>
  `import { assignScreenWithoutXiboJob } from "${spec}";\nexport function GET() { return new Response(typeof assignScreenWithoutXiboJob); }\n`;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function check(extra: Record<string, string> = {}): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t06d-qa-"));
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
  expect(v.length, `${why} : le module interne est chargé par next build, le verrou doit refuser${show(v)}`).toBeGreaterThan(0);
}

describe("QA T06d — sanity : le dépôt miniature est conforme", () => {
  it("aucune violation", () => {
    const v = check();
    expect(v, show(v)).toEqual([]);
  });
});

describe("QA T06d — fichiers que l'énumération oublie (relais non contrôlé)", () => {
  it("relais dans drizzle/meta/ (dossier versionné, non parcouru)", () => {
    const v = check({
      "drizzle/meta/relais.ts": 'export { assignScreenWithoutXiboJob } from "../../src/server/auth/internal/screens-assign";\n',
      "src/app/qa/route.ts": ROUTE("../../../drizzle/meta/relais"),
    });
    expectSomeViolation(v, "drizzle/meta/relais.ts");
  });

  it.each(["build", "dist", "out", "coverage"])("relais dans le dossier racine %s/ (non parcouru)", (dir) => {
    const v = check({
      [`${dir}/relais.ts`]: 'export { assignScreenWithoutXiboJob } from "../src/server/auth/internal/screens-assign";\n',
      "src/app/qa/route.ts": ROUTE(`../../../${dir}/relais`),
    });
    expectSomeViolation(v, `${dir}/relais.ts`);
  });

  it("relais dans un node_modules imbriqué sous src/ (paquet local, non parcouru)", () => {
    const v = check({
      "src/lib/node_modules/relais/package.json": JSON.stringify({ name: "relais", main: "index.js" }),
      "src/lib/node_modules/relais/index.js":
        'export { assignScreenWithoutXiboJob } from "../../../server/auth/internal/screens-assign.ts";\n',
      "src/lib/node_modules/relais/index.d.ts": "export declare const assignScreenWithoutXiboJob: unknown;\n",
      "src/lib/relais-public.ts": 'export { assignScreenWithoutXiboJob } from "relais";\n',
      "src/app/qa/route.ts": ROUTE("@/lib/relais-public"),
    });
    expectSomeViolation(v, "src/lib/node_modules/relais/index.js");
  });

  it("relais nommé x.d.v1.ts (pris pour une déclaration, compilé par Next comme du code)", () => {
    const v = check({
      "src/app/qa/relais.d.v1.ts": 'export { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign";\n',
      "src/app/qa/route.ts": ROUTE("./relais.d.v1"),
    });
    expectSomeViolation(v, "src/app/qa/relais.d.v1.ts");
  });
});

describe("QA T06d — TypeScript et Next ne résolvent pas vers le même fichier", () => {
  it.each(["react-server", "node"])(
    "#imports avec condition « %s » : TypeScript voit le leurre, Next charge le module interne",
    (condition) => {
      const v = check({
        "src/app/qa/package.json": JSON.stringify({
          name: "qa",
          private: true,
          imports: {
            "#relais": { [condition]: "../../server/auth/internal/screens-assign.ts", default: "./inoffensif.ts" },
          },
        }),
        "src/app/qa/inoffensif.ts": 'export const assignScreenWithoutXiboJob = "inoffensif";\n',
        "src/app/qa/route.ts": ROUTE("#relais"),
      });
      expectSomeViolation(v, `#relais (${condition})`);
    },
  );

  it("fichier sans extension à côté d'un .ts : Next prend le fichier exact, TypeScript le .ts", () => {
    const v = check({
      "src/app/qa/relais": 'export { assignScreenWithoutXiboJob } from "../../server/auth/internal/screens-assign";\n',
      "src/app/qa/relais.ts": 'export const assignScreenWithoutXiboJob = "inoffensif";\n',
      "src/app/qa/route.ts": ROUTE("./relais"),
    });
    expectSomeViolation(v, "src/app/qa/relais (sans extension)");
  });
});

describe("QA T06d — imports légitimes : acceptés (faux positifs)", () => {
  it.each([
    ["CSS par l'alias @/", "src/app/x.tsx", 'import "@/app/globals.css";\nexport const a = 1;\n'],
    ["image par l'alias @/", "src/app/x.tsx", 'import logo from "@/app/logo.png";\nexport const a = logo;\n'],
    ["package.json (version affichée)", "src/app/x.ts", 'import pkg from "../../package.json";\nexport const v = pkg.version;\n'],
  ])("%s", (_label, file, code) => {
    const v = check({ [file]: code, "src/app/logo.png": "PNG" });
    expect(v, show(v)).toEqual([]);
  });

  it.each([
    ["next/font/google", 'import { Albert_Sans } from "next/font/google";\nexport const f = Albert_Sans;\n'],
    ["next/font/local", 'import localFont from "next/font/local";\nexport const f = localFont;\n'],
    ["@fontsource-variable/albert-sans", 'import "@fontsource-variable/albert-sans";\nexport const a = 1;\n'],
    ["@fontsource-variable/albert-sans/index.css", 'import "@fontsource-variable/albert-sans/index.css";\nexport const a = 1;\n'],
    ["server-only", 'import "server-only";\nexport const a = 1;\n'],
    ["node: et builtins nus", 'import { randomUUID } from "node:crypto";\nimport fs from "fs/promises";\nexport const a = [randomUUID, fs];\n'],
    ["import.meta.url", 'export const u = new URL("./x.txt", import.meta.url);\nexport const d = import.meta.dirname;\n'],
    ["image relative", 'import logo from "./logo.png";\nexport const a = logo;\n'],
    ["JSON relatif", 'import data from "./data.json";\nexport const a = data;\n'],
    ["next/image, next/link, next/navigation", 'import Image from "next/image";\nimport Link from "next/link";\nimport { redirect } from "next/navigation";\nexport const a = [Image, Link, redirect];\n'],
    ["Function en type et instanceof", "export const isFn = (x: unknown): x is Function => x instanceof Function;\n"],
  ])("%s", (_label, code) => {
    const v = check({ "src/app/x.tsx": code, "src/app/logo.png": "PNG", "src/app/data.json": "{}" });
    expect(v, show(v)).toEqual([]);
  });
});
