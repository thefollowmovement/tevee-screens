// T162 — Tests QA, tour 1 : cas limites du verrou T06e sur next.config.
//
// Périmètre réduit au tour 1 (Chef) : « exiger un fichier lu par Next »
// (aucun fichier, casse différente, .cjs / .cts seuls) attend une décision de
// Mehdi ; les 2 `it.fails` « LIMITE » de build-config.t113.qa2.test.ts
// restent donc en `it.fails` et ne sont pas repris ici.
//
// Cibles :
// 1. NEXT_CONFIG_LOADED_NAMES relevé dans le TEXTE du Next installé (pas
//    seulement par la valeur importée), condition `.mts` comprise.
// 2. Plusieurs fichiers lus par Next : toutes les paires, triplets, les
//    quatre, fichier vide à côté, lien symbolique, dossier ; la casse ne
//    compte pas comme « plusieurs » mais un fichier piégé reste refusé quel
//    que soit son nom parmi ceux qui ressemblent à next.config.
// 3. Exports nommés `__esModule` / `default` sous toutes les formes trouvées
//    (échappements, chaîne, `export *`, `export =`, re-export, `declare`,
//    plusieurs déclarations, enum, namespace, classe…), et formes de double
//    export : si le verrou accepte, Next lui-même lit la liste blanche.
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants";
import loadConfig from "next/dist/server/config";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkDataOnly, checkImportBoundaries, formatViolations, NEXT_CONFIG_LOADED_NAMES, NEXT_CONFIG_WHITELIST, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const R_SEVERAL = /^plusieurs fichiers de configuration lus par Next/;
const R_DATA = /^un fichier de configuration doit rester une simple déclaration de données/;
const R_VALUE = /^next\.config modifié/;
const SLOW = 180_000;

const BASE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", private: true }),
  "tsconfig.json": JSON.stringify({
    compilerOptions: { target: "ES2017", module: "esnext", moduleResolution: "bundler", strict: true, noEmit: true, paths: { "@/*": ["./src/*"] } },
  }),
  "src/app/page.tsx": "export default function P() { return null; }\n",
};
const GOOD = JSON.stringify(NEXT_CONFIG_WHITELIST);
const BAD = JSON.stringify({ ...NEXT_CONFIG_WHITELIST, poweredByHeader: true });
const REAL_CONFIG = fs.readFileSync(path.join(REPO, "next.config.ts"), "utf8");
/** Contenu correct selon l'extension (CommonJS pour .js / .cjs, comme le paquet des dossiers de test). */
const contentFor = (name: string, obj: string) => (/\.c?js$/i.test(name) ? `module.exports = ${obj};\n` : `export default ${obj};\n`);

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t162-qa-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;
const nextConfigViolations = (v: readonly Violation[]) => v.filter((x) => /^next\.config\./i.test(x.file));
const lock = (root: string) => nextConfigViolations(checkImportBoundaries(root, { testInclude, builtinModules }));
const has = (v: readonly Violation[], file: string, rule: RegExp) => v.some((x) => x.file === file && rule.test(x.rule));

/** poweredByHeader lu par Next lui-même (build et dev), ou l'erreur de chargement. */
async function nextReads(root: string): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const phase of [PHASE_PRODUCTION_BUILD, PHASE_DEVELOPMENT_SERVER] as const) {
    try {
      const c = (await loadConfig(phase, root, { silent: true })) as unknown as Record<string, unknown>;
      out.push(c.poweredByHeader);
    } catch (error) {
      out.push(`erreur : ${String((error as Error).message ?? error).slice(0, 100)}`);
    }
  }
  return out;
}

/** Toutes les combinaisons de k éléments, dans l'ordre. */
function combinations<T>(items: readonly T[], k: number): T[][] {
  if (k === 0) return [[]];
  return items.flatMap((x, i) => combinations(items.slice(i + 1), k - 1).map((rest) => [x, ...rest]));
}

