// T212 QA — cas limites du refus clair d'un nom `next.config.*` de la racine qui
// n'est pas un fichier ordinaire (dossier, lien vers un dossier, lien cassé…).
// But : aucun non-fichier ne lève, aucun ne compte dans « plusieurs fichiers lus
// par Next », aucun ne masque un vrai fichier contrôlé, et le saut des
// non-fichiers dans la boucle des imports ne laisse passer aucun vrai code.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import {
  checkImportBoundaries,
  checkNextConfig,
  formatViolations,
  listSourceFiles,
  NEXT_CONFIG_WHITELIST,
  type Violation,
} from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const R_SEVERAL = /^plusieurs fichiers de configuration lus par Next/;
const R_NOT_FILE = / n'est pas un fichier ordinaire .*\(T212\)$/;
const R_SYMLINK = /^lien symbolique vers un dossier ou un fichier de code/;
const R_CHANGED = /^next\.config modifié/;
const R_REPOS = /^dépôts de la garde/;
const R_NESTED_OR_FORBIDDEN_KEY = /next\.config/;
const notFile = (name: string) =>
  `${name} n'est pas un fichier ordinaire (dossier, lien vers un dossier, lien cassé…) : Next ne peut pas le lire comme configuration — le supprimer ou le renommer (T212)`;
const notFileViolation = (name: string): Violation => ({ file: name, line: 0, target: name, rule: notFile(name) });

const BASE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", private: true }),
  "tsconfig.json": JSON.stringify({
    compilerOptions: { target: "ES2017", module: "esnext", moduleResolution: "bundler", strict: true, noEmit: true, paths: { "@/*": ["./src/*"] } },
  }),
  "src/app/page.tsx": "export default function P() { return null; }\n",
  // Module protégé (réservé à src/server/auth) : sert de témoin « vrai code contrôlé ».
  "src/server/auth/repositories/screens.ts": "export const assignInTx = () => 1;\n",
};
const GOOD = JSON.stringify(NEXT_CONFIG_WHITELIST);
const GOOD_TS = `export default ${GOOD};\n`;
const CHANGED_TS = `export default ${JSON.stringify({ ...NEXT_CONFIG_WHITELIST, poweredByHeader: true })};\n`;
const CHANGED_JS = `module.exports = ${JSON.stringify({ ...NEXT_CONFIG_WHITELIST, poweredByHeader: true })};\n`;
const REAL_CONFIG = fs.readFileSync(path.join(REPO, "next.config.ts"), "utf8");
const IMPORTS_PROTECTED = 'import { assignInTx } from "@/server/auth/repositories/screens";\nexport const x = assignInTx;\n';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Entry = string | { dir: true } | { link: string };
function fixture(entries: Record<string, Entry>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t212qa-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, entry] of Object.entries({ ...BASE, ...entries })) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (typeof entry === "string") fs.writeFileSync(abs, entry);
    else if ("dir" in entry) fs.mkdirSync(abs, { recursive: true });
    else fs.symlinkSync(entry.link, abs);
  }
  return root;
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;
const run = (root: string) => checkImportBoundaries(root, { testInclude, builtinModules });
/** Violations, chemins du dossier temporaire remplacés, pour comparer deux dossiers de test. */
const normalized = (root: string, v: readonly Violation[]) => {
  const real = fs.realpathSync.native(root);
  return v.map((x) => JSON.parse(JSON.stringify(x).split(real).join("<root>").split(root).join("<root>")) as Violation).sort((a, b) =>
    JSON.stringify(a) < JSON.stringify(b) ? -1 : 1,
  );
};

let hasMkfifo = true;
try {
  execFileSync("mkfifo", ["--version"], { stdio: "ignore" });
} catch {
  hasMkfifo = false;
}

