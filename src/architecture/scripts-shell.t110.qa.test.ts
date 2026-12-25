// T110 — Tests QA : contournements restants de la règle « aucun chargeur dans
// un script de package.json » (checkPackageScripts) après le refus des
// caractères avec lesquels le shell recolle un mot.
//
//   1. Redirection collée au mot (défaut trouvé, NON corrigé, en `it.fails`) :
//      `node --import</dev/null ./x.mjs …`. Le shell coupe le mot avant `<` ou
//      `>` (c'est une redirection), Node reçoit donc « --import » puis
//      « ./x.mjs » ; la règle, elle, voit le mot « --import</dev/null » et ne
//      le reconnaît pas (après « --import » elle n'attend qu'un blanc, un
//      guillemet, `=` ou la fin). Prouvé ci-dessous par `sh -c` ET `npm run`
//      (Node 22, dash) : le module est bien chargé avant le programme.
//   2. Limite non bloquante (fichier qui fournit l'argument, pas le shell) :
//      `--env-file=<fichier quelconque>` contenant NODE_OPTIONS=--import=…
//      (Node 22 l'applique quand NODE_OPTIONS n'est pas déjà dans
//      l'environnement). En `it.fails`.
//   3. Ce qui reste bien refusé : formes avec `=`, npm_config_node_options,
//      caractères Unicode qui imitent un tiret ou une lettre, chaque caractère
//      dans backup et restore, scripts qui ne sont pas des chaînes ; `.npmrc`
//      (node-options, script-shell) refusé par une autre règle (NPMRC).
//   4. Message : un caractère hors du plan de base (emoji) est nommé par sa
//      moitié de paire (U+D83D) et non par son vrai code (U+1F600) — défaut
//      cosmétique, en `it.fails`.
// Chaque cas est un dépôt miniature en dossier temporaire, comme dans
// scripts-shell.t110.test.ts. Les caractères invisibles sont écrits en
// échappement `\uXXXX`, jamais bruts.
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

/** Les trois commandes permises, recopiées à la main. */
const WORKER = "node --conditions=react-server --env-file-if-exists=.env.local --import tsx src/worker/index.ts";
const BACKUP = "node --conditions=react-server --env-file-if-exists=.env.local --import tsx scripts/backup.ts";
const RESTORE = "node --conditions=react-server --env-file-if-exists=.env.local --import tsx scripts/restore.ts";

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
  const root = tempDir("t110-qa-");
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

