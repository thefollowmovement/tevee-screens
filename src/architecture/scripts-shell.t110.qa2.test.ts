// T110 — Tests QA, tour 2 : la règle « aucun chargeur dans un script de
// package.json » (checkPackageScripts) après l'ajout des opérateurs du shell
// `< > | & ; ( )` comme bordures d'option.
//
//   1. Autres opérateurs collés à l'option (`>|`, `>>`, `<<`, `<&`, `<>`, et
//      sous bash `&>`, `&>>`) : preuve par `sh -c` (dash), `bash -c` et
//      `npm run` que le module est chargé, puis refus par la règle. `&>` est
//      une redirection pour bash (le `sh` de macOS) : sans la bordure `&`,
//      `node --import&>/dev/null ./x.mjs` passerait.
//   2. Caractères qui ne coupent pas le mot (`! # ~ % , : 2>`) : Node reçoit
//      « --import! », « --import2 »… et refuse l'option (« bad option ») ;
//      aucun module chargé. Même chose pour les abréviations, options courtes
//      groupées ou collées, tiret simple, majuscules, et `node_options` en
//      minuscules (ignoré par Node sous Linux) : rien à refuser.
//   3. Lanceurs (`exec`, `command`, `nice`, `nohup`, `time`, `npx`,
//      `npm exec`, `env`) : l'option reste un mot entier, refusée.
//   4. Faux refus : scripts réalistes acceptés (y compris des options qui
//      commencent par « --import » ou « --require » sans l'être).
//   5. Limites non bloquantes (pas le shell qui fabrique le mot), en
//      `it.fails` : `npm --userconfig=<fichier>` (node-options lu dans un
//      fichier, comme --env-file), `node --test-reporter=<module>` (un autre
//      nom d'option qui charge un module), faux refus de `rm -r` (règle T104).
//   6. Message : autres caractères hors du plan de base, moitié de paire seule.
// Les caractères invisibles ou non ASCII sont écrits en `\uXXXX`, jamais bruts.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const R_SHELL = /caractère interdit dans un script de package\.json/;
const R_HOOK = /NODE_OPTIONS, --require, -r, --import ou --loader dans un script de package\.json : interdit/;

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
  "src/lib/inoffensif.ts": "export const x = 1;\n",
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function checkFiles(scripts: Record<string, unknown>, extra: Record<string, string> = {}): Violation[] {
  const root = tempDir("t110-qa2-");
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  const files = { ...BASE, ...extra, "package.json": JSON.stringify({ name: "fixture", type: "module", scripts }) };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return checkImportBoundaries(root, { testInclude, builtinModules });
}
const checkScripts = (scripts: Record<string, unknown>) => checkFiles(scripts);

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;
const matching = (v: readonly Violation[], name: string, rule: RegExp) =>
  v.filter((x) => x.file === "package.json" && x.target === `scripts.${name}` && rule.test(x.rule));
const packageViolations = (v: readonly Violation[]) => v.filter((x) => x.file === "package.json");

/** Environnement des preuves : Node du test en tête du PATH, sans NODE_OPTIONS hérité. */
function proofEnv(): NodeJS.ProcessEnv {
  return { PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`, HOME: os.tmpdir(), NODE_ENV: "test" };
}

/**
 * Dossier de preuve : charge.mjs / charge.cjs écrivent « module-charge » dans
 * charge.txt, prog.mjs affiche « programme ».
 */
function proofDir(): string {
  const dir = tempDir("t110-qa2-preuve-");
  expect(dir).toMatch(/^[\w/.-]+$/);
  fs.writeFileSync(path.join(dir, "charge.mjs"), 'import fs from "node:fs";\nfs.appendFileSync("charge.txt", "module-charge\\n");\n');
  fs.writeFileSync(path.join(dir, "charge.cjs"), 'require("node:fs").appendFileSync("charge.txt", "module-charge\\n");\n');
  fs.writeFileSync(path.join(dir, "prog.mjs"), 'console.log("programme");\n');
  fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
  return dir;
}

const loaded = (dir: string) => fs.existsSync(path.join(dir, "charge.txt"));

function run(shell: string, commande: string, dir: string) {
  const r = spawnSync(shell, ["-c", commande], { cwd: dir, encoding: "utf8", env: proofEnv(), timeout: 20_000 });
  return { ...r, tout: `${r.stdout}\n${r.stderr}` };
}

const hasBash = spawnSync("bash", ["-c", "true"]).status === 0;

/** Aucun caractère refusé par SHELL_SPECIAL_CHAR (vérifie que la preuve n'en a pas besoin). */
function expectPlain(commande: string) {
  expect(commande).toMatch(/^[\x20-\x7e]+$/);
  expect(commande).not.toMatch(/['"\\$`*?[\]{}]/);
}