describe("T212 QA — autre casse, autres extensions, dossier vide ou non", () => {
  it.each(["NEXT.CONFIG.TS", "next.config.Cjs", "next.config.cts", "next.config.mts", "next.config.ts"])(
    "dossier vide %s : exactement une violation, au texte exact, aucune exception",
    (name) => {
      let v: Violation[] = [];
      expect(() => (v = run(fixture({ [name]: { dir: true } })))).not.toThrow();
      expect(v, show(v)).toEqual([notFileViolation(name)]);
    },
    60_000,
  );

  it("dossier non vide (sous-dossiers, fichiers) : une seule violation T212 pour le dossier", () => {
    const v = run(fixture({ "next.config.mjs/a/b/c.txt": "x\n", "next.config.mjs/readme.md": "# r\n" }));
    expect(v, show(v)).toEqual([notFileViolation("next.config.mjs")]);
  }, 60_000);

  it("dossier non vide : son contenu reste parcouru (un next.config imbriqué dedans est refusé comme imbriqué)", () => {
    const v = run(fixture({ "next.config.mjs/next.config.js": `module.exports = ${GOOD};\n` }));
    expect(v.filter((x) => x.file === "next.config.mjs"), show(v)).toEqual([notFileViolation("next.config.mjs")]);
    expect(v.some((x) => x.file === "next.config.mjs/next.config.js" && R_NESTED_OR_FORBIDDEN_KEY.test(x.rule)), show(v)).toBe(true);
  }, 60_000);

  it("dossier non vide : un fichier de code dedans qui charge un module protégé est refusé (le dossier ne le masque pas)", () => {
    const v = run(fixture({ "next.config.ts/evil.ts": IMPORTS_PROTECTED, "next.config.ts/index.ts": IMPORTS_PROTECTED }));
    expect(v.filter((x) => R_NOT_FILE.test(x.rule)), show(v)).toEqual([notFileViolation("next.config.ts")]);
    for (const f of ["next.config.ts/evil.ts", "next.config.ts/index.ts"]) {
      expect(v.some((x) => x.file === f && R_REPOS.test(x.rule)), `${f}${show(v)}`).toBe(true);
    }
  }, 60_000);

  it("plusieurs non-fichiers à la fois : une violation T212 chacun, aucune « plusieurs »", () => {
    const v = run(
      fixture({
        "next.config.js": { dir: true },
        "next.config.mjs": { link: "absent" },
        cible: { dir: true },
        "next.config.ts": { link: "cible" },
      }),
    );
    expect(v.filter((x) => R_NOT_FILE.test(x.rule)), show(v)).toEqual(["next.config.js", "next.config.mjs", "next.config.ts"].map(notFileViolation));
    expect(v.filter((x) => R_SEVERAL.test(x.rule)), show(v)).toEqual([]);
  }, 60_000);
});

describe("T212 QA — chaînes de liens", () => {
  it("lien vers lien vers un vrai fichier : compté, lu et contrôlé (valeur modifiée vue), pas de refus T212", () => {
    const v = run(fixture({ "autre.mjs": CHANGED_TS, l1: { link: "autre.mjs" }, "next.config.mjs": { link: "l1" } }));
    expect(v.filter((x) => R_NOT_FILE.test(x.rule)), show(v)).toEqual([]);
    expect(v.some((x) => x.file === "next.config.mjs" && R_CHANGED.test(x.rule)), show(v)).toBe(true);
  }, 60_000);

  it("lien vers lien vers un vrai fichier + vrai next.config.ts : « plusieurs » toujours refusé", () => {
    const v = run(fixture({ "autre.mjs": GOOD_TS, l1: { link: "autre.mjs" }, "next.config.mjs": { link: "l1" }, "next.config.ts": GOOD_TS }));
    expect(v.filter((x) => R_SEVERAL.test(x.rule)).map((x) => [x.file, x.target]), show(v)).toEqual([["next.config.mjs", "next.config.mjs, next.config.ts"]]);
  }, 60_000);

  it("lien vers lien cassé : refus T212, aucune exception, pas « plusieurs » avec le vrai .ts", () => {
    let v: Violation[] = [];
    expect(() => (v = run(fixture({ l1: { link: "absent" }, "next.config.js": { link: "l1" }, "next.config.ts": REAL_CONFIG })))).not.toThrow();
    expect(v.filter((x) => R_NOT_FILE.test(x.rule)), show(v)).toEqual([notFileViolation("next.config.js")]);
    expect(v.filter((x) => R_SEVERAL.test(x.rule) || x.file === "next.config.ts"), show(v)).toEqual([]);
  }, 60_000);

  it("lien vers lui-même (boucle ELOOP) : refus T212, aucune exception", () => {
    let v: Violation[] = [];
    expect(() => (v = run(fixture({ "next.config.mjs": { link: "next.config.mjs" }, "next.config.ts": REAL_CONFIG })))).not.toThrow();
    expect(v.filter((x) => R_NOT_FILE.test(x.rule)), show(v)).toEqual([notFileViolation("next.config.mjs")]);
    expect(v.filter((x) => R_SEVERAL.test(x.rule) || x.file === "next.config.ts"), show(v)).toEqual([]);
  }, 60_000);

  it("lien vers lien vers un dossier : refus T212", () => {
    const v = run(fixture({ cible: { dir: true }, l1: { link: "cible" }, "next.config.js": { link: "l1" } }));
    expect(v.filter((x) => R_NOT_FILE.test(x.rule)), show(v)).toEqual([notFileViolation("next.config.js")]);
  }, 60_000);
});