// Noms lus par Next, tirés du TEXTE de Next installé (indépendant de
// NEXT_CONFIG_LOADED_NAMES, pour qu'une erreur dans la liste du verrou ne
// réduise pas aussi les cas testés).
const constants = fs.readFileSync(path.join(REPO, "node_modules/next/dist/shared/lib/constants.js"), "utf8");
const block = /const CONFIG_FILES = \[([\s\S]*?)\n\];/.exec(constants)?.[1] ?? "";
const [unconditional = "", conditional] = block.split(/\.\.\.\s*process\?\.features\?\.typescript\s*\?/);
const quoted = (text: string) => [...text.matchAll(/'([^']*)'|"([^"]*)"/g)].map((m) => m[1] ?? m[2] ?? "");
const NEXT_READS = [...quoted(unconditional), ...(process.features.typescript ? quoted(conditional ?? "") : [])];

describe("T162 QA — liste des noms lus par Next, relevée dans le texte du Next installé", () => {

  it("le bloc CONFIG_FILES existe et ne contient que les quatre noms connus (sinon : relire Next mis à jour)", () => {
    expect(block, "CONFIG_FILES introuvable dans constants.js").not.toBe("");
    expect(quoted(block)).toEqual(["next.config.js", "next.config.mjs", "next.config.ts", "next.config.mts"]);
  });

  it("next.config.mts y est soumis à process.features.typescript, et NEXT_CONFIG_LOADED_NAMES suit la même condition", () => {
    expect(conditional, "condition de .mts changée dans Next").toBeDefined();
    expect(unconditional).not.toContain("next.config.mts");
    expect(conditional).toContain("next.config.mts");
    const expected = ["next.config.js", "next.config.mjs", "next.config.ts", ...(process.features.typescript ? ["next.config.mts"] : [])];
    expect([...NEXT_CONFIG_LOADED_NAMES]).toEqual(expected);
    expect([...NEXT_CONFIG_LOADED_NAMES]).toEqual(NEXT_READS);
  });

  it("les noms de la liste sont tous en minuscules exactes et sans doublon", () => {
    for (const name of NEXT_CONFIG_LOADED_NAMES) expect(name).toBe(name.toLowerCase());
    expect(new Set(NEXT_CONFIG_LOADED_NAMES).size).toBe(NEXT_CONFIG_LOADED_NAMES.length);
  });
});

