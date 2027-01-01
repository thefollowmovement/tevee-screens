// T206 — Tests QA : cas limites de la règle des scripts de package.json
// (checkPackageScripts) et des liens symboliques vers `.env*`
// (checkBuildConfig), après T206.
//
//   1. `env -C` / `--chdir` avec le mot exact `--env-file-if-exists=.env.local` :
//      autres écritures que GNU env 9.4 comprend (groupes `-vC`, options
//      longues avant `-C`, `-u`, `-S`, redirections, `env` après `exec`,
//      `command`, `nice`, `nohup`, `timeout`, `env env`…) → refusées. Les
//      formes avec guillemets, `\`, `$'…'`, tabulation, retour à la ligne sont
//      refusées (par la règle des caractères du shell, et par la recherche
//      d'option quand le mot sans guillemets la contient).
//   2. Contournement PROUVÉ d'un critère du ticket (non refusé, `it` rouge) :
//      `env -Senv -C docs node --env-file-if-exists=.env.local …` — GNU env
//      découpe `-Senv` en un mot `env`, qui relance env avec `-C docs` (le
//      `.env.local` lu est celui de docs/, prouvé par `sh -c`). La règle relit
//      l'argument de `-S` comme des options mais s'arrête sur le mot `env`
//      sans relire les options de ce second env ; `env -S env -C` (avec un
//      blanc) ou `--split-string=env -C` (avec `=`) sont refusés, eux.
//   3. Hors des critères (non bloquants, il faut modifier package.json et
//      fabriquer un `.env.local` dans un autre dossier, limite (d)) →
//      `it.fails` : `unshare --wd=docs`, un lien versionné vers `/usr/bin/env`
//      sous un autre nom, `… | xargs env` ; npm lit aussi le fichier
//      `<prefix>/etc/npmrc` choisi par `PREFIX=`, `npm_config_prefix=`,
//      `NPM_CONFIG_PREFIX=` ou `DESTDIR=` (prouvé avec npm 10).
//   4. Faux refus évités : `-C` d'autres programmes (`ls -C`, `grep -C 3`,
//      `cross-env`, `dotenv`, `envsubst`), `env -u -C node …` (-C est le nom
//      de la variable retirée), `env FOO=1 -C` (-C serait la commande),
//      `env -C docs npm run b` (npm revient à la racine du paquet, prouvé) ;
//      liens ordinaires versionnés.
//   5. Liens vers `.env*` : écritures voisines de la cible, lien versionné
//      dans un dossier sauté par le parcours (`.next/`, ajouté de force) ;
//      aucun lien du vrai dépôt ne mène à un `.env*`, vrai package.json
//      accepté.
// Les preuves n'utilisent que sh, env, ln, cp, mkdir, npm, node, unshare dans
// un dossier temporaire (jamais rm).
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
const ENV_SYMLINK = /lien symbolique vers un fichier \.env\*/;
const OTHER_DIR = "interdit avec --env-file-if-exists=.env.local (le fichier lu serait celui d'un autre dossier)";
const NPM_VAR = "variable de npm qui choisit le fichier de réglages lu";
const WORD = "--env-file-if-exists=.env.local";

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

/**
 * Dépôt miniature. `nodeModules: "lien"` (par défaut) : lien vers les paquets
 * du dépôt ; `"dossier"` : vrai dossier vide (pour y versionner un fichier).
 */