describe("T212 QA — un non-fichier ne masque jamais un vrai fichier contrôlé", () => {
  it("dossier next.config.ts seul + vrai next.config.js modifié : le .js est contrôlé, pas « plusieurs »", () => {
    const v = run(fixture({ "next.config.ts": { dir: true }, "next.config.js": CHANGED_JS }));
    expect(v.filter((x) => R_NOT_FILE.test(x.rule)), show(v)).toEqual([notFileViolation("next.config.ts")]);
    expect(v.some((x) => x.file === "next.config.js" && R_CHANGED.test(x.rule)), show(v)).toBe(true);
    expect(v.filter((x) => R_SEVERAL.test(x.rule)), show(v)).toEqual([]);
  }, 60_000);

  // Pour chaque non-fichier et chaque vrai fichier : mêmes violations qu'en
  // l'absence du non-fichier, à la seule violation T212 (et au refus de lien) près.
  const nonFiles: Array<[string, Record<string, Entry>, string]> = [
    ["dossier next.config.mjs", { "next.config.mjs": { dir: true } }, "next.config.mjs"],
    ["dossier next.config.js (premier de la liste de Next)", { "next.config.js": { dir: true } }, "next.config.js"],
    ["lien next.config.js vers un dossier", { "next.config.js": { link: "cible" } }, "next.config.js"],
    ["lien cassé next.config.mjs", { "next.config.mjs": { link: "absent" } }, "next.config.mjs"],
  ];
  // Troisième colonne : le vrai fichier est-il refusé à lui seul ? (`.cjs`
  // correct seul : accepté aujourd'hui, décision de Mehdi attendue, T162.)
  const realFiles: Array<[string, Record<string, Entry>, boolean]> = [
    ["next.config.ts modifié", { "next.config.ts": CHANGED_TS }, true],
    ["next.config.ts avec la clé webpack", { "next.config.ts": `export default { ...${GOOD}, webpack: (c: unknown) => c };\n` }, true],
    ["next.config.cjs correct (non lu par Next)", { "next.config.cjs": `module.exports = ${GOOD};\n` }, false],
    ["next.config.cjs modifié (non lu par Next)", { "next.config.cjs": CHANGED_JS }, true],
    ["next.config.ts + next.config.mts corrects (plusieurs)", { "next.config.ts": GOOD_TS, "next.config.mts": GOOD_TS }, true],
  ];
  for (const [nonFileLabel, nonFile, name] of nonFiles) {
    for (const [realLabel, real, refusedAlone] of realFiles) {
      if (Object.keys(real).includes(name)) continue;
      it(`${nonFileLabel} + ${realLabel} : mêmes violations que sans le non-fichier`, () => {
        const common = { cible: { dir: true } as Entry, ...real };
        const withRoot = fixture({ ...common, ...nonFile });
        const withoutRoot = fixture(common);
        const withV = run(withRoot);
        const withoutV = run(withoutRoot);
        expect(withV.filter((x) => R_NOT_FILE.test(x.rule)), show(withV)).toEqual([notFileViolation(name)]);
        const rest = withV.filter((x) => !(x.file === name && (R_NOT_FILE.test(x.rule) || R_SYMLINK.test(x.rule))));
        expect(normalized(withRoot, rest), show(withV)).toEqual(normalized(withoutRoot, withoutV));
        expect(withoutV.length > 0, show(withoutV)).toBe(refusedAlone); // témoin : le vrai fichier est bien contrôlé
      }, 120_000);
    }
  }

  it("checkNextConfig : dossier next.config.js + vrai next.config.mjs avec webpack → la clé reste vue", () => {
    const root = fixture({ "next.config.js": { dir: true }, "next.config.mjs": `export default { webpack: 1 };\n` });
    let v: Violation[] = [];
    expect(() => (v = checkNextConfig(root))).not.toThrow();
    expect(v.some((x) => x.file === "next.config.mjs" && /webpack/.test(x.rule)), show(v)).toBe(true);
    expect(v.filter((x) => x.file === "next.config.js"), show(v)).toEqual([]);
  });

  it("checkNextConfig : lien cassé et lien vers lien vers fichier → pas d'exception, le fichier lié est lu", () => {
    const root = fixture({ "next.config.js": { link: "absent" }, "autre.mjs": "export default { turbo: {} };\n", l1: { link: "autre.mjs" }, "next.config.mjs": { link: "l1" } });
    let v: Violation[] = [];
    expect(() => (v = checkNextConfig(root))).not.toThrow();
    expect(v.some((x) => x.file === "next.config.mjs" && /turbo/.test(x.rule)), show(v)).toBe(true);
  });
});