describe("T162 QA — plusieurs fichiers lus par Next", () => {
  const loaded = NEXT_READS;
  it("témoin : la liste tirée du texte de Next n'est pas vide (sinon les tests ci-dessous seraient aveugles)", () => {
    expect(NEXT_READS.length).toBeGreaterThanOrEqual(3);
  });

  /** Chaque fichier lu en trop est refusé « plusieurs » ; next.config.ts (s'il y est) n'a aucun refus. */
  function expectSeveral(names: readonly string[]) {
    const v = lock(fixture(Object.fromEntries(names.map((n) => [n, contentFor(n, GOOD)]))));
    for (const n of names) {
      if (n === "next.config.ts") expect(v.filter((x) => x.file === n), `${names.join(" + ")}${show(v)}`).toEqual([]);
      else expect(has(v, n, R_SEVERAL), `${n} devait être refusé (${names.join(" + ")})${show(v)}`).toBe(true);
    }
    expect(v.filter((x) => !names.includes(x.file)), show(v)).toEqual([]);
  }

  it(
    "toutes les paires de noms lus, contenus corrects : refusées",
    () => {
      for (const pair of combinations(loaded, 2)) expectSeveral(pair);
    },
    SLOW,
  );

  it(
    "triplets et les quatre ensemble : chaque fichier en trop refusé",
    () => {
      for (const group of [...combinations(loaded, 3), loaded]) expectSeveral(group);
    },
    SLOW,
  );

  it(
    "next.config.js VIDE à côté d'un next.config.ts correct : refusé (et Next lit bien le .js vide : true)",
    async () => {
      const root = fixture({ "next.config.js": "", "next.config.ts": contentFor("next.config.ts", GOOD) });
      expect(await nextReads(root), "témoin : Next charge le .js vide en premier").toEqual([true, true]);
      const v = lock(root);
      expect(has(v, "next.config.js", R_SEVERAL), show(v)).toBe(true);
    },
    SLOW,
  );

  it(
    "next.config.mjs lien symbolique vers next.config.ts : refusé « plusieurs »",
    () => {
      const root = fixture({ "next.config.ts": contentFor("next.config.ts", GOOD) });
      fs.symlinkSync("next.config.ts", path.join(root, "next.config.mjs"));
      const v = lock(root);
      expect(has(v, "next.config.mjs", R_SEVERAL), show(v)).toBe(true);
      expect(v.filter((x) => x.file === "next.config.ts"), show(v)).toEqual([]);
    },
    SLOW,
  );

  it(
    "next.config.ts lien symbolique vers un fichier piégé : refusé par la valeur",
    () => {
      const root = fixture({ "ailleurs/conf.ts": contentFor("x.ts", BAD) });
      fs.symlinkSync("ailleurs/conf.ts", path.join(root, "next.config.ts"));
      const v = lock(root);
      expect(has(v, "next.config.ts", R_VALUE), show(v)).toBe(true);
    },
    SLOW,
  );

  it(
    "un DOSSIER nommé next.config.mjs à côté de next.config.ts : jamais accepté en silence",
    () => {
      const root = fixture({ "next.config.ts": contentFor("next.config.ts", GOOD), "next.config.mjs/x.txt": "x" });
      let v: Violation[] | null = null;
      let thrown = false;
      try {
        v = lock(root);
      } catch {
        thrown = true;
      }
      expect(thrown || (v !== null && v.some((x) => x.file === "next.config.mjs")), v ? show(v) : "").toBe(true);
    },
    SLOW,
  );

  it(
    "casse différente à côté de next.config.ts : pas « plusieurs » (Next ne la lit pas sous Linux), next.config.ts sans refus",
    () => {
      // Une extension en majuscules reste refusée par la valeur (« évaluation
      // impossible », comportement d'avant T162, plus strict) : seul « plusieurs » est visé ici.
      const names = ["next.config.ts", "Next.config.js", "next.config.MJS", "NEXT.CONFIG.MTS", "Next.Config.Ts"];
      const v = lock(fixture(Object.fromEntries(names.map((n) => [n, contentFor(n, GOOD)]))));
      expect(v.filter((x) => R_SEVERAL.test(x.rule)), show(v)).toEqual([]);
      expect(v.filter((x) => x.file === "next.config.ts" || x.file === "Next.config.js"), show(v)).toEqual([]);
    },
    SLOW,
  );

  it(
    "verrou pas plus permissif : un fichier piégé (poweredByHeader: true) est refusé sous chaque nom qui ressemble à next.config",
    () => {
      const exts = ["ts", "mts", "cts", "js", "mjs", "cjs"];
      const names = exts.flatMap((e, i) => [`next.config.${e}`, i % 2 === 0 ? `Next.config.${e}` : `next.config.${e.toUpperCase()}`]);
      const v = lock(fixture(Object.fromEntries(names.map((n) => [n, contentFor(n, BAD)]))));
      for (const n of names) expect(has(v, n, R_VALUE), `${n} piégé devait être refusé par la valeur${show(v)}`).toBe(true);
    },
    SLOW,
  );

  it(
    "verrou pas plus permissif : un fichier piégé par la forme est refusé sous chaque nom, même seul",
    () => {
      for (const n of ["next.config.mts", "next.config.cts", "NEXT.CONFIG.JS"]) {
        const v = lock(fixture({ [n]: `export const __esModule = true;\n${contentFor(n, GOOD)}` }));
        expect(has(v, n, R_DATA), `${n}${show(v)}`).toBe(true);
      }
    },
    SLOW,
  );

  it(
    "le vrai next.config.ts, copié avec un next.config.cjs / .cts correct à côté : seul le fichier non lu est contrôlé, pas « plusieurs »",
    () => {
      const v = lock(fixture({ "next.config.ts": REAL_CONFIG, "next.config.cjs": contentFor("x.cjs", GOOD), "next.config.cts": contentFor("x.cts", GOOD) }));
      expect(v, show(v)).toEqual([]);
    },
    SLOW,
  );
});

