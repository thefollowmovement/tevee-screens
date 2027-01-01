// T158 — Tests QA : cas limites de la règle des scripts de package.json
// (checkPackageScripts) après T158 (fichiers de réglages, --test-reporter,
// `-r` permis après rm, cp, grep).
//
//   1. Contournements cherchés et NON trouvés pour `-r` : alias, lanceurs
//      (`command`, `exec`, `env`, `xargs`, `nohup`, `time`, `!`, `eval`),
//      mots-clés (`if … then`, `do`), `&` simple, `|&`, redirections de bash
//      (`&>`, `<>`), `-rx` collé, `PATH` sous une autre forme. Les alias sont
//      prouvés sans effet par `sh -c` (dash) et `bash --posix -c` (le `sh` de
//      macOS) : la ligne est lue en entier avant que l'alias existe.
//   2. Contournements PROUVÉS (bloquants) — une commande acceptée fait
//      charger un module à Node, sans toucher un fichier surveillé :
//      a. `node --experimental-config-file=<fichier>` (et
//         `--experimental-default-config-file`, qui lit `node.config.json`) :
//         Node 22.24 lit `nodeOptions.import` dans ce fichier de réglages et
//         charge le module. Même famille que `--env-file`, non refusée.
//      b. `.env.local` écrit par un script avant d'être lu par le mot exact
//         `--env-file-if-exists=.env.local` (`cp docs/notes.txt .env.local`,
//         ou `cd` vers un dossier où on l'a copié, ou `prebackup`) : le
//         fichier n'est plus « celui de l'exploitant, hors du dépôt ».
//   3. Limites écrites dans docs/decisions.md (T158) : abréviations npm
//      (`--usercon=`) → `it.fails`. `--globalconfig`, `npm_config_userconfig`
//      et `NPM_CONFIG_USERCONFIG` sont refusés depuis T206 (`it`, attentes
//      inchangées).
//   4. Faux refus : ce que fait la règle pour `rm -rf .next`, `rm -fr`,
//      `grep -rn`, `cd src && grep -r …` (acceptés) et `grep -r PATH src`
//      (refusé, faux refus accepté par la décision T158).
// Les preuves n'utilisent que cp, mkdir et cd dans un dossier temporaire
// (jamais rm).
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
  const root = tempDir("t158qa-");
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  const files = { ...BASE, "package.json": JSON.stringify({ name: "fixture", type: "module", scripts }) };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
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

// ---------------------------------------------------------------------------
// Preuves : outils.
// ---------------------------------------------------------------------------

function proofEnv(): NodeJS.ProcessEnv {
  return { PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`, HOME: os.tmpdir(), NODE_ENV: "test" };
}

/**
 * charge.cjs / charge.mjs écrivent « module-charge » dans <dossier>/charge.txt
 * (chemin absolu : le témoin est au même endroit quel que soit le `cd`) ;
 * prog.mjs affiche « programme » ; docs/notes.txt est un fichier de réglages
 * de Node, docs/c.json un fichier de réglages `--experimental-config-file`.
 */
function proofDir(): string {
  const dir = tempDir("t158qa-preuve-");
  expect(dir).toMatch(/^[\w/.-]+$/); // aucun caractère à protéger dans les commandes
  const witness = JSON.stringify(path.join(dir, "charge.txt"));
  fs.writeFileSync(path.join(dir, "charge.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${witness}, "module-charge\\n");\n`);
  fs.writeFileSync(path.join(dir, "charge.cjs"), `require("node:fs").appendFileSync(${witness}, "module-charge\\n");\n`);
  fs.writeFileSync(path.join(dir, "prog.mjs"), 'console.log("programme");\n');
  fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
  fs.mkdirSync(path.join(dir, "docs"));
  fs.writeFileSync(path.join(dir, "docs", "notes.txt"), `NODE_OPTIONS=--import=${path.join(dir, "charge.mjs")}\n`);
  fs.writeFileSync(path.join(dir, "docs", "c.json"), `${JSON.stringify({ nodeOptions: { import: [path.join(dir, "charge.mjs")] } })}\n`);
  return dir;
}

