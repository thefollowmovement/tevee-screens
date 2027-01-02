// T158 — Tests QA, tour 2 : les nouvelles règles du mot exact
// `--env-file-if-exists=.env.local` (toute autre mention de `.env.local`
// refusée ; `cd` / `pushd` refusés dans un script qui contient le mot exact).
//
//   1. Écrire `.env.local` sans le mot exact : `ln -s`, `mv`, `tee`, `>`,
//      `>>`, majuscules, `./`, `../`, sous-dossier, autre script : refusés.
//   2. `cd` caché dans le même script : `pushd`, sous-shell, collé à `;` ou
//      `&&`, `CDPATH=… cd` : refusés. Faux refus et acceptés voisins.
//   3. Changer de dossier SANS le mot `cd` : `env -C`, `env --chdir=`
//      (`find … -execdir` est impossible : il faut `{}` ou `;` protégé) ;
//      preuve que le `.env.local` d'un autre dossier est lu. Pas un
//      contournement à lui seul : il faut un `.env.local` dans ce dossier, qui
//      ne peut être ni versionné (règle des `.env*`) ni nommé par un script ;
//      seule une fabrication par un programme (limite (d), `tar`) le dépose.
//      `env -C` et `env --chdir=` sont refusés depuis T206 (`it`, attentes
//      inchangées). Et `npm --prefix docs run x` lance le
//      script d'un package.json de sous-dossier, que la règle ne lit pas
//      (famille « fichier qui relance Node », point 4) → `it.fails`.
//   4. Lien symbolique versionné `docs/e -> ../.env.local` : le script
//      `cat docs/notes.txt >docs/e && node --env-file-if-exists=.env.local …`
//      ne cite pas `.env.local` et charge le module (prouvé). Le lien est
//      signalé que `.env.local` soit absent (cible absente : cas de la CI et
//      des sessions automatiques) ou présent (poste de l'exploitant) : depuis
//      T206, tout lien vers un fichier `.env*` est signalé (`it`, attente
//      inchangée).
// Les preuves n'utilisent que ln, cat, cp, mkdir dans un dossier temporaire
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

