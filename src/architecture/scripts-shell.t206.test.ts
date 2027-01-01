// T206 — Règle des scripts de package.json (checkPackageScripts) et liens
// symboliques (checkBuildConfig) : reprises de T158.
//
//   1. `env -C <d>`, `env -C<d>`, `env --chdir <d>`, `env --chdir=<d>` (GNU
//      env) changent de dossier comme `cd` : refusés dans un script qui lit
//      `--env-file-if-exists=.env.local`, avec les bordures habituelles
//      (blancs, guillemets, `=`, opérateurs du shell). Seulement quand le mot
//      de commande est `env` : `tar -C`, `git -C`, `make -C` restent acceptés.
//      Sans le mot exact, `env -C docs node a.js` reste accepté (comme avant
//      T206 : aucun fichier de réglages lu).
//   2. `--globalconfig` de npm et les variables `npm_config_userconfig` /
//      `npm_config_globalconfig` (toute casse, comme npm les lit) : refusés,
//      le message nomme ce qui est trouvé.
//   3. Lien symbolique versionné dont la cible s'appelle `.env*` : signalé,
//      que la cible existe ou non. Un lien vers `README.md` ou `env.txt` ne
//      l'est pas.
//   4. Formes à un seul tiret de npm (`-userconfig=`, `-globalconfig=`,
//      vérifiées avec npm 10) : refusées depuis le tour 2 (`it`, attentes
//      inchangées). Les abréviations (`--usercon=`) restent une limite
//      (décision de Mehdi, point 4 de T110).
//   5. Tour 3 : argument de `-S` qui commence par `#` (commentaire pour env,
//      la lecture continue sur les mots suivants), redirection collée à un mot
//      d'env (`-Senv>log`, coupé par sh avant `>`), npm avec trois tirets ou
//      plus (`---userconfig`, npm 10 retire tous les tirets du début).
//   6. T208 : devant une redirection, un seul chiffre est un numéro de flux
//      (dash) : `env -u 12>x -C docs` (env reçoit `12`) est refusé. `&>` et
//      `&>>` ne prennent pas de numéro de flux (bash) : `env -u 1&>x -C docs`
//      (env reçoit `1`) est refusé.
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
  "env.txt": "rien\n",
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Dépôt miniature (sans git) ; `extra` ajoute des fichiers ou des liens avant l'analyse. */
function checkScripts(scripts: Record<string, unknown>, extra?: (root: string) => void): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t206-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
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

const WORD = "--env-file-if-exists=.env.local";

// ---------------------------------------------------------------------------
// 1. env -C / --chdir avec le mot exact : refusés.
// ---------------------------------------------------------------------------

