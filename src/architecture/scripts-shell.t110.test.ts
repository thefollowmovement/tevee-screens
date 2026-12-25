// T110 — Scripts de package.json : caractères avec lesquels le shell recolle un mot.
//
// `npm run` passe la commande à `sh`, qui recolle les morceaux entre
// guillemets, retire les `\`, remplace `$…`, les jokers et (si `sh` est bash)
// les accolades. `node --im''port ./x.mjs` charge donc ./x.mjs alors que le
// texte « --import » n'apparaît nulle part. checkPackageScripts refuse ces
// caractères dans TOUT script, et cherche aussi les crochets de chargement
// dans la commande sans guillemets ni `\`.
// Chaque cas est un dépôt miniature en dossier temporaire, comme dans
// import-tsx.t104.qa.test.ts.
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

function checkScripts(scripts: Record<string, unknown>): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t110-"));
  tempDirs.push(root);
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

/** Caractères refusés (les invisibles écrits en échappement, jamais bruts). */
const REFUSES: Array<[string, string]> = [
  ["guillemet simple", "'"],
  ["guillemet double", '"'],
  ["barre oblique inverse", "\\"],
  ["dollar", "$"],
  ["accent grave", "`"],
  ["étoile (joker)", "*"],
  ["point d'interrogation (joker)", "?"],
  ["crochet ouvrant (joker)", "["],
  ["crochet fermant", "]"],
  ["accolade ouvrante", "{"],
  ["accolade fermante", "}"],
  ["tabulation", "\t"],
  ["retour à la ligne", "\n"],
  ["retour chariot", "\r"],
  ["caractère nul", "\u0000"],
  ["échappement", "\u001b"],
  ["suppression (U+007F)", "\u007f"],
  ["espace insécable", "\u00a0"],
  ["espace fine insécable", "\u202f"],
  ["espace de largeur nulle", "\u200b"],
  ["séparateur de ligne", "\u2028"],
  ["marque d'ordre des octets", "\ufeff"],
  ["lettre accentuée", "\u00e9"],
];

describe("T110 — chaque caractère refusé, dans n'importe quel script", () => {
  it.each(REFUSES)("%s → refusé dans lint, test, dev, un nom inventé et worker", (_label, c) => {
    const scripts = {
      lint: `eslint src${c}x`,
      test: `vitest run ${c}`,
      dev: `next dev${c}`,
      "mon-script-invente": `${c}echo bonjour`,
      worker: WORKER.replace("src/worker/index.ts", `src/worker/index${c}.ts`),
      backup: BACKUP,
      restore: RESTORE,
    };
    const v = checkScripts(scripts);
    for (const name of ["lint", "test", "dev", "mon-script-invente", "worker"]) {
      expect(matching(v, name, R_SHELL).length, `${name} devait être refusé : ${JSON.stringify(scripts[name as keyof typeof scripts])}${show(v)}`).toBe(1);
    }
    expect(matching(v, "backup", R_SHELL), show(v)).toEqual([]);
    expect(matching(v, "restore", R_SHELL), show(v)).toEqual([]);
  });

  it("le message nomme le caractère trouvé (code Unicode, et le caractère s'il est visible) et dit quoi faire", () => {
    const v1 = matching(checkScripts({ lint: "eslint 'src'" }), "lint", R_SHELL);
    expect(v1).toHaveLength(1);
    expect(v1[0]!.rule).toContain("trouvé : « ' » (U+0027)");
    expect(v1[0]!.rule).toContain("écrire la commande en mots simples séparés par des espaces");
    expect(v1[0]!.rule).toContain("T110");
    const v2 = matching(checkScripts({ lint: "eslint\u00a0src" }), "lint", R_SHELL);
    expect(v2).toHaveLength(1);
    expect(v2[0]!.rule).toMatch(/trouvé : U\+00A0$/);
  });

  it("la commande exacte de worker entourée de guillemets est refusée deux fois (caractère et chargeur)", () => {
    const v = checkScripts({ worker: WORKER.replace("--import tsx", "--import 'tsx'") });
    expect(matching(v, "worker", R_SHELL), show(v)).toHaveLength(1);
    expect(matching(v, "worker", R_HOOK), show(v)).toHaveLength(1);
  });
});