// ---------------------------------------------------------------------------
// 1. Autres opérateurs collés à l'option : chargent le module, refusés.
// ---------------------------------------------------------------------------

/** [libellé, commande] : sous dash, le module est chargé avant le programme. */
const DASH_GLUED: Array<[string, string]> = [
  ["--import>|/dev/null", "node --import>|/dev/null ./charge.mjs ./prog.mjs"],
  ["--import>>/dev/null", "node --import>>/dev/null ./charge.mjs ./prog.mjs"],
  ["--import<&0", "node --import<&0 ./charge.mjs ./prog.mjs"],
  ["--import<<fin (document en ligne vide)", "node --import<<fin ./charge.mjs ./prog.mjs"],
  ["--require>|/dev/null", "node --require>|/dev/null ./charge.cjs ./prog.mjs"],
  ["-r>>/dev/null", "node -r>>/dev/null ./charge.cjs ./prog.mjs"],
  ["--experimental_loader</dev/null", "node --experimental_loader</dev/null ./charge.mjs ./prog.mjs"],
  ["--experimental_loader>&2", "node --experimental_loader>&2 ./charge.mjs ./prog.mjs"],
];

/** Sous bash (le `sh` de macOS) : `&>` et `&>>` sont des redirections. */
const BASH_GLUED: Array<[string, string]> = [
  ["--import&>/dev/null", "node --import&>/dev/null ./charge.mjs ./prog.mjs"],
  ["--import&>>/dev/null", "node --import&>>/dev/null ./charge.mjs ./prog.mjs"],
  ["-r&>/dev/null", "node -r&>/dev/null ./charge.cjs ./prog.mjs"],
];

describe("T110 QA2 — preuve : d'autres opérateurs collés à l'option chargent le module", () => {
  it.each(DASH_GLUED)("sh -c (dash) « %s » : module chargé", (_label, commande) => {
    expectPlain(commande);
    const dir = proofDir();
    const r = run("sh", commande, dir);
    expect(r.status, r.tout).toBe(0);
    expect(fs.readFileSync(path.join(dir, "charge.txt"), "utf8"), r.tout).toBe("module-charge\n");
  });

  it.skipIf(!hasBash).each(BASH_GLUED)("bash -c « %s » : module chargé", (_label, commande) => {
    expectPlain(commande);
    const dir = proofDir();
    const r = run("bash", commande, dir);
    expect(r.status, r.tout).toBe(0);
    expect(fs.readFileSync(path.join(dir, "charge.txt"), "utf8"), r.tout).toBe("module-charge\n");
  });

  it("témoin sous dash : « --import&>/dev/null » ne charge rien (dash lit `&` puis `>`), d'où la preuve sous bash", () => {
    const dir = proofDir();
    const r = run("sh", "node --import&>/dev/null ./charge.mjs ./prog.mjs; true", dir);
    expect(loaded(dir), r.tout).toBe(false);
  });

  it("npm run (vrai npm) : « --import>|/dev/null » et « --experimental_loader>>/dev/null » chargent le module", () => {
    const dir = proofDir();
    const scripts = { a: DASH_GLUED[0]![1], b: "node --experimental_loader>>/dev/null ./charge.mjs ./prog.mjs" };
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "preuve", private: true, scripts }));
    for (const script of ["a", "b"]) {
      fs.rmSync(path.join(dir, "charge.txt"), { force: true });
      execFileSync("npm", ["run", "-s", script], { cwd: dir, encoding: "utf8", env: proofEnv(), stdio: ["ignore", "pipe", "pipe"] });
      expect(fs.readFileSync(path.join(dir, "charge.txt"), "utf8"), script).toBe("module-charge\n");
    }
  });
});

