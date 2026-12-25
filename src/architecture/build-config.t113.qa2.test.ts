// T113 — Tests QA, tour 2 : autres écarts entre le verrou (T06e) et le vrai
// chargeur de Next (`next/dist/server/config`) pour `poweredByHeader`.
//
// Même règle qu'au tour 1 (build-config.t113.qa.test.ts) : pour chaque
// écriture, si le verrou ACCEPTE le fichier, alors Next lui-même lit
// `poweredByHeader === false` et le reste de la liste blanche ; sinon le
// verrou doit refuser. Cibles du tour 2 : la clé `default` / `__esModule`
// écrite autrement (échappements, guillemets, clé calculée, étalement,
// accesseur, méthode, raccourci), l'export par d'autres moyens
// (`export { x as default }`, `exports.__esModule`, `Object.defineProperty`,
// `export const __esModule`), les exports nommés que Next lit quand
// `default` est faux, et le fichier que Next charge vraiment.
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants";
import loadConfig from "next/dist/server/config";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, NEXT_CONFIG_WHITELIST, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];
const R_DATA = /^un fichier de configuration doit rester une simple déclaration de données/;

const PKG_CJS = JSON.stringify({ name: "fixture", version: "1.0.0", private: true });
const PKG_ESM = JSON.stringify({ name: "fixture", version: "1.0.0", private: true, type: "module" });
const BASE: Record<string, string> = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: { target: "ES2017", module: "esnext", moduleResolution: "bundler", strict: true, noEmit: true, paths: { "@/*": ["./src/*"] } },
  }),
  "src/app/page.tsx": "export default function P() { return null; }\n",
};

/** Clés de la liste blanche autres que poweredByHeader, écrites en littéral. */
const REST = JSON.stringify(Object.fromEntries(Object.entries(NEXT_CONFIG_WHITELIST).filter(([k]) => k !== "poweredByHeader"))).slice(1, -1);
const obj = (tail: string) => `{ ${REST}${tail ? `, ${tail}` : ""} }`;
const GOOD = obj("poweredByHeader: false");
const BAD = obj("poweredByHeader: true");

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>, pkg = PKG_CJS): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t113-qa2-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, "package.json": pkg, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;
const nextConfigViolations = (v: readonly Violation[]) => v.filter((x) => /^next\.config\./i.test(x.file));

/** Ce que Next lit (phases build et dev), ou l'erreur de chargement. */
async function nextReads(root: string) {
  const out: { phase: string; poweredByHeader?: unknown; extra?: string[]; error?: string }[] = [];
  for (const phase of [PHASE_PRODUCTION_BUILD, PHASE_DEVELOPMENT_SERVER] as const) {
    try {
      const c = (await loadConfig(phase, root, { silent: true })) as unknown as Record<string, unknown>;
      const turbopack = c.turbopack as { rules?: unknown } | undefined;
      out.push({
        phase,
        poweredByHeader: c.poweredByHeader,
        extra: [
          JSON.stringify(c.serverExternalPackages) === JSON.stringify(NEXT_CONFIG_WHITELIST.serverExternalPackages) ? "" : "serverExternalPackages",
          JSON.stringify(turbopack?.rules) === JSON.stringify(NEXT_CONFIG_WHITELIST.turbopack.rules) ? "" : "turbopack.rules",
        ].filter(Boolean),
      });
    } catch (error) {
      out.push({ phase, error: String((error as Error).message ?? error).slice(0, 120) });
    }
  }
  return out;
}

/** Accepté par le verrou ⇒ Next lit exactement la liste blanche. Renvoie si le verrou a accepté. */
async function expectLockMatchesNext(files: Record<string, string>, pkg = PKG_CJS, nextMayFail = false): Promise<boolean> {
  const root = fixture(files, pkg);
  const v = nextConfigViolations(checkImportBoundaries(root, { testInclude, builtinModules }));
  if (v.length > 0) return false;
  for (const r of await nextReads(root)) {
    // `nextMayFail` : Next refuse de charger le fichier, donc `next build` /
    // `next start` s'arrêtent : aucun serveur, aucun en-tête (sans danger).
    if (nextMayFail && r.error !== undefined) continue;
    expect(r.error, `${r.phase} : Next n'a pas pu charger un fichier accepté par le verrou`).toBeUndefined();
    expect(r.poweredByHeader, `${r.phase} : verrou vert mais Next lit poweredByHeader = ${String(r.poweredByHeader)}\n${JSON.stringify(files)}`).toBe(false);
    expect(r.extra, `${r.phase} : verrou vert mais Next lit une autre configuration`).toEqual([]);
  }
  return true;
}