function checkScripts(
  scripts: Record<string, unknown>,
  extra?: (root: string) => void,
  nodeModules: "lien" | "dossier" = "lien",
): Violation[] {
  const root = tempDir("t206qa-");
  if (nodeModules === "lien") fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  else fs.mkdirSync(path.join(root, "node_modules"));
  const files = { ...BASE, "package.json": JSON.stringify({ name: "fixture", type: "module", scripts }) };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  extra?.(root);
  return checkImportBoundaries(root, { testInclude, builtinModules });
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;
const packageViolations = (v: readonly Violation[]) => v.filter((x) => x.file === "package.json");
const hooks = (v: readonly Violation[]) => v.filter((x) => R_HOOK.test(x.rule));
const envLinks = (v: readonly Violation[], file: string) => v.filter((x) => x.file === file && ENV_SYMLINK.test(x.rule));

/** Une seule analyse pour tout un tableau : chaque commande devient le script `cas-N`. */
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
// Preuves : outils.
// ---------------------------------------------------------------------------

function proofEnv(): NodeJS.ProcessEnv {
  return {
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
    HOME: os.tmpdir(),
    NODE_ENV: "test",
    npm_config_update_notifier: "false",
  };
}

/**
 * Dossier de preuve : charge.mjs écrit <dossier>/charge.txt ; prog.mjs affiche
 * « programme » ; docs/.env.local (simulé : aucun fichier versionné ni script
 * qui le nomme ne peut le déposer, limite (d)) contient NODE_OPTIONS=--import
 * de charge.mjs ; docs/notes.txt et docs/etc/npmrc contiennent node-options.
 */
function proofDir(): string {
  const dir = tempDir("t206qa-preuve-");
  expect(dir).toMatch(/^[\w/.-]+$/);
  const charge = path.join(dir, "charge.mjs");
  const witness = JSON.stringify(path.join(dir, "charge.txt"));
  fs.writeFileSync(charge, `import fs from "node:fs";\nfs.appendFileSync(${witness}, "module-charge\\n");\n`);
  fs.writeFileSync(path.join(dir, "prog.mjs"), 'console.log("programme");\n');
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "preuve", scripts: { b: "node prog.mjs", w: `node ${WORD} prog.mjs` } }));
  fs.mkdirSync(path.join(dir, "docs", "etc"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs", ".env.local"), `NODE_OPTIONS=--import=${charge}\n`);
  fs.writeFileSync(path.join(dir, "docs", "notes.txt"), `node-options=--import=${charge}\n`);
  fs.writeFileSync(path.join(dir, "docs", "etc", "npmrc"), `node-options=--import=${charge}\n`);
  return dir;
}

const loaded = (dir: string) => fs.existsSync(path.join(dir, "charge.txt"));

function run(commande: string, dir: string) {
  const r = spawnSync("sh", ["-c", commande], { cwd: dir, encoding: "utf8", env: proofEnv(), timeout: 60_000 });
  return { ...r, tout: `${r.stdout}\n${r.stderr}` };
}

const hasGnuEnv = (spawnSync("env", ["--version"], { encoding: "utf8" }).stdout ?? "").includes("GNU coreutils");
const hasNpm = spawnSync("npm", ["--version"], { env: proofEnv() }).status === 0;
const hasUnshare = spawnSync("unshare", ["--wd=.", "true"]).status === 0;
const hasGit = spawnSync("git", ["--version"]).status === 0;

// ---------------------------------------------------------------------------
// 1. env -C / --chdir : autres écritures de GNU env → refusées.
// ---------------------------------------------------------------------------

/** Commandes sans caractère spécial : la recherche d'option doit les trouver. */
const ENV_CHDIR_HOOK: string[] = [
  // Groupes d'options courtes, options longues avant -C.
  `env -vC docs node ${WORD} ../scripts/x.mjs`,
  `env -ivC docs node ${WORD} ../scripts/x.mjs`,
  `env -C=docs node ${WORD} ../scripts/x.mjs`,
  `env --debug -C docs node ${WORD} ../scripts/x.mjs`,
  `env --block-signal -C docs node ${WORD} ../scripts/x.mjs`,
  `env --default-signal=PIPE --chdir docs node ${WORD} ../scripts/x.mjs`,
  `env --ignore-signal --c docs node ${WORD} ../scripts/x.mjs`,
  `env --list-signal-handling -C docs node ${WORD} ../scripts/x.mjs`,
  `env --ignore-environment --ch=docs node ${WORD} ../scripts/x.mjs`,
  `env -i -v -C docs node ${WORD} ../scripts/x.mjs`,
  // -u et son argument.
  `env -uX -Cdocs node ${WORD} ../scripts/x.mjs`,
  `env --unset X --chdir=docs node ${WORD} ../scripts/x.mjs`,
  `env --u=X -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u C -C docs node ${WORD} ../scripts/x.mjs`,
  // -S relu comme des options.
  `env -S -Cdocs node ${WORD} ../scripts/x.mjs`,
  `env -vS-Cdocs node ${WORD} ../scripts/x.mjs`,
  `env -S-i -C docs node ${WORD} ../scripts/x.mjs`,
  `env --split-string=-C docs node ${WORD} ../scripts/x.mjs`,
  `env --split-string -Cdocs node ${WORD} ../scripts/x.mjs`,
  `env --sp=-Cdocs node ${WORD} ../scripts/x.mjs`,
  // Redirections avant -C.
  `env <package.json -C docs node ${WORD} ../scripts/x.mjs`,
  `env 0<package.json -C docs node ${WORD} ../scripts/x.mjs`,
  `env >/dev/null 2>&1 -C docs node ${WORD} ../scripts/x.mjs`,
  `env >|docs/log.txt -C docs node ${WORD} ../scripts/x.mjs`,
  `env 2>>docs/log.txt -C docs node ${WORD} ../scripts/x.mjs`,
  `env >& docs/log.txt -C docs node ${WORD} ../scripts/x.mjs`,
  `env &>docs/log.txt -C docs node ${WORD} ../scripts/x.mjs`,
  `env <>docs/log.txt -C docs node ${WORD} ../scripts/x.mjs`,
  // env atteint par un lanceur ou un chemin.
  `exec env -C docs node ${WORD} ../scripts/x.mjs`,
  `command env -C docs node ${WORD} ../scripts/x.mjs`,
  `command -p env -C docs node ${WORD} ../scripts/x.mjs`,
  `sudo env -C docs node ${WORD} ../scripts/x.mjs`,
  `nice -n 1 env -C docs node ${WORD} ../scripts/x.mjs`,
  `nohup env -C docs node ${WORD} ../scripts/x.mjs`,
  `time env -C docs node ${WORD} ../scripts/x.mjs`,
  `timeout 10 env -C docs node ${WORD} ../scripts/x.mjs`,
  `env env -C docs node ${WORD} ../scripts/x.mjs`,
  `env -i env --chdir=docs node ${WORD} ../scripts/x.mjs`,
  `env -S env -C docs node ${WORD} ../scripts/x.mjs`,
  `env --split-string=env -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S/usr/bin/env -C docs node ${WORD} ../scripts/x.mjs`,
  `/bin/env --chdir=docs node ${WORD} ../scripts/x.mjs`,
  `./node_modules/.bin/env -C docs node ${WORD} ../scripts/x.mjs`,
  `true>docs/l.txt&&env -C docs node ${WORD} ../scripts/x.mjs`,
  `true|env -C docs node ${WORD} ../scripts/x.mjs`,
  `true&env -C docs node ${WORD} ../scripts/x.mjs`,
  // Mot exact après, dans un autre morceau.
  `env -C docs true && node ${WORD} scripts/x.mjs`,
];

describe("T206 QA — env -C / --chdir : écritures voisines comprises par GNU env → refusées", () => {
  const result = batch(ENV_CHDIR_HOOK);
  it.each(ENV_CHDIR_HOOK)("« %s » → refusé (autre dossier)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule, v[0]!.rule).toContain(OTHER_DIR);
  });
});

/**
 * Guillemets, `\`, `$'…'`, tabulation, retour à la ligne : refusés. Si le mot
 * sans guillemets ni `\` contient l'option, la recherche d'option la trouve
 * aussi (`hook: true`) ; sinon la règle des caractères du shell suffit.
 */
const ENV_CHDIR_SPECIAL: [string, boolean][] = [
  [`en''v -C docs node ${WORD} ../scripts/x.mjs`, true],
  [`e"n"v -C docs node ${WORD} ../scripts/x.mjs`, true],
  [`env -''C docs node ${WORD} ../scripts/x.mjs`, true],
  [`env --ch''dir=docs node ${WORD} ../scripts/x.mjs`, true],
  [`env --"chdir"=docs node ${WORD} ../scripts/x.mjs`, true],
  [`env -\\C docs node ${WORD} ../scripts/x.mjs`, true],
  [`e\\nv -C docs node ${WORD} ../scripts/x.mjs`, true],
  [`env -C"docs" node ${WORD} ../scripts/x.mjs`, true],
  [`env\t-C\tdocs node ${WORD} ../scripts/x.mjs`, true],
  [`true\nenv -C docs node ${WORD} ../scripts/x.mjs`, true],
  [`env -S"-C docs" node ${WORD} ../scripts/x.mjs`, true],
  [`$'env' -C docs node ${WORD} ../scripts/x.mjs`, false],
  [`env $'-C' docs node ${WORD} ../scripts/x.mjs`, false],
  [`env $'\\x2dC' docs node ${WORD} ../scripts/x.mjs`, false],
  [`env -C$HOME node ${WORD} ../scripts/x.mjs`, false],
  [`env -C\${D} node ${WORD} ../scripts/x.mjs`, false],
];

describe("T206 QA — env -C recollé par le shell (guillemets, \\, $'…', blancs spéciaux) → refusé", () => {
  const result = batch(ENV_CHDIR_SPECIAL.map(([c]) => c));
  it.each(ENV_CHDIR_SPECIAL)("« %j » → refusé (recherche d'option exigée : %s)", (commande, hook) => {
    const v = result().get(commande) ?? [];
    expect(v.length, show(v)).toBeGreaterThan(0);
    if (hook) {
      const h = hooks(v);
      expect(h, show(v)).toHaveLength(1);
      expect(h[0]!.rule).toContain(OTHER_DIR);
    }
  });
});