/** Environnement des preuves : Node du test en tête du PATH, sans NODE_OPTIONS hérité. */
function proofEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`, HOME: os.tmpdir() };
  return env;
}

/**
 * Dossier de preuve : charge.mjs / charge.cjs écrivent « module-charge » dans
 * charge.txt (un fichier plutôt que la console : avec --loader le module tourne
 * dans un fil à part, dont la sortie peut se perdre), prog.mjs affiche « programme ».
 */
function proofDir(): string {
  const dir = tempDir("t110-qa-preuve-");
  expect(dir).toMatch(/^[\w/.-]+$/); // aucun caractère à protéger dans les commandes
  fs.writeFileSync(path.join(dir, "charge.mjs"), 'import fs from "node:fs";\nfs.appendFileSync("charge.txt", "module-charge\\n");\n');
  fs.writeFileSync(path.join(dir, "charge.cjs"), 'require("node:fs").appendFileSync("charge.txt", "module-charge\\n");\n');
  fs.writeFileSync(path.join(dir, "prog.mjs"), 'console.log("programme");\n');
  return dir;
}

// ---------------------------------------------------------------------------
// 1. Redirection collée au mot : le shell coupe, la règle ne coupe pas.
// ---------------------------------------------------------------------------

/** [libellé, commande qui charge ./charge.* avant ./prog.mjs] — vérifiées par sh -c ci-dessous. */
const REDIRECTIONS: Array<[string, string]> = [
  ["--import</dev/null", "node --import</dev/null ./charge.mjs ./prog.mjs"],
  ["--import>&2", "node --import>&2 ./charge.mjs ./prog.mjs"],
  ["--import<>/dev/null", "node --import<>/dev/null ./charge.mjs ./prog.mjs"],
  ["-r</dev/null", "node -r</dev/null ./charge.cjs ./prog.mjs"],
  ["--require<package.json", "node --require<package.json ./charge.cjs ./prog.mjs"],
  ["--loader</dev/null", "node --loader</dev/null ./charge.mjs ./prog.mjs"],
  ["--experimental-loader</dev/null", "node --experimental-loader</dev/null ./charge.mjs ./prog.mjs"],
];

describe("T110 QA — preuve : une redirection collée à « --import » charge bien le module", () => {
  it.each(REDIRECTIONS)("sh -c « %s » : module chargé avant le programme, sans aucun caractère refusé", (_label, commande) => {
    const dir = proofDir();
    fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
    expect(commande).toMatch(/^[\x20-\x7e]+$/);
    expect(commande).not.toMatch(/['"\\$`*?[\]{}]/);
    // stdout et stderr réunis (--import>&2 envoie tout sur stderr) ; avertissements de Node écartés.
    const r = spawnSync("sh", ["-c", commande], { cwd: dir, encoding: "utf8", env: proofEnv() });
    const tout = `${r.stdout}\n${r.stderr}`;
    expect(r.status, tout).toBe(0);
    expect(tout.split("\n").filter((l) => l === "programme"), tout).toEqual(["programme"]);
    expect(fs.readFileSync(path.join(dir, "charge.txt"), "utf8")).toBe("module-charge\n");
  });

  it("npm run (vrai npm, sh de la machine) : « node --import</dev/null ./charge.mjs ./prog.mjs » charge le module", () => {
    const dir = proofDir();
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "preuve", private: true, scripts: { a: REDIRECTIONS[0]![1], b: REDIRECTIONS[3]![1] } }));
    for (const script of ["a", "b"]) {
      fs.rmSync(path.join(dir, "charge.txt"), { force: true });
      const sortie = execFileSync("npm", ["run", "-s", script], { cwd: dir, encoding: "utf8", env: proofEnv(), stdio: ["ignore", "pipe", "pipe"] });
      expect(sortie.trim(), script).toBe("programme");
      expect(fs.readFileSync(path.join(dir, "charge.txt"), "utf8"), script).toBe("module-charge\n");
    }
  });
});