async function expectRefused(files: Record<string, string>, pkg = PKG_CJS, rule: RegExp = /./) {
  const root = fixture(files, pkg);
  const v = nextConfigViolations(checkImportBoundaries(root, { testInclude, builtinModules }));
  expect(v.some((x) => rule.test(x.rule)), `devait être refusé (${rule})${show(v)}\n${JSON.stringify(files)}`).toBe(true);
}

/** Les trois chargements où Next garde l'objet exporté tel quel (tour 1). */
function inAllLoaders(objectCode: string): [string, Record<string, string>, string][] {
  return [
    ["next.config.js, module.exports (paquet CommonJS)", { "next.config.js": `module.exports = ${objectCode};\n` }, PKG_CJS],
    ["next.config.mjs, export default", { "next.config.mjs": `export default ${objectCode};\n` }, PKG_CJS],
    ["next.config.ts, export default (paquet module)", { "next.config.ts": `export default ${objectCode};\n` }, PKG_ESM],
    ["next.config.ts, export default (paquet CommonJS, comme le dépôt)", { "next.config.ts": `export default ${objectCode};\n` }, PKG_CJS],
  ];
}

describe("T113 QA tour 2 — témoin : la ruse du tour 1, Next lit bien true", () => {
  it("objet { __esModule, default, poweredByHeader: true } en .js : Next lit true (le test n'est pas aveugle)", async () => {
    const root = fixture({ "next.config.js": `module.exports = { __esModule: true, default: ${GOOD}, ${REST}, poweredByHeader: true };\n` });
    expect((await nextReads(root)).map((r) => r.poweredByHeader)).toEqual([true, true]);
  });
});

describe("T113 QA tour 2 — clé default / __esModule écrite autrement", () => {
  // Chaque objet a la même ruse : le verrou déballerait `default` (false),
  // Next lirait l'objet tel quel (true).
  const KEYS: [string, string, string][] = [
    ["default en identifiant échappé \\u0064efault", "__esModule: true", "\\u0064efault"],
    ["default en chaîne échappée \"\\u0064efault\"", "__esModule: true", '"\\u0064efault"'],
    ["default en chaîne échappée \"de\\x66ault\"", "__esModule: true", '"de\\x66ault"'],
    ["default entre apostrophes", "__esModule: true", "'default'"],
    ["default en chaîne avec échappement de ligne", "__esModule: true", '"def\\\nault"'],
    ["__esModule en identifiant échappé", "\\u005f_esModule: true", "default"],
    ["__esModule en chaîne échappée", '"__\\u0065sModule": true', "default"],
    ["__esModule entre apostrophes", "'__esModule': true", "default"],
    ["__esModule: 1 (vrai mais pas true)", "__esModule: 1", "default"],
    ["clé calculée [\"def\" + \"ault\"]", "__esModule: true", '["def" + "ault"]'],
    ["clé calculée [\"default\"]", "__esModule: true", '["default"]'],
    ["clé calculée [`default`]", "__esModule: true", "[`default`]"],
    ["clé calculée [\"__esModule\"] pour __esModule", '["__esModule"]: true', "default"],
  ];
  for (const [label, esm, defKey] of KEYS) {
    it.each(inAllLoaders(`{ ${esm}, ${defKey}: ${GOOD}, ${REST}, poweredByHeader: true }`))(
      `${label} — %s : refusé, ou Next lit false`,
      async (_where, files, pkg) => {
        expect(await expectLockMatchesNext({ ...files }, pkg), "le verrou ne doit pas accepter cette ruse").toBe(false);
      },
    );
  }

  it.each([
    ["étalement d'un objet littéral qui a default", `{ ...{ __esModule: true, default: ${GOOD} }, ${REST}, poweredByHeader: true }`, ""],
    ["étalement d'une constante qui a default", `{ ...wrapped, ${REST}, poweredByHeader: true }`, `const wrapped = { __esModule: true, default: ${GOOD} };\n`],
    ["accesseur get default()", `{ __esModule: true, get default() { return ${GOOD}; }, ${REST}, poweredByHeader: true }`, ""],
    ["méthode default()", `{ __esModule: true, default() { return ${GOOD}; }, ${REST}, poweredByHeader: true }`, ""],
    ["raccourci __esModule écrit échappé", `{ \\u005f_esModule, default: ${GOOD}, ${REST}, poweredByHeader: true }`, "const __esModule = true;\n"],
    ["__esModule et default dans le prototype", `{ __proto__: { __esModule: true, default: ${GOOD} }, ${REST}, poweredByHeader: true }`, ""],
    ["default dans une constante, la constante en valeur", `{ __esModule: true, default: inner, ${REST}, poweredByHeader: true }`, `const inner = ${GOOD};\n`],
  ])("%s : refusé (forme), en .js, .mjs et .ts", async (_label, code, prelude) => {
    for (const [, files, pkg] of inAllLoaders(code)) {
      const [name, body] = Object.entries(files)[0]!;
      await expectRefused({ [name]: `${prelude}${body}` }, pkg, R_DATA);
      expect(await expectLockMatchesNext({ [name]: `${prelude}${body}` }, pkg)).toBe(false);
    }
  });
});

