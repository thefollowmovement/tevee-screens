// T212 — Verrou T06e : un nom de configuration de Next à la racine qui n'est
// pas un fichier ordinaire (dossier, lien vers un dossier, lien cassé, tube…)
// donne un refus clair, sans exception (avant : EISDIR / ENOENT) et sans lire
// son contenu. Next l'ignore (`find-up` de `loadConfig` ne garde que les
// fichiers, liens suivis) : il ne compte donc pas dans « plusieurs fichiers lus
// par Next » (T162).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { PHASE_PRODUCTION_BUILD } from "next/constants";
import loadConfig from "next/dist/server/config";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, checkNextConfig, formatViolations, NEXT_CONFIG_WHITELIST, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const R_SEVERAL = /^plusieurs fichiers de configuration lus par Next/;
const R_NOT_FILE = /^next\.config\.[a-z]+ n'est pas un fichier ordinaire .*\(T212\)$/;
const R_SYMLINK = /^lien symbolique vers un dossier ou un fichier de code/;
const notFile = (name: string) =>
  `${name} n'est pas un fichier ordinaire (dossier, lien vers un dossier, lien cassé…) : Next ne peut pas le lire comme configuration — le supprimer ou le renommer (T212)`;

const BASE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", private: true }),
  "tsconfig.json": JSON.stringify({
    compilerOptions: { target: "ES2017", module: "esnext", moduleResolution: "bundler", strict: true, noEmit: true, paths: { "@/*": ["./src/*"] } },
  }),
  "src/app/page.tsx": "export default function P() { return null; }\n",
};
const GOOD = JSON.stringify(NEXT_CONFIG_WHITELIST);
const GOOD_TS = `export default ${GOOD};\n`;
const REAL_CONFIG = fs.readFileSync(path.join(REPO, "next.config.ts"), "utf8");

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Dossier de test : fichiers (contenu), `{ dir: true }` (dossier) ou `{ link: cible }` (lien symbolique). */
type Entry = string | { dir: true } | { link: string };
function fixture(entries: Record<string, Entry>, omit: readonly string[] = []): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t212-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, entry] of Object.entries({ ...BASE, ...entries })) {
    if (omit.includes(rel)) continue;
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (typeof entry === "string") fs.writeFileSync(abs, entry);
    else if ("dir" in entry) fs.mkdirSync(abs);
    else fs.symlinkSync(entry.link, abs);
  }
  return root;
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;
const run = (root: string) => checkImportBoundaries(root, { testInclude, builtinModules });
const nextConfigViolations = (v: readonly Violation[]) => v.filter((x) => /^next\.config\./i.test(x.file));

describe("T212 — dossier nommé comme une configuration de Next", () => {
  it("dossier next.config.mjs seul : une seule violation, au texte exact, aucune exception", () => {
    let v: Violation[] = [];
    expect(() => (v = run(fixture({ "next.config.mjs": { dir: true } })))).not.toThrow();
    expect(v, show(v)).toEqual([{ file: "next.config.mjs", line: 0, target: "next.config.mjs", rule: notFile("next.config.mjs") }]);
  });

  it("le contenu du dossier n'est pas lu comme configuration (même un next.config piégé dedans)", () => {
    const v = run(fixture({ "next.config.mjs": { dir: true }, "next.config.mjs/index.js": "module.exports = { webpack: 1 };\n" }));
    expect(v.filter((x) => x.file === "next.config.mjs"), show(v)).toEqual([
      { file: "next.config.mjs", line: 0, target: "next.config.mjs", rule: notFile("next.config.mjs") },
    ]);
  });

  it("dossier next.config.mjs + vrai next.config.ts : seule la violation du dossier (pas « plusieurs »)", () => {
    const v = run(fixture({ "next.config.mjs": { dir: true }, "next.config.ts": REAL_CONFIG }));
    expect(v, show(v)).toEqual([{ file: "next.config.mjs", line: 0, target: "next.config.mjs", rule: notFile("next.config.mjs") }]);
  });

  it("dossier next.config.mjs + next.config.ts modifié : le .ts reste contrôlé comme avant", () => {
    const changed = `export default ${JSON.stringify({ ...NEXT_CONFIG_WHITELIST, poweredByHeader: true })};\n`;
    const v = nextConfigViolations(run(fixture({ "next.config.mjs": { dir: true }, "next.config.ts": changed })));
    expect(v.some((x) => x.file === "next.config.ts" && /^next\.config modifié/.test(x.rule)), show(v)).toBe(true);
    expect(v.filter((x) => x.file === "next.config.mjs"), show(v)).toEqual([
      { file: "next.config.mjs", line: 0, target: "next.config.mjs", rule: notFile("next.config.mjs") },
    ]);
    expect(v.filter((x) => R_SEVERAL.test(x.rule)), show(v)).toEqual([]);
  });

  it("dossier next.config.mjs + deux vrais fichiers lus par Next : « plusieurs » toujours refusé pour les fichiers", () => {
    const v = run(fixture({ "next.config.mjs": { dir: true }, "next.config.js": `module.exports = ${GOOD};\n`, "next.config.ts": GOOD_TS }));
    const several = v.filter((x) => R_SEVERAL.test(x.rule));
    expect(several.map((x) => [x.file, x.target]), show(v)).toEqual([["next.config.js", "next.config.js, next.config.ts"]]);
  });

  it("autre casse (Next.config.MJS) : même refus", () => {
    const v = run(fixture({ "Next.config.MJS": { dir: true } }));
    expect(v, show(v)).toEqual([{ file: "Next.config.MJS", line: 0, target: "Next.config.MJS", rule: notFile("Next.config.MJS") }]);
  });

  it("checkNextConfig (clés interdites) ne lève pas sur un dossier", () => {
    const root = fixture({ "next.config.mjs": { dir: true }, "next.config.ts": GOOD_TS });
    expect(checkNextConfig(root)).toEqual([]);
  });
});