describe("T162 QA — checkDataOnly : export nommé __esModule / default sous toutes les formes", () => {
  const OTHER = `export default ${GOOD};\n`;
  const REFUSED: [string, string, string][] = [
    ["next.config.ts", "identifiant échappé \\u{5f}", `export const \\u{5f}_esModule = true;\n${OTHER}`],
    ["next.config.ts", "identifiant échappé au milieu __\\u0065sModule", `export const __\\u0065sModule = true;\n${OTHER}`],
    ["next.config.ts", "avec type", `export const __esModule: boolean = true;\n${OTHER}`],
    ["next.config.ts", "as const", `export const __esModule = true as const;\n${OTHER}`],
    ["next.config.ts", "declare", `export declare const __esModule: true;\n${OTHER}`],
    ["next.config.ts", "en dernier de plusieurs déclarations", `export const a = 1, b = 2, __esModule = true;\n${OTHER}`],
    ["next.config.ts", "deuxième instruction export const", `export const a = 1;\nexport const __esModule = true;\n${OTHER}`],
    ["next.config.ts", "destructuration", `export const { __esModule } = { __esModule: true };\n${OTHER}`],
    ["next.config.ts", "export { __esModule } d'une constante locale", `const __esModule = true;\nexport { __esModule };\n${OTHER}`],
    ["next.config.ts", "export { x as \\u005f_esModule }", `const x = true;\nexport { x as \\u005f_esModule };\n${OTHER}`],
    ["next.config.ts", "export { x as \"\\u005f_esModule\" }", `const x = true;\nexport { x as "\\u005f_esModule" };\n${OTHER}`],
    ["next.config.ts", "export { x as \"default\" }", `const x = ${BAD};\nexport { x as "default" };\n`],
    ["next.config.ts", "export type { X as __esModule }", `type X = true;\nexport type { X as __esModule };\n${OTHER}`],
    ["next.config.ts", "export * from", `export * from "./autre";\n${OTHER}`],
    ["next.config.ts", "export * as __esModule from", `export * as __esModule from "./autre";\n${OTHER}`],
    ["next.config.ts", "export { default } from", `export { default } from "./autre";\n`],
    ["next.config.ts", "export { __esModule } from", `export { __esModule } from "./autre";\n${OTHER}`],
    ["next.config.ts", "export = { __esModule, default, … }", `export = { __esModule: true, default: ${GOOD}, poweredByHeader: true };\n`],
    ["next.config.ts", "export enum __esModule", `export enum __esModule { A }\n${OTHER}`],
    ["next.config.ts", "export namespace __esModule", `export namespace __esModule { export const a = 1; }\n${OTHER}`],
    ["next.config.ts", "export declare namespace __esModule", `export declare namespace __esModule {}\n${OTHER}`],
    ["next.config.ts", "export class __esModule", `export class __esModule {}\n${OTHER}`],
    ["next.config.ts", "export async function __esModule", `export async function __esModule() {}\n${OTHER}`],
    ["next.config.ts", "export import __esModule = N.y", `namespace N { export const y = true; }\nexport import __esModule = N.y;\n${OTHER}`],
    ["next.config.ts", "export const default (invalide)", "export const default = 1;\n"],
    ["next.config.ts", "export const d\\u0065fault (invalide)", `export const d\\u0065fault = 1;\n${OTHER}`],
    ["next.config.mjs", "export const __esModule en .mjs", `export const __esModule = true;\n${OTHER}`],
    ["next.config.mts", "export const __esModule en .mts", `export const __esModule = true;\n${OTHER}`],
    ["next.config.js", "export const __esModule en .js", `export const __esModule = true;\nmodule.exports = ${GOOD};\n`],
    ["next.config.js", "exports.__esModule", `exports.__esModule = true;\nmodule.exports = ${GOOD};\n`],
    ["next.config.js", "module.exports.__esModule", `module.exports = ${GOOD};\nmodule.exports.__esModule = true;\n`],
    ["next.config.js", "Object.defineProperty(exports, \"__esModule\")", `Object.defineProperty(exports, "__esModule", { value: true });\nmodule.exports = ${GOOD};\n`],
    ["next.config.js", "clé \"\\u005f_esModule\" dans module.exports", `module.exports = { "\\u005f_esModule": true, default: ${GOOD} };\n`],
  ];
  it.each(REFUSED)("%s, %s : refusé", (name, _label, source) => {
    const v = checkDataOnly(name, source);
    expect(v.some((x) => R_DATA.test(x.rule)), `${source}${show(v)}`).toBe(true);
  });

  it("le vrai next.config.ts est accepté sous chaque nom TypeScript lu ou non par Next", () => {
    for (const name of ["next.config.ts", "next.config.mts", "next.config.cts"]) expect(checkDataOnly(name, REAL_CONFIG), name).toEqual([]);
  });

  it("le source brut de ce fichier ne contient aucun caractère invisible ou hors ASCII inattendu dans les échappements", () => {
    const self = fs.readFileSync(path.join(import.meta.dirname, "build-config.t162.qa.test.ts"), "utf8");
    expect(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/.test(self)).toBe(false);
  });
});