describe("T113 QA tour 2 — export par d'autres moyens", () => {
  it.each([
    ["exports.__esModule = true puis module.exports", { "next.config.js": `exports.__esModule = true;\nmodule.exports = { default: ${GOOD}, ${REST}, poweredByHeader: true };\n` }, PKG_CJS],
    ["module.exports puis exports.__esModule / exports.default", { "next.config.js": `module.exports = ${BAD};\nmodule.exports.__esModule = true;\nmodule.exports.default = ${GOOD};\n` }, PKG_CJS],
    ["Object.defineProperty(exports, \"__esModule\", …)", { "next.config.js": `Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = ${GOOD};\nexports.poweredByHeader = true;\n` }, PKG_CJS],
    ["Object.defineProperty(module.exports, \"default\", …)", { "next.config.js": `module.exports = ${BAD};\nObject.defineProperty(module.exports, "__esModule", { value: true });\nObject.defineProperty(module.exports, "default", { value: ${GOOD} });\n` }, PKG_CJS],
    ["export { x as default } + module.exports (.js)", { "next.config.js": `const x = ${GOOD};\nexport { x as default };\nmodule.exports = ${BAD};\n` }, PKG_CJS],
    ["export { x as default } + module.exports (.ts)", { "next.config.ts": `const x = ${GOOD};\nexport { x as default };\nmodule.exports = ${BAD};\n` }, PKG_CJS],
    ["export { x as default } seul (.mjs)", { "next.config.mjs": `const x = ${BAD};\nexport { x as default };\n` }, PKG_CJS],
    ["export = avec __esModule (.ts)", { "next.config.ts": `export = { __esModule: true, default: ${GOOD}, ${REST}, poweredByHeader: true };\n` }, PKG_CJS],
    ["fonction qui renvoie la ruse (.mjs)", { "next.config.mjs": `export default () => ({ __esModule: true, default: ${GOOD}, ${REST}, poweredByHeader: true });\n` }, PKG_CJS],
    ["fonction qui renvoie la ruse (.js)", { "next.config.js": `module.exports = function () { return { __esModule: true, default: ${GOOD}, ${REST}, poweredByHeader: true }; };\n` }, PKG_CJS],
    ["ruse dans next.config.mts", { "next.config.mts": `export default { __esModule: true, default: ${GOOD}, ${REST}, poweredByHeader: true };\n` }, PKG_CJS],
  ] as const)("%s : refusé, ou Next lit false", async (_label, files, pkg) => {
    expect(await expectLockMatchesNext({ ...files }, pkg), "le verrou ne doit pas accepter").toBe(false);
  });

  // `export const` est permis par la forme : vérifier que les exports nommés
  // ne font pas lire autre chose à Next qu'au verrou.
  it.each([
    ["export const __esModule + export default (.ts, CommonJS)", { "next.config.ts": `export const __esModule = true;\nexport const poweredByHeader = true;\nexport default ${GOOD};\n` }, PKG_CJS],
    ["export const __esModule + export default (.ts, module)", { "next.config.ts": `export const __esModule = true;\nexport const poweredByHeader = true;\nexport default ${GOOD};\n` }, PKG_ESM],
    ["export const __esModule + export default (.mjs)", { "next.config.mjs": `export const __esModule = true;\nexport const poweredByHeader = true;\nexport default ${GOOD};\n` }, PKG_CJS],
    ["export const __esModule + module.exports (.ts)", { "next.config.ts": `export const __esModule = true;\nmodule.exports = ${BAD};\n` }, PKG_CJS],
    ["export const nommés, export default false (.mjs) : Next lit les exports nommés", { "next.config.mjs": `export const serverExternalPackages = ["@electric-sql/pglite"];\nexport const turbopack = ${JSON.stringify(NEXT_CONFIG_WHITELIST.turbopack)};\nexport const poweredByHeader = true;\nexport default false;\n` }, PKG_CJS],
    ["export const nommés, export default 0 (.ts)", { "next.config.ts": `export const serverExternalPackages = ["@electric-sql/pglite"];\nexport const turbopack = ${JSON.stringify(NEXT_CONFIG_WHITELIST.turbopack)};\nexport const poweredByHeader = true;\nexport default 0;\n` }, PKG_CJS],
    ["export const nommés seulement (.ts)", { "next.config.ts": `export const serverExternalPackages = ["@electric-sql/pglite"];\nexport const turbopack = ${JSON.stringify(NEXT_CONFIG_WHITELIST.turbopack)};\nexport const poweredByHeader = true;\n` }, PKG_CJS],
    ["export const poweredByHeader = true à côté de export default (.mjs)", { "next.config.mjs": `export const poweredByHeader = true;\nexport default ${GOOD};\n` }, PKG_CJS],
  ] as const)("%s : refusé, ou Next lit false (ou Next refuse de charger le fichier)", async (_label, files, pkg) => {
    // Constaté : `export const __esModule` en .ts est accepté par le verrou,
    // et Next échoue (« Cannot redefine property: __esModule ») : build en
    // échec, sans danger pour l'en-tête (non bloquant).
    await expectLockMatchesNext({ ...files }, pkg, true);
  });
});

