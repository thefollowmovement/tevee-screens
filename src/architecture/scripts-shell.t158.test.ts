// T158 — Reprises de T110 dans la règle des scripts de package.json
// (checkPackageScripts) :
//   1. `--env-file`, `--env-file-if-exists` (Node) et `--userconfig` (npm)
//      refusés partout : le fichier lu peut contenir `NODE_OPTIONS=--import=…`
//      ou `node-options=…`. Une seule exception : le mot exact
//      `--env-file-if-exists=.env.local` (fichier de l'exploitant, hors dépôt).
//   2. `--test-reporter` refusé (Node charge le module donné).
//   3. `-r` permis seulement dans un morceau de commande qui commence par rm,
//      cp ou grep (`rm -r .next`) ; partout ailleurs c'est `--require`.
//      Sans exception si la commande contient `hash` ou `PATH` (ils peuvent
//      faire lancer Node à la place du vrai cp : prouvé ci-dessous).
// Chaque cas est un script d'un package.json miniature en dossier temporaire,
// comme dans scripts-shell.t110.test.ts ; les cas d'un même tableau partagent
// un seul dépôt miniature (une seule analyse). Les preuves n'utilisent que cp
// (jamais rm) dans un dossier temporaire.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, TSX_IMPORT_SCRIPTS, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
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