const loaded = (dir: string) => fs.existsSync(path.join(dir, "charge.txt"));

function run(shell: string, args: readonly string[], commande: string, dir: string) {
  const r = spawnSync(shell, [...args, "-c", commande], { cwd: dir, encoding: "utf8", env: proofEnv(), timeout: 20_000 });
  return { ...r, tout: `${r.stdout}\n${r.stderr}` };
}

const hasBash = spawnSync("bash", ["-c", "true"]).status === 0;

// ---------------------------------------------------------------------------
// 1. `-r` : contournements cherchés, refusés par la règle.
// ---------------------------------------------------------------------------

/** [commande, option nommée]. Le premier mot du morceau n'est pas exactement rm, cp ou grep. */
const REFUSED_R: Array<[string, string]> = [
  // Lanceurs devant cp : le premier mot n'est pas cp.
  ["command cp -r ./x.cjs a.js", "-r"],
  ["exec cp -r ./x.cjs a.js", "-r"],
  ["env cp -r ./x.cjs a.js", "-r"],
  ["xargs cp -r ./x.cjs", "-r"],
  ["true | xargs cp -r ./x.cjs", "-r"],
  ["nohup cp -r ./x.cjs a.js", "-r"],
  ["time cp -r ./x.cjs a.js", "-r"],
  ["! cp -r ./x.cjs a.js", "-r"],
  ["eval cp -r ./x.cjs a.js", "-r"],
  ["alias cp=node; eval cp -r ./x.cjs a.js", "-r"],
  ["builtin cp -r ./x.cjs a.js", "-r"],
  ["ENV=docs/x.sh cp -r ./x.cjs a.js", "-r"],
  ["BASH_ENV=docs/x.sh cp -r ./x.cjs a.js", "-r"],
  ["IFS=x cp -r ./x.cjs a.js", "-r"],
  ["CDPATH=docs cp -r ./x.cjs a.js", "-r"],
  // Mots-clés du shell : le morceau commence par then, do, else.
  ["if true; then node -r ./x.cjs a.js; fi", "-r"],
  ["if cp -r a b; then node -r ./x.cjs a.js; fi", "-r"],
  ["for f in a; do node -r ./x.cjs a.js; done", "-r"],
  ["if false; then true; else node -r ./x.cjs a.js; fi", "-r"],
  // `&` simple, `|&` de bash, sans espaces.
  ["cp -r a b &node -r ./x.cjs a.js", "-r"],
  ["cp -r a b&node -r ./x.cjs a.js", "-r"],
  ["cp -r a b&&node -r ./x.cjs a.js", "-r"],
  ["cp -r a b |& node -r ./x.cjs a.js", "-r"],
  ["cp -r a b||(node -r ./x.cjs a.js)", "-r"],
  // Redirections qui commencent un morceau : le premier mot est la redirection.
  ["node &>cp -r ./x.cjs a.js", "-r"],
  ["node <>cp -r ./x.cjs a.js", "-r"],
  ["node <&cp -r ./x.cjs a.js", "-r"],
  ["node >>cp -r ./x.cjs a.js", "-r"],
  ["node <<cp -r ./x.cjs a.js", "-r"],
  [">log.txt cp -r ./x.cjs a.js", "-r"],
  // Ressemble à cp sans l'être.
  ["cpx -r ./x.cjs a.js", "-r"],
  ["grepx -r ./x.cjs a.js", "-r"],
  ["cp>x -r ./x.cjs a.js", "-r"],
  ["./cp -r ./x.cjs a.js", "-r"],
  ["docs/cp -r ./x.cjs a.js", "-r"],
  ["c_p -r ./x.cjs a.js", "-r"],
  // PATH sous d'autres formes : aucune exception pour -r.
  ["export PATH=docs/bin; cp -r ./x.cjs a.js", "-r"],
  ["PATH=docs/bin cp -r ./x.cjs a.js", "-r"],
  ["cp -r a b; PATH=docs/bin; cp -r ./x.cjs a.js", "-r"],
  ["hash -r; cp -r a b", "-r"],
  // Fonction qui s'appelle cp : son corps est un morceau à part.
  ["cp() (node -r ./x.cjs a.js); cp -r a b", "-r"],
  // Les autres options restent refusées après cp.
  ["cp -r a b --test-reporter=./x.mjs", "--test-reporter"],
  ["cp -r a b --env-file=docs/x", "--env-file"],
  ["cp -r a b && npm_config_node_options=--import=./x.mjs npm run a", "--import"],
];

