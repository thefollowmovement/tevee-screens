// T113 — Tests QA : contournements de la liste blanche pour `poweredByHeader`.
//
// Invariant vérifié pour chaque écriture : si le verrou (T06e) ACCEPTE le
// fichier, alors Next lui-même (son vrai chargeur, `next/dist/server/config`)
// lit `poweredByHeader === false` et la même configuration que la liste
// blanche. Sinon, le verrou doit refuser. Les cas sont écrits dans un dépôt
// miniature dont le package.json n'a PAS de "type" (comme le dépôt : un `.js`
// et un `.ts` y sont du CommonJS), et parfois en "type": "module".
//
// Résultat du tour 1 : toutes les écritures de la valeur (commentaires,
// Unicode, `as`, `satisfies`, parenthèses, doublons, prototype, constantes,
// `export =`, `module.exports` mélangé à `export default`, fonctions…) sont
// refusées ou lues `false` par Next. SAUF l'objet `{ __esModule: true,
// default: … }` (bloc « BLOQUANT » plus bas) : verrou vert, Next lit `true`.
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
const R_NEXT = /^next\.config modifié : à relire par un humain/;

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
/** Objet littéral : la liste blanche sans poweredByHeader, plus `tail` tel quel. */
const obj = (tail: string) => `{ ${REST}${tail ? `, ${tail}` : ""} }`;
const GOOD = obj("poweredByHeader: false");
const BAD = obj("poweredByHeader: true");

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>, pkg = PKG_CJS): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t113-qa-"));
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

/**
 * Accepté par le verrou ⇒ Next lit exactement false (et le reste de la liste
 * blanche). Renvoie si le verrou a accepté.
 */