/** [commande, ce que le message doit nommer]. */
const ENV_CHDIR: [string, string][] = [
  [`env -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -Cdocs node ${WORD} ../scripts/x.mjs`, "env -Cdocs"],
  [`env --chdir docs node ${WORD} ../scripts/x.mjs`, "env --chdir"],
  [`env --chdir=docs node ${WORD} ../scripts/x.mjs`, "env --chdir=docs"],
  // Bordures : guillemets, =, opérateurs du shell.
  [`env "-C" docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env '--chdir=docs' node ${WORD} ../scripts/x.mjs`, "env --chdir=docs"],
  [`FOO=env -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`true && env -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`true&&env --chdir=docs node ${WORD} ../scripts/x.mjs`, "env --chdir=docs"],
  [`true;env -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`(env -C docs node ${WORD} ../scripts/x.mjs)`, "env -C"],
  [`true || env -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`node ${WORD} scripts/x.mjs && env -C docs ls`, "env -C"],
  [`env >docs/log.txt -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env 2> docs/log.txt --chdir docs node ${WORD} ../scripts/x.mjs`, "env --chdir"],
  // Autres écritures que GNU env comprend (getopt) : groupe d'options courtes,
  // abréviation de --chdir, options avant -C, -S relu comme des options.
  [`env -iC docs node ${WORD} ../scripts/x.mjs`, "env -iC"],
  [`env -i -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -u HOME -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env --unset=HOME --chdir=docs node ${WORD} ../scripts/x.mjs`, "env --chdir=docs"],
  [`env --chd=docs node ${WORD} ../scripts/x.mjs`, "env --chd=docs"],
  [`env -S-Cdocs node ${WORD} ../scripts/x.mjs`, "env -Cdocs"],
  // Tour 2 : argument de -a / --argv0 (coreutils 9.5) sauté, second env relu.
  [`env -a x -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -ax -Cdocs node ${WORD} ../scripts/x.mjs`, "env -Cdocs"],
  [`env --argv0 x --chdir docs node ${WORD} ../scripts/x.mjs`, "env --chdir"],
  [`env --argv0=x --chdir=docs node ${WORD} ../scripts/x.mjs`, "env --chdir=docs"],
  [`env -Senv -i -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -S/usr/bin/env -Cdocs node ${WORD} ../scripts/x.mjs`, "env -Cdocs"],
  // Mot de commande env atteint autrement.
  [`/usr/bin/env -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`nice env -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`BAR=1 env -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
];

describe("T206 — env -C / --chdir avec --env-file-if-exists=.env.local : refusés", () => {
  const result = batch(ENV_CHDIR.map(([c]) => c));
  it.each(ENV_CHDIR)("« %s » → refusé (trouvé : %s)", (commande, mot) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule, v[0]!.rule).toContain(OTHER_DIR);
    expect(v[0]!.rule.endsWith(` — trouvé : ${mot}`), v[0]!.rule).toBe(true);
  });
});

const ENV_ACCEPTED: string[] = [
  // Pas le mot de commande env.
  `tar -C docs -tf a.tar && node ${WORD} scripts/x.mjs`,
  `git -C . status && node ${WORD} scripts/x.mjs`,
  `make -C docs && node ${WORD} scripts/x.mjs`,
  `node ${WORD} scripts/x.mjs --env -C docs`,
  `printenv -C && node ${WORD} scripts/x.mjs`,
  `myenv -C docs && node ${WORD} scripts/x.mjs`,
  `./myenv -C docs && node ${WORD} scripts/x.mjs`,
  // env sans changement de dossier : options d'env finies avant -C.
  `env -i node ${WORD} scripts/x.mjs`,
  `env -uC node ${WORD} scripts/x.mjs`,
  `env -aC node ${WORD} scripts/x.mjs`,
  `env --argv0 -C node ${WORD} scripts/x.mjs`,
  `env FOO=1 tar -C docs -tf a.tar && node ${WORD} scripts/x.mjs`,
  `env -- -C && node ${WORD} scripts/x.mjs`,
  // Sans le mot exact : comportement d'avant T206 (accepté, rien n'est lu).
  "env -C docs node a.js",
  "env --chdir=docs node a.js",
];

describe("T206 — -C d'un autre programme, env sans -C, env -C sans le mot exact : acceptés", () => {
  const result = batch(ENV_ACCEPTED);
  it.each(ENV_ACCEPTED)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });

  it("le vrai package.json reste accepté", () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const v = packageViolations(checkScripts(scripts));
    expect(v, show(v)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. --globalconfig et variables de npm : refusés.
// ---------------------------------------------------------------------------

const NPM_REFUSED: [string, string][] = [
  ["npm --globalconfig=docs/notes.txt run a", "--globalconfig"],
  ["npm --globalconfig docs/notes.txt run a", "--globalconfig"],
  ["npm run a --globalconfig=docs/notes.txt", "--globalconfig"],
  ["npx --globalconfig=docs/notes.txt vitest run", "--globalconfig"],
  ['npm "--globalconfig=docs/notes.txt" run a', "--globalconfig"],
  ["npm '--globalconfig' docs/notes.txt run a", "--globalconfig"],
  ["true && npm --globalconfig=docs/notes.txt run a", "--globalconfig"],
  ["true;npm --globalconfig=docs/notes.txt run a", "--globalconfig"],
  ["(npm --globalconfig=docs/notes.txt run a)", "--globalconfig"],
  ["npm --globalconfig<docs/notes.txt run a", "--globalconfig"],
  // `_` lu comme `-` (même lecture que pour --userconfig).
  ["npm -_globalconfig=docs/notes.txt run a", "--globalconfig"],
  // Un seul tiret (npm 10 les lit aussi), tour 2.
  ["npm -userconfig docs/notes.txt run a", "-userconfig"],
  ["npm -globalconfig docs/notes.txt run a", "-globalconfig"],
  ["true&&npm -userconfig=docs/notes.txt run a", "-userconfig"],
  // Variables : minuscules, majuscules, casse mêlée (npm les lit toutes).
  ["npm_config_userconfig=docs/notes.txt npm run a", "npm_config_userconfig"],
  ["NPM_CONFIG_USERCONFIG=docs/notes.txt npm run a", "NPM_CONFIG_USERCONFIG"],
  ["Npm_Config_UserConfig=docs/notes.txt npm run a", "Npm_Config_UserConfig"],
  ["npm_config_globalconfig=docs/notes.txt npm run a", "npm_config_globalconfig"],
  ["NPM_CONFIG_GLOBALCONFIG=docs/notes.txt npm run a", "NPM_CONFIG_GLOBALCONFIG"],
  ["nPm_CoNfIg_GlObAlCoNfIg=docs/notes.txt npm run a", "nPm_CoNfIg_GlObAlCoNfIg"],
  ["env npm_config_userconfig=docs/notes.txt npm run a", "npm_config_userconfig"],
  ["true && NPM_CONFIG_GLOBALCONFIG=docs/notes.txt npm run a", "NPM_CONFIG_GLOBALCONFIG"],
  ["(npm_config_globalconfig=docs/notes.txt npm run a)", "npm_config_globalconfig"],
  ['"NPM_CONFIG_USERCONFIG=docs/notes.txt" npm run a', "NPM_CONFIG_USERCONFIG"],
  ["export npm_config_userconfig=docs/notes.txt; npm run a", "npm_config_userconfig"],
];

describe("T206 — --globalconfig et variables npm_config_userconfig / npm_config_globalconfig : refusés", () => {
  const result = batch(NPM_REFUSED.map(([c]) => c));
  it.each(NPM_REFUSED)("« %s » → refusé (trouvé : %s)", (commande, mot) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule.endsWith(` — trouvé : ${mot}`), v[0]!.rule).toBe(true);
  });

  it("le message d'une variable dit pourquoi, et la règle nomme --globalconfig et les variables", () => {
    const v = hooks(result().get("NPM_CONFIG_USERCONFIG=docs/notes.txt npm run a") ?? []);
    expect(v[0]!.rule).toContain("variable de npm qui choisit le fichier de réglages lu");
    expect(v[0]!.rule).toContain("--globalconfig de npm et les variables npm_config_userconfig et npm_config_globalconfig");
  });
});

const NPM_ACCEPTED: string[] = [
  "npm config get prefix",
  "npm --global-style run a",
  "npm_config_loglevel=silent npm run a",
  "npm run globalconfig",
];

describe("T206 — voisins : acceptés", () => {
  const result = batch(NPM_ACCEPTED);
  it.each(NPM_ACCEPTED)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });
});

describe("T206 — formes à un seul tiret de npm : refusées depuis le tour 2", () => {
  const LIMITS = ["npm -userconfig=docs/notes.txt run a", "npm -globalconfig=docs/notes.txt run a"];
  const result = batch(LIMITS);
  it.each(LIMITS)("« %s » → devrait être refusé (npm 10 lit ce fichier ; refusé depuis le tour 2)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 3. Liens symboliques versionnés vers un fichier .env*.
// ---------------------------------------------------------------------------

const envLinks = (v: readonly Violation[], file: string) => v.filter((x) => x.file === file && ENV_SYMLINK.test(x.rule));

/** [cible du lien docs/e, fichier créé avant l'analyse (ou null)]. */
const LINKS_REPORTED: [string, string | null][] = [
  ["../.env.local", null],
  ["../.env.local", ".env.local"],
  [".env", null],
  [".env", "docs/.env"],
  ["../.env.production", null],
  ["../.env.production", ".env.production"],
  ["../.ENV.LOCAL", null],
  ["../.env.example", ".env.example"],
  ["/tmp/ailleurs/.env.local", null],
  ["../.env.local/", null],
];

describe("T206 — lien symbolique vers un fichier .env* : signalé, que la cible existe ou non", () => {
  it.each(LINKS_REPORTED)("docs/e -> %s (fichier présent : %s) → signalé", (cible, present) => {
    const v = checkScripts({}, (root) => {
      if (present !== null) fs.writeFileSync(path.join(root, present), "APP_TIMEZONE=Europe/Paris\n");
      fs.symlinkSync(cible, path.join(root, "docs", "e"));
    });
    const found = envLinks(v, "docs/e");
    expect(found, show(v)).toHaveLength(1);
    expect(found[0]!.target).toBe(cible);
  });

  it("lien vers un lien qui mène à .env.local : le premier est signalé aussi (vrai fichier .env.local)", () => {
    const v = checkScripts({}, (root) => {
      fs.writeFileSync(path.join(root, ".env.local"), "APP_TIMEZONE=Europe/Paris\n");
      fs.symlinkSync(".env.local", path.join(root, "lien-env"));
      fs.symlinkSync("../lien-env", path.join(root, "docs", "e"));
    });
    expect(envLinks(v, "docs/e"), show(v)).toHaveLength(1);
  });

  it.each([
    ["../README.md", "README.md"],
    ["../env.txt", "env.txt"],
  ])("docs/e -> %s (cible présente) → rien de signalé", (cible) => {
    const v = checkScripts({}, (root) => fs.symlinkSync(cible, path.join(root, "docs", "e")));
    expect(v.filter((x) => x.file === "docs/e"), show(v)).toEqual([]);
  });

  it("le lien docs/e -> ../.env.local est signalé à côté du script qui écrit par lui (cas prouvé par la QA de T158)", () => {
    const v = checkScripts({ a: `cat docs/notes.txt >docs/e && node ${WORD} scripts/x.mjs` }, (root) => {
      fs.writeFileSync(path.join(root, ".env.local"), "APP_TIMEZONE=Europe/Paris\n");
      fs.symlinkSync("../.env.local", path.join(root, "docs", "e"));
    });
    expect(envLinks(v, "docs/e"), show(v)).toHaveLength(1);
  });

  const hasGit = spawnSync("git", ["--version"]).status === 0;
  it.skipIf(!hasGit)("avec git : un lien ignoré par git n'est pas signalé, le même lien non ignoré l'est", () => {
    const git = (root: string) => {
      const r = spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
    };
    const ignored = checkScripts({}, (root) => {
      git(root);
      fs.writeFileSync(path.join(root, ".gitignore"), "node_modules\n.env.local\ndocs/e\n");
      fs.symlinkSync("../.env.local", path.join(root, "docs", "e"));
      fs.symlinkSync("docs/notes.txt", path.join(root, ".env.local"));
      fs.writeFileSync(path.join(root, "docs", "notes.txt"), "APP_TIMEZONE=Europe/Paris\n");
    });
    expect(ignored.filter((x) => ENV_SYMLINK.test(x.rule)), show(ignored)).toEqual([]);
    const known = checkScripts({}, (root) => {
      git(root);
      fs.writeFileSync(path.join(root, ".gitignore"), "node_modules\n");
      fs.symlinkSync("../.env.local", path.join(root, "docs", "e"));
    });
    expect(envLinks(known, "docs/e"), show(known)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 5. Tour 3 : `#` en début d'argument de -S (commentaire pour env),
//    redirection collée à un mot d'env, npm avec trois tirets ou plus.
// ---------------------------------------------------------------------------

const ROUND3_REFUSED: [string, string][] = [
  // `#` au début de l'argument de -S : env n'en tire aucun mot et lit la suite.
  [`env -S#x -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -S#c -Cdocs node ${WORD} ../scripts/x.mjs`, "env -Cdocs"],
  [`env -iS# --chdir=docs node ${WORD} ../scripts/x.mjs`, "env --chdir=docs"],
  [`env --split-str=#x -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -S-S# -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -Senv -S# -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  // Redirection collée : sh coupe le mot avant `<` / `>`.
  [`env -Senv>docs/log.txt -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -Senv>>docs/log.txt -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -Senv<>docs/log.txt -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -Senv>|docs/log.txt -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -Senv>&2 -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env --split-string=env<README.md --chdir=docs node ${WORD} ../scripts/x.mjs`, "env --chdir=docs"],
  // Redirection entre -u et son argument : env reçoit `-u FOO -C docs`.
  [`env -u>docs/log.txt FOO -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
  [`env -u 2>docs/log.txt FOO -C docs node ${WORD} ../scripts/x.mjs`, "env -C"],
];

describe("T206 tour 3 — -S#…, redirection collée à un mot d'env : refusés", () => {
  const result = batch(ROUND3_REFUSED.map(([c]) => c));
  it.each(ROUND3_REFUSED)("« %s » → refusé (trouvé : %s)", (commande, mot) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule, v[0]!.rule).toContain(OTHER_DIR);
    expect(v[0]!.rule.endsWith(` — trouvé : ${mot}`), v[0]!.rule).toBe(true);
  });
});

const NPM_DASHES: [string, string][] = [
  ["npm ---userconfig=docs/notes.txt run a", "---userconfig"],
  ["npm -----globalconfig docs/notes.txt run a", "-----globalconfig"],
  ["npm run a ---globalconfig=docs/notes.txt", "---globalconfig"],
  ["true&&npm ---globalconfig<docs/notes.txt run a", "---globalconfig"],
  // `_` lu comme `-` : `-_-userconfig` est lu `---userconfig`.
  ["npm -_-userconfig=docs/notes.txt run a", "---userconfig"],
];

describe("T206 tour 3 — npm avec trois tirets ou plus : refusé", () => {
  const result = batch(NPM_DASHES.map(([c]) => c));
  it.each(NPM_DASHES)("« %s » → refusé (trouvé : %s)", (commande, mot) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule.endsWith(` — trouvé : ${mot}`), v[0]!.rule).toBe(true);
  });
});