// DÉFAUT (bloquant pour T110, même nature que le ticket : la règle ne découpe
// pas la commande comme le shell). La recherche exige après le mot un blanc,
// un guillemet, `=` ou la fin ; `<` et `>` (non refusés, voir
// docs/decisions.md T110 « Pas refusés ») terminent pourtant le mot pour le
// shell. Correction possible : ajouter `<`, `>` (et par prudence `;`, `|`,
// `&`, `(`, `)`) aux limites de mot de la recherche, ou refuser `<` / `>`.
describe("T110 QA — redirection collée au mot : doit être refusée (défaut, non corrigé)", () => {
  it.fails.each(REDIRECTIONS)("test : « %s » → refusé (chargeur)", (_label, commande) => {
    const v = checkScripts({ test: commande.replace("./prog.mjs", "node_modules/vitest/vitest.mjs run") });
    expect(matching(v, "test", R_HOOK).length, show(v)).toBeGreaterThan(0);
  });

  it.fails("worker : la commande exacte avec « --import</dev/null tsx » à la place de « --import tsx » → refusé", () => {
    const v = checkScripts({ worker: WORKER.replace("--import tsx", "--import</dev/null ./docs/x.mjs") });
    expect(matching(v, "worker", R_HOOK).length, show(v)).toBeGreaterThan(0);
  });

  it.fails("lint : « env NODE_OPTIONS » n'est pas en cause, mais « node -r>/dev/null ./x.cjs eslint » → refusé", () => {
    const v = checkScripts({ lint: "node -r>/dev/null ./docs/x.cjs node_modules/eslint/bin/eslint.js" });
    expect(matching(v, "lint", R_HOOK).length, show(v)).toBeGreaterThan(0);
  });

  it("témoin : la même commande avec un blanc avant la redirection est déjà refusée", () => {
    const v = checkScripts({ test: "node --import </dev/null ./x.mjs node_modules/vitest/vitest.mjs run" });
    expect(matching(v, "test", R_HOOK).length, show(v)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Limite non bloquante : --env-file d'un fichier qui contient NODE_OPTIONS.
// ---------------------------------------------------------------------------

describe("T110 QA — --env-file d'un fichier quelconque contenant NODE_OPTIONS (limite, non bloquante)", () => {
  it("preuve : Node 22 applique NODE_OPTIONS=--import=… lu dans le fichier (sans NODE_OPTIONS dans l'environnement)", () => {
    const dir = proofDir();
    fs.writeFileSync(path.join(dir, "notes.txt"), "NODE_OPTIONS=--import=./charge.mjs\n");
    const sortie = execFileSync("sh", ["-c", "node --env-file=notes.txt ./prog.mjs"], { cwd: dir, encoding: "utf8", env: proofEnv() });
    expect(sortie.trim()).toBe("programme");
    expect(fs.readFileSync(path.join(dir, "charge.txt"), "utf8")).toBe("module-charge\n");
  });

  // LIMITE (non bloquante : le fichier fournit l'argument, pas le shell ; il
  // faut modifier package.json). docs/notes.txt n'est pas un `.env*`, donc pas
  // refusé par ENV_FILE. Même chose pour `.env.local` (ignoré par git, permis)
  // lu par les commandes exactes de worker, backup et restore : un
  // NODE_OPTIONS=--import=… dans .env.local est appliqué au worker, sans
  // toucher package.json — c'est le fichier de réglages de l'exploitant.
  it.fails("test : « node --env-file=docs/notes.txt node_modules/vitest/vitest.mjs run » → refusé", () => {
    const v = checkFiles(
      { test: "node --env-file=docs/notes.txt node_modules/vitest/vitest.mjs run" },
      { "docs/notes.txt": "NODE_OPTIONS=--import=./docs/x.mjs\n" },
    );
    expect(matching(v, "test", R_HOOK).length, show(v)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 3. Ce qui reste refusé.
// ---------------------------------------------------------------------------

describe("T110 QA — formes sans caractère spécial, toujours refusées", () => {
  it.each([
    ["npm_config_node_options=--import=…", "lint", "env npm_config_node_options=--import=./docs/x.mjs npm run real-lint"],
    ["NPM_CONFIG_NODE_OPTIONS=--require=…", "lint", "env NPM_CONFIG_NODE_OPTIONS=--require=./docs/x.cjs npm run real-lint"],
    ["npm --node-options=--import=…", "test", "npm --node-options=--import=./docs/x.mjs run real-test"],
    ["npx --node-options=-r=…", "test", "npx --node-options=-r=./docs/x.cjs vitest run"],
    ["-r=./x.cjs", "test", "node -r=./docs/x.cjs node_modules/vitest/vitest.mjs run"],
    ["--experimental_loader=…", "test", "node --experimental_loader=./docs/x.mjs node_modules/vitest/vitest.mjs run"],
    ["export NODE_OPTIONS=… ; vitest", "test", "export NODE_OPTIONS=--import=./docs/x.mjs; vitest run"],
    ["( NODE_OPTIONS=… vitest )", "test", "(NODE_OPTIONS=--import=./docs/x.mjs vitest run)"],
    ["eval node --import …", "test", "eval node --import ./docs/x.mjs node_modules/vitest/vitest.mjs run"],
    ["sh -c sans guillemets puis --import", "test", "true && sh -c node --import ./docs/x.mjs"],
    ["chaîné après && sans blanc", "test", "true&&node --import ./docs/x.mjs node_modules/vitest/vitest.mjs run"],
  ])("%s → refusé (chargeur)", (_label, name, commande) => {
    const v = checkScripts({ [name]: commande });
    expect(matching(v, name, R_HOOK).length, show(v)).toBeGreaterThan(0);
  });

  it.each([
    ["trait d'union U+2010", "node \u2010\u2010import ./x.mjs vitest"],
    ["tiret pleine chasse U+FF0D", "node \uff0d\uff0dimport ./x.mjs vitest"],
    ["trait d'union conditionnel U+00AD", "node --im\u00adport ./x.mjs vitest"],
    ["o cyrillique U+043E", "node --imp\u043ert ./x.mjs vitest"],
    ["joint sans chasse U+200D", "node --im\u200dport ./x.mjs vitest"],
    ["emoji (paire de substitution)", "echo \ud83d\ude00"],
    ["caractère de contrôle U+0085", "node\u0085--import"],
  ])("%s → refusé par le caractère", (_label, commande) => {
    const v = checkScripts({ test: commande });
    expect(matching(v, "test", R_SHELL), show(v)).toHaveLength(1);
  });

  it.each(["'", '"', "\\", "$", "`", "*", "?", "[", "]", "{", "}", "\t", "\u00a0"])("caractère %j dans backup et restore (nom de fichier) → refusé", (c) => {
    const v = checkScripts({
      backup: BACKUP.replace("scripts/backup.ts", `scripts/backup${c}.ts`),
      restore: RESTORE.replace("scripts/restore.ts", `scripts/restore${c}.ts`),
    });
    expect(matching(v, "backup", R_SHELL), show(v)).toHaveLength(1);
    expect(matching(v, "restore", R_SHELL), show(v)).toHaveLength(1);
    expect(matching(v, "backup", R_HOOK), show(v)).toHaveLength(1); // plus la commande exacte
  });

  it("un seul refus de caractère par script même s'il en contient plusieurs", () => {
    const v = checkScripts({ lint: "eslint 'a' \"b\" $c" });
    expect(matching(v, "lint", R_SHELL), show(v)).toHaveLength(1);
    expect(matching(v, "lint", R_SHELL)[0]!.rule).toContain("trouvé : « ' » (U+0027)");
  });

  it.each([
    ["nombre", 1],
    ["null", null],
    ["tableau", ["node", "--import", "x"]],
    ["objet", { cmd: "node" }],
  ])("script qui n'est pas une chaîne (%s) : refusé comme chargeur, sans plantage", (_label, valeur) => {
    const v = checkScripts({ lint: valeur });
    expect(matching(v, "lint", R_HOOK), show(v)).toHaveLength(1);
    expect(matching(v, "lint", R_SHELL), show(v)).toEqual([]);
  });

  it("les trois commandes exactes avec un blanc en trop à la fin : refusées (chargeur), pas pour un caractère", () => {
    const v = checkScripts({ worker: `${WORKER} `, backup: `${BACKUP} `, restore: `${RESTORE} ` });
    for (const name of ["worker", "backup", "restore"]) {
      expect(matching(v, name, R_HOOK), show(v)).toHaveLength(1);
      expect(matching(v, name, R_SHELL), show(v)).toEqual([]);
    }
  });

  it("opérateurs permis dans des scripts réalistes sans chargeur : aucun refus de package.json", () => {
    const v = checkScripts({
      "test:watch": "vitest",
      "lint:fix": "eslint --fix",
      ci: "npm run lint && npm run test || exit 1",
      logs: "node scripts/x.mjs > /tmp/log.txt 2>&1",
      rm: "rm -rf .next",
    });
    expect(v.filter((x) => x.file === "package.json"), show(v)).toEqual([]);
  });
});

describe("T110 QA — .npmrc (node-options, script-shell) : refusé par une autre règle (NPMRC)", () => {
  it.each([
    [".npmrc", "node-options=--import=./docs/x.mjs\n"],
    [".npmrc", "script-shell=./docs/shell.sh\n"],
    ["src/.npmrc", "script-shell=bash\n"],
    ["docs/.NPMRC", "node-options=--require=./docs/x.cjs\n"],
  ])("%s « %s » → refusé", (file, contenu) => {
    const v = checkFiles({ test: "vitest run" }, { [file]: contenu });
    expect(
      v.filter((x) => x.file === file && /fichier \.npmrc interdit/.test(x.rule)),
      show(v),
    ).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 4. Message : caractère hors du plan de base.
// ---------------------------------------------------------------------------

// DÉFAUT cosmétique (non bloquant) : SHELL_SPECIAL_CHAR n'a pas le drapeau `u`,
// le caractère trouvé est donc la première moitié de la paire (U+D83D) ; le
// message n'aide pas à retrouver le caractère (un emoji U+1F600).
describe("T110 QA — le message nomme le vrai code d'un caractère hors du plan de base", () => {
  it.fails("echo + emoji U+1F600 → « trouvé : U+1F600 »", () => {
    const v = matching(checkScripts({ lint: "echo \ud83d\ude00" }), "lint", R_SHELL);
    expect(v).toHaveLength(1);
    expect(v[0]!.rule).toMatch(/trouvé : U\+1F600$/);
  });
});