describe("T110 QA2 — ces opérateurs collés sont refusés (chargeur)", () => {
  it.each([...DASH_GLUED, ...BASH_GLUED])("test : « %s » → refusé", (_label, commande) => {
    const v = checkScripts({ test: commande.replace("./prog.mjs", "node_modules/vitest/vitest.mjs run") });
    expect(matching(v, "test", R_HOOK), show(v)).toHaveLength(1);
    expect(matching(v, "test", R_SHELL), show(v)).toEqual([]);
  });

  it.each([
    ["--import>|", "node --import>|/dev/null ./docs/x.mjs src/worker/index.ts"],
    ["--import&>", "node --import&>/dev/null ./docs/x.mjs src/worker/index.ts"],
    ["--import=…>", "node --import=./docs/x.mjs>/dev/null src/worker/index.ts"],
    ["NODE_OPTIONS après |", "true|NODE_OPTIONS=--import=./docs/x.mjs node src/worker/index.ts"],
    ["NODE_OPTIONS après )", "(true)&&NODE_OPTIONS=--import=./docs/x.mjs node src/worker/index.ts"],
  ])("worker : « %s » → refusé (pas la commande exacte)", (_label, commande) => {
    const v = checkScripts({ worker: commande });
    expect(matching(v, "worker", R_HOOK), show(v)).toHaveLength(1);
  });
});