const ROUND3_ACCEPTED: string[] = [
  `tar -C x -xf a.tar && node ${WORD} scripts/x.mjs`,
  `git -C . status && node ${WORD} scripts/x.mjs`,
  `make -C docs && node ${WORD} scripts/x.mjs`,
  `echo a#b && node ${WORD} scripts/x.mjs`,
  `echo a>docs/log.txt && node ${WORD} scripts/x.mjs`,
  // `#` au milieu du mot : pas un commentaire, la commande lancée est `env#x`.
  `env -Senv#x -C docs node ${WORD} ../scripts/x.mjs`,
  // sh coupe `-Senv2>…` en `-Senv2` : la commande lancée est `env2`, pas env.
  `env -Senv2>docs/log.txt -C docs node ${WORD} ../scripts/x.mjs`,
  `env -S# node ${WORD} scripts/x.mjs`,
  "npm --userconfigx run a",
  "npm ---global-style run a",
  "npm run userconfig",
];

describe("T206 tour 3 — faux refus évités", () => {
  const result = batch(ROUND3_ACCEPTED);
  it.each(ROUND3_ACCEPTED)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });
});

const hasGnuEnv = (spawnSync("env", ["--version"], { encoding: "utf8" }).stdout ?? "").includes("GNU coreutils");

