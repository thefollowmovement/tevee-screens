// T208, QA tour 2 (après 2865b5cb) : `&>` et `&>>` ne prennent pas de numéro
// de flux. Sous bash (et bash --posix), un chiffre collé devant `&>` est un mot
// reçu par env (`env -u 1&>x -C docs` retire la variable `1` puis change de
// dossier). Écritures voisines :
//   - refusées (prouvé avec bash -c : la commande tourne dans docs/) : `0&>`,
//     `9&>>`, `12&>>`, `x1&>`, `1 &>`, `1&> x`, `-Senv -u 1&>`, `-S-u 1&>>`,
//     `-vu 1&>`, `--unset 1&>`, suivies de `-C`, `-Cdocs`, `--chdir`,
//     `--chdir=` ;
//   - acceptées (prouvé : pas de changement de dossier) : `&>x`, `&>>x`, `>&x`
//     sans chiffre (env reçoit `-u -C docs` : `-C` est la variable retirée),
//     et `node … &>log` / `&>>log` ordinaires.
// Sous dash, `&` termine la commande : aucune de ces écritures ne change de
// dossier (refus en trop seulement, écrit dans docs/decisions.md). `1&>&2` est
// une erreur de syntaxe sous bash (aucune commande lancée), pas testé.
// Les preuves n'utilisent que bash, env, pwd dans un dossier temporaire.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const R_HOOK = /NODE_OPTIONS, --require, -r, --import ou --loader dans un script de package\.json : interdit/;
const OTHER_DIR = "interdit avec --env-file-if-exists=.env.local (le fichier lu serait celui d'un autre dossier)";
const WORD = "--env-file-if-exists=.env.local";
const TAIL = `node ${WORD} ../scripts/x.mjs`;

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
  "README.md": "# fixture\n",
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
  const root = tempDir("t208qa2-");
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  const files = { ...BASE, "package.json": JSON.stringify({ name: "fixture", type: "module", scripts }) };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  return checkImportBoundaries(root, { testInclude, builtinModules });
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;
const hooks = (v: readonly Violation[]) => v.filter((x) => R_HOOK.test(x.rule));

function batch(commandes: readonly string[]): () => Map<string, Violation[]> {
  let cache: Map<string, Violation[]> | null = null;
  return () => {
    if (cache === null) {
      const scripts = Object.fromEntries(commandes.map((c, i) => [`cas-${i}`, c]));
      const v = checkScripts(scripts).filter((x) => x.file === "package.json");
      cache = new Map(commandes.map((c, i) => [c, v.filter((x) => x.target === `scripts.cas-${i}`)]));
    }
    return cache;
  };
}

const AMP_REFUSED: string[] = [
  `env -u 0&>x -C docs ${TAIL}`,
  `env -u 9&>>x -Cdocs ${TAIL}`,
  `env -u 12&>>x -C docs ${TAIL}`,
  `env -u x1&>x -C docs ${TAIL}`,
  `env -u 1 &>x -C docs ${TAIL}`,
  `env -u 1&> x -C docs ${TAIL}`,
  `env -u 1&>>x --chdir docs ${TAIL}`,
  `env -Senv -u 1&>x -C docs ${TAIL}`,
  `env -S-u 1&>>x -C docs ${TAIL}`,
  `env -vu 1&>x --chdir=docs ${TAIL}`,
  `env --unset 1&>x -C docs ${TAIL}`,
];

const AMP_ACCEPTED_ENV: string[] = [
  `env -u &>x -C docs ${TAIL}`,
  `env -u &>>x -C docs ${TAIL}`,
  `env -u >&x -C docs ${TAIL}`,
];

const AMP_ACCEPTED: string[] = [...AMP_ACCEPTED_ENV, `node ${WORD} scripts/x.mjs &>log`, `node ${WORD} scripts/x.mjs &>>log`];

describe("T208 QA tour 2 — chiffre collé (ou non) devant &> / &>> : env reçoit le mot → refusé", () => {
  const result = batch(AMP_REFUSED);
  it.each(AMP_REFUSED)("« %s » → refusé (autre dossier)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain(OTHER_DIR);
  });
});

describe("T208 QA tour 2 — &>, &>>, >& sans chiffre : faux refus évités", () => {
  const result = batch(AMP_ACCEPTED);
  it.each(AMP_ACCEPTED)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });
});

const hasGnuEnv = (spawnSync("env", ["--version"], { encoding: "utf8" }).stdout ?? "").includes("GNU coreutils");
const hasBash = spawnSync("bash", ["--version"]).status === 0;

/** Lance la commande (fin remplacée par `pwd`) sous bash ; rend ce que `pwd` a écrit dans `x`. */
function bashPwd(shell: string[], commande: string): { inDocs: boolean; out: string } {
  const dir = tempDir("t208qa2-preuve-");
  fs.mkdirSync(path.join(dir, "docs"));
  const c = commande.replace(TAIL, "pwd");
  expect(c).not.toBe(commande);
  const vars: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: os.tmpdir() };
  const env = vars as NodeJS.ProcessEnv;
  const r = spawnSync(shell[0]!, [...shell.slice(1), "-c", c], {
    cwd: dir,
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  const file = path.join(dir, "x");
  const written = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const last = written.trim().split("\n").at(-1) ?? "";
  return { inDocs: last === fs.realpathSync(path.join(dir, "docs")), out: `${c}\n${written}${r.stdout}${r.stderr}` };
}

describe.skipIf(!hasGnuEnv || !hasBash)("T208 QA tour 2 — preuves (GNU env, bash -c et bash --posix -c)", () => {
  for (const shell of [["bash"], ["bash", "--posix"]]) {
    it.each(AMP_REFUSED)(`(${shell.join(" ")}) « %s » tourne dans docs/`, (commande) => {
      const r = bashPwd(shell, commande);
      expect(r.inDocs, r.out).toBe(true);
    });
    it.each(AMP_ACCEPTED_ENV)(`(${shell.join(" ")}) « %s » ne change pas de dossier`, (commande) => {
      const r = bashPwd(shell, commande);
      expect(r.inDocs, r.out).toBe(false);
    });
  }
});