/** Dépôt miniature ; `extra` permet d'ajouter des fichiers ou un lien avant l'analyse. */
function checkScripts(scripts: Record<string, unknown>, extra?: (root: string) => void): Violation[] {
  const root = tempDir("t158qa2-");
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  const files = { ...BASE, "package.json": JSON.stringify({ name: "fixture", type: "module", scripts }) };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  extra?.(root);
  return checkImportBoundaries(root, { testInclude, builtinModules });
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;
const packageViolations = (v: readonly Violation[]) => v.filter((x) => x.file === "package.json");
const hooks = (v: readonly Violation[]) => v.filter((x) => R_HOOK.test(x.rule));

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
// Preuves : outils (comme scripts-shell.t158.qa.test.ts).
// ---------------------------------------------------------------------------

function proofEnv(): NodeJS.ProcessEnv {
  return { PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`, HOME: os.tmpdir(), NODE_ENV: "test" };
}

/** charge.mjs / charge.cjs écrivent dans <dossier>/charge.txt (chemin absolu) ; docs/notes.txt contient NODE_OPTIONS=--import=<charge.mjs>. */
function proofDir(): string {
  const dir = tempDir("t158qa2-preuve-");
  expect(dir).toMatch(/^[\w/.-]+$/);
  const witness = JSON.stringify(path.join(dir, "charge.txt"));
  fs.writeFileSync(path.join(dir, "charge.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${witness}, "module-charge\\n");\n`);
  fs.writeFileSync(path.join(dir, "charge.cjs"), `require("node:fs").appendFileSync(${witness}, "module-charge\\n");\n`);
  fs.writeFileSync(path.join(dir, "prog.mjs"), 'console.log("programme");\n');
  fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
  fs.mkdirSync(path.join(dir, "docs"));
  fs.writeFileSync(path.join(dir, "docs", "notes.txt"), `NODE_OPTIONS=--import=${path.join(dir, "charge.mjs")}\n`);
  return dir;
}

const loaded = (dir: string) => fs.existsSync(path.join(dir, "charge.txt"));

function run(commande: string, dir: string) {
  const r = spawnSync("sh", ["-c", commande], { cwd: dir, encoding: "utf8", env: proofEnv(), timeout: 30_000 });
  return { ...r, tout: `${r.stdout}\n${r.stderr}` };
}

const hasNpm = spawnSync("npm", ["--version"], { env: proofEnv() }).status === 0;

// ---------------------------------------------------------------------------
// 1. Écrire .env.local sans le mot exact : refusé.
// ---------------------------------------------------------------------------

const REFUSED_MENTION: string[] = [
  "ln -s docs/notes.txt .env.local",
  "mv docs/notes.txt .env.local",
  "tee .env.local <docs/notes.txt",
  "cat docs/notes.txt >.env.local",
  "cat docs/notes.txt>>.env.local",
  "cp docs/notes.txt ./.env.local",
  "cp docs/notes.txt docs/../.env.local",
  "cp docs/notes.txt .ENV.LOCAL",
  "cp docs/notes.txt .Env.Local",
  "cp docs/notes.txt .next/t/.env.local",
  "cp docs/notes.txt .env.localx",
  "cp docs/notes.txt .env.local.bak",
  "node --env-file-if-exists=.env.local scripts/x.mjs && cat docs/notes.txt >.env.local",
  "node --env-file-if-exists=.env.local scripts/x.mjs .env.local",
  "cat .env.local",
];

describe("T158 QA2 — toute autre mention de .env.local : refusée", () => {
  const result = batch(REFUSED_MENTION);
  it.each(REFUSED_MENTION)("« %s » → refusé (.env.local)", (commande) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule.endsWith(" — trouvé : .env.local"), v[0]!.rule).toBe(true);
  });

  it("dans un autre script que celui qui lit (« prerestore » à côté de restore exact) → refusé", () => {
    const v = packageViolations(checkScripts({ prerestore: "ln -s docs/notes.txt .env.local", restore: TSX_IMPORT_SCRIPTS.restore! }));
    expect(hooks(v.filter((x) => x.target === "scripts.prerestore")), show(v)).toHaveLength(1);
    expect(v.filter((x) => x.target === "scripts.restore"), show(v)).toEqual([]);
  });

  it("guillemets et jokers : « .env.loc''al » et « .env.loca? » refusés (caractère interdit, et .env.local pour le premier)", () => {
    const v = packageViolations(checkScripts({ a: "cp docs/notes.txt .env.loc''al", b: "cp docs/notes.txt .env.loca?" }));
    const shell = /caractère interdit dans un script de package\.json/;
    expect(v.filter((x) => x.target === "scripts.a" && shell.test(x.rule)), show(v)).toHaveLength(1);
    expect(hooks(v.filter((x) => x.target === "scripts.a")), show(v)).toHaveLength(1);
    expect(v.filter((x) => x.target === "scripts.b" && shell.test(x.rule)), show(v)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 2. cd caché dans le script qui lit : refusé ; voisins acceptés.
// ---------------------------------------------------------------------------

const REFUSED_CD: Array<[string, string]> = [
  ["cd docs && node --env-file-if-exists=.env.local ../scripts/x.mjs", "cd"],
  ["pushd docs; node --env-file-if-exists=.env.local ../scripts/x.mjs", "pushd"],
  ["(cd docs && node --env-file-if-exists=.env.local ../scripts/x.mjs)", "cd"],
  ["true&&cd docs&&node --env-file-if-exists=.env.local ../scripts/x.mjs", "cd"],
  ["true;cd docs;node --env-file-if-exists=.env.local ../scripts/x.mjs", "cd"],
  ["node --env-file-if-exists=.env.local scripts/x.mjs;cd docs", "cd"],
  ["CDPATH=docs cd x && node --env-file-if-exists=.env.local ../scripts/x.mjs", "cd"],
  ["cd>/dev/null docs && node --env-file-if-exists=.env.local ../scripts/x.mjs", "cd"],
  // Faux refus : `cd` comme simple argument (accepté par la décision T158, mots exacts).
  ["node --env-file-if-exists=.env.local scripts/x.mjs cd", "cd"],
];

describe("T158 QA2 — cd ou pushd dans le script qui lit .env.local : refusé", () => {
  const result = batch(REFUSED_CD.map(([c]) => c));
  it.each(REFUSED_CD)("« %s » → refusé (%s)", (commande, mot) => {
    const v = hooks(result().get(commande) ?? []);
    expect(v, show(v)).toHaveLength(1);
    expect(v[0]!.rule.endsWith(` — trouvé : ${mot}`), v[0]!.rule).toBe(true);
  });
});

const ACCEPTED_NEAR: string[] = [
  "cd docs && ls",
  "rm -r .next && node --env-file-if-exists=.env.local scripts/x.mjs",
  "node --env-file-if-exists=.env.local scripts/cd.mjs",
  "node --env-file-if-exists=.env.local scripts/x.mjs --cdn",
  "node --env-file-if-exists=.env.local abcd/x.mjs",
  "cp docs/env.example docs/local.txt",
];

describe("T158 QA2 — voisins sans cd ni autre .env.local : acceptés", () => {
  const result = batch(ACCEPTED_NEAR);
  it.each(ACCEPTED_NEAR)("« %s » → accepté", (commande) => {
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
// 3. Changer de dossier sans le mot cd : env -C / --chdir refusés depuis T206.
// ---------------------------------------------------------------------------

describe("T158 QA2 — changer de dossier sans cd : le .env.local d'un autre dossier est lu", () => {
  /** Simule un .env.local déposé dans docs/ (ce qu'aucun fichier versionné ni script qui le nomme ne peut faire). */
  function withDocsEnvLocal(): string {
    const dir = proofDir();
    fs.copyFileSync(path.join(dir, "docs", "notes.txt"), path.join(dir, "docs", ".env.local"));
    return dir;
  }

  it("preuve : « env -C docs node --env-file-if-exists=.env.local ../prog.mjs » lit docs/.env.local", () => {
    const dir = withDocsEnvLocal();
    const r = run("env -C docs node --env-file-if-exists=.env.local ../prog.mjs", dir);
    expect(r.stdout.trim(), r.tout).toBe("programme");
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("témoin : « find … -execdir node … + » ne lance rien (sans `{}` ni `;`, interdits ou à protéger, find refuse -execdir)", () => {
    const dir = withDocsEnvLocal();
    const r = run("find docs -name notes.txt -execdir node --env-file-if-exists=.env.local ../prog.mjs +", dir);
    expect(r.stderr, r.tout).toContain("-execdir");
    expect(loaded(dir), r.tout).toBe(false);
  });

  it("sans .env.local dans docs/ (le cas réel), « env -C docs … » ne charge rien", () => {
    const dir = proofDir();
    const r = run("cp docs/notes.txt docs/autre.txt && env -C docs node --env-file-if-exists=.env.local ../prog.mjs", dir);
    expect(loaded(dir), r.tout).toBe(false);
  });

  const HIDDEN_CD: string[] = [
    "env -C docs node --env-file-if-exists=.env.local ../scripts/x.mjs",
    "env --chdir=docs node --env-file-if-exists=.env.local ../scripts/x.mjs",
  ];
  const result = batch(HIDDEN_CD);
  it.each(HIDDEN_CD)("« %s » → devrait être refusé (limite (d) : il faut un .env.local fabriqué ; refusé depuis T206)", (commande) => {
    const v = result().get(commande) ?? [];
    expect(v.length, show(v)).toBeGreaterThan(0);
  });

  it.skipIf(!hasNpm)("preuve : « npm --prefix docs run x » lance le script x de docs/package.json, que la règle ne lit pas", () => {
    const dir = proofDir();
    const script = `node -r ${path.join(dir, "charge.cjs")} ${path.join(dir, "prog.mjs")}`;
    fs.writeFileSync(path.join(dir, "docs", "package.json"), JSON.stringify({ name: "d", scripts: { x: script } }));
    const r = run("npm --prefix docs run x", dir);
    expect(loaded(dir), r.tout).toBe(true);
  });

  it.fails("« npm --prefix docs run x » avec un docs/package.json qui contient -r → devrait être signalé (famille « fichier qui relance Node », point 4)", () => {
    const v = checkScripts({ a: "npm --prefix docs run x" }, (root) => {
      fs.writeFileSync(path.join(root, "docs", "package.json"), JSON.stringify({ name: "d", scripts: { x: "node -r ./y.cjs a.js" } }));
    });
    expect(v.length, show(v)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 4. Lien symbolique versionné vers ../.env.local.
// ---------------------------------------------------------------------------

describe("T158 QA2 — lien symbolique docs/e -> ../.env.local", () => {
  const COMMANDE = "cat docs/notes.txt >docs/e && node --env-file-if-exists=.env.local scripts/x.mjs";

  it("preuve : écrire dans le lien écrit .env.local, que le mot exact lit ensuite (module chargé)", () => {
    const dir = proofDir();
    fs.symlinkSync("../.env.local", path.join(dir, "docs", "e"));
    const r = run("cat docs/notes.txt >docs/e && node --env-file-if-exists=.env.local ./prog.mjs", dir);
    expect(fs.readFileSync(path.join(dir, ".env.local"), "utf8")).toContain("NODE_OPTIONS");
    expect(loaded(dir), r.tout).toBe(true);
  });

  it("la commande seule est acceptée par la règle des scripts (elle ne cite pas .env.local)", () => {
    const v = packageViolations(checkScripts({ a: COMMANDE }));
    expect(v, show(v)).toEqual([]);
  });

  it("sans .env.local (CI, sessions automatiques) : le lien est signalé (cible absente)", () => {
    const v = checkScripts({ a: COMMANDE }, (root) => {
      fs.mkdirSync(path.join(root, "docs"), { recursive: true });
      fs.symlinkSync("../.env.local", path.join(root, "docs", "e"));
    });
    expect(v.filter((x) => x.file === "docs/e"), show(v)).not.toEqual([]);
  });

  it("avec le .env.local de l'exploitant présent : le lien devrait aussi être signalé (signalé depuis T206)", () => {
    const v = checkScripts({ a: COMMANDE }, (root) => {
      fs.mkdirSync(path.join(root, "docs"), { recursive: true });
      fs.writeFileSync(path.join(root, ".env.local"), "APP_TIMEZONE=Europe/Paris\n");
      fs.symlinkSync("../.env.local", path.join(root, "docs", "e"));
    });
    expect(v.filter((x) => x.file === "docs/e"), show(v)).not.toEqual([]);
  });
});