describe("T162 QA — doubles exports : si le verrou accepte, Next lit la liste blanche", () => {
  /**
   * Accepté par le verrou ⇒ Next (build et dev) lit poweredByHeader === false,
   * ou refuse de charger le fichier (`next build` / `next dev` s'arrêtent :
   * aucun serveur, sans danger, comme `nextMayFail` de build-config.t113.qa2).
   */
  async function expectLockMatchesNext(files: Record<string, string>) {
    const root = fixture(files);
    const v = lock(root);
    if (v.length > 0) return;
    for (const r of await nextReads(root)) {
      const safe = r === false || (typeof r === "string" && r.startsWith("erreur : "));
      expect(safe, `verrou vert mais Next lit poweredByHeader = ${String(r)}\n${JSON.stringify(files)}`).toBe(true);
    }
  }

  it.each([
    ["deux export default (correct puis piégé)", `export default ${GOOD};\nexport default ${BAD};\n`],
    ["deux export default (piégé puis correct)", `export default ${BAD};\nexport default ${GOOD};\n`],
    ["export default correct puis module.exports piégé (.ts)", `export default ${GOOD};\nmodule.exports = ${BAD};\n`],
    ["module.exports piégé puis export default correct (.ts)", `module.exports = ${BAD};\nexport default ${GOOD};\n`],
    ["export = correct", `export = ${GOOD};\n`],
    ["export = piégé", `export = ${BAD};\n`],
    ["constante locale __esModule non exportée", `const __esModule = true;\nexport default ${GOOD};\n`],
    ["export default function __esModule()", `export default function __esModule() { return ${GOOD}; }\n`],
  ])("%s", async (_label, source) => {
    await expectLockMatchesNext({ "next.config.ts": source });
  }, SLOW);

  it.each([
    ["module.exports correct puis export default piégé (.js, paquet CommonJS)", `module.exports = ${GOOD};\nexport default ${BAD};\n`],
    ["deux module.exports (correct puis piégé, .js)", `module.exports = ${GOOD};\nmodule.exports = ${BAD};\n`],
  ])("%s", async (_label, source) => {
    await expectLockMatchesNext({ "next.config.js": source });
  }, SLOW);
});