describe("T212 — liens symboliques nommés comme une configuration de Next", () => {
  it("lien next.config.js vers un dossier : refus clair, aucune exception, pas « plusieurs » avec le vrai .ts", () => {
    let v: Violation[] = [];
    expect(() => (v = run(fixture({ cible: { dir: true }, "next.config.js": { link: "cible" }, "next.config.ts": REAL_CONFIG })))).not.toThrow();
    const mine = v.filter((x) => x.file === "next.config.js");
    expect(mine.filter((x) => R_NOT_FILE.test(x.rule)), show(v)).toEqual([
      { file: "next.config.js", line: 0, target: "next.config.js", rule: notFile("next.config.js") },
    ]);
    expect(mine.every((x) => R_NOT_FILE.test(x.rule) || R_SYMLINK.test(x.rule)), show(v)).toBe(true);
    expect(v.filter((x) => R_SEVERAL.test(x.rule) || x.file === "next.config.ts"), show(v)).toEqual([]);
  });

  it("lien cassé next.config.js : refus clair, aucune exception (avant : ENOENT)", () => {
    let v: Violation[] = [];
    expect(() => (v = run(fixture({ "next.config.js": { link: "absent" }, "next.config.ts": REAL_CONFIG })))).not.toThrow();
    expect(v.filter((x) => R_NOT_FILE.test(x.rule)), show(v)).toEqual([
      { file: "next.config.js", line: 0, target: "next.config.js", rule: notFile("next.config.js") },
    ]);
    expect(v.filter((x) => R_SEVERAL.test(x.rule) || x.file === "next.config.ts"), show(v)).toEqual([]);
  });

  it("lien vers un vrai fichier : compté et contrôlé comme avant (refusé comme lien et comme « plusieurs »)", () => {
    const v = run(fixture({ "autre.mjs": GOOD_TS, "next.config.mjs": { link: "autre.mjs" }, "next.config.ts": GOOD_TS }));
    expect(v.some((x) => x.file === "next.config.mjs" && R_SYMLINK.test(x.rule)), show(v)).toBe(true);
    expect(v.some((x) => x.file === "next.config.mjs" && R_SEVERAL.test(x.rule)), show(v)).toBe(true);
    expect(v.filter((x) => R_NOT_FILE.test(x.rule)), show(v)).toEqual([]);
  });

  it("lien cassé d'un autre fichier de la racine lu par le verrou (postcss.config.mjs, fichier de code) : plus d'exception", () => {
    let v: Violation[] = [];
    expect(() => (v = run(fixture({ "postcss.config.mjs": { link: "absent" }, "src/lib/x.ts": { link: "absent.ts" } })))).not.toThrow();
    expect(v.some((x) => x.file === "postcss.config.mjs" && /^configuration PostCSS interdite/.test(x.rule)), show(v)).toBe(true);
    expect(v.some((x) => x.file === "postcss.config.mjs" && R_SYMLINK.test(x.rule)), show(v)).toBe(true);
    expect(v.some((x) => x.file === "src/lib/x.ts" && R_SYMLINK.test(x.rule)), show(v)).toBe(true);
  });
});