describe.skipIf(!hasGnuEnv)("T206 tour 3 — preuves (GNU env, sh -c) : dossier où la commande tourne", () => {
  const pwdIn = (commande: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t206-env-"));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, "docs"));
    fs.writeFileSync(path.join(dir, "x.txt"), "x\n");
    const r = spawnSync("sh", ["-c", commande], { cwd: dir, encoding: "utf8" });
    return { inDocs: r.stdout.trim() === fs.realpathSync(path.join(dir, "docs")), out: `${r.stdout}${r.stderr}` };
  };

  it.each(["env -S#x -C docs pwd", "env -iS# --chdir=docs pwd", "env -Senv<x.txt -C docs pwd", "env -u<x.txt FOO -C docs pwd"])(
    "« %s » tourne dans docs/",
    (commande) => {
      const r = pwdIn(commande);
      expect(r.inDocs, r.out).toBe(true);
    },
  );

  it.each(["env -Senv#x -C docs pwd", "env -Senv2<x.txt -C docs pwd"])("témoin : « %s » ne tourne pas dans docs/", (commande) => {
    const r = pwdIn(commande);
    expect(r.inDocs, r.out).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T208 — numéro de flux à un seul chiffre (dash). Sous dash, le sh de npm sous
// Debian/Ubuntu, `12>x` donne le mot `12` (reçu par env) puis la redirection
// `>x` : `env -u 12>x -C docs` retire la variable `12` et change de dossier.
// `1>x` et `2>x` sont des redirections : env reçoit `-u -C docs`, `-C` est le
// nom de la variable retirée et `docs` la commande lancée (pas de -C).
// ---------------------------------------------------------------------------

const T208_REFUSED: string[] = [
  `env -u 12>out.txt -C docs node ${WORD} ../scripts/x.mjs`,
  `env -a 99<package.json -C docs node ${WORD} ../scripts/x.mjs`,
  `env --unset 12>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 12> x -C docs node ${WORD} ../scripts/x.mjs`,
];

describe("T208 — numéro de plusieurs chiffres devant une redirection : c'est un mot (dash), refusé", () => {
  const result = batch(T208_REFUSED);
  it.each(T208_REFUSED)("« %s » → refusé (autre dossier)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain(OTHER_DIR);
  });

  it("`{nom}>` de bash : refusé par la règle des caractères du shell", () => {
    const v = packageViolations(checkScripts({ a: `env -u {a}>x -C docs node ${WORD} ../scripts/x.mjs` }));
    expect(v.some((x) => x.rule.includes("caractère interdit dans un script de package.json")), show(v)).toBe(true);
  });
});

const T208_ACCEPTED: string[] = [
  `env -u 1>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 2>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 0<package.json -C docs node ${WORD} ../scripts/x.mjs`,
  `node ${WORD} scripts/x.mjs 2>&1`,
  `node ${WORD} scripts/x.mjs >log 2>&1`,
  `env -u X 2>&1 node ${WORD} scripts/x.mjs`,
  "env -C docs node scripts/x.mjs 2>&1",
];

describe("T208 — un seul chiffre devant une redirection : témoins acceptés", () => {
  const result = batch(T208_ACCEPTED);
  it.each(T208_ACCEPTED)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });

  it("le vrai package.json reste accepté", () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const v = packageViolations(checkScripts(scripts));
    expect(v, show(v)).toEqual([]);
  });
});