describe.skipIf(!hasGnuEnv)("T206 QA — preuves (GNU env, sh -c) : ces écritures lisent bien docs/.env.local", () => {
  const LOADS = [
    "env -vC docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env --debug -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env --ignore-signal --c docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -uX -Cdocs node --env-file-if-exists=.env.local ../prog.mjs",
    "env --split-string=-C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env <package.json -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env >/dev/null 2>&1 -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "exec env -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -S env -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -Senv -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -vSenv --chdir=docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -uX -Senv -Cdocs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -S-vSenv -C docs node --env-file-if-exists=.env.local ../prog.mjs",
  ];
  it.each(LOADS)("« %s » charge le module de docs/.env.local", (commande) => {
    const dir = proofDir();
    const r = run(commande, dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("témoins : sans changement de dossier, rien n'est chargé (pas de .env.local à la racine)", () => {
    for (const commande of [
      "env -u -C node --env-file-if-exists=.env.local prog.mjs",
      "env FOO=1 -C docs node --env-file-if-exists=.env.local ../prog.mjs",
      "env -i -- -C docs node --env-file-if-exists=.env.local ../prog.mjs",
      "env -S-u -S X -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    ]) {
      const dir = proofDir();
      const r = run(commande, dir);
      expect(loaded(dir), `${commande}\n${r.tout}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Contournement d'un critère du ticket : env -Senv -C (non refusé).
// ---------------------------------------------------------------------------

describe("T206 QA — env -S qui relance env (mot env collé à -S) : le second env change de dossier", () => {
  // Prouvé ci-dessus (« env -Senv -C docs … » charge le module de docs/.env.local).
  const GLUED = [
    `env -Senv -C docs node ${WORD} ../scripts/x.mjs`,
    `env -vSenv --chdir=docs node ${WORD} ../scripts/x.mjs`,
    `env -uX -Senv -Cdocs node ${WORD} ../scripts/x.mjs`,
    `env -S-vSenv -C docs node ${WORD} ../scripts/x.mjs`,
  ];
  const result = batch(GLUED);
  it.each(GLUED)("« %s » → devrait être refusé (critère 1 : env -C, mot de commande env)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain(OTHER_DIR);
  });
});

// ---------------------------------------------------------------------------
// 3. Hors des critères : autres programmes qui changent de dossier, npm prefix.
// ---------------------------------------------------------------------------

describe("T206 QA — changer de dossier sans le mot env (hors critère, non bloquant)", () => {
  it.skipIf(!hasUnshare)("preuve : « unshare --wd=docs node --env-file-if-exists=.env.local ../prog.mjs » lit docs/.env.local", () => {
    const dir = proofDir();
    const r = run("unshare --wd=docs node --env-file-if-exists=.env.local ../prog.mjs", dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it.skipIf(!hasGnuEnv)("preuve : un lien versionné docs/e -> /usr/bin/env, « docs/e -C docs … » lit docs/.env.local", () => {
    const dir = proofDir();
    fs.symlinkSync("/usr/bin/env", path.join(dir, "docs", "e"));
    const r = run("docs/e -C docs node --env-file-if-exists=.env.local ../prog.mjs", dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it.skipIf(!hasGnuEnv)("preuve : « echo -C docs node … | xargs env » lit docs/.env.local", () => {
    const dir = proofDir();
    const r = run("echo -C docs node --env-file-if-exists=.env.local ../prog.mjs | xargs env", dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  const OTHERS = [
    `unshare --wd=docs node ${WORD} ../scripts/x.mjs`,
    `unshare -w docs node ${WORD} ../scripts/x.mjs`,
    `echo -C docs node ${WORD} ../scripts/x.mjs | xargs env`,
  ];
  const result = batch(OTHERS);
  it.fails.each(OTHERS)("« %s » → devrait être refusé (limite : programme qui change de dossier ou fabrique la commande)", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v.length, show(v)).toBeGreaterThan(0);
  });

  it.fails("lien versionné vers /usr/bin/env sous un autre nom, avec « docs/e -C docs … » → devrait être refusé", () => {
    const v = checkScripts({ a: `docs/e -C docs node ${WORD} ../scripts/x.mjs` }, (root) => {
      fs.symlinkSync("/usr/bin/env", path.join(root, "docs", "e"));
    });
    expect(v, show(v)).not.toEqual([]);
  });
});

describe("T206 QA — npm lit <prefix>/etc/npmrc : PREFIX, npm_config_prefix, DESTDIR (hors critère, non bloquant)", () => {
  /** DESTDIR : npm lit <DESTDIR><dossier d'installation de node>/etc/npmrc. */
  function withDestdirNpmrc(dir: string): void {
    const installed = path.dirname(path.dirname(process.execPath));
    const target = path.join(dir, "docs", installed, "etc");
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(path.join(dir, "docs", "etc", "npmrc"), path.join(target, "npmrc"));
  }

  it.skipIf(!hasNpm)("témoin : « npm run b » seul ne charge rien", () => {
    const dir = proofDir();
    const r = run("npm run b", dir);
    expect(r.stdout, r.tout).toContain("programme");
    expect(loaded(dir), r.tout).toBe(false);
  });

  it.skipIf(!hasNpm).each([
    "PREFIX=docs npm run b",
    "npm_config_prefix=docs npm run b",
    "NPM_CONFIG_PREFIX=docs npm run b",
    "DESTDIR=docs npm run b",
  ])("preuve : « %s » lit docs/…/etc/npmrc (node-options) et charge le module", (commande) => {
    const dir = proofDir();
    withDestdirNpmrc(dir);
    const r = run(commande, dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  const PREFIXES = [
    "PREFIX=docs npm run a",
    "npm_config_prefix=docs npm run a",
    "NPM_CONFIG_PREFIX=docs npm run a",
    "DESTDIR=docs npm run a",
  ];
  const result = batch(PREFIXES);
  it.fails.each(PREFIXES)("« %s » → devrait être refusé (variable qui choisit le fichier de réglages global lu par npm)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 4. npm : --globalconfig et variables, écritures voisines.
// ---------------------------------------------------------------------------

/** [commande, nom trouvé dans le message]. */
const NPM_REFUSED: [string, string][] = [
  ["npm run a --globalconfig docs/notes.txt", "--globalconfig"],
  ["npm exec --globalconfig=docs/notes.txt -- node prog.mjs", "--globalconfig"],
  ["npx --globalconfig docs/notes.txt vitest run", "--globalconfig"],
  ["npm --globalconfig>docs/x.txt run a", "--globalconfig"],
  ["npm --globalconfig|true", "--globalconfig"],
  ["env npm_config_globalconfig=docs/notes.txt npm run a", "npm_config_globalconfig"],
  ["env -S npm_config_globalconfig=docs/notes.txt npm run a", "npm_config_globalconfig"],
  ["env -Snpm_config_userconfig=docs/notes.txt npm run a", "npm_config_userconfig"],
  ["export NPM_CONFIG_GLOBALCONFIG=docs/notes.txt&&npm run a", "NPM_CONFIG_GLOBALCONFIG"],
  ["true|npm_config_userconfig=docs/notes.txt npm run a", "npm_config_userconfig"],
  ["npm_CONFIG_userCONFIG=docs/notes.txt npm run a", "npm_CONFIG_userCONFIG"],
  ["Npm_Config_GlobalConfig=docs/notes.txt npm run a", "Npm_Config_GlobalConfig"],
  ["FOO=1 npm_config_globalconfig=docs/notes.txt BAR=2 npm run a", "npm_config_globalconfig"],
];

describe("T206 QA — --globalconfig et variables de npm : écritures voisines → refusées", () => {
  const result = batch(NPM_REFUSED.map(([c]) => c));
  it.each(NPM_REFUSED)("« %s » → refusé (trouvé : %s)", (commande, mot) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule.endsWith(` — trouvé : ${mot}`), v[0]!.rule).toBe(true);
  });

  it("le message d'une variable nomme la variable telle qu'écrite et dit pourquoi", () => {
    const v = hooks(result().get("npm_CONFIG_userCONFIG=docs/notes.txt npm run a") ?? []);
    expect(v[0]!.rule).toContain(NPM_VAR);
  });
});

const NPM_SPECIAL: [string, boolean][] = [
  ["npm --global''config=docs/notes.txt run a", true],
  ['npm --"globalconfig" docs/notes.txt run a', true],
  ["npm --global\\config=docs/notes.txt run a", true],
  ["npm_config_'user'config=docs/notes.txt npm run a", true],
  ["np\\m_config_globalconfig=docs/notes.txt npm run a", true],
  ["npm\t--globalconfig\tdocs/notes.txt run a", true],
  ["NPM_CONFIG_GLOBALCONFIG=docs/notes.txt\nnpm run a", true],
  ["npm $'--globalconfig'=docs/notes.txt run a", false],
  ["env $'npm_config_userconfig=docs/notes.txt' npm run a", true],
  ["env npm_config_$'userconfig'=docs/notes.txt npm run a", false],
  ["env npm_config_$(echo userconfig)=docs/notes.txt npm run a", false],
];

describe("T206 QA — npm recollé par le shell → refusé", () => {
  const result = batch(NPM_SPECIAL.map(([c]) => c));
  it.each(NPM_SPECIAL)("« %j » → refusé (recherche d'option exigée : %s)", (commande, hook) => {
    const v = result().get(commande) ?? [];
    expect(v.length, show(v)).toBeGreaterThan(0);
    if (hook) expect(hooks(v), show(v)).toHaveLength(1);
  });
});

describe.skipIf(!hasNpm)("T206 QA — preuves (npm 10) : ces écritures lisent bien le fichier de réglages", () => {
  it.each([
    "npm --globalconfig docs/notes.txt run b",
    "npm run b --globalconfig=docs/notes.txt",
    "Npm_Config_GlobalConfig=docs/notes.txt npm run b",
    "env -S npm_config_userconfig=docs/notes.txt npm run b",
  ])("« %s » charge le module (node-options)", (commande) => {
    const dir = proofDir();
    const r = run(commande, dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("témoins : npm ne lit pas --global_config, --global-config, --GLOBALCONFIG, npm_config_global_config", () => {
    for (const commande of [
      "npm --global-config=docs/notes.txt run b",
      "npm --GLOBALCONFIG=docs/notes.txt run b",
      "npm_config_global_config=docs/notes.txt npm run b",
    ]) {
      const dir = proofDir();
      const r = run(commande, dir);
      expect(loaded(dir), `${commande}\n${r.tout}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Faux refus évités.
// ---------------------------------------------------------------------------

const ACCEPTED: string[] = [
  `ls -C docs && node ${WORD} scripts/x.mjs`,
  `grep -C 3 TODO src/lib/inoffensif.ts && node ${WORD} scripts/x.mjs`,
  `tar -xzf docs/a.tgz -C docs && node ${WORD} scripts/x.mjs`,
  `git -C docs log && node ${WORD} scripts/x.mjs`,
  `cross-env -C docs node ${WORD} scripts/x.mjs`,
  `dotenv -C docs node ${WORD} scripts/x.mjs`,
  `envsubst -C && node ${WORD} scripts/x.mjs`,
  `node_modules/.bin/cross-env -C docs node ${WORD} scripts/x.mjs`,
  `env -u -C node ${WORD} scripts/x.mjs`,
  `env FOO=1 -C docs node ${WORD} scripts/x.mjs`,
  `env NODE_ENV=production node ${WORD} scripts/x.mjs`,
  `env -i -- -C docs node ${WORD} scripts/x.mjs`,
  `env=1 node ${WORD} scripts/x.mjs -C docs`,
  `node ${WORD} scripts/x.mjs --chdir=docs`,
  "env -C docs npm run b",
  "env -vC docs node scripts/x.mjs",
  // npm : voisins sans fichier de réglages.
  "npm config get globalconfig",
  "npm config get userconfig",
  "npm --global ls",
  "npm_config_global=true npm ls",
  "npm_config_globalignorefile=docs/x npm ls",
  "npm_config_user_agent=x npm ls",
  "npm --global_config=docs/notes.txt run a",
  `env -S-u -S X -C docs node ${WORD} ../scripts/x.mjs`,
];

describe("T206 QA — faux refus évités", () => {
  const result = batch(ACCEPTED);
  it.each(ACCEPTED)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });

  it("deux scripts : « a: env -C docs npm run b » et « b: node --env-file-if-exists=.env.local … » → acceptés", () => {
    const v = packageViolations(checkScripts({ a: "env -C docs npm run b", b: `node ${WORD} scripts/x.mjs` }));
    expect(v, show(v)).toEqual([]);
  });

  it.skipIf(!hasNpm || !hasGnuEnv)("preuve : « env -C docs npm run w » lance w à la racine du paquet (docs/.env.local n'est pas lu)", () => {
    const dir = proofDir();
    const r = run("env -C docs npm run w", dir);
    expect(r.stdout, r.tout).toContain("programme");
    expect(loaded(dir), r.tout).toBe(false);
  });

  it("le vrai package.json reste accepté", () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const v = packageViolations(checkScripts(scripts));
    expect(v, show(v)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 6. Liens symboliques vers .env*.
// ---------------------------------------------------------------------------

/** [cible de docs/e, fichier créé avant l'analyse (ou null)]. */
const LINKS_REPORTED: [string, string | null][] = [
  ["../.Env.Local", ".Env.Local"],
  ["../.env.development.local", ".env.development.local"],
  ["../.env.test", null],
  ["../.envrc", ".envrc"],
  ["..//.env.local", ".env.local"],
  ["../.env.local//", null],
  ["../docs/../.env.local", ".env.local"],
  ["/proc/self/cwd/.env.local", null],
  ["./../.env.local", ".env.local"],
  ["../.env.local ", null],
];

describe("T206 QA — lien vers .env* : écritures voisines de la cible → signalé", () => {
  it.each(LINKS_REPORTED)("docs/e -> %j (fichier présent : %s) → signalé", (cible, present) => {
    const v = checkScripts({}, (root) => {
      if (present !== null) fs.writeFileSync(path.join(root, present), "APP_TIMEZONE=Europe/Paris\n");
      fs.symlinkSync(cible, path.join(root, "docs", "e"));
    });
    expect(envLinks(v, "docs/e"), show(v)).toHaveLength(1);
  });

  it("lien à la racine et lien profond (src/lib) vers .env.local présent → signalés", () => {
    const v = checkScripts({}, (root) => {
      fs.writeFileSync(path.join(root, ".env.local"), "APP_TIMEZONE=Europe/Paris\n");
      fs.symlinkSync(".env.local", path.join(root, "e"));
      fs.symlinkSync("../../.env.local", path.join(root, "src", "lib", "e"));
    });
    expect(envLinks(v, "e"), show(v)).toHaveLength(1);
    expect(envLinks(v, "src/lib/e"), show(v)).toHaveLength(1);
  });

  it("chaîne docs/e -> ../lien -> .env.local absent : le dépôt est refusé (lien signalé, docs/e cible absente)", () => {
    const v = checkScripts({}, (root) => {
      fs.symlinkSync(".env.local", path.join(root, "lien"));
      fs.symlinkSync("../lien", path.join(root, "docs", "e"));
    });
    expect(envLinks(v, "lien"), show(v)).toHaveLength(1);
    expect(v.filter((x) => x.file === "docs/e"), show(v)).not.toEqual([]);
  });

  it("cible « ../.env.local/. » : refusée (cible qui n'est pas un fichier lisible)", () => {
    const v = checkScripts({}, (root) => {
      fs.writeFileSync(path.join(root, ".env.local"), "APP_TIMEZONE=Europe/Paris\n");
      fs.symlinkSync("../.env.local/.", path.join(root, "docs", "e"));
    });
    expect(v.filter((x) => x.file === "docs/e"), show(v)).not.toEqual([]);
  });

  it.skipIf(!hasGit)("avec git : lien ajouté de force dans .next/ (dossier sauté par le parcours) → signalé", () => {
    const v = checkScripts({}, (root) => {
      const git = (...args: string[]) => {
        const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
        expect(r.status, r.stderr).toBe(0);
      };
      git("init", "-q");
      fs.writeFileSync(path.join(root, ".gitignore"), "node_modules\n.next/\n.env.local\n");
      fs.writeFileSync(path.join(root, ".env.local"), "APP_TIMEZONE=Europe/Paris\n");
      fs.mkdirSync(path.join(root, ".next"));
      fs.symlinkSync("../.env.local", path.join(root, ".next", "e"));
      git("add", "-f", ".next/e");
    });
    expect(envLinks(v, ".next/e"), show(v)).toHaveLength(1);
  });

  it.skipIf(!hasGit)("avec git : lien non suivi mais non ignoré (git status le montre) → signalé", () => {
    const v = checkScripts({}, (root) => {
      const r = spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      fs.writeFileSync(path.join(root, ".gitignore"), "node_modules\n.env.local\n");
      fs.writeFileSync(path.join(root, ".env.local"), "APP_TIMEZONE=Europe/Paris\n");
      fs.symlinkSync("../.env.local", path.join(root, "docs", "e"));
    });
    expect(envLinks(v, "docs/e"), show(v)).toHaveLength(1);
  });

  it.skipIf(!hasGit).fails(
    "avec git : lien versionné (ajouté de force) dans node_modules/ racine → devrait être signalé (le contrôle ne lit aucun fichier versionné de node_modules/)",
    () => {
      const v = checkScripts(
        {},
        (root) => {
          const git = (...args: string[]) => {
            const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
            expect(r.status, r.stderr).toBe(0);
          };
          git("init", "-q");
          fs.writeFileSync(path.join(root, ".gitignore"), "node_modules\n.env.local\n");
          fs.writeFileSync(path.join(root, ".env.local"), "APP_TIMEZONE=Europe/Paris\n");
          fs.symlinkSync("../.env.local", path.join(root, "node_modules", "e"));
          git("add", "-f", "node_modules/e");
        },
        "dossier",
      );
      expect(envLinks(v, "node_modules/e"), show(v)).toHaveLength(1);
    },
  );
});

const LINKS_ACCEPTED: [string, string][] = [
  ["docs/env", "../README.md"],
  ["docs/e", "../x.env.local"],
  ["docs/e", "../docs.env"],
  ["docs/e", "../environment.md"],
  ["docs/e", "../README.md"],
];

describe("T206 QA — liens ordinaires versionnés → pas de refus .env*", () => {
  it.each(LINKS_ACCEPTED)("%s -> %s (cible présente) → rien de signalé sur .env*", (lien, cible) => {
    const v = checkScripts({}, (root) => {
      for (const f of ["x.env.local", "docs.env", "environment.md"]) fs.writeFileSync(path.join(root, f), "rien\n");
      fs.symlinkSync(cible, path.join(root, lien));
    });
    expect(v.filter((x) => ENV_SYMLINK.test(x.rule)), show(v)).toEqual([]);
  });

  it("le vrai dépôt : aucun lien symbolique versionné ne mène à un fichier .env*", () => {
    const r = spawnSync("git", ["ls-files", "-s", "-z"], { cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) return; // sans git (archive) : rien à vérifier ici
    const links = r.stdout
      .split("\0")
      .filter((l) => l.startsWith("120000 "))
      .map((l) => l.split("\t")[1]!);
    const toEnv = links.filter((rel) => {
      const target = fs.readlinkSync(path.join(REPO, rel));
      return /^\.env/i.test(path.basename(target));
    });
    expect(toEnv).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 7. Tour 2 de la QA (après d66af1af) : variantes de -S, -a, triples tirets.
//    Les 4 cas de la section 2 passent. Deux contournements PROUVÉS restent
//    (`it` rouges, critères 1 et 2) :
//    - `-S#…` : GNU env lit `#` au début d'un mot de -S comme un commentaire,
//      -S ne donne alors aucun mot et env lit la suite (`-C docs`) comme ses
//      options. `#` collé n'est pas un commentaire pour sh et n'est pas un
//      caractère refusé par la règle du shell.
//    - `-Senv>/dev/null -C docs` : redirection collée au mot env de -S (même
//      famille que le tour 1).
//    - `---userconfig` / `---globalconfig` : npm 10 (nopt) enlève tous les
//      tirets du début, comme pour `-userconfig` (refusé au tour 2).
// ---------------------------------------------------------------------------

const S_COMMENT = [
  `env -S#x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S# -C docs node ${WORD} ../scripts/x.mjs`,
  `env -vS#x -C docs node ${WORD} ../scripts/x.mjs`,
  `env --split-string=#x -C docs node ${WORD} ../scripts/x.mjs`,
  `env --s=# --chdir=docs node ${WORD} ../scripts/x.mjs`,
  // Redirection collée au mot env de -S : le mot lu par la règle est
  // « env>/dev/null », pas « env » ; sh coupe avant `>` / `<`.
  `env -Senv>/dev/null -C docs node ${WORD} ../scripts/x.mjs`,
  `env -Senv<package.json -C docs node ${WORD} ../scripts/x.mjs`,
];

describe("T206 QA tour 2 — env -S#… (commentaire de -S) puis -C : le dossier change", () => {
  const result = batch(S_COMMENT);
  it.each(S_COMMENT)("« %s » → devrait être refusé (critère 1 : env -C, mot de commande env)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain(OTHER_DIR);
  });
});

const NPM_DASHES: [string, string][] = [
  ["npm ---userconfig=docs/notes.txt run b", "---userconfig"],
  ["npm ----globalconfig docs/notes.txt run b", "----globalconfig"],
  ["npm run b ---globalconfig=docs/notes.txt", "---globalconfig"],
];

describe("T206 QA tour 2 — npm ---userconfig / ---globalconfig (trois tirets ou plus)", () => {
  const result = batch(NPM_DASHES.map(([c]) => c));
  it.each(NPM_DASHES)("« %s » → devrait être refusé (critère 2 : option nommée, comme -userconfig)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
  });
});

/** Variantes voisines de la correction du tour 2 : refusées. */
const ROUND2_REFUSED: string[] = [
  `env -S/usr/bin/env -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S./node_modules/.bin/env -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S-S-C docs node ${WORD} ../scripts/x.mjs`,
  `env -S -S -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S-S-Senv -C docs node ${WORD} ../scripts/x.mjs`,
  `env -Senv -Senv -Cdocs node ${WORD} ../scripts/x.mjs`,
  `env -Senv -u x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -Senv -0 -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u env -C docs node ${WORD} ../scripts/x.mjs`,
  `env --split-string=env --chdir=docs node ${WORD} ../scripts/x.mjs`,
  `env --s=--c=docs node ${WORD} ../scripts/x.mjs`,
  `env --split-string=/bin/env -Cdocs node ${WORD} ../scripts/x.mjs`,
  `env -ax -C docs node ${WORD} ../scripts/x.mjs`,
  `env --argv0=x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -0 -C docs node ${WORD} ../scripts/x.mjs`,
  `env -0vC docs node ${WORD} ../scripts/x.mjs`,
  `env --default-signal -C docs node ${WORD} ../scripts/x.mjs`,
  `env --block-signal=INT -Cdocs node ${WORD} ../scripts/x.mjs`,
];

describe("T206 QA tour 2 — variantes de -S, -a, --argv0, -0 : refusées", () => {
  const result = batch(ROUND2_REFUSED);
  it.each(ROUND2_REFUSED)("« %s » → refusé (autre dossier)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain(OTHER_DIR);
  });

  it.each([
    `env -Senv\\_-C\\_docs node ${WORD} ../scripts/x.mjs`,
    `env -Senv\t-C docs node ${WORD} ../scripts/x.mjs`,
    `env -S'env -C docs' node ${WORD} ../scripts/x.mjs`,
    `env -S"\${E} docs" node ${WORD} ../scripts/x.mjs`,
    `env -u';' -C docs node ${WORD} ../scripts/x.mjs`,
  ])("« %j » → refusé (au moins par la règle des caractères du shell)", (commande) => {
    const v = packageViolations(checkScripts({ a: commande }));
    expect(v.length, show(v)).toBeGreaterThan(0);
  });
});

/** Non-changements de dossier (prouvés plus bas) et faux refus du brief : acceptés. */
const ROUND2_ACCEPTED: string[] = [
  `env -- -C docs node ${WORD} ../scripts/x.mjs`,
  `env -i - -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S-- -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S-u -C docs node ${WORD} ../scripts/x.mjs`,
  `env -a -C docs node ${WORD} ../scripts/x.mjs`,
  `tar -C x -xf a.tar && node ${WORD} scripts/x.mjs`,
  `git -C . status && node ${WORD} scripts/x.mjs`,
  `make -C docs && node ${WORD} scripts/x.mjs`,
  `env FOO=1 tar -C x && node ${WORD} scripts/x.mjs`,
  "env -C docs node scripts/x.mjs",
  "env -Senv -C docs node scripts/x.mjs",
  "tar -C x -xf a.tar",
  "git -C . status",
  "make -C docs",
  "env FOO=1 tar -C x",
];

describe("T206 QA tour 2 — faux refus évités", () => {
  const result = batch(ROUND2_ACCEPTED);
  it.each(ROUND2_ACCEPTED)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });
});

describe.skipIf(!hasGnuEnv)("T206 QA tour 2 — preuves (GNU env, sh -c)", () => {
  it.each([
    "env -S#x -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -S# -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -vS#x -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env --split-string=#x -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env --s=# --chdir=docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -S-S-Senv -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -u env -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -Senv>/dev/null -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -Senv<package.json -C docs node --env-file-if-exists=.env.local ../prog.mjs",
  ])("« %s » charge le module de docs/.env.local", (commande) => {
    const dir = proofDir();
    const r = run(commande, dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("témoins : --, -, -S--, -S-u, -a (absent de GNU env 9.4 ou argument sauté) ne chargent rien", () => {
    for (const commande of [
      "env -- -C docs node --env-file-if-exists=.env.local ../prog.mjs",
      "env -i - -C docs node --env-file-if-exists=.env.local ../prog.mjs",
      "env -S-- -C docs node --env-file-if-exists=.env.local ../prog.mjs",
      "env -S-u -C docs node --env-file-if-exists=.env.local ../prog.mjs",
      "env -a -C docs node --env-file-if-exists=.env.local ../prog.mjs",
      "env -Senv#x -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    ]) {
      const dir = proofDir();
      const r = run(commande, dir);
      expect(loaded(dir), `${commande}\n${r.tout}`).toBe(false);
    }
  });
});

describe.skipIf(!hasNpm)("T206 QA tour 2 — preuves (npm 10) : trois tirets ou plus", () => {
  it.each(["npm ---userconfig=docs/notes.txt run b", "npm ----globalconfig docs/notes.txt run b", "npm run b ---globalconfig=docs/notes.txt"])(
    "« %s » charge le module (node-options)",
    (commande) => {
      const dir = proofDir();
      const r = run(commande, dir);
      expect(loaded(dir), r.tout).toBe(true);
    },
  );
});

// ---------------------------------------------------------------------------
// 8. Tour 3 de la QA (après 2ed1e36c) : découpe des mots d'env (commandWords)
//    et commentaire de -S. Les 10 cas de la section 7 passent.
//    Contournement PROUVÉ (`it` rouges, critère 1) : `commandWords` lit un
//    numéro de plusieurs chiffres collé à une redirection (`12>&2`,
//    `10<package.json`) comme un numéro de descripteur, et retire le mot. Le
//    sh de npm sur Debian/Ubuntu est dash, qui ne lit comme descripteur qu'un
//    seul chiffre : `12` reste un argument d'env. Avec `-u` / `--unset` (ou
//    `-S-u`), ce `12` est le nom de la variable retirée, et env lit ensuite
//    `-C docs` : le `.env.local` lu est celui de docs/ (prouvé par `sh -c`,
//    dash). Au tour 2, ces écritures étaient refusées (le mot `12>&2` était
//    pris comme argument de `-u`) : régression de la nouvelle découpe.
// ---------------------------------------------------------------------------

/** Vrai si `sh` lit `12<fichier` comme le mot `12` puis `<fichier` (dash). */
const shKeepsMultiDigitWord = (spawnSync("sh", ["-c", "echo a 12</dev/null"], { encoding: "utf8" }).stdout ?? "") === "a 12\n";

const DASH_FD_WORD = [
  `env -u 12<package.json -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 12>&2 -C docs node ${WORD} ../scripts/x.mjs`,
  `env --unset 10<package.json --chdir=docs node ${WORD} ../scripts/x.mjs`,
  `env -vu 99>&2 -Cdocs node ${WORD} ../scripts/x.mjs`,
  `env -S-u 12>&2 -C docs node ${WORD} ../scripts/x.mjs`,
  `env -Senv -u 12>&2 -C docs node ${WORD} ../scripts/x.mjs`,
];

describe("T206 QA tour 3 — numéro de plusieurs chiffres collé à une redirection (dash : c'est un mot)", () => {
  const result = batch(DASH_FD_WORD);
  it.each(DASH_FD_WORD)("« %s » → devrait être refusé (critère 1 : env -C, mot de commande env)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain(OTHER_DIR);
  });
});

/** Variantes voisines de la correction du tour 3 (commentaire de -S, redirections) : refusées. */
const ROUND3_REFUSED: string[] = [
  `env -S-u#y -C docs node ${WORD} ../scripts/x.mjs`,
  `env --split-string= -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S#x>y -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S>x#y -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env 2>&1 -C docs node ${WORD} ../scripts/x.mjs`,
  `env <<EOF -C docs node ${WORD} ../scripts/x.mjs`,
  `env <<-EOF -C docs node ${WORD} ../scripts/x.mjs`,
  `env >&- -C docs node ${WORD} ../scripts/x.mjs`,
  `env <&- -C docs node ${WORD} ../scripts/x.mjs`,
  `env <x<y -C docs node ${WORD} ../scripts/x.mjs`,
  `>x env -C docs node ${WORD} ../scripts/x.mjs`,
  `2>x env -C docs node ${WORD} ../scripts/x.mjs`,
  `env>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env>x -Senv -C docs node ${WORD} ../scripts/x.mjs`,
  `env -Senv 2>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -Senv>x>y -C docs node ${WORD} ../scripts/x.mjs`,
  `env -Senv<<x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S-vSenv>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -Senv -Senv>x -Cdocs node ${WORD} ../scripts/x.mjs`,
  `env -u>x X -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 12 -C docs node ${WORD} ../scripts/x.mjs`,
];

describe("T206 QA tour 3 — variantes de -S#… et des redirections : refusées", () => {
  const result = batch(ROUND3_REFUSED);
  it.each(ROUND3_REFUSED)("« %s » → refusé (autre dossier)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain(OTHER_DIR);
  });

  it.each([
    ["npm --_userconfig=docs/notes.txt run b", "---userconfig"],
    ["npm -_-_-userconfig=docs/notes.txt run b", "-----userconfig"],
    ["npm ---_globalconfig docs/notes.txt run b", "----globalconfig"],
  ])("« %s » → refusé (trouvé : %s)", (commande, mot) => {
    const v = hooks(packageViolations(checkScripts({ a: commande })));
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain(`trouvé : ${mot}`);
  });
});

/** Non-changements de dossier (prouvés plus bas) et faux refus à éviter : acceptés. */
const ROUND3_ACCEPTED: string[] = [
  `env -u 1<package.json -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 2>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S= -C docs node ${WORD} ../scripts/x.mjs`,
  `env -Sx#y -C docs node ${WORD} ../scripts/x.mjs`,
  `env -Senv2>x -C docs node ${WORD} ../scripts/x.mjs`,
  `echo a#b && node ${WORD} scripts/x.mjs`,
  `node ${WORD} scripts/x.mjs 2>&1`,
  `node ${WORD} scripts/x.mjs >log 2>&1`,
  `env FOO=1 node ${WORD} scripts/x.mjs 2>&1`,
  `env -u X 2>&1 node ${WORD} scripts/x.mjs`,
  `tar -C x -xf a.tar 2>&1 && node ${WORD} scripts/x.mjs`,
  `git -C . status >/dev/null && node ${WORD} scripts/x.mjs`,
  `make -C docs 2>&1 && node ${WORD} scripts/x.mjs`,
  "env -C docs node scripts/x.mjs 2>&1",
];

describe("T206 QA tour 3 — faux refus évités", () => {
  const result = batch(ROUND3_ACCEPTED);
  it.each(ROUND3_ACCEPTED)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });
});

describe.skipIf(!hasGnuEnv)("T206 QA tour 3 — preuves (GNU env, sh -c)", () => {
  it.skipIf(!shKeepsMultiDigitWord).each([
    "env -u 12<package.json -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -u 12>&2 -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env --unset 10<package.json --chdir=docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -vu 99>&2 -Cdocs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -S-u 12>&2 -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -Senv -u 12>&2 -C docs node --env-file-if-exists=.env.local ../prog.mjs",
  ])("(dash) « %s » charge le module de docs/.env.local", (commande) => {
    const dir = proofDir();
    const r = run(commande, dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it.each([
    "env -S-u#y -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env --split-string= -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -S#x>y -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env <<EOF -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env -Senv 2>x -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    "env>x -Senv -C docs node --env-file-if-exists=.env.local ../prog.mjs",
  ])("« %s » charge le module de docs/.env.local", (commande) => {
    const dir = proofDir();
    const r = run(commande, dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("témoins : 1<, 2>, -S=, -Sx#y, -Senv2>x ne chargent rien", () => {
    for (const commande of [
      "env -u 1<package.json -C docs node --env-file-if-exists=.env.local ../prog.mjs",
      "env -u 2>x -C docs node --env-file-if-exists=.env.local ../prog.mjs",
      "env -S= -C docs node --env-file-if-exists=.env.local ../prog.mjs",
      "env -Sx#y -C docs node --env-file-if-exists=.env.local ../prog.mjs",
      "env -Senv2>x -C docs node --env-file-if-exists=.env.local ../prog.mjs",
    ]) {
      const dir = proofDir();
      const r = run(commande, dir);
      expect(loaded(dir), `${commande}\n${r.tout}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 9. QA de T208 (après d572ff98) : numéro de flux à un seul chiffre. Les 6
//    cas de la section 8 passent. Écritures voisines :
//    - refusées (prouvé avec dash : le mot reste un argument d'env) : zéros en
//      tête (`01>`, `00<`), chiffre collé après un mot (`x2>y`, `-S-u1>x`),
//      plusieurs chiffres devant `>>`, `<>`, `>|`, `<&`, `>&`, `<<` ;
//    - acceptées (prouvé : env ne change pas de dossier, dash et bash) : un
//      chiffre devant `>`, `>>`, `<>`, `>|`, `<&`, `>&`, `0>`, `9>&-` ;
//    - contournement PROUVÉ sous bash (`it` rouges) : `1&>x`. `&>` de bash ne
//      prend jamais de numéro de flux : bash lit `1` comme un mot (reçu par
//      env, nom de la variable retirée par `-u`), puis `&>x`. La règle lit
//      `1&>` comme une seule redirection et retire le `1` : env -u -C docs
//      pour elle, env -u 1 -C docs pour bash, qui change de dossier. Sous
//      dash, `&` termine la commande (pas de changement de dossier). Bash est
//      le sh de npm sous Fedora / RHEL / Arch, et docs/decisions.md (T208)
//      écrit que sous bash la règle refuse en trop, « jamais acceptés à tort ».
// ---------------------------------------------------------------------------

const T208_REFUSED: string[] = [
  `env -u 01>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 00<package.json -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u x2>y -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S-u1>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env --unset 09>&2 --chdir=docs node ${WORD} ../scripts/x.mjs`,
  `env -u 12>>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 12<>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 12>|x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 12<&- -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 12>&- -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 10<<x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -Senv -u 01>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 1 2>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 12&>x -C docs node ${WORD} ../scripts/x.mjs`,
];

describe("T208 QA — numéro de flux : écritures voisines où env reçoit le mot → refusées", () => {
  const result = batch(T208_REFUSED);
  it.each(T208_REFUSED)("« %s » → refusé (autre dossier)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain(OTHER_DIR);
  });
});

const T208_BASH_AMP = [
  `env -u 1&>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 1&>>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S-u 1&>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 2&>x --chdir=docs node ${WORD} ../scripts/x.mjs`,
];

describe("T208 QA — chiffre collé devant &> (bash : c'est un mot)", () => {
  const result = batch(T208_BASH_AMP);
  it.each(T208_BASH_AMP)("« %s » → devrait être refusé (critère : env -C, sh = bash)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain(OTHER_DIR);
  });
});

const T208_ACCEPTED: string[] = [
  `env -u 0>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 9>&- -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 1>>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 1<>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 1>|x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 1<&- -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 2>&1 -C docs node ${WORD} ../scripts/x.mjs`,
  `node ${WORD} scripts/x.mjs 2>>log`,
  `node ${WORD} scripts/x.mjs 9>&- 0</dev/null`,
  `node ${WORD} scripts/x.mjs >log 2>&1`,
  `tar -C x -xf a.tar 2>>log && node ${WORD} scripts/x.mjs`,
  `git -C . status 1>/dev/null && node ${WORD} scripts/x.mjs`,
  `make -C docs 2>&1 && node ${WORD} scripts/x.mjs`,
];

describe("T208 QA — numéro de flux à un chiffre : faux refus évités", () => {
  const result = batch(T208_ACCEPTED);
  it.each(T208_ACCEPTED)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });
});

const hasBash = spawnSync("bash", ["--version"]).status === 0;

function runWith(shell: string[], commande: string, dir: string) {
  const r = spawnSync(shell[0]!, [...shell.slice(1), "-c", commande], { cwd: dir, encoding: "utf8", env: proofEnv(), timeout: 60_000 });
  return `${r.stdout}\n${r.stderr}`;
}

const proofCommand = (c: string) => c.replace("../scripts/x.mjs", "../prog.mjs");

describe.skipIf(!hasGnuEnv)("T208 QA — preuves (GNU env, sh -c, bash --posix -c)", () => {
  it.skipIf(!shKeepsMultiDigitWord).each(T208_REFUSED.filter((c) => !c.includes("&>")))(
    "(dash) « %s » charge le module de docs/.env.local",
    (commande) => {
      const dir = proofDir();
      const out = runWith(["sh"], proofCommand(commande), dir);
      expect(loaded(dir), out).toBe(true);
    },
  );

  it.skipIf(!hasBash).each(T208_BASH_AMP)("(bash --posix) « %s » charge le module de docs/.env.local", (commande) => {
    const dir = proofDir();
    const out = runWith(["bash", "--posix"], proofCommand(commande), dir);
    expect(loaded(dir), out).toBe(true);
  });

  it("témoins : un chiffre devant >, >>, <>, >|, <&, >& ne change pas de dossier (sh et bash)", () => {
    const shells: string[][] = hasBash ? [["sh"], ["bash", "--posix"]] : [["sh"]];
    for (const shell of shells) {
      for (const commande of T208_ACCEPTED.slice(0, 7)) {
        const dir = proofDir();
        const out = runWith(shell, proofCommand(commande), dir);
        expect(loaded(dir), `${shell.join(" ")} : ${commande}\n${out}`).toBe(false);
      }
    }
  });
});