let hasMkfifo = true;
try {
  execFileSync("mkfifo", ["--version"], { stdio: "ignore" });
} catch {
  hasMkfifo = false;
}

describe("T212 — autre type de fichier", () => {
  // Lire un tube sans écrivain bloque le processus : le contrôle tourne dans un
  // processus séparé, tué après le délai (un défaut donne un échec, pas un blocage).
  it.skipIf(!hasMkfifo)("tube nommé next.config.mjs : refus clair, contenu jamais lu (aucun blocage)", () => {
    const root = fixture({ "next.config.ts": REAL_CONFIG });
    execFileSync("mkfifo", [path.join(root, "next.config.mjs")]);
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "t212-run-")), "run.mts");
    tempDirs.push(path.dirname(script));
    fs.writeFileSync(
      script,
      [
        `import { builtinModules } from "node:module";`,
        `import { checkImportBoundaries } from ${JSON.stringify(path.join(REPO, "src/architecture/import-boundaries.ts"))};`,
        `const v = checkImportBoundaries(${JSON.stringify(root)}, { testInclude: ${JSON.stringify(testInclude)}, builtinModules });`,
        `process.stdout.write(JSON.stringify(v));`,
      ].join("\n"),
    );
    const out = execFileSync(process.execPath, ["--import", "tsx", script], { cwd: REPO, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
    const v = JSON.parse(out) as Violation[];
    expect(v, show(v)).toEqual([{ file: "next.config.mjs", line: 0, target: "next.config.mjs", rule: notFile("next.config.mjs") }]);
  });

  it("tsconfig.json dossier : erreur claire « tsconfig.json illisible », inchangé (le verrou ne peut rien analyser sans lui)", () => {
    const root = fixture({ "tsconfig.json": { dir: true } });
    expect(() => run(root)).toThrow(/^tsconfig\.json illisible/);
  });

  it("package.json dossier : refus « package.json racine illisible », inchangé (aucune exception)", () => {
    let v: Violation[] = [];
    expect(() => (v = run(fixture({ "package.json": { dir: true } })))).not.toThrow();
    expect(v.some((x) => x.file === "package.json" && x.rule === "package.json racine illisible"), show(v)).toBe(true);
  });
});

describe("T212 — ce que fait Next (un dossier n'est pas chargé)", () => {
  it("find-up de Next ne garde que les fichiers (type « file » par défaut, liens suivis par stat)", () => {
    const code = fs.readFileSync(path.join(REPO, "node_modules/next/dist/compiled/find-up/index.js"), "utf8");
    expect(code).toContain('type:"file",allowSymlinks:true');
    const config = fs.readFileSync(path.join(REPO, "node_modules/next/dist/server/config.js"), "utf8");
    expect(config).toMatch(/\(0, _findup\.default\)\(_constants\.CONFIG_FILES, \{\s*cwd: dir\s*\}\)/);
  });

  it("témoin : dossier next.config.js (premier de la liste) + next.config.ts → Next charge le .ts", async () => {
    const root = fixture({ "next.config.js": { dir: true }, "next.config.ts": GOOD_TS });
    const c = (await loadConfig(PHASE_PRODUCTION_BUILD, root, { silent: true })) as unknown as Record<string, unknown>;
    expect(c.poweredByHeader).toBe(false);
  });

  it("témoin : dossier next.config.mjs seul → Next ne charge aucune configuration (valeur par défaut)", async () => {
    const root = fixture({ "next.config.mjs": { dir: true }, "next.config.mjs/index.js": `module.exports = ${GOOD};\n` });
    const c = (await loadConfig(PHASE_PRODUCTION_BUILD, root, { silent: true })) as unknown as Record<string, unknown>;
    expect(c.poweredByHeader).toBe(true);
  });
});

describe("T212 — vrai dépôt", () => {
  it("le vrai dépôt : aucune violation sur next.config, aucun refus T212", () => {
    const v = run(REPO);
    expect(nextConfigViolations(v), show(v)).toEqual([]);
    expect(v.filter((x) => R_NOT_FILE.test(x.rule)), show(v)).toEqual([]);
  });
});
