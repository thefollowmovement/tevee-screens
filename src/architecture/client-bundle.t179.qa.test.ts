// T179 — QA : essayer de faire passer à tort du code dangereux dans le
// navigateur, et vérifier que les tests du contrôle voient les défauts qu'on
// glisse dans le contrôle lui-même.
//
// Le contrôle (`checkClientBundle`) n'est pas exporté par
// `client-bundle.t179.test.ts` : on le charge EN MÉMOIRE depuis le texte du
// fichier (TypeScript → CommonJS, exécuté par `node:vm`), sans jamais
// modifier le fichier. Les tests du fichier (ses `describe` / `it`) sont
// recueillis par un faux `vitest` et rejoués, avec le vrai `expect`. Les
// « mutants » sont le même texte avec un défaut glissé : chacun doit faire
// échouer au moins un test (ceux de T179 ou les attaques de ce fichier).
//
// Fichiers de test : petits dépôts dans un dossier temporaire, ou copie du
// code de `src/` (hors tests) dans un dossier temporaire ; rien n'est écrit
// dans le dépôt.
import fs from "node:fs";
import nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { collectUsages } from "@/architecture/import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const CONTROL_FILE = path.join(REPO, "src/architecture/client-bundle.t179.test.ts");
const ORIGINAL = fs.readFileSync(CONTROL_FILE, "utf8");

// ---------------------------------------------------------------------------
// Chargement du contrôle en mémoire
// ---------------------------------------------------------------------------

type CheckOptions = {
  root: string;
  nodeModules?: string;
  serverModules: readonly string[];
  textExceptions: readonly string[];
  xiboTextCounts?: Readonly<Record<string, number>>;
};
type Report = {
  entries: string[];
  files: string[];
  serverFiles: string[];
  serverActions: string[];
  packages: string[];
  styles: string[];
  problems: string[];
};
type Control = {
  checkClientBundle: (o: CheckOptions) => Report;
  SERVER_MODULES: readonly string[];
  TEXT_EXCEPTIONS: readonly string[];
  ADMIN_XIBO_TEXTS: Readonly<Record<string, number>>;
  PACKAGES: readonly string[];
  /** Tests du fichier T179, nom complet → corps. */
  tests: { name: string; fn: () => unknown }[];
  cleanup: () => void;
};