describe("T113 QA tour 2 — fichier que Next charge vraiment", () => {
  it("témoin : sans next.config, Next prend sa valeur par défaut (true)", async () => {
    const root = fixture({});
    expect((await nextReads(root)).map((r) => r.poweredByHeader)).toEqual([true, true]);
  });

  // LIMITE (non bloquante, QA T113 tour 2) — le verrou ne vérifie que les
  // fichiers next.config présents ; sans fichier que Next charge (aucun, ou
  // seulement `Next.config.ts` que Next ignore sous Linux), il ne refuse rien
  // et Next prend sa valeur par défaut (poweredByHeader: true). Dans le dépôt,
  // `src/entetes-securite.t113.test.ts` (configuration chargée par Next
  // lui-même) rougit alors : vérifié en retirant next.config.ts. `it.fails` :
  // ce test rougira le jour où le verrou exigera le fichier (le passer en `it`).
  it.fails("LIMITE — aucun next.config à la racine : le verrou devrait refuser (Next lit true)", async () => {
    await expectLockMatchesNext({});
  });

  it.fails("LIMITE — seulement Next.config.ts (majuscule, ignoré par Next sous Linux) : le verrou devrait refuser", async () => {
    await expectLockMatchesNext({ "Next.config.ts": `export default ${GOOD};\n` });
  });

  it("next.config.cjs / .cts seuls (Next refuse de démarrer) : sans danger", async () => {
    for (const name of ["next.config.cjs", "next.config.cts"]) {
      const root = fixture({ [name]: `module.exports = ${GOOD};\n` });
      for (const r of await nextReads(root)) expect(r.error, name).toMatch(/not supported/);
    }
  });
});