function checkScripts(scripts: Record<string, unknown>): Violation[] {
  const root = tempDir("t158-");
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  const files = { ...BASE, "package.json": JSON.stringify({ name: "fixture", type: "module", scripts }) };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return checkImportBoundaries(root, { testInclude, builtinModules });
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;
const matching = (v: readonly Violation[], name: string, rule: RegExp) =>
  v.filter((x) => x.file === "package.json" && x.target === `scripts.${name}` && rule.test(x.rule));
const packageViolations = (v: readonly Violation[]) => v.filter((x) => x.file === "package.json");

/**
 * Analyse une seule fois un dépôt miniature où chaque commande du tableau est
 * un script `cas-N`, et renvoie les signalements de package.json par commande.
 */
function batch(commandes: readonly string[]): () => Map<string, Violation[]> {
  let cache: Map<string, Violation[]> | null = null;
  return () => {
    if (cache === null) {
      const scripts = Object.fromEntries(commandes.map((c, i) => [`cas-${i}`, c]));
      const v = packageViolations(checkScripts(scripts));
      cache = new Map(commandes.map((c, i) => [c, v.filter((x) => x.target === `scripts.cas-${i}`)]));
    }
    return cache;
  };
}

// ---------------------------------------------------------------------------
// 1 et 2. Fichiers de réglages et --test-reporter : refusés, le message nomme l'option.
// ---------------------------------------------------------------------------

/** [commande, option nommée dans le message]. */
const REFUSED_OPTIONS: Array<[string, string]> = [
  // --env-file : toute valeur, avec `=` ou séparée par un blanc, même .env.local.
  ["node --env-file=docs/notes.txt node_modules/vitest/vitest.mjs run", "--env-file"],
  ["node --env-file docs/notes.txt scripts/x.mjs", "--env-file"],
  ["node --env-file=.env.local scripts/x.mjs", "--env-file"],
  ["node --env-file .env.local scripts/x.mjs", "--env-file"],
  ["node --env_file=docs/notes.txt scripts/x.mjs", "--env-file"],
  ["node --env-file</dev/null scripts/x.mjs", "--env-file"],
  ["true;node --env-file=docs/notes.txt scripts/x.mjs", "--env-file"],
  ["(node --env-file=docs/notes.txt scripts/x.mjs)", "--env-file"],
  ["node a.mjs|node --env-file=docs/notes.txt b.mjs", "--env-file"],
  // --env-file-if-exists : tout sauf le mot exact.
  ["node --env-file-if-exists=docs/x scripts/x.mjs", "--env-file-if-exists"],
  ["node --env-file-if-exists .env.local scripts/x.mjs", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local/../x scripts/x.mjs", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.localx scripts/x.mjs", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local.bak scripts/x.mjs", "--env-file-if-exists"],
  ["node --env-file-if-exists=./.env.local scripts/x.mjs", "--env-file-if-exists"],
  ["node --env_file-if-exists=.env.local scripts/x.mjs", "--env-file-if-exists"],
  ["node --env-file_if_exists=.env.local scripts/x.mjs", "--env-file-if-exists"],
  // Plus strict que le shell (qui couperait avant `>` ou `;`) : le mot exact doit être bordé par des espaces.
  ["node --env-file-if-exists=.env.local>log.txt scripts/x.mjs", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local;node scripts/x.mjs", "--env-file-if-exists"],
  // Le mot exact ne couvre que lui-même : un second fichier reste refusé.
  ["node --env-file-if-exists=.env.local --env-file-if-exists=docs/x scripts/x.mjs", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local --env-file=docs/x scripts/x.mjs", "--env-file"],
  // --userconfig (npm, npx), même vers .env.local.
  ["npm --userconfig=docs/notes.txt run real-test", "--userconfig"],
  ["npm --userconfig docs/notes.txt run real-test", "--userconfig"],
  ["npm run real-test --userconfig=docs/notes.txt", "--userconfig"],
  ["npm --userconfig=.env.local run real-test", "--userconfig"],
  ["npx --userconfig=docs/notes.txt vitest run", "--userconfig"],
  ["npm --userconfig</dev/null run real-test", "--userconfig"],
  // --test-reporter : avec ou sans `=`, `_` lu comme `-`, même un nom intégré.
  ["node --test --test-reporter=./docs/x.mjs", "--test-reporter"],
  ["node --test --test-reporter ./docs/x.mjs", "--test-reporter"],
  ["node --test --test_reporter=./docs/x.mjs", "--test-reporter"],
  ["node --test --test-reporter>/dev/null ./docs/x.mjs", "--test-reporter"],
  ["node --test --test-reporter=spec", "--test-reporter"],
];

describe("T158 — --env-file, --env-file-if-exists, --userconfig, --test-reporter : refusés", () => {
  const result = batch(REFUSED_OPTIONS.map(([c]) => c));
  it.each(REFUSED_OPTIONS)("« %s » → refusé (%s)", (commande, option) => {
    const v = (result().get(commande) ?? []).filter((x) => R_HOOK.test(x.rule));
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule.endsWith(` — trouvé : ${option}`), v[0]!.rule).toBe(true);
  });

  it("le message dit pourquoi et rappelle la seule forme permise", () => {
    const v = matching(checkScripts({ test: "node --env-file=docs/notes.txt scripts/x.mjs" }), "test", R_HOOK);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain("fichiers de réglages --env-file, --env-file-if-exists et --userconfig");
    expect(v[0]!.rule).toContain("le mot exact `--env-file-if-exists=.env.local`");
  });

  it("dans worker : la commande exacte avec --env-file= à la place de --env-file-if-exists= est refusée", () => {
    const commande = TSX_IMPORT_SCRIPTS.worker!.replace("--env-file-if-exists=", "--env-file=");
    expect(commande).not.toBe(TSX_IMPORT_SCRIPTS.worker);
    const v = checkScripts({ worker: commande });
    expect(matching(v, "worker", R_HOOK), show(v)).toHaveLength(1);
  });
});

/** Le mot exact, et des options voisines qui ne lisent aucun fichier de réglages ni module. */
const ACCEPTED_OPTIONS: string[] = [
  "node --env-file-if-exists=.env.local scripts/x.mjs",
  "tsx --conditions=react-server --env-file-if-exists=.env.local scripts/x.ts",
  "node scripts/x.mjs --env-file-if-exists=.env.local",
  "--env-file-if-exists=.env.local",
  "node --env-file-if-exists=.env.local scripts/a.mjs && node --env-file-if-exists=.env.local scripts/b.mjs",
  "node --test --test-reporter-destination=out.txt",
  "vitest run --reporter=verbose",
];

describe("T158 — le mot exact --env-file-if-exists=.env.local et les options voisines : acceptés", () => {
  const result = batch(ACCEPTED_OPTIONS);
  it.each(ACCEPTED_OPTIONS)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. `-r` après rm, cp, grep.
// ---------------------------------------------------------------------------

const ACCEPTED_R: string[] = [
  "rm -r .next",
  "rm -r .next coverage",
  "cp -r a b",
  "grep -r motif src",
  "grep -r motif src | wc -l",
  "cp -r a b && grep -r motif src",
  "npm run lint && rm -r .next",
  "(rm -r .next)",
  "true;rm -r .next",
  "rm -r .next 2>/dev/null || true",
  "rm -r .next>log.txt 2>&1",
  "rm -r .next & wait",
  "  rm -r .next",
];

describe("T158 — `-r` dans une commande qui commence par rm, cp ou grep : accepté", () => {
  const result = batch(ACCEPTED_R);
  it.each(ACCEPTED_R)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });
});

/** [commande, option nommée dans le message]. */
const REFUSED_R: Array<[string, string]> = [
  ["rm -r .next && node -r ./x.cjs a.js", "-r"],
  ["rm -r .next || node -r ./x.cjs a.js", "-r"],
  ["rm -r x ; node -r ./y.cjs a.js", "-r"],
  ["rm -r x;node -r ./y.cjs a.js", "-r"],
  ["rm -r x & node -r ./y.cjs a.js", "-r"],
  ["rm -r x | node -r ./y.cjs a.js", "-r"],
  ["(node -r ./y.cjs a.js)", "-r"],
  ["rm -r x && (node -r ./y.cjs a.js)", "-r"],
  ["true|node -r ./y.cjs a.js", "-r"],
  ["node -r ./x.cjs a.js", "-r"],
  ["env -r ./x.cjs", "-r"],
  ["npx -r ./x.cjs vitest", "-r"],
  // Le premier mot doit être exactement rm, cp ou grep.
  ["/bin/rm -r x", "-r"],
  ["RM -r x", "-r"],
  ["rmx -r x", "-r"],
  ["nice rm -r x", "-r"],
  ["FOO=1 rm -r x", "-r"],
  ["node rm -r ./x.cjs a.js", "-r"],
  ["node x.js cp -r ./y.cjs", "-r"],
  ["--env-file-if-exists=.env.local cp -r ./x.cjs a.js", "-r"],
  // `>&` et `>|` sont des redirections, pas des séparateurs : la commande reste node.
  ["node >|cp -r ./x.cjs a.js", "-r"],
  ["node >&cp -r ./x.cjs a.js", "-r"],
  ["node 2>&1 cp -r ./x.cjs a.js", "-r"],
  // Ce qui peut faire lancer autre chose que le vrai cp : pas d'exception.
  ["hash -p node_modules/.bin/tsx cp; cp -r ./x.cjs a.ts", "-r"],
  ["PATH=docs/bin; cp -r ./x.cjs a.js", "-r"],
  // Les autres options restent refusées, même après rm, cp ou grep.
  ["rm -r x --require ./y.cjs", "--require"],
  ["cp -r --require ./y.cjs a b", "--require"],
  ["rm -r x --import ./y.mjs", "--import"],
  ["grep -r NODE_OPTIONS src", "NODE_OPTIONS"],
  ["rm -r x && node --env-file=docs/x a.js", "--env-file"],
];

describe("T158 — `-r` partout ailleurs : toujours refusé", () => {
  const result = batch(REFUSED_R.map(([c]) => c));
  it.each(REFUSED_R)("« %s » → refusé (%s)", (commande, option) => {
    const v = (result().get(commande) ?? []).filter((x) => R_HOOK.test(x.rule));
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule.endsWith(` — trouvé : ${option}`), v[0]!.rule).toBe(true);
  });

  it("guillemets : « r''m -r x » est refusé pour le caractère ET pour -r (le mot écrit n'est pas rm)", () => {
    const v = checkScripts({ clean: "r''m -r x" });
    expect(matching(v, "clean", R_HOOK), show(v)).toHaveLength(1);
    expect(matching(v, "clean", /caractère interdit dans un script de package\.json/), show(v)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Preuves (Node 22, sh) : pourquoi ces cas restent refusés.
// ---------------------------------------------------------------------------

/** Environnement des preuves : Node du test en tête du PATH, sans NODE_OPTIONS hérité. */
function proofEnv(): NodeJS.ProcessEnv {
  return { PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`, HOME: os.tmpdir(), NODE_ENV: "test" };
}

/** charge.cjs / charge.mjs écrivent « module-charge » dans charge.txt ; prog.mjs affiche « programme ». */
function proofDir(): string {
  const dir = tempDir("t158-preuve-");
  expect(dir).toMatch(/^[\w/.-]+$/); // aucun caractère à protéger dans les commandes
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

describe("T158 — preuves", () => {
  it("« node --env-file-if-exists=<autre fichier> » applique NODE_OPTIONS=--import=… lu dans ce fichier", () => {
    const dir = proofDir();
    fs.writeFileSync(path.join(dir, "notes.txt"), "NODE_OPTIONS=--import=./charge.mjs\n");
    const r = run("sh", "node --env-file-if-exists=notes.txt ./prog.mjs", dir);
    expect(r.stdout.trim(), r.tout).toBe("programme");
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("« node >|cp -r ./charge.cjs ./prog.mjs » : >| est une redirection, node reçoit -r et charge le module", () => {
    const dir = proofDir();
    const r = run("sh", "node >|cp -r ./charge.cjs ./prog.mjs", dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("« PATH=bin; cp -r … » lance le cp d'un dossier choisi (ici un lien vers Node) : -r y charge le module", () => {
    const dir = proofDir();
    fs.mkdirSync(path.join(dir, "bin"));
    fs.symlinkSync(process.execPath, path.join(dir, "bin", "cp"));
    const r = run("sh", "PATH=bin; cp -r ./charge.cjs ./prog.mjs", dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it.skipIf(!hasBash)("bash (le sh de macOS) : « hash -p <node> cp; cp -r … » lance Node à la place de cp", () => {
    const dir = proofDir();
    expect(process.execPath).toMatch(/^[\w/.-]+$/);
    const r = run("bash", `hash -p ${process.execPath} cp; cp -r ./charge.cjs ./prog.mjs`, dir);
    expect(loaded(dir), r.tout).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Le vrai package.json.
// ---------------------------------------------------------------------------

describe("T158 — le vrai package.json du dépôt", () => {
  it("reste accepté sans modification ; ses --env-file-if-exists sont tous le mot exact", () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const avecFichier = Object.entries(scripts).filter(([, c]) => /--env|--userconfig/.test(c));
    expect(avecFichier.map(([n]) => n).sort()).toEqual(["backup", "create-admin", "db:migrate", "restore", "worker"]);
    for (const [name, commande] of avecFichier) {
      expect(commande.match(/--env\S*/g), name).toEqual(["--env-file-if-exists=.env.local"]);
    }
    const v = checkScripts(scripts);
    expect(packageViolations(v), show(v)).toEqual([]);
  });
});