/** Vrai si `sh` lit `12<fichier` comme le mot `12` puis `<fichier` (dash). */
const shKeepsMultiDigitWord = (spawnSync("sh", ["-c", "echo a 12</dev/null"], { encoding: "utf8" }).stdout ?? "") === "a 12\n";

describe.skipIf(!hasGnuEnv || !shKeepsMultiDigitWord)("T208 — preuves (GNU env, sh -c sous dash) : dossier où la commande tourne", () => {
  // La commande lancée écrit son dossier dans res.txt (sa sortie peut être redirigée).
  const runsInDocs = (commande: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t208-env-"));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, "docs"));
    const res = path.join(dir, "res.txt");
    const r = spawnSync("sh", ["-c", `${commande} node -e "require('fs').writeFileSync('${res}', process.cwd())"`], { cwd: dir, encoding: "utf8" });
    const cwd = fs.existsSync(res) ? fs.readFileSync(res, "utf8") : null;
    return { inDocs: cwd === fs.realpathSync(path.join(dir, "docs")), out: `${cwd}\n${r.stdout}${r.stderr}` };
  };

  it.each(["env -u 12>out.txt -C docs", "env --unset 12>x -C docs", "env -u 12> x -C docs"])("« %s » tourne dans docs/", (commande) => {
    const r = runsInDocs(commande);
    expect(r.inDocs, r.out).toBe(true);
  });

  it.each(["env -u 1>x -C docs", "env -u 2>x -C docs"])("témoin : « %s » ne tourne pas dans docs/", (commande) => {
    const r = runsInDocs(commande);
    expect(r.inDocs, r.out).toBe(false);
  });
});