describe("T110 QA2 — défense en profondeur décrite dans docs/decisions.md", () => {
  it("guillemets dans l'option : refusé deux fois (caractère, et chargeur lu sans guillemets)", () => {
    const v = checkScripts({ test: "node --im''port ./docs/x.mjs node_modules/vitest/vitest.mjs run" });
    expect(matching(v, "test", R_SHELL), show(v)).toHaveLength(1);
    expect(matching(v, "test", R_HOOK), show(v)).toHaveLength(1);
  });

  it.each([
    ["après ;", "true;--import ./docs/x.mjs"],
    ["après &&", "true&&-r ./docs/x.cjs"],
    ["après (", "(--loader ./docs/x.mjs)"],
    ["après |", "true|--require ./docs/x.cjs"],
  ])("opérateur collé avant l'option (%s) : refusé aussi (la règle est plus stricte que le shell)", (_label, commande) => {
    const v = checkScripts({ test: commande });
    expect(matching(v, "test", R_HOOK), show(v)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 2. Ce qui ne coupe pas le mot : Node refuse l'option, rien n'est chargé.
// ---------------------------------------------------------------------------

describe("T110 QA2 — caractères qui ne coupent pas le mot : Node refuse l'option, aucun contournement", () => {
  it.each([
    ["--import!", "node --import! ./charge.mjs ./prog.mjs"],
    ["--import#", "node --import# ./charge.mjs ./prog.mjs"],
    ["--import~", "node --import~ ./charge.mjs ./prog.mjs"],
    ["--import%", "node --import% ./charge.mjs ./prog.mjs"],
    ["--import,", "node --import, ./charge.mjs ./prog.mjs"],
    ["--import:", "node --import: ./charge.mjs ./prog.mjs"],
    ["--import2>/dev/null (2 n'est pas un numéro de flux collé au mot)", "node --import2>/dev/null ./charge.mjs ./prog.mjs"],
    ["abréviation --imp=", "node --imp=./charge.mjs ./prog.mjs"],
    ["abréviation --impor", "node --impor ./charge.mjs ./prog.mjs"],
    ["abréviation --r", "node --r ./charge.cjs ./prog.mjs"],
    ["tiret simple -import=", "node -import=./charge.mjs ./prog.mjs"],
    ["tiret simple -require", "node -require ./charge.cjs ./prog.mjs"],
    ["trois tirets ---import", "node ---import ./charge.mjs ./prog.mjs"],
    ["majuscules --IMPORT", "node --IMPORT ./charge.mjs ./prog.mjs"],
    ["option courte collée -r./charge.cjs", "node -r./charge.cjs ./prog.mjs"],
    ["options courtes groupées -pr", "node -pr ./charge.cjs 1"],
    ["options courtes groupées -rp", "node -rp ./charge.cjs 1"],
  ])("sh -c « %s » : échec de Node, module non chargé", (_label, commande) => {
    expectPlain(commande);
    const dir = proofDir();
    const r = run("sh", commande, dir);
    expect(r.status, r.tout).not.toBe(0);
    expect(r.stderr, r.tout).toMatch(/bad option/);
    expect(loaded(dir), r.tout).toBe(false);
  });

  it.each([
    ["node_options", "env node_options=--import=./charge.mjs node ./prog.mjs"],
    ["Node_Options", "env Node_Options=--import=./charge.mjs node ./prog.mjs"],
  ])("sh -c « %s=… » : variable ignorée par Node sous Linux, module non chargé", (_label, commande) => {
    const dir = proofDir();
    const r = run("sh", commande, dir);
    expect(r.status, r.tout).toBe(0);
    expect(r.stdout.trim(), r.tout).toBe("programme");
    expect(loaded(dir), r.tout).toBe(false);
  });

  it("la règle reste plus stricte : « node_options=--import=… » refusé quand même (--import bordé par =)", () => {
    const v = checkScripts({ test: "env node_options=--import=./docs/x.mjs vitest run" });
    expect(matching(v, "test", R_HOOK), show(v)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 3. Lanceurs : l'option reste un mot entier.
// ---------------------------------------------------------------------------

describe("T110 QA2 — lanceurs devant node : refusés", () => {
  it.each([
    ["exec", "exec node --import ./docs/x.mjs node_modules/vitest/vitest.mjs run"],
    ["command", "command node -r ./docs/x.cjs node_modules/vitest/vitest.mjs run"],
    ["nice", "nice -n 5 node --import=./docs/x.mjs node_modules/vitest/vitest.mjs run"],
    ["nohup", "nohup node --loader ./docs/x.mjs node_modules/vitest/vitest.mjs run"],
    ["time", "time node --experimental-loader=./docs/x.mjs node_modules/vitest/vitest.mjs run"],
    ["npx", "npx --yes node --require ./docs/x.cjs node_modules/vitest/vitest.mjs run"],
    ["npm exec --", "npm exec -- node --import ./docs/x.mjs node_modules/vitest/vitest.mjs run"],
    ["npm exec --call=", "npm exec --call=node --import=./docs/x.mjs"],
    ["env -i", "env -i PATH=/usr/bin NODE_OPTIONS=-r node_modules/vitest/vitest.mjs"],
    ["tsx -r", "tsx -r ./docs/x.cjs scripts/x.ts"],
    ["exec collé à ;", "true;exec node --import</dev/null ./docs/x.mjs vitest"],
  ])("%s → refusé (chargeur)", (_label, commande) => {
    const v = checkScripts({ test: commande });
    expect(matching(v, "test", R_HOOK), show(v)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 4. Faux refus : scripts réalistes acceptés.
// ---------------------------------------------------------------------------

describe("T110 QA2 — scripts réalistes : aucun refus de package.json", () => {
  it("opérateurs collés, redirections, sous-shell, options voisines de --import / --require", () => {
    const v = checkScripts({
      "test:watch": "vitest --reporter=verbose",
      "test:e2e": "playwright test --project=chromium",
      ci: "npm run lint&&npm run test||exit 1",
      logs: "node scripts/x.mjs>log.txt 2>&1",
      append: "node scripts/x.mjs>>log.txt 2>>err.txt",
      sous: "(cd docs && ls -la)|wc -l",
      fond: "node scripts/a.mjs & node scripts/b.mjs; wait",
      clean: "rm -rf .next coverage",
      fmt: "prettier --write . --require-pragma",
      deps: "node scripts/x.mjs --import-map=./map.json --required-flag",
      tsxcfg: "tsx --tsconfig tsconfig.json scripts/x.ts",
      envfile: "node --env-file-if-exists=.env.local scripts/x.mjs",
      drizzle: "drizzle-kit generate --name=init_schema",
      tilde: "cp ~/a.txt ./b.txt",
      pourcent: "node scripts/x.mjs --ratio=50% --tags=a,b:c",
      commentaire: "vitest run # commentaire",
    });
    expect(packageViolations(v), show(v)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. Limites non bloquantes (pas le shell qui fabrique le mot).
// ---------------------------------------------------------------------------

describe("T110 QA2 — limites non bloquantes", () => {
  it("preuve : « npm --userconfig=notes.txt run … » applique node-options=--import=… lu dans le fichier", () => {
    const dir = proofDir();
    fs.writeFileSync(path.join(dir, "notes.txt"), "node-options=--import=./charge.mjs\n");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "preuve", private: true, scripts: { a: "node ./prog.mjs" } }));
    const sortie = execFileSync("sh", ["-c", "npm --userconfig=notes.txt run -s a"], { cwd: dir, encoding: "utf8", env: proofEnv() });
    expect(sortie.trim()).toBe("programme");
    expect(fs.readFileSync(path.join(dir, "charge.txt"), "utf8")).toBe("module-charge\n");
  });

  // LIMITE (non bloquante, même famille que --env-file : un fichier quelconque
  // du dépôt fournit l'option ; .npmrc est refusé par NPMRC, pas un autre nom).
  it.fails("test : « npm --userconfig=docs/notes.txt run real-test » → refusé", () => {
    const v = checkFiles(
      { test: "npm --userconfig=docs/notes.txt run real-test", "real-test": "vitest run" },
      { "docs/notes.txt": "node-options=--import=./docs/x.mjs\n" },
    );
    expect(matching(v, "test", R_HOOK).length, show(v)).toBeGreaterThan(0);
  });

  it("preuve : « node --test --test-reporter=./charge.mjs » charge le module (autre nom d'option)", () => {
    const dir = proofDir();
    fs.writeFileSync(path.join(dir, "rien.test.mjs"), "\n");
    const r = run("sh", "node --test --test-reporter=./charge.mjs ./rien.test.mjs", dir);
    expect(fs.readFileSync(path.join(dir, "charge.txt"), "utf8"), r.tout).toBe("module-charge\n");
  });

  // LIMITE (non bloquante : pas un recollage du shell ; `--test-reporter`
  // n'est pas dans la liste des options de chargement, depuis T104).
  it.fails("test : « node --test --test-reporter=./docs/x.mjs » → refusé", () => {
    const v = checkScripts({ test: "node --test --test-reporter=./docs/x.mjs" });
    expect(matching(v, "test", R_HOOK).length, show(v)).toBeGreaterThan(0);
  });

  // FAUX REFUS (non bloquant, règle T104 inchangée) : `-r` de rm, cp, grep est
  // pris pour l'option -r de Node.
  it.fails("clean : « rm -r .next » → accepté", () => {
    const v = checkScripts({ clean: "rm -r .next" });
    expect(packageViolations(v), show(v)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 6. Message : autres caractères hors du plan de base.
// ---------------------------------------------------------------------------

describe("T110 QA2 — le message nomme le vrai code du caractère", () => {
  it.each([
    ["A gras mathématique U+1D400", "node --\ud835\udc00 x", "U+1D400"],
    ["étiquette invisible U+E0069", "node --\udb40\udc69mport x", "U+E0069"],
    ["moitié de paire seule U+D83D", "echo \ud83d x", "U+D83D"],
    ["dernier code U+10FFFF", "echo \udbff\udfff", "U+10FFFF"],
    ["suppression U+007F", "echo \u007f", "U+007F"],
  ])("%s → refusé, le message donne ce code", (_label, commande, code) => {
    const v = matching(checkScripts({ lint: commande }), "lint", R_SHELL);
    expect(v).toHaveLength(1);
    expect(v[0]!.rule.endsWith(`trouvé : ${code}`), v[0]!.rule).toBe(true);
  });
});