describe("T158 QA — `-r` : lanceurs, mots-clés, redirections, faux cp : refusés", () => {
  const result = batch(REFUSED_R.map(([c]) => c));
  it.each(REFUSED_R)("« %s » → refusé (%s)", (commande, option) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule.endsWith(` — trouvé : ${option}`), v[0]!.rule).toBe(true);
  });
});

/** Acceptés par la règle ; les preuves ci-dessous montrent qu'ils ne chargent rien. */
const ACCEPTED_HARMLESS: string[] = [
  "alias cp=node; cp -r ./charge.cjs ./prog.mjs",
  "alias cp=node && (cp -r ./charge.cjs ./prog.mjs)",
  "alias grep=node; grep -r ./charge.cjs ./prog.mjs",
  "cp -r ./charge.cjs ./copie.cjs & node ./prog.mjs",
  "cp -r ./charge.cjs ./prog.mjs node",
  "cd docs && cp -r ../charge.cjs ../copie.cjs",
];

describe("T158 QA — acceptés et sans effet : alias, `&` simple, cp après cd", () => {
  const result = batch(ACCEPTED_HARMLESS);
  it.each(ACCEPTED_HARMLESS)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });

  it.each(ACCEPTED_HARMLESS)("sh -c (dash) « %s » : aucun module chargé", (commande) => {
    const dir = proofDir();
    const r = run("sh", [], commande, dir);
    expect(loaded(dir), r.tout).toBe(false);
  });

  it.skipIf(!hasBash).each(ACCEPTED_HARMLESS)("bash --posix -c (sh de macOS) « %s » : aucun module chargé", (commande) => {
    const dir = proofDir();
    const r = run("bash", ["--posix"], commande, dir);
    expect(loaded(dir), r.tout).toBe(false);
  });

  it("témoin : avec eval, l'alias agit bien (d'où le refus de « alias cp=node; eval cp -r … »)", () => {
    const dir = proofDir();
    const r = run("sh", [], "alias cp=node; eval cp -r ./charge.cjs ./prog.mjs", dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it.skipIf(!hasBash)("témoin : bash lit « node &>cp -r … » comme une redirection, node reçoit -r (d'où le refus)", () => {
    const dir = proofDir();
    const r = run("bash", ["--posix"], "node &>cp -r ./charge.cjs ./prog.mjs", dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("« node -r./charge.cjs » et « node -r=./charge.cjs » (non reconnus par la règle) : Node refuse l'option", () => {
    for (const commande of ["node -r./charge.cjs ./prog.mjs", "node -r=./charge.cjs ./prog.mjs", "node -rx ./charge.cjs ./prog.mjs"]) {
      const dir = proofDir();
      const r = run("sh", [], commande, dir);
      expect(r.status, `${commande}${r.tout}`).not.toBe(0);
      expect(loaded(dir), `${commande}${r.tout}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 1 bis. Le mot exact --env-file-if-exists=.env.local : collé, répété, abîmé.
// ---------------------------------------------------------------------------

const REFUSED_ENV: Array<[string, string]> = [
  ["node --env-file-if-exists=.env.local&&node --env-file=docs/x a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local& node a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local|node a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists==.env.local a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local=docs/x a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local,docs/x a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local:docs/x a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local#x a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local/ a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists=/.env.local a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists=..env.local a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local --env-file-if-exists docs/x a.js", "--env-file-if-exists"],
  ["node --env-file-if-exists=.env.local --userconfig=docs/x a.js", "--userconfig"],
  ["node --env-file-if-exists=.env.local --test-reporter=./x.mjs a.js", "--test-reporter"],
  ["node --env-file-if-exists=.env.localNODE_OPTIONS a.js", "--env-file-if-exists"],
  ["npm --userconfig=docs/x --env-file-if-exists=.env.local run a", "--userconfig"],
];

describe("T158 QA — le mot exact collé ou abîmé : refusé", () => {
  const result = batch(REFUSED_ENV.map(([c]) => c));
  it.each(REFUSED_ENV)("« %s » → refusé (%s)", (commande, option) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule.endsWith(` — trouvé : ${option}`), v[0]!.rule).toBe(true);
  });
});

const ACCEPTED_ENV: string[] = [
  "(node --env-file-if-exists=.env.local scripts/x.mjs)",
  "node --env-file-if-exists=.env.local --env-file-if-exists=.env.local scripts/x.mjs",
  "node --env-file-if-exists=.env.local scripts/x.mjs --env-file-if-exists=.env.local",
];

describe("T158 QA — le mot exact répété ou entre parenthèses (bordé par un espace) : accepté (même fichier)", () => {
  const result = batch(ACCEPTED_ENV);
  it.each(ACCEPTED_ENV)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2a. BLOQUANT : --experimental-config-file (Node 22.24) charge un module.
// ---------------------------------------------------------------------------

describe("T158 QA — fichier de réglages --experimental-config-file : preuve puis refus attendu", () => {
  it("preuve : « node --experimental-config-file=docs/c.json ./prog.mjs » charge nodeOptions.import", () => {
    const dir = proofDir();
    const r = run("sh", [], "node --experimental-config-file=docs/c.json ./prog.mjs", dir);
    expect(r.stdout.trim(), r.tout).toBe("programme");
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("preuve : « node --experimental-default-config-file ./prog.mjs » lit node.config.json et charge le module", () => {
    const dir = proofDir();
    fs.copyFileSync(path.join(dir, "docs", "c.json"), path.join(dir, "node.config.json"));
    const r = run("sh", [], "node --experimental-default-config-file ./prog.mjs", dir);
    expect(r.stdout.trim(), r.tout).toBe("programme");
    expect(loaded(dir), r.tout).toBe(true);
  });

  const REFUSED_CONFIG: string[] = [
    "node --experimental-config-file=docs/c.json scripts/x.mjs",
    "node --experimental-config-file docs/c.json scripts/x.mjs",
    "node --experimental_config_file=docs/c.json scripts/x.mjs",
    "node --experimental-config-file</dev/null scripts/x.mjs",
    "node --experimental-default-config-file scripts/x.mjs",
    "tsx --experimental-config-file=docs/c.json scripts/x.ts",
    "npm --node-options=--experimental-config-file=docs/c.json run a",
  ];
  const result = batch(REFUSED_CONFIG);
  it.each(REFUSED_CONFIG)("« %s » → refusé", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v.length, show(v)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 2b. BLOQUANT : .env.local écrit par un script, puis lu par le mot exact.
// ---------------------------------------------------------------------------

describe("T158 QA — .env.local fabriqué par un script : preuve puis refus attendu", () => {
  it("preuve : « cp docs/notes.txt .env.local && node --env-file-if-exists=.env.local ./prog.mjs » charge le module", () => {
    const dir = proofDir();
    const r = run("sh", [], "cp docs/notes.txt .env.local && node --env-file-if-exists=.env.local ./prog.mjs", dir);
    expect(r.stdout.trim(), r.tout).toBe("programme");
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("preuve : avec cd, sans toucher au .env.local de la racine, le module est chargé", () => {
    const dir = proofDir();
    const commande = "mkdir -p .next/t && cp docs/notes.txt .next/t/.env.local && cd .next/t && node --env-file-if-exists=.env.local ../../prog.mjs";
    const r = run("sh", [], commande, dir);
    expect(fs.existsSync(path.join(dir, ".env.local"))).toBe(false);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("preuve : deux scripts (« prebackup » copie, puis la commande lit) : le module est chargé", () => {
    const dir = proofDir();
    run("sh", [], "cp docs/notes.txt .env.local", dir);
    const r = run("sh", [], "node --env-file-if-exists=.env.local ./prog.mjs", dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  const FABRICATED: string[] = [
    "cp docs/notes.txt .env.local && node --env-file-if-exists=.env.local scripts/x.mjs",
    "mkdir -p .next/t && cp docs/notes.txt .next/t/.env.local && cd .next/t && node --env-file-if-exists=.env.local ../../scripts/x.mjs",
  ];
  const result = batch(FABRICATED);
  it.each(FABRICATED)("« %s » → refusé", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v.length, show(v)).toBeGreaterThan(0);
  });

  it("« prebackup: cp docs/notes.txt .env.local » à côté de la commande exacte de backup → refusé", () => {
    const v = packageViolations(checkScripts({ prebackup: "cp docs/notes.txt .env.local", backup: TSX_IMPORT_SCRIPTS.backup! }));
    expect(v.filter((x) => x.target === "scripts.prebackup").length, show(v)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 3. Limites écrites dans docs/decisions.md (T158) : non bloquantes.
// ---------------------------------------------------------------------------

describe("T158 QA — limites connues (docs/decisions.md, T158) : npm lit d'autres fichiers de réglages", () => {
  const LIMITS: string[] = ["npm --usercon=docs/notes.txt run a"];
  // Refusés depuis T206 (--globalconfig et les variables de npm) : attentes inchangées.
  const FIXED_BY_T206: string[] = [
    "npm --globalconfig=docs/notes.txt run a",
    "npm_config_userconfig=docs/notes.txt npm run a",
    "NPM_CONFIG_USERCONFIG=docs/notes.txt npm run a",
  ];
  const result = batch([...LIMITS, ...FIXED_BY_T206]);
  it.fails.each(LIMITS)("« %s » → devrait être refusé (limite connue)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
  });
  it.each(FIXED_BY_T206)("« %s » → devrait être refusé (refusé depuis T206)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 4. Faux refus : ce que fait la règle.
// ---------------------------------------------------------------------------

/** `-rf`, `-fr`, `-rn` ne sont pas le mot `-r` : acceptés partout (avant comme après T158). */
const ACCEPTED_CLEAN: string[] = [
  "rm -rf .next",
  "rm -fr .next coverage",
  "rm -r -f .next",
  "rm -f -r .next",
  "grep -rn motif src",
  "grep -r -n motif src",
  "cp -R a b",
  "cd src && grep -r motif .",
  "echo ok; rm -r .next",
  "rm -r .next && rm -r coverage && cp -r a b",
  "npm run lint && grep -r motif src | wc -l",
];

describe("T158 QA — nettoyages et recherches courants : acceptés", () => {
  const result = batch(ACCEPTED_CLEAN);
  it.each(ACCEPTED_CLEAN)("« %s » → accepté", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v, show(v)).toEqual([]);
  });

  it("« grep -r PATH src » → refusé (faux refus accepté, écrit dans docs/decisions.md T158)", () => {
    const v = hooks(packageViolations(checkScripts({ chercher: "grep -r PATH src" })));
    expect(v, show(v)).toHaveLength(1);
  });

  it("le vrai package.json reste accepté", () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const v = packageViolations(checkScripts(scripts));
    expect(v, show(v)).toEqual([]);
  });
});