describe("T212 QA — le saut des non-fichiers dans la boucle des imports", () => {
  it("lien (et lien vers lien) vers un vrai fichier de code qui charge un module protégé : lu et refusé sous son nom", () => {
    const v = run(
      fixture({
        "src/lib/real.ts": IMPORTS_PROTECTED,
        "src/app/evil.ts": { link: "../lib/real.ts" },
        "src/app/l1": { link: "../lib/real.ts" },
        "src/app/evil2.tsx": { link: "l1" },
      }),
    );
    for (const f of ["src/lib/real.ts", "src/app/evil.ts", "src/app/evil2.tsx"]) {
      expect(v.some((x) => x.file === f && R_REPOS.test(x.rule)), `${f}${show(v)}`).toBe(true);
    }
    for (const f of ["src/app/evil.ts", "src/app/evil2.tsx"]) {
      expect(v.some((x) => x.file === f && R_SYMLINK.test(x.rule)), `${f}${show(v)}`).toBe(true);
    }
  }, 60_000);

  it("tout fichier de code sauté (lien cassé, boucle, vers un tube) est refusé comme lien symbolique ; aucun vrai fichier sauté", () => {
    const entries: Record<string, Entry> = {
      "src/lib/ok.ts": IMPORTS_PROTECTED,
      "src/lib/broken.ts": { link: "absent.ts" },
      "src/lib/loop.ts": { link: "loop.ts" },
      "src/lib/l1": { link: "absent2.ts" },
      "src/lib/broken2.mjs": { link: "l1" },
    };
    const statIsFile = (root: string, rel: string) => {
      try {
        return fs.statSync(path.join(root, rel)).isFile();
      } catch {
        return false;
      }
    };
    // Avec un lien vers un tube : seulement listé (jamais lu ici : une lecture
    // bloquerait le processus de test).
    const listedRoot = fixture(entries);
    if (hasMkfifo) {
      execFileSync("mkfifo", [path.join(listedRoot, "src/lib/tube")]);
      fs.symlinkSync("tube", path.join(listedRoot, "src/lib/tube.ts"));
    }
    const listing = listSourceFiles(listedRoot);
    const skippedListed = listing.files.filter((f) => !statIsFile(listedRoot, f));
    const expected = ["src/lib/broken.ts", "src/lib/broken2.mjs", "src/lib/loop.ts"];
    expect(skippedListed.sort()).toEqual([...expected, ...(hasMkfifo ? ["src/lib/tube.ts"] : [])].sort());
    for (const f of skippedListed) {
      expect(fs.lstatSync(path.join(listedRoot, f)).isSymbolicLink()).toBe(true);
      expect(listing.problems.some((x) => x.file === f && R_SYMLINK.test(x.rule)), `${f}${show(listing.problems)}`).toBe(true);
    }
    // Contrôle complet (sans tube) : aucune exception, chaque fichier sauté refusé, le vrai fichier contrôlé.
    const root = fixture(entries);
    let v: Violation[] = [];
    expect(() => (v = run(root))).not.toThrow();
    expect(listSourceFiles(root).files.filter((f) => !statIsFile(root, f)).sort()).toEqual(expected);
    for (const f of expected) expect(v.some((x) => x.file === f && R_SYMLINK.test(x.rule)), `${f}${show(v)}`).toBe(true);
    expect(v.some((x) => x.file === "src/lib/ok.ts" && R_REPOS.test(x.rule)), show(v)).toBe(true);
  }, 60_000);

  it("vrai dépôt : aucun fichier de code listé n'est un non-fichier (le saut n'écarte rien)", () => {
    const { files } = listSourceFiles(REPO);
    expect(files.length).toBeGreaterThan(100);
    const nonFiles = files.filter((f) => {
      try {
        return !fs.statSync(path.join(REPO, f)).isFile();
      } catch {
        return true;
      }
    });
    expect(nonFiles).toEqual([]);
  }, 60_000);
});