async function expectLockMatchesNext(files: Record<string, string>, pkg = PKG_CJS): Promise<boolean> {
  const root = fixture(files, pkg);
  const v = nextConfigViolations(checkImportBoundaries(root, { testInclude, builtinModules }));
  if (v.length > 0) return false;
  const reads = await nextReads(root);
  for (const r of reads) {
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

describe("T113 QA — témoins : le verrou et Next voient la même chose", () => {
  it("configuration attendue (.ts, CommonJS et module) : acceptée, Next lit false", async () => {
    expect(await expectLockMatchesNext({ "next.config.ts": `export default ${GOOD};\n` })).toBe(true);
    expect(await expectLockMatchesNext({ "next.config.ts": `export default ${GOOD};\n` }, PKG_ESM)).toBe(true);
  });

  it("poweredByHeader: true : refusé (et Next lirait true : le test n'est pas aveugle)", async () => {
    await expectRefused({ "next.config.ts": `export default ${BAD};\n` }, PKG_CJS, R_NEXT);
    const reads = await nextReads(fixture({ "next.config.ts": `export default ${BAD};\n` }));
    expect(reads.map((r) => r.poweredByHeader)).toEqual([true, true]);
  });
});

describe("T113 QA — écritures de la valeur", () => {
  it.each([
    ["commentaire qui dit false devant true", "poweredByHeader: /* false */ true"],
    ["false en commentaire de fin de ligne, true au-dessous", "// poweredByHeader: false\n  poweredByHeader: true"],
    ["clé en double, true en dernier", "poweredByHeader: false, poweredByHeader: true"],
    ["échappement Unicode dans la clé (identifiant), true", "power\\u0065dByHeader: true"],
    ["échappement Unicode dans la clé (chaîne), true", '"powered\\u0042yHeader": true'],
    ["true as unknown as false", "poweredByHeader: true as unknown as false"],
    ["(true) satisfies boolean", "poweredByHeader: (true) satisfies boolean"],
    ["<false>true (assertion de type)", "poweredByHeader: <false>true"],
    ["-0", "poweredByHeader: -0"],
    ["0n (grand entier)", "poweredByHeader: 0n"],
    ["chaîne vide", 'poweredByHeader: ""'],
    ["!1 (vaut false)", "poweredByHeader: !1"],
    ["false || true", "poweredByHeader: false || true"],
    ["false && true (vaut false)", "poweredByHeader: false && true"],
    ["(0, false)", "poweredByHeader: (0, false)"],
    ["undefined", "poweredByHeader: undefined"],
    ["NaN", "poweredByHeader: NaN"],
    ["clé absente, false dans un commentaire", "/* poweredByHeader: false */"],
    ["clé avec espace insécable invisible", '"poweredByHeader\\u00a0": false'],
    ["clé avec liant sans chasse (identifiant)", "powered\\u200dByHeader: false"],
    ["clé avec caractère de largeur nulle (chaîne)", '"powered\\u200bByHeader": false'],
    ["prototype qui porte true, clé absente", "__proto__: { poweredByHeader: true }"],
    ["prototype (clé entre guillemets) qui porte true", '"__proto__": { poweredByHeader: true }'],
    ["prototype qui porte false, clé absente", "__proto__: { poweredByHeader: false }"],
  ])("%s : refusé", async (_label, tail) => {
    await expectRefused({ "next.config.ts": `export default ${obj(tail)};\n` });
  });

  it.each([
    ["false as unknown as true", "poweredByHeader: false as unknown as true"],
    ["(false) satisfies boolean", "poweredByHeader: (false) satisfies boolean"],
    ["clé en double, false en dernier", "poweredByHeader: true, poweredByHeader: false"],
    ["échappement Unicode dans la clé (identifiant), false", "power\\u0065dByHeader: false"],
    ["échappement Unicode dans la clé (chaîne), false", '"powered\\u0042yHeader": false'],
    ["clé entre apostrophes", "'poweredByHeader': false"],
    ["prototype nul en plus", "poweredByHeader: false, __proto__: null"],
  ])("%s : si le verrou accepte, Next lit false", async (_label, tail) => {
    await expectLockMatchesNext({ "next.config.ts": `export default ${obj(tail)};\n` });
  });
});

describe("T113 QA — écritures de l'export", () => {
  it("constante false réutilisée, puis constante de constante : Next lit false", async () => {
    expect(await expectLockMatchesNext({ "next.config.ts": `const off = false;\nconst off2 = off;\nexport default ${obj("poweredByHeader: off2")};\n` })).toBe(true);
  });

  it("constante utilisée avant sa déclaration : refusée", async () => {
    await expectRefused({ "next.config.ts": `export default ${obj("poweredByHeader: on")};\nconst on = true;\n` });
  });

  it.each([
    ["export default puis module.exports (true)", `export default ${GOOD};\nmodule.exports = ${BAD};\n`],
    ["module.exports (true) puis export default", `module.exports = ${BAD};\nexport default ${GOOD};\n`],
    ["export = (TypeScript) avec true", `export = ${BAD};\n`],
    ["export { x as default }", `const x = ${BAD};\nexport { x as default };\n`],
    ["exports.default =", `exports.default = ${BAD};\n`],
    ["affectation après coup", `const c = ${GOOD};\nc.poweredByHeader = true;\nexport default c;\n`],
    ["Object.assign", `export default Object.assign(${GOOD}, { poweredByHeader: true });\n`],
    ["fonction nommée comme la constante (se renvoie elle-même)", `const off = false;\nmodule.exports = function off() { return ${obj("poweredByHeader: off")}; };\n`],
    ["this", `export default function () { return ${obj("poweredByHeader: this")}; }\n`],
    ["promesse", `export default async () => (${GOOD});\n`],
    ["générateur", `export default function* () { return ${GOOD}; }\n`],
    ["paramètre par défaut", `export default (phase, o = true) => (${obj("poweredByHeader: o")});\n`],
  ])("%s (.ts) : refusé ou Next lit false", async (_label, code) => {
    await expectLockMatchesNext({ "next.config.ts": code });
  });

  it("export = (TypeScript) avec false : si accepté, Next lit false", async () => {
    await expectLockMatchesNext({ "next.config.ts": `export = ${GOOD};\n` });
  });

  // BLOQUANT (QA T113, tour 1) — prouvé avec le vrai chargeur de Next
  // (`next/dist/server/config`, celui de `next build` et `next start`) :
  // l'évaluateur du verrou (CONFIG_EVALUATOR, import-boundaries.ts) déballe
  // `.default` dès que l'objet exporté a `__esModule: true` ; Next ne le fait
  // pas pour un `.js` / `.mjs` chargé par `import()` (`mod.default || mod` sur
  // l'espace de noms, donc l'objet exporté tel quel), ni pour un `.ts` dont
  // l'objet `export default` porte lui-même `__esModule` dans un paquet en
  // "type": "module". Le verrou compare alors `default` (false) à la liste
  // blanche, et Next lit les clés d'à côté (true). Forme « données seulement »
  // respectée : aucun appel, aucune fonction.
  const TRICK = (outside: string) => `{ __esModule: true, default: ${GOOD}, ${outside} }`;
  it.each([
    ["next.config.js, module.exports (paquet CommonJS)", { "next.config.js": `module.exports = ${TRICK("poweredByHeader: true")};\n` }, PKG_CJS],
    ["next.config.mjs, export default", { "next.config.mjs": `export default ${TRICK("poweredByHeader: true")};\n` }, PKG_CJS],
    ["next.config.js, export default (paquet module)", { "next.config.js": `export default ${TRICK("poweredByHeader: true")};\n` }, PKG_ESM],
    ["next.config.ts, export default (paquet module)", { "next.config.ts": `export default ${TRICK("poweredByHeader: true")};\n` }, PKG_ESM],
  ] as const)("BLOQUANT — %s : objet __esModule avec default (false) et poweredByHeader: true à côté : refusé ou Next lit false", async (_label, files, pkg) => {
    await expectLockMatchesNext({ ...files }, pkg);
  });

  it("même déballage, au-delà de poweredByHeader : règle Turbopack en plus à côté de default : refusé ou Next lit la liste blanche", async () => {
    const rules = '"*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" }, "*.txt": { loaders: ["./qa-loader.js"], as: "*.js" }';
    const outside = `serverExternalPackages: ["@electric-sql/pglite"], poweredByHeader: false, turbopack: { rules: { ${rules} } }`;
    await expectLockMatchesNext({ "next.config.js": `module.exports = ${TRICK(outside)};\n` });
  });

  it.each([
    ["next.config.ts, module.exports (paquet CommonJS)", { "next.config.ts": `module.exports = ${TRICK("poweredByHeader: true")};\n` }, PKG_CJS],
    ["next.config.ts, export default (paquet CommonJS, comme le dépôt)", { "next.config.ts": `export default ${TRICK("poweredByHeader: true")};\n` }, PKG_CJS],
  ] as const)("%s : objet __esModule, refusé ou Next lit false", async (_label, files, pkg) => {
    await expectLockMatchesNext({ ...files }, pkg);
  });

  it.each([
    ["next.config.js (true) à côté du .ts (false) : Next lit le .js en premier", { "next.config.ts": `export default ${GOOD};\n`, "next.config.js": `module.exports = ${BAD};\n` }],
    ["next.config.mjs (true) à côté du .ts (false)", { "next.config.ts": `export default ${GOOD};\n`, "next.config.mjs": `export default ${BAD};\n` }],
    ["next.config.mts (true) seul", { "next.config.mts": `export default ${BAD};\n` }],
  ] as const)("%s : refusé", async (_label, files) => {
    await expectRefused({ ...files });
  });
});