describe("T110 — ce qui reste accepté", () => {
  it("les trois commandes exactes de TSX_IMPORT_SCRIPTS : aucun refus", () => {
    const v = checkScripts({ worker: WORKER, backup: BACKUP, restore: RESTORE });
    expect(packageViolations(v), show(v)).toEqual([]);
  });

  it("le vrai package.json du dépôt : aucun refus, et aucun caractère refusé dans aucun script", () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(Object.keys(scripts).length).toBeGreaterThan(5);
    for (const [name, command] of Object.entries(scripts)) {
      expect(command, name).toMatch(/^[\x20-\x7e]+$/);
      expect(command, name).not.toMatch(/['"\\$`*?[\]{}]/);
    }
    const v = checkScripts(scripts);
    expect(packageViolations(v), show(v)).toEqual([]);
  });

  it("opérateurs du shell qui ne recollent aucun mot (&&, ||, ;, |, <, >, ( ), #, ~, %, =) : pas refusés pour ce motif", () => {
    const v = checkScripts({
      check: "npm run lint && npm run typecheck && npm run test",
      a: "eslint || true",
      b: "eslint; vitest run",
      c: "eslint | cat",
      d: "cat < x.txt > y.txt",
      e: "(eslint)",
      f: "eslint # commentaire",
      g: "ls ~ %x A=1",
    });
    expect(packageViolations(v).filter((x) => R_SHELL.test(x.rule)), show(v)).toEqual([]);
  });
});

describe("T110 — variantes sans caractère spécial, toujours refusées comme avant", () => {
  it.each([
    ["--import ./x.mjs", "test", "node --import ./x.mjs node_modules/vitest/vitest.mjs run"],
    ["--import=./x.mjs", "lint", "node --import=./x.mjs node_modules/eslint/bin/eslint.js"],
    ["NODE_OPTIONS=…", "test", "NODE_OPTIONS=--import=./x.mjs vitest run"],
    ["env NODE_OPTIONS=…", "lint", "env NODE_OPTIONS=--require=./x.cjs eslint"],
    ["-r ./x.cjs", "typecheck", "node -r ./x.cjs node_modules/typescript/bin/tsc"],
    ["--require ./x.cjs", "worker", `${WORKER.replace("--import tsx", "--require ./x.cjs")}`],
    ["--loader ./x.mjs", "backup", BACKUP.replace("--import tsx", "--loader ./x.mjs")],
    ["--experimental_loader (Node lit _ comme -)", "test", "node --experimental_loader ./x.mjs node_modules/vitest/vitest.mjs run"],
    // Opérateur du shell collé à l'option : le shell coupe le mot avant lui (QA T110, tour 2).
    ["--import</dev/null", "test", "node --import</dev/null ./x.mjs node_modules/vitest/vitest.mjs run"],
    ["--import>&2", "test", "node --import>&2 ./x.mjs node_modules/vitest/vitest.mjs run"],
    ["--import>/dev/null", "lint", "node --import>/dev/null ./x.mjs node_modules/eslint/bin/eslint.js"],
    ["-r>/dev/null", "lint", "node -r>/dev/null ./x.cjs node_modules/eslint/bin/eslint.js"],
    ["--require<package.json", "test", "node --require<package.json ./x.cjs node_modules/vitest/vitest.mjs run"],
    ["--loader</dev/null", "dev", "node --loader</dev/null ./x.mjs node_modules/next/dist/bin/next dev"],
    ["--experimental-loader</dev/null", "mon-script-invente", "node --experimental-loader</dev/null ./x.mjs x.js"],
    ["--import|… (tube collé)", "test", "node --import|cat"],
    ["(--import) entre parenthèses", "test", "(node --import) ./x.mjs"],
    ["--import</dev/null dans worker", "worker", WORKER.replace("--import tsx", "--import</dev/null ./x.mjs")],
    ["true;NODE_OPTIONS=… (collé à ;)", "test", "true;NODE_OPTIONS=--import=./x.mjs vitest run"],
    ["(NODE_OPTIONS=…) (collé à une parenthèse)", "test", "(NODE_OPTIONS=--import=./x.mjs vitest run)"],
    ["true&&NODE_OPTIONS=… (collé à &&)", "test", "true&&NODE_OPTIONS=--require=./x.cjs vitest run"],
  ])("%s → refusé (crochet de chargement)", (_label, name, commande) => {
    const v = checkScripts({ [name]: commande });
    expect(matching(v, name, R_HOOK).length, show(v)).toBeGreaterThan(0);
    expect(matching(v, name, R_SHELL), show(v)).toEqual([]);
  });

  it.each([
    ["--im''port", "test", "node --im''port ./x.mjs node_modules/vitest/vitest.mjs run"],
    ['--im""port', "lint", 'node --im""port ./x.mjs node_modules/eslint/bin/eslint.js'],
    ["--imp\\ort", "lint", "node --imp\\ort=./x.mjs node_modules/eslint/bin/eslint.js"],
    ["NODE_OPT''IONS", "test", "env NODE_OPT''IONS=--imp''ort=./x.mjs vitest run"],
    ["-''r", "dev", "node -''r ./x.cjs node_modules/next/dist/bin/next dev"],
    ['"--require"', "worker", WORKER.replace("--import tsx", '"--require" ./x.cjs')],
  ])("%s → refusé deux fois (caractère et chargeur une fois les guillemets retirés)", (_label, name, commande) => {
    const v = checkScripts({ [name]: commande });
    expect(matching(v, name, R_SHELL), show(v)).toHaveLength(1);
    expect(matching(v, name, R_HOOK).length, show(v)).toBeGreaterThan(0);
  });

  it.each([
    ["${IFS}", "node${IFS}--imp${x}ort=./x.mjs vitest"],
    ["$(…)", "node $(echo --import) ./x.mjs vitest"],
    ["`…`", "node `echo --import` ./x.mjs vitest"],
    ["joker", "node --imp?rt=./x.mjs vitest"],
    ["accolades", "node --imp{o,}rt=./x.mjs vitest"],
  ])("%s → refusé par le caractère", (_label, commande) => {
    const v = checkScripts({ test: commande });
    expect(matching(v, "test", R_SHELL), show(v)).toHaveLength(1);
  });
});

describe("T110 — pourquoi la règle existe : le shell recolle bien le mot", () => {
  it("sh -c \"node --im''port <fichier> -e 0\" exécute le module, sans que le texte « --import » apparaisse", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t110-preuve-"));
    tempDirs.push(dir);
    const fichier = path.join(dir, "charge.mjs");
    fs.writeFileSync(fichier, 'console.log("module-charge");\n');
    expect(dir).toMatch(/^[\w/.-]+$/); // aucun caractère à protéger dans la commande ci-dessous
    const commande = `node --im''port ${fichier} -e 0`;
    expect(commande).not.toContain("--import");
    const sortie = execFileSync("sh", ["-c", commande], { encoding: "utf8", env: { PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`, NODE_ENV: "test" } });
    expect(sortie.trim()).toBe("module-charge");
    // Et la règle refuse désormais cette commande.
    const v = checkScripts({ test: commande });
    expect(matching(v, "test", R_SHELL), show(v)).toHaveLength(1);
    expect(matching(v, "test", R_HOOK), show(v)).toHaveLength(1);
  });

  it("sh -c \"node --import>&2 <fichier> -e 0\" exécute le module : la redirection collée coupe le mot", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t110-preuve-"));
    tempDirs.push(dir);
    const fichier = path.join(dir, "charge.mjs");
    fs.writeFileSync(fichier, 'console.log("module-charge");\n');
    expect(dir).toMatch(/^[\w/.-]+$/);
    const commande = `node --import>&2 ${fichier} -e 0`;
    expect(commande).not.toMatch(/['"\\$`*?[\]{}]/);
    // Toute la sortie de node part sur stderr (>&2).
    const r = spawnSync("sh", ["-c", commande], { encoding: "utf8", env: { PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`, NODE_ENV: "test" } });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr.split("\n")).toContain("module-charge");
    // Et la règle la refuse (chargeur), sans caractère interdit.
    const v = checkScripts({ test: commande });
    expect(matching(v, "test", R_HOOK), show(v)).toHaveLength(1);
    expect(matching(v, "test", R_SHELL), show(v)).toEqual([]);
  });
});