function loadControl(source: string): Control {
  expect(source.split("import.meta.dirname").length, "import.meta.dirname : une seule fois").toBe(2);
  const patched =
    source.replace("import.meta.dirname", JSON.stringify(path.join(REPO, "src/architecture"))) +
    "\nexport { checkClientBundle, SERVER_MODULES, TEXT_EXCEPTIONS, ADMIN_XIBO_TEXTS, PACKAGES };\n";
  const js = ts.transpileModule(patched, {
    fileName: "client-bundle.t179.test.ts",
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const tests: Control["tests"] = [];
  const after: (() => unknown)[] = [];
  const names: string[] = [];
  const fakeVitest = {
    describe: (name: string, fn: () => void) => {
      names.push(name);
      try {
        fn();
      } finally {
        names.pop();
      }
    },
    it: (name: string, fn: () => unknown) => tests.push({ name: [...names, name].join(" > "), fn }),
    afterAll: (fn: () => unknown) => after.push(fn),
    expect,
  };
  const modules: Record<string, unknown> = {
    "node:fs": fs,
    "node:module": nodeModule,
    "node:os": os,
    "node:path": path,
    typescript: ts,
    vitest: fakeVitest,
    "@/architecture/import-boundaries": { collectUsages },
  };
  const load = (id: string) => {
    if (!(id in modules)) throw new Error(`module inattendu dans le contrôle : ${id}`);
    return modules[id];
  };
  const mod = { exports: {} as Record<string, unknown> };
  const wrapper = vm.runInThisContext(`(function (require, module, exports) {\n${js}\n})`) as (r: typeof load, m: typeof mod, e: object) => void;
  wrapper(load, mod, mod.exports);
  return { ...(mod.exports as Omit<Control, "tests" | "cleanup">), tests, cleanup: () => after.forEach((f) => f()) };
}

/** Rejoue les tests du fichier T179 ; rend les noms de ceux qui échouent. */
function failingOwnTests(control: Control): string[] {
  const failing: string[] = [];
  for (const t of control.tests) {
    try {
      const out = t.fn();
      if (out instanceof Promise) throw new Error("test asynchrone inattendu");
    } catch {
      failing.push(t.name);
    }
  }
  return failing;
}

const ORIG = loadControl(ORIGINAL);
afterAll(() => ORIG.cleanup());

// ---------------------------------------------------------------------------
// Petits dépôts temporaires
// ---------------------------------------------------------------------------

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t179-qa-")));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
let count = 0;

const TSCONFIG = JSON.stringify({
  compilerOptions: { module: "esnext", moduleResolution: "bundler", allowJs: true, jsx: "react-jsx", strict: true, paths: { "@/*": ["./src/*"] } },
});
const CLIENT = '"use client";\n';
const A = "src/components/a.tsx";
const DB = { "src/server/db/index.ts": "export const db = 1;\nexport type Db = number;\nexport default db;\n" };
const XIBO_CLIENT = { "src/server/xibo/client.ts": 'export const appeler = () => "jeton";\n' };
const ACTIONS = "src/app/actions.ts";
const ACTIONS_BODY = 'import fs from "node:fs";\nimport { db } from "@/server/db";\nexport async function agir() { return [fs, db]; }\n';

function writeTree(files: Record<string, string>): string {
  const root = path.join(TMP, `cas-${++count}`);
  for (const [rel, content] of Object.entries({ "tsconfig.json": TSCONFIG, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

type Opts = Partial<Omit<CheckOptions, "root">>;
const runOn = (c: Control, root: string, o: Opts = {}) =>
  c.checkClientBundle({ root, nodeModules: path.join(REPO, "node_modules"), serverModules: [], textExceptions: [], ...o });
const checkWith = (c: Control, files: Record<string, string>, o: Opts = {}) => runOn(c, writeTree(files), o);
const problemsWith = (c: Control, code: string, files: Record<string, string> = {}, o: Opts = {}) =>
  checkWith(c, { [A]: `${CLIENT}${code}\n`, ...files }, o).problems;

const notListed = (file: string, line: number, spec: string, target: string) =>
  `${file} : ligne ${line} : « ${spec} » mène à ${target} (src/server/ hors de la liste des modules purs permis)`;

/** Copie du code de `src/` (hors tests) et du tsconfig, avec retouches éventuelles. */
function copyRepo(edit: (rel: string, content: string) => string = (_r, c) => c): string {
  const root = path.join(TMP, `depot-${++count}`);
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(rel);
      } else if (entry.isFile() && !/\.test\.[^/]+$/.test(entry.name)) {
        fs.mkdirSync(path.join(root, dir), { recursive: true });
        const content = fs.readFileSync(path.join(REPO, rel), "utf8");
        fs.writeFileSync(path.join(root, rel), edit(rel, content));
      }
    }
  };
  walk("src");
  fs.copyFileSync(path.join(REPO, "tsconfig.json"), path.join(root, "tsconfig.json"));
  return root;
}
const realOptions = (c: Control): Opts => ({ serverModules: c.SERVER_MODULES, textExceptions: c.TEXT_EXCEPTIONS, xiboTextCounts: c.ADMIN_XIBO_TEXTS });

// ---------------------------------------------------------------------------
// Attaques : chacune lève une erreur si le contrôle laisse passer
// ---------------------------------------------------------------------------

type Attack = [name: string, run: (c: Control) => void];

const ATTACKS: Attack[] = [
  [
    "export * en cascade (trois relais, dont un index.ts) vers un module serveur non listé : refusé au nom du dernier relais",
    (c) => {
      const problems = problemsWith(c, 'export * from "./r1";', {
        "src/components/r1.ts": 'export * from "@/components/r2";\n',
        "src/components/r2/index.ts": 'export * from "../r3";\n',
        "src/components/r3.ts": '// relais\nexport * from "@/server/xibo/client";\n',
        ...XIBO_CLIENT,
      });
      expect(problems).toEqual([notListed("src/components/r3.ts", 2, "@/server/xibo/client", "src/server/xibo/client.ts")]);
    },
  ],
  [
    "export * as ns, export { default } from, import x = require() : refusés",
    (c) => {
      expect(problemsWith(c, 'export * as x from "@/server/xibo/client";', XIBO_CLIENT)).toEqual([
        notListed(A, 2, "@/server/xibo/client", "src/server/xibo/client.ts"),
      ]);
      expect(problemsWith(c, 'export { default } from "@/server/db";', DB)).toEqual([notListed(A, 2, "@/server/db", "src/server/db/index.ts")]);
      const req = problemsWith(c, 'import db = require("@/server/db");\nexport const x = db;', DB);
      expect(req).toEqual(expect.arrayContaining([notListed(A, 2, "@/server/db", "src/server/db/index.ts")]));
    },
  ],
  [
    "import() dynamique (dans une fonction, dans un gestionnaire JSX, gabarit sans substitution) : refusé",
    (c) => {
      for (const code of [
        'export const charger = async () => (await import("@/server/db")).db;',
        "export const charger = () => import(`@/server/db`);",
        'export const B = () => <button onClick={() => void import("../server/db")}>ok</button>;',
      ]) {
        const spec = code.includes("../server") ? "../server/db" : "@/server/db";
        expect(problemsWith(c, code, DB), code).toEqual([notListed(A, 2, spec, "src/server/db/index.ts")]);
      }
    },
  ],
  [
    "chemins détournés vers src/server/ (« .. » dans l'alias, sortie puis retour dans src/) : refusés",
    (c) => {
      for (const spec of ["@/components/../server/db", "@/../src/server/db", "./../server/db", "../../src/server/db/index"]) {
        expect(problemsWith(c, `import "${spec}";`, DB), spec).toEqual([notListed(A, 2, spec, "src/server/db/index.ts")]);
      }
    },
  ],
  [
    "new Worker(new URL(…, import.meta.url)) vers un module serveur : refusé (non suivi = interdit)",
    (c) => {
      const problems = problemsWith(c, 'export const w = () => new Worker(new URL("../server/db/index.ts", import.meta.url));', DB);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^src\/components\/a\.tsx : ligne 2 : new URL\(/);
    },
  ],
  [
    "un .cjs relais qui fait require() d'un module serveur : refusé (le module et le mot require)",
    (c) => {
      const problems = problemsWith(c, 'import "./relais.cjs";', { "src/components/relais.cjs": 'module.exports = require("../server/db");\n', ...DB });
      expect(problems).toEqual(
        expect.arrayContaining([
          notListed("src/components/relais.cjs", 1, "../server/db", "src/server/db/index.ts"),
          expect.stringMatching(/^src\/components\/relais\.cjs : ligne 1 : contient nom require /),
        ]),
      );
    },
  ],
  [
    "modules intégrés de Node moins courants (child_process, worker_threads, module, node:test) : refusés",
    (c) => {
      for (const spec of ["child_process", "worker_threads", "module", "node:test", "node:vm", "http"]) {
        expect(problemsWith(c, `import "${spec}";`), spec).toEqual([`${A} : ligne 2 : module intégré de Node « ${spec} »`]);
      }
    },
  ],
  [
    "\"use server\" après un commentaire ou entre apostrophes : non suivi (Next le remplace par des références)",
    (c) => {
      for (const head of ["// Actions.\n/* bloc */\n\"use server\";\n", "'use server';\n", '"use server"\n']) {
        const report = checkWith(c, { [A]: `${CLIENT}import { agir } from "@/app/actions";\nexport const x = agir;\n`, [ACTIONS]: `${head}${ACTIONS_BODY}`, ...DB });
        expect(report.problems, head).toEqual([]);
        expect(report.serverActions, head).toEqual([ACTIONS]);
        expect(report.files, head).toEqual([A]);
      }
    },
  ],
  [
    "\"use server\" que Next ne reconnaît pas (après \"use strict\", entre parenthèses, gabarit, majuscule, espace) : le module est suivi et refusé",
    (c) => {
      for (const head of ['"use strict";\n"use server";\n', '("use server");\n', "`use server`;\n", '"Use server";\n', '"use server ";\n']) {
        const report = checkWith(c, { [A]: `${CLIENT}import { agir } from "@/app/actions";\nexport const x = agir;\n`, [ACTIONS]: `${head}${ACTIONS_BODY}`, ...DB });
        expect(report.serverActions, head).toEqual([]);
        expect(report.problems, head).toEqual(
          expect.arrayContaining([expect.stringContaining(`${ACTIONS} : ligne`), expect.stringContaining("module intégré de Node « node:fs »")]),
        );
      }
    },
  ],
  [
    "imports de type mélangés à un chargement réel (même ligne, défaut, export mixte) : refusés",
    (c) => {
      const msg = notListed(A, 2, "@/server/db", "src/server/db/index.ts");
      for (const code of [
        'import { type Db, db } from "@/server/db";\nexport const x: Db = db;',
        'import base, { type Db } from "@/server/db";\nexport const x: Db = base;',
        'export { type Db, db } from "@/server/db";',
        'import { type Db } from "@/server/db"; import "@/server/db";\nexport type X = Db;',
        'import { type Db } from "@/server/db"; export * from "@/server/db";\nexport type X = Db;',
        'import type { Db } from "@/server/db"; import { db } from "@/server/db";\nexport const x: Db = db;',
      ]) {
        expect(problemsWith(c, code, DB), code).toEqual([msg]);
      }
      // Tout est type : rien n'est chargé (y compris `export type *` et `typeof import()`).
      for (const code of ['export type * from "@/server/db";', 'export type T = typeof import("@/server/db");', 'import type base from "@/server/db";\nexport type T = typeof base;']) {
        expect(problemsWith(c, code, DB), code).toEqual([]);
      }
    },
  ],
  [
    "fetch déguisé (self., globalThis[\"…\"], gabarit échappé ou coupé, JSX, déstructuration, Reflect.get, sendBeacon) : refusé",
    (c) => {
      for (const code of [
        'export const go = () => self.fetch("/api");',
        'export const go = () => globalThis["fetch"]("/api");',
        "export const go = () => window[`f\\u0065tch`](\"/api\");",
        'export const go = () => window[`${""}fetch`]("/api");',
        'export const go = () => top?.fetch("/api");',
        'export const go = () => window["\\x66etch"]("/api");',
        'export const go = () => \\u{66}etch("/api");',
        "export const { fetch: f } = window;",
        'export const { ["fetch"]: f } = window;',
        'export const go = () => Reflect.get(window, "fetch");',
        "export const r = () => new self.XMLHttpRequest();",
        'export const b = () => navigator.sendBeacon("/x");',
        'export const s = "Appel FETCH (1)";',
        'export const s = "via un xmlHttpRequest maison";',
        "export const P = () => <p>f&#x65;tch(</p>;",
        'export const B = () => <button onClick={() => window.fetch("/a")}>ok</button>;',
      ]) {
        const problems = problemsWith(c, code);
        expect(problems.length, code).toBeGreaterThanOrEqual(1);
        for (const p of problems) expect(p, code).toMatch(/^src\/components\/a\.tsx : ligne 2 : contient /);
      }
    },
  ],
  [
    "« xibo » déguisé (\\x, identifiant échappé, attribut JSX à entité, argument d'appel, clé, enum, #privé, étiquette) : refusé",
    (c) => {
      for (const code of [
        'export const s = "\\x58ibo";',
        "export const \\u0078ibo = 1;",
        'export const P = () => <p aria-label="X&#105;bo" />;',
        'export const P = () => <p>{"Xibo"}</p>;',
        'export const go = () => alert("Serveur Xibo");',
        'export const o = { "xibo": 1 };',
        "export enum E { Xibo }",
        "export class K { #xibo = 1; get v() { return this.#xibo; } }",
        "export const f = () => { xibo: for (;;) break xibo; };",
      ]) {
        const problems = problemsWith(c, code);
        expect(problems.length, code).toBeGreaterThanOrEqual(1);
        for (const p of problems) expect(p, code).toMatch(/^src\/components\/a\.tsx : ligne 2 : contient .*xibo/i);
      }
    },
  ],
  [
    "un .js, .mjs, .cjs ou .jsx voisin d'un .ts / .tsx, ou x.mjs et x.mts : import ambigu refusé",
    (c) => {
      for (const [spec, one, two] of [
        ["./b", "src/components/b.ts", "src/components/b.mjs"],
        ["./b", "src/components/b.ts", "src/components/b.cjs"],
        ["./b", "src/components/b.tsx", "src/components/b.jsx"],
        ["./b", "src/components/b.mts", "src/components/b.ts"],
        ["./b.mjs", "src/components/b.mjs", "src/components/b.mts"],
        ["./b.js", "src/components/b.ts", "src/components/b.tsx"],
        ["@/components/b", "src/components/b.js", "src/components/b.ts"],
      ] as const) {
        const problems = problemsWith(c, `import "${spec}";`, { [one]: "export {};\n", [two]: "export {};\n" });
        expect(problems, `${spec} : ${one} + ${two}`).toEqual([
          `${A} : ligne 2 : import local « ${spec} » ambigu, plusieurs fichiers candidats : ${[one, two].sort().join(", ")}`,
        ]);
      }
    },
  ],
  [
    "un index.ts et un fichier du même nom (ou index.ts et index.tsx) : import ambigu refusé",
    (c) => {
      for (const [spec, one, two] of [
        ["./aide", "src/components/aide.tsx", "src/components/aide/index.ts"],
        ["@/components/aide", "src/components/aide.ts", "src/components/aide/index.tsx"],
        ["./aide", "src/components/aide/index.ts", "src/components/aide/index.tsx"],
        ["./aide", "src/components/aide/index.js", "src/components/aide/index.ts"],
      ] as const) {
        const problems = problemsWith(c, `import "${spec}";`, { [one]: "export {};\n", [two]: "export {};\n" });
        expect(problems, `${spec} : ${one} + ${two}`).toEqual([
          `${A} : ligne 2 : import local « ${spec} » ambigu, plusieurs fichiers candidats : ${[one, two].sort().join(", ")}`,
        ]);
      }
    },
  ],
  [
    "TypeScript résout autrement que le contrôle (alias @/ du tsconfig vers un autre dossier) : refusé",
    (c) => {
      const tsconfig = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", allowJs: true, jsx: "react-jsx", paths: { "@/*": ["./lib/*"] } } });
      const report = checkWith(c, { "tsconfig.json": tsconfig, [A]: `${CLIENT}import "@/x";\n`, "src/x.ts": "export {};\n", "lib/x.ts": "export {};\n" });
      expect(report.problems).toEqual([`${A} : ligne 2 : « @/x » : TypeScript le résout autrement (lib/x.ts) que ce contrôle (src/x.ts)`]);
    },
  ],
  [
    "exceptions : une entrée nouvelle inutilisée, pour un fichier non atteint ou de la mauvaise sorte (nom/texte) : refusée",
    (c) => {
      expect(problemsWith(c, "export const ok = 1;", {}, { textExceptions: ["src/components/jamais.ts : nom fetch"] })).toEqual([
        "src/components/jamais.ts : nom fetch : exception inutilisée (à retirer de la liste)",
      ]);
      // Une exception « texte Xibo » ne couvre ni un nom xibo, ni le même texte dans un autre fichier.
      const problems = problemsWith(c, 'import "./b";\nexport const Xibo = 1;', { "src/components/b.ts": 'export const s = "Xibo";\n' }, { textExceptions: [`${A} : texte Xibo`] });
      expect(problems).toEqual([
        expect.stringMatching(/^src\/components\/a\.tsx : ligne 3 : contient nom Xibo /),
        expect.stringMatching(/^src\/components\/b\.ts : ligne 1 : contient texte Xibo /),
        `${A} : texte Xibo : exception inutilisée (à retirer de la liste)`,
      ]);
    },
  ],
  [
    "liste des modules serveur permis : un module permis ne couvre pas son voisin du même dossier",
    (c) => {
      const problems = problemsWith(c, 'import "@/server/campaigns/pur";', {
        "src/server/campaigns/pur.ts": 'export * from "./voisin";\n',
        "src/server/campaigns/voisin.ts": "export const v = 1;\n",
      }, { serverModules: ["src/server/campaigns/pur.ts"] });
      expect(problems).toEqual([notListed("src/server/campaigns/pur.ts", 1, "./voisin", "src/server/campaigns/voisin.ts")]);
    },
  ],
  [
    "paquets : sous-chemin profond et paquet à portée gardés en entier ; un chemin URL est refusé",
    (c) => {
      const report = checkWith(c, { [A]: `${CLIENT}import "next/dist/client/link";\nimport "@types/node/fs";\nimport "react";\n` });
      expect(report.problems).toEqual([]);
      expect(report.packages).toEqual(["@types/node/fs", "next/dist/client/link", "react"]);
      expect(problemsWith(c, 'export const m = () => import("https://example.com/m.js");')).toHaveLength(1);
    },
  ],
  [
    "dictionnaire admin (copie du vrai code) : un texte existant remplacé par un texte avec « Xibo » → le décompte exact le voit",
    (c) => {
      const dict = "src/i18n/admin/fr.ts";
      let done = false;
      const root = copyRepo((rel, content) => {
        if (rel !== dict) return content;
        return content.replace(/^(\s+"admin\.[^"]+": ")([^"\n]*)(",)$/gm, (all, a: string, v: string, b: string) => {
          if (done || /xibo/i.test(v)) return all;
          done = true;
          return `${a}Serveur Xibo${b}`;
        });
      });
      expect(done, "un texte sans « xibo » a été remplacé").toBe(true);
      const expected = (c.ADMIN_XIBO_TEXTS[dict] ?? 0) + 1;
      expect(runOn(c, root, realOptions(c)).problems).toEqual([
        `${dict} : ${expected} texte(s) avec « xibo » au lieu de ${expected - 1} (nombre exact à relire et mettre à jour)`,
      ]);
    },
  ],
  [
    "dictionnaire admin (copie du vrai code) : un texte remplacé par un appel fetch( ou une clé nommée xibo → refusé, même avec le bon décompte",
    (c) => {
      const dict = "src/i18n/admin/en.ts";
      const root = copyRepo((rel, content) =>
        rel === dict ? content.replace(/^(\s+"admin\.[^"]+": ")(Differences with Xibo)/m, "$1fetch(Xibo)") : content,
      );
      const problems = runOn(c, root, realOptions(c)).problems;
      expect(problems).toHaveLength(2);
      expect(problems[0]).toMatch(/^src\/i18n\/admin\/en\.ts : ligne \d+ : contient texte fetch\(Xibo\)/);
      expect(problems[1]).toMatch(/^src\/i18n\/admin\/en\.ts : \d+ texte\(s\) avec « xibo » au lieu de /);
    },
  ],
  [
    "dictionnaire du commerçant (copie du vrai code) : « Xibo » glissé dans un texte existant → refusé (pas de décompte permis)",
    (c) => {
      const dict = "src/i18n/fr.ts";
      let done = false;
      const root = copyRepo((rel, content) => {
        if (rel !== dict) return content;
        return content.replace(/^(\s+"[a-z][^"]*": ")([^"\n]*)(",)$/gm, (all, a: string, v: string, b: string) => {
          if (done || /xibo/i.test(v) || v.length > 40) return all;
          done = true;
          return `${a}${v} (Xibo)${b}`;
        });
      });
      expect(done).toBe(true);
      const problems = runOn(c, root, realOptions(c)).problems;
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^src\/i18n\/fr\.ts : ligne \d+ : contient texte .*\(Xibo\)/);
    },
  ],
  [
    "copie du vrai code : un composant client qui importe le client Xibo ou la base → refusé, fichier et ligne nommés",
    (c) => {
      const target = "src/app/(client)/mediatheque/import-zone.tsx";
      const root = copyRepo((rel, content) => (rel === target ? content.replace(/^("use client";\n)/, '$1import "@/server/xibo";\n') : content));
      const problems = runOn(c, root, realOptions(c)).problems;
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^src\/app\/\(client\)\/mediatheque\/import-zone\.tsx : ligne 2 : « @\/server\/xibo » mène à src\/server\/xibo\/index\.ts /);
    },
  ],
];

describe("T179 QA — attaques contre le contrôle (doit refuser, ou ne pas suivre quand Next ne charge rien)", () => {
  it.each(ATTACKS)("%s", (_name, run) => run(ORIG), 60_000);
});

// ---------------------------------------------------------------------------
// Le vrai code
// ---------------------------------------------------------------------------

/** Liste indépendante : fichiers de code de src/ (hors tests, .d.ts) dont la 1re instruction est "use client". */
function independentEntries(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, e.name);
      if (e.isDirectory()) walk(rel);
      else if (/\.(c|m)?(j|t)sx?$/.test(e.name) && !/\.d\.(c|m)?ts$/.test(e.name) && !/\.test\./.test(e.name)) {
        const text = fs.readFileSync(path.join(REPO, rel), "utf8");
        const withoutComments = text.replace(/^(\s*(\/\/[^\n]*|\/\*[\s\S]*?\*\/))*\s*/, "");
        if (/^(["'])use client\1\s*(;|\n)/.test(withoutComments)) out.push(rel);
      }
    }
  };
  walk("src");
  return out.sort();
}

describe("T179 QA — sur le vrai code", () => {
  const report = ORIG.checkClientBundle({ root: REPO, ...realOptions(ORIG) } as CheckOptions);

  it("le contrôle passe, et ses propres tests passent une fois chargés en mémoire (le banc de mutants est fiable)", () => {
    expect(report.problems).toEqual([]);
    expect(ORIG.tests.length).toBeGreaterThanOrEqual(20);
    expect(failingOwnTests(ORIG)).toEqual([]);
  });

  it("points de départ : exactement ceux d'un relevé indépendant (au moins 30)", () => {
    const independent = independentEntries();
    expect(independent.length).toBeGreaterThanOrEqual(30);
    expect(report.entries).toEqual(independent);
  });

  it("aucun composant client hors de src/app/admin/ n'emporte les dictionnaires admin (leurs « Xibo ») ni src/app/admin/", () => {
    // Copie où les composants de l'espace admin ne sont plus des points de
    // départ : ce que la cascade atteint encore vient de l'espace commerçant.
    const root = copyRepo((rel, content) => (rel.startsWith("src/app/admin/") ? content.replace(/^(["'])use client\1;?/m, "// (point de départ retiré)") : content));
    const clientOnly = ORIG.checkClientBundle({ root, nodeModules: path.join(REPO, "node_modules"), ...realOptions(ORIG) } as CheckOptions);
    expect(clientOnly.entries.some((e) => e.startsWith("src/app/admin/"))).toBe(false);
    expect(clientOnly.files.filter((f) => f.startsWith("src/i18n/admin/") || f.startsWith("src/app/admin/"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Défauts glissés dans le contrôle : ils doivent être vus
// ---------------------------------------------------------------------------

/** [nom, texte exact à remplacer (une seule occurrence), remplacement]. */
const MUTANTS: [string, string, string][] = [
  ["points de départ : seulement .tsx en première instruction", 'return prologue(parse(file, source)).includes("use client");', 'return file.endsWith(".tsx") && prologue(parse(file, source))[0] === "use client";'],
  ["\"use server\" échappé accepté", "return raw === '\"use server\"' || raw === \"'use server'\";", 'return first.expression.text === "use server";'],
  ["\"use server\" reconnu n'importe où dans le fichier", "const first = parse(file, source).statements[0];", 'const first = parse(file, source).statements.find((s) => ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression) && s.expression.text === "use server");'],
  ["import de type mélangé ignoré", "named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly)) {\n        add(st, st.moduleSpecifier);\n      }\n    } else", "named.elements.length > 0 && named.elements.some((e) => e.isTypeOnly)) {\n        add(st, st.moduleSpecifier);\n      }\n    } else"],
  ["import {} sans nom considéré de type", "named && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every", "named && ts.isNamedImports(named) && named.elements.every"],
  ["modules intégrés : seulement node:…", 'return specifier.startsWith("node:") || BUILTINS.has(specifier) || BUILTINS.has(specifier.split("/")[0] ?? specifier);', 'return specifier.startsWith("node:");'],
  ["src/worker/ oublié", 'if (targetRel.startsWith("src/worker/") || targetRel.startsWith("src/db/")) {', 'if (targetRel.startsWith("src/db/")) {'],
  ["src/db/ oublié", 'if (targetRel.startsWith("src/worker/") || targetRel.startsWith("src/db/")) {', 'if (targetRel.startsWith("src/worker/")) {'],
  ["liste serveur par dossier au lieu de par fichier", "if (!options.serverModules.includes(targetRel)) {", "if (!options.serverModules.some((m) => targetRel.startsWith(path.posix.dirname(m) + \"/\"))) {"],
  ["module serveur permis non parcouru", "      }\n      queue.push(target);", "        continue;\n      }\n      queue.push(target);"],
  ["\"use server\" jamais reconnu (actions serveur suivies)", "      if (isServerActionsModule(target, fs.readFileSync(target, \"utf8\"))) {", "      if (false && isServerActionsModule(target, fs.readFileSync(target, \"utf8\"))) {"],
  ["import ambigu : premier candidat pris", "if (candidates.length > 1) {", "if (candidates.length > 9) {"],
  ["candidats : index.* oublié", "    if (isFile(path.join(base, `index${ext}`))) out.add(path.join(base, `index${ext}`));\n", ""],
  ["candidats : x.js → x.ts oublié", "    for (const ext of tsExts) if (isFile(stem + ext)) out.add(stem + ext);\n", ""],
  ["candidats : .mjs/.cjs oubliés", 'const CODE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];', 'const CODE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx"];'],
  ["import introuvable ignoré", "if (candidates.length === 0) {", "if (candidates.length === 0 && false) {"],
  ["new URL(…, import.meta.url) ignoré", 'if (usage.kind === "url") {\n      problems.push(', 'if (usage.kind === "url") {\n      if (false) problems.push('],
  ["formes refusées par le verrou d'import ignorées (chemin calculé…)", "problems.push({ line: usage.line, message: `${usage.rule} (${usage.text})` });", "if (false) problems.push({ line: usage.line, message: `${usage.rule} (${usage.text})` });"],
  ["chemin absolu accepté", 'if (spec.startsWith("/")) {', "if (false) {"],
  ["sortie de src/ acceptée", 'if (!targetRel.startsWith("src/")) {', "if (false) {"],
  ["contre-vérification TypeScript retirée", "if (!byTs || path.resolve(byTs.resolvedFileName) !== target) {", "if (!byTs) {"],
  ["fichier non code accepté", "if (!CODE_FILE.test(target) || DECLARATION_FILE.test(target)) {", "if (DECLARATION_FILE.test(target)) {"],
  ["paquet absent accepté", "else if (!isFile(path.join(nodeModules, packageName(spec), \"package.json\")))", "else if (false)"],
  ["paquet raccourci à son nom", "else packages.add(spec);", "else packages.add(packageName(spec));"],
  ["mots : entités JSX non décodées", 'check(node, "texte", decodeJsxEntities(node.text));', 'check(node, "texte", node.text);'],
  ["mots : expressions régulières non décodées", 'check(node, "texte", decodeEscapes(node.text));', 'check(node, "texte", node.text);'],
  ["mots : morceaux de gabarit oubliés", "ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)", "ts.isStringLiteralLike(node)"],
  ["mots : arguments d'appel sautés comme des chemins d'import", "return ts.isCallExpression(p) && p.expression.kind === ts.SyntaxKind.ImportKeyword && p.arguments[0] === node;", "return ts.isCallExpression(p);"],
  ["mots : xibo sensible à la casse", "const XIBO = /xibo/i;", "const XIBO = /Xibo/;"],
  ["mots : texte réseau sensible à la casse", "const NETWORK_TEXT = /fetch\\s*\\(|xmlhttprequest/i;", "const NETWORK_TEXT = /fetch\\s*\\(|XMLHttpRequest/;"],
  ["mots : fetch retiré des noms", '["fetch", "XMLHttpRequest",', '["XMLHttpRequest",'],
  ["mots : seulement dans les points de départ", "    for (const hit of forbiddenWords(sf)) hits.push({ rel, ...hit });", "    if (entries.includes(rel)) for (const hit of forbiddenWords(sf)) hits.push({ rel, ...hit });"],
  ["exceptions : une entrée sert plusieurs fois", "if (n > 0) left.set(key, n - 1);", "if (n > 0) left.set(key, n);"],
  ["exceptions : entrée inutile tolérée", "  for (const [e, n] of left) for (let i = 0; i < n; i++) problems.push(", "  for (const [e, n] of left) for (let i = 0; i < n && false; i++) problems.push("],
  ["décompte xibo : seulement « pas plus que »", "if (found !== expected) problems.push(", "if (found > expected) problems.push("],
  ["décompte xibo : noms permis aussi", 'onlyXiboText: kind === "texte" && !network', "onlyXiboText: !network"],
  ["décompte xibo : appels réseau permis aussi", 'onlyXiboText: kind === "texte" && !network', 'onlyXiboText: kind === "texte"'],
  ["liste exacte : un module serveur de plus (client Xibo)", '  "src/server/text.ts",\n];', '  "src/server/text.ts",\n  "src/server/xibo/client.ts",\n];'],
  ["liste exacte : un module serveur de moins", '  "src/server/text.ts",\n];', "];"],
  ["liste exacte : une exception de plus", '  "src/i18n/fr.ts : texte Écarts avec Xibo",\n];', '  "src/i18n/fr.ts : texte Écarts avec Xibo",\n  "src/i18n/fr.ts : texte Xibo",\n];'],
  ["décompte admin relevé d'un", '"src/i18n/admin/fr.ts": 51,', '"src/i18n/admin/fr.ts": 52,'],
  ["paquets : un de plus permis", 'const PACKAGES: readonly string[] = ["next/link", "next/navigation", "react"];', 'const PACKAGES: readonly string[] = ["next/link", "next/navigation", "pg", "react"];'],
  ["tests et .d.ts pris comme points de départ", "!DECLARATION_FILE.test(entry.name) && !TEST_FILE.test(entry.name)", "true"],
];

describe("T179 QA — défauts glissés dans le contrôle (en mémoire, fichier jamais modifié)", () => {
  it("chaque défaut remplace un texte présent une seule fois", () => {
    for (const [name, find] of MUTANTS) expect(ORIGINAL.split(find).length - 1, name).toBe(1);
  });

  it.each(MUTANTS)("%s : vu par les tests de T179 ou les attaques QA", (name, find, replacement) => {
    let caughtBy: string[];
    let control: Control | undefined;
    try {
      control = loadControl(ORIGINAL.replace(find, () => replacement));
      caughtBy = failingOwnTests(control);
      if (caughtBy.length === 0) {
        for (const [attack, run] of ATTACKS) {
          try {
            run(control);
          } catch {
            caughtBy.push(`QA : ${attack}`);
          }
        }
      }
    } catch (error) {
      caughtBy = [`chargement : ${String(error).slice(0, 120)}`];
    } finally {
      control?.cleanup();
    }
    expect(caughtBy, name).not.toEqual([]);
  }, 120_000);
});