// T208, tour 2 — `&>` et `&>>` ne prennent pas de numéro de flux. Sous bash (le
// sh de macOS, Fedora, Arch), `1&>x` donne le mot `1` puis la redirection
// `&>x` : `env -u 1&>x -C docs` retire la variable `1` et change de dossier.
const T208_AMP_REFUSED: string[] = [
  `env -u 1&>x -C docs node ${WORD} ../scripts/x.mjs`,
  `env -u 2&>>x -C docs node ${WORD} ../scripts/x.mjs`,
];

describe("T208 — chiffre collé devant &> ou &>> : c'est un mot (bash), refusé", () => {
  const result = batch([...T208_AMP_REFUSED, `node ${WORD} scripts/x.mjs >log 2>&1`]);
  it.each(T208_AMP_REFUSED)("« %s » → refusé (autre dossier)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule).toContain(OTHER_DIR);
  });

  it("témoin : « node … >log 2>&1 » → accepté", () => {
    const v = result().get(`node ${WORD} scripts/x.mjs >log 2>&1`) ?? [];
    expect(v, show(v)).toEqual([]);
  });
});

const hasBash = spawnSync("bash", ["--version"]).status === 0;

describe.skipIf(!hasGnuEnv || !hasBash)("T208 — preuve (GNU env, bash -c) : `1&>x` est le mot `1` puis `&>x`", () => {
  it("« env -u 1&>x -C docs pwd » tourne dans docs/", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t208-bash-"));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, "docs"));
    const r = spawnSync("bash", ["-c", "env -u 1&>x -C docs pwd"], { cwd: dir, encoding: "utf8" });
    const out = fs.existsSync(path.join(dir, "x")) ? fs.readFileSync(path.join(dir, "x"), "utf8").trim() : null;
    expect(out, `${out}\n${r.stdout}${r.stderr}`).toBe(fs.realpathSync(path.join(dir, "docs")));
  });
});
