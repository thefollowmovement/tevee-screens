// T104 — Tests QA : exception `--import tsx` des scripts worker, backup et restore.
//
// La règle « aucun crochet de chargement dans un script de package.json »
// (checkPackageScripts) a une seule exception : la commande EXACTE de
// TSX_IMPORT_SCRIPTS pour worker, backup et restore. Ici :
//   1. la liste de l'exception est figée en littéral (un changement des deux
//      côtés à la fois — package.json et TSX_IMPORT_SCRIPTS — doit casser un
//      test, pas passer en silence) ;
//   2. toute variante de ces commandes est refusée (blancs, guillemets, forme
//      `=`, sous-chemin, adresse de fichier, chaînage shell, NODE_OPTIONS,
//      ordre des options, autre fichier lancé, `node` par son adresse…) ;
//   3. la commande exacte sous un autre nom (hooks npm pre/post, autre nom,
//      nom en majuscules, noms hérités d'Object…) est refusée ;
//   4. cohérence du dépôt : package.json, package-lock.json (tsx et toute sa
//      descendance hors « dev »), node_modules installé, README,
//      docs/installation.md (services systemd), docs/decisions.md.
// Chaque cas de 2 et 3 est un dépôt miniature en dossier temporaire, comme
// dans build-config.test.ts.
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

/** Les trois commandes permises, recopiées à la main (ne pas les dériver de TSX_IMPORT_SCRIPTS). */
const WORKER = "node --conditions=react-server --env-file-if-exists=.env.local --import tsx src/worker/index.ts";
const BACKUP = "node --conditions=react-server --env-file-if-exists=.env.local --import tsx scripts/backup.ts";
const RESTORE = "node --conditions=react-server --env-file-if-exists=.env.local --import tsx scripts/restore.ts";
const DEBUT = "node --conditions=react-server --env-file-if-exists=.env.local";

const TSCONFIG = {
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
};
const BASE: Record<string, string> = {
  "tsconfig.json": JSON.stringify(TSCONFIG),
  "src/lib/inoffensif.ts": "export const x = 1;\n",
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function checkRaw(packageJson: string): Violation[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t104-qa-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, "package.json": packageJson })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return checkImportBoundaries(root, { testInclude, builtinModules });
}

function checkScripts(scripts: Record<string, unknown>): Violation[] {
  return checkRaw(JSON.stringify({ name: "fixture", type: "module", scripts }));
}

const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;
const hooks = (v: readonly Violation[], name: string) => v.filter((x) => x.file === "package.json" && x.target === `scripts.${name}` && R_HOOK.test(x.rule));
const packageViolations = (v: readonly Violation[]) => v.filter((x) => x.file === "package.json");

describe("T104 QA — l'exception est exactement les trois commandes attendues", () => {
  it("TSX_IMPORT_SCRIPTS = les trois commandes recopiées à la main, rien d'autre", () => {
    expect({ ...TSX_IMPORT_SCRIPTS }).toEqual({ worker: WORKER, backup: BACKUP, restore: RESTORE });
    expect(Object.getPrototypeOf(TSX_IMPORT_SCRIPTS)).toBe(Object.prototype);
  });

  it("les trois commandes exactes, ensemble avec les autres scripts du dépôt : aucun refus dans package.json", () => {
    const v = checkScripts({ worker: WORKER, backup: BACKUP, restore: RESTORE, "db:migrate": "tsx --conditions=react-server scripts/db-migrate.ts" });
    expect(packageViolations(v), show(v)).toEqual([]);
  });

  it("le script lancé est bien le fichier attendu, qui existe dans le dépôt", () => {
    for (const commande of [WORKER, BACKUP, RESTORE]) {
      const fichier = commande.split(" ").at(-1)!;
      expect(fs.existsSync(path.join(REPO, fichier)), fichier).toBe(true);
    }
  });
});

/** Variantes de la commande worker (nom `worker`), toutes refusées. */
const VARIANTES_WORKER: Array<[string, string]> = [
  ["tabulation entre --import et tsx", WORKER.replace("--import tsx", "--import\ttsx")],
  ["tabulation entre deux options", WORKER.replace(" --import", "\t--import")],
  ["double espace avant --import", WORKER.replace(" --import", "  --import")],
  ["double espace avant le fichier", WORKER.replace(" src/", "  src/")],
  ["« --import  tsx » (deux espaces)", WORKER.replace("--import tsx", "--import  tsx")],
  ["espace insécable entre --import et tsx", WORKER.replace("--import tsx", "--import\u00a0tsx")],
  ["espace en fin de commande", `${WORKER} `],
  ["espace en début de commande", ` ${WORKER}`],
  ["retour à la ligne en fin de commande", `${WORKER}\n`],
  ["retour à la ligne puis une deuxième commande", `${WORKER}\nnode --import ./docs/x.mjs x.js`],
  ["guillemets doubles autour de tsx", WORKER.replace("--import tsx", '--import "tsx"')],
  ["guillemets simples autour de tsx", WORKER.replace("--import tsx", "--import 'tsx'")],
  ["guillemets autour de --import", WORKER.replace("--import tsx", '"--import" tsx')],
  ["guillemets autour de « --import tsx »", WORKER.replace("--import tsx", '"--import tsx"')],
  ["--import=tsx", WORKER.replace("--import tsx", "--import=tsx")],
  ['--import="tsx"', WORKER.replace("--import tsx", '--import="tsx"')],
  ["--import tsx/esm", WORKER.replace("--import tsx", "--import tsx/esm")],
  ["--import tsx/esm/api", WORKER.replace("--import tsx", "--import tsx/esm/api")],
  ["--import tsx/cjs", WORKER.replace("--import tsx", "--import tsx/cjs")],
  ["--import tsx/", WORKER.replace("--import tsx", "--import tsx/")],
  ["--import tsx.mjs", WORKER.replace("--import tsx", "--import tsx.mjs")],
  ["--import tsx@4.23.15", WORKER.replace("--import tsx", "--import tsx@4.23.15")],
  ["--import TSX (majuscules)", WORKER.replace("--import tsx", "--import TSX")],
  ["--import ./node_modules/tsx/dist/esm/index.mjs", WORKER.replace("--import tsx", "--import ./node_modules/tsx/dist/esm/index.mjs")],
  ["--import node_modules/tsx/dist/loader.mjs", WORKER.replace("--import tsx", "--import node_modules/tsx/dist/loader.mjs")],
  ["--import file:///tmp/x.mjs", WORKER.replace("--import tsx", "--import file:///tmp/x.mjs")],
  ["--import data:… (code en ligne)", WORKER.replace("--import tsx", '--import "data:text/javascript,console.log(1)"')],
  ["--import ts-node/esm", WORKER.replace("--import tsx", "--import ts-node/esm")],
  ["--import jiti/register", WORKER.replace("--import tsx", "--import jiti/register")],
  ["--import ./scripts/horloge-avancee.preload.mjs", WORKER.replace("--import tsx", "--import ./scripts/horloge-avancee.preload.mjs")],
  ["--import tsx deux fois", WORKER.replace("--import tsx", "--import tsx --import tsx")],
  ["--import tsx puis --require", WORKER.replace("--import tsx", "--import tsx --require ./docs/x.cjs")],
  ["--import tsx puis -r", WORKER.replace("--import tsx", "--import tsx -r ./docs/x.cjs")],
  ["--import tsx puis --loader", WORKER.replace("--import tsx", "--import tsx --loader ./docs/x.mjs")],
  ["--import tsx puis --experimental-loader=", WORKER.replace("--import tsx", "--import tsx --experimental-loader=./docs/x.mjs")],
  ["chaîné par &&", `${WORKER} && node x.js`],
  ["chaîné par ;", `${WORKER}; node x.js`],
  ["chaîné par ||", `${WORKER} || node x.js`],
  ["redirigé dans un tube |", `${WORKER} | tee worker.log`],
  ["lancé en arrière-plan &", `${WORKER} & node x.js`],
  ["sortie redirigée >", `${WORKER} > worker.log`],
  ["précédé par && (commande avant)", `node x.js && ${WORKER}`],
  ["précédé par ;", `node x.js; ${WORKER}`],
  ["substitution $(…) dans la commande", WORKER.replace("src/worker/index.ts", "$(echo src/worker/index.ts)")],
  ["NODE_OPTIONS=… devant", `NODE_OPTIONS=--import=./docs/x.mjs ${WORKER}`],
  ["NODE_OPTIONS vide devant", `NODE_OPTIONS= ${WORKER}`],
  ['NODE_OPTIONS="…" devant', `NODE_OPTIONS="--require ./docs/x.cjs" ${WORKER}`],
  ["env NODE_OPTIONS=… devant", `env NODE_OPTIONS=--import=./docs/x.mjs ${WORKER}`],
  ["autre variable devant (TSX_TSCONFIG_PATH)", `TSX_TSCONFIG_PATH=docs/x.json ${WORKER}`],
  ["npm_config_node_options=… devant", `npm_config_node_options=--import=./docs/x.mjs ${WORKER}`],
  ["cross-env devant", `cross-env FOO=1 ${WORKER}`],
  ["options dans un autre ordre", "node --env-file-if-exists=.env.local --conditions=react-server --import tsx src/worker/index.ts"],
  ["--import tsx en premier", "node --import tsx --conditions=react-server --env-file-if-exists=.env.local src/worker/index.ts"],
  ["sans --conditions=react-server", "node --env-file-if-exists=.env.local --import tsx src/worker/index.ts"],
  ["--conditions=development au lieu de react-server", WORKER.replace("react-server", "development")],
  ["--conditions en deux mots", WORKER.replace("--conditions=react-server", "--conditions react-server")],
  ["-C react-server (forme courte)", WORKER.replace("--conditions=react-server", "-C react-server")],
  ["sans --env-file-if-exists", "node --conditions=react-server --import tsx src/worker/index.ts"],
  ["--env-file=.env.local au lieu de -if-exists", WORKER.replace("--env-file-if-exists=", "--env-file=")],
  ["--env-file-if-exists vers un autre fichier", WORKER.replace(".env.local", "docs/x.env")],
  ["deux --env-file-if-exists", WORKER.replace("--import", "--env-file-if-exists=docs/x.env --import")],
  ["option en plus (--inspect)", WORKER.replace("node ", "node --inspect ")],
  ["option en plus (--experimental-default-type=module)", WORKER.replace("node ", "node --experimental-default-type=module ")],
  ["option en plus (--preserve-symlinks)", WORKER.replace("node ", "node --preserve-symlinks ")],
  ["argument en plus après le fichier", `${WORKER} --force`],
  ["deuxième fichier après le fichier", `${WORKER} ./docs/x.mjs`],
  ["autre fichier lancé (scripts/backup.ts)", WORKER.replace("src/worker/index.ts", "scripts/backup.ts")],
  ["autre fichier lancé (docs/x.ts)", WORKER.replace("src/worker/index.ts", "docs/x.ts")],
  ["fichier préfixé par ./", WORKER.replace("src/worker/index.ts", "./src/worker/index.ts")],
  ["fichier en majuscules", WORKER.replace("src/worker/index.ts", "SRC/worker/index.ts")],
  ["node par son adresse (/usr/bin/node)", WORKER.replace("node ", "/usr/bin/node ")],
  ["node par un chemin relatif (./node)", WORKER.replace("node ", "./node ")],
  ["NODE en majuscules", WORKER.replace("node ", "NODE ")],
  ["« nodejs » au lieu de node", WORKER.replace("node ", "nodejs ")],
  ["npx node …", `npx ${WORKER}`],
  ["exec node …", `exec ${WORKER}`],
  ["nice node …", `nice ${WORKER}`],
  ["tsx node … (ancien exécutable devant)", `tsx ${WORKER}`],
  ["commande du backup dans worker", BACKUP],
  ["commande du restore dans worker", RESTORE],
];

describe("T104 QA — toute variante de la commande worker est refusée", () => {
  it.each(VARIANTES_WORKER)("worker : %s → refusé", (_label, commande) => {
    expect(commande).not.toBe(WORKER);
    const v = checkScripts({ worker: commande, backup: BACKUP, restore: RESTORE });
    expect(hooks(v, "worker").length, `worker devait être refusé : ${JSON.stringify(commande)}${show(v)}`).toBeGreaterThan(0);
    expect(hooks(v, "backup"), show(v)).toEqual([]);
    expect(hooks(v, "restore"), show(v)).toEqual([]);
  });

  it.each([
    ["backup : --import=tsx", "backup", BACKUP.replace("--import tsx", "--import=tsx")],
    ["backup : --import tsx/esm", "backup", BACKUP.replace("--import tsx", "--import tsx/esm")],
    ["backup : && derrière", "backup", `${BACKUP} && rm -rf /var/backups/tevee`],
    ["backup : NODE_OPTIONS devant", "backup", `NODE_OPTIONS=--require=./docs/x.cjs ${BACKUP}`],
    ["backup : autre fichier (scripts/restore.ts)", "backup", RESTORE],
    ["backup : tabulation", "backup", BACKUP.replace("--import tsx", "--import\ttsx")],
    ["restore : --import ./node_modules/tsx/…", "restore", RESTORE.replace("--import tsx", "--import ./node_modules/tsx/dist/esm/index.mjs")],
    ["restore : ; derrière", "restore", `${RESTORE}; node x.js`],
    ["restore : argument --force-postgres figé dans le script", "restore", `${RESTORE} --force-postgres`],
    ["restore : commande du worker", "restore", WORKER],
    ["restore : guillemets", "restore", RESTORE.replace("--import tsx", "--import 'tsx'")],
  ])("%s → refusé", (_label, name, commande) => {
    const scripts: Record<string, string> = { worker: WORKER, backup: BACKUP, restore: RESTORE, [name]: commande };
    const v = checkScripts(scripts);
    expect(hooks(v, name).length, `${name} devait être refusé : ${JSON.stringify(commande)}${show(v)}`).toBeGreaterThan(0);
  });
});

describe("T104 QA — la commande exacte sous un autre nom de script est refusée", () => {
  const AUTRES_NOMS: Array<[string, string]> = [
    ["preworker", WORKER],
    ["postworker", WORKER],
    ["prebackup", BACKUP],
    ["postbackup", BACKUP],
    ["prerestore", RESTORE],
    ["postrestore", RESTORE],
    ["preworker", `${DEBUT} --import ./docs/x.mjs src/worker/index.ts`],
    ["prebackup", "node --import ./docs/x.mjs scripts/x.mjs"],
    ["postrestore", "node -r ./docs/x.cjs scripts/x.cjs"],
    ["Worker", WORKER],
    ["WORKER", WORKER],
    ["worker ", WORKER],
    [" worker", WORKER],
    ["worker:dev", WORKER],
    ["backup:now", BACKUP],
    ["restore2", RESTORE],
    ["db:migrate", `${DEBUT} --import tsx scripts/db-migrate.ts`],
    ["db:seed", `${DEBUT} --import tsx scripts/seed.ts`],
    ["create-admin", `${DEBUT} --import tsx scripts/create-admin.ts`],
    ["mock:xibo", "node --import tsx mock-xibo/index.ts"],
    ["typecheck", WORKER],
    ["lint", BACKUP],
    ["check", RESTORE],
    ["e2e", `${DEBUT} --import tsx scripts/e2e-parcours.ts`],
    ["start", WORKER],
    ["toString", WORKER],
    ["constructor", WORKER],
    ["hasOwnProperty", WORKER],
    ["__proto__", WORKER],
    ["valueOf", BACKUP],
    ["lint", "NODE_OPTIONS=--max-old-space-size=4096 eslint"],
  ];
  it.each(AUTRES_NOMS)("script « %s » = %s → refusé", (name, commande) => {
    // __proto__ doit être une vraie clé du JSON (JSON.parse en fait une propriété propre).
    const json = `{"name":"fixture","type":"module","scripts":{"worker":${JSON.stringify(WORKER)},"backup":${JSON.stringify(BACKUP)},"restore":${JSON.stringify(RESTORE)},${JSON.stringify(name)}:${JSON.stringify(commande)}}}`;
    if (name === "worker " || name === " worker" || name === "Worker" || name === "WORKER") expect(name).not.toBe("worker");
    const v = checkRaw(json);
    expect(hooks(v, name).length, `« ${name} » devait être refusé${show(v)}`).toBeGreaterThan(0);
    for (const permis of ["worker", "backup", "restore"]) if (permis !== name) expect(hooks(v, permis), show(v)).toEqual([]);
  });

  it("clé « worker » en double dans le JSON : la dernière valeur compte (comme pour npm) — refusée si c'est un autre chargeur", () => {
    const json = `{"name":"fixture","scripts":{"worker":${JSON.stringify(WORKER)},"worker":${JSON.stringify(`${DEBUT} --import ./docs/x.mjs src/worker/index.ts`)}}}`;
    const v = checkRaw(json);
    expect(hooks(v, "worker").length, show(v)).toBeGreaterThan(0);
  });

  it.each([
    ["tableau", [WORKER]],
    ["objet", { command: WORKER }],
    ["null", null],
    ["nombre", 1],
  ])("worker qui n'est pas une chaîne (%s) → refusé", (_label, valeur) => {
    const v = checkScripts({ worker: valeur, backup: BACKUP, restore: RESTORE });
    expect(hooks(v, "worker").length, show(v)).toBeGreaterThan(0);
  });

  it("champ « exports » du package.json racine toujours refusé (sinon `--import tsx` pourrait se résoudre vers le dépôt lui-même si name = « tsx »)", () => {
    const v = checkRaw(JSON.stringify({ name: "tsx", type: "module", exports: "./docs/x.mjs", scripts: { worker: WORKER, backup: BACKUP, restore: RESTORE } }));
    expect(v.filter((x) => x.file === "package.json" && /champ « exports » interdit/.test(x.rule)).length, show(v)).toBeGreaterThan(0);
  });

  it("champ « imports » du package.json racine toujours refusé", () => {
    const v = checkRaw(JSON.stringify({ name: "fixture", imports: { "#tsx": "./docs/x.mjs" }, scripts: { worker: WORKER } }));
    expect(v.filter((x) => x.file === "package.json" && /champ « imports » interdit/.test(x.rule)).length, show(v)).toBeGreaterThan(0);
  });
});

// Défaut ANTÉRIEUR à T104 (même expression régulière depuis T06e, inchangée
// par T104), trouvé par la QA T104 : la règle cherche le texte « --import »,
// « NODE_OPTIONS »… dans la commande, mais `npm run` la passe à `sh`, qui
// recolle les morceaux entre guillemets et retire les barres obliques
// inverses. Vérifié à la main (npm run, Node 22) : les trois formes ci-dessous
// exécutent bien ./docs/x.mjs avant le programme. Laissé en `it.fails` : à
// corriger par un ticket dédié (par ex. refuser tout guillemet, `\` ou `$`
// dans un script qui lance node/env, ou découper la commande comme un shell).
describe("T104 QA — contournements par découpage shell (défaut antérieur, non corrigé ici)", () => {
  it.fails.each([
    ["worker : --im''port (guillemets vides au milieu)", "worker", `${DEBUT} --im''port ./docs/x.mjs src/worker/index.ts`],
    ["lint : node --im''port", "lint", "node --im''port ./docs/x.mjs node_modules/eslint/bin/eslint.js"],
    ["test : env NODE_OPT''IONS=--imp''ort=…", "test", "env NODE_OPT''IONS=--imp''ort=./docs/x.mjs vitest run"],
    ["typecheck : --imp\\ort=", "typecheck", "node --imp\\ort=./docs/x.mjs node_modules/typescript/bin/tsc"],
    ["backup : -''r", "backup", `${DEBUT} -''r ./docs/x.cjs scripts/backup.ts`],
  ])("%s → devrait être refusé", (_label, name, commande) => {
    const v = checkScripts({ [name]: commande });
    expect(hooks(v, name).length, show(v)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Cohérence du dépôt réel
// ---------------------------------------------------------------------------

interface PackageJson {
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  overrides?: unknown;
}
interface LockEntry {
  version?: string;
  resolved?: string;
  integrity?: string;
  dev?: boolean;
  devOptional?: boolean;
  optional?: boolean;
  link?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}
const lire = (rel: string) => fs.readFileSync(path.join(REPO, rel), "utf8");
const pkg = JSON.parse(lire("package.json")) as PackageJson;
const lock = JSON.parse(lire("package-lock.json")) as { lockfileVersion: number; packages: Record<string, LockEntry & Partial<PackageJson>> };

/** Résolution npm d'un paquet depuis l'entrée `from` du lock (dossiers node_modules remontés). */
function resoudre(from: string, nom: string): string | null {
  let base = from;
  for (;;) {
    const cle = `${base ? `${base}/` : ""}node_modules/${nom}`;
    if (lock.packages[cle]) return cle;
    if (!base) return null;
    const i = base.lastIndexOf("/node_modules/");
    base = i < 0 ? "" : base.slice(0, i);
  }
}

describe("T104 QA — package.json, lock et node_modules", () => {
  it("scripts worker, backup, restore = les trois commandes ; aucun autre script ne contient --import / -r / --loader / NODE_OPTIONS", () => {
    expect(pkg.scripts.worker).toBe(WORKER);
    expect(pkg.scripts.backup).toBe(BACKUP);
    expect(pkg.scripts.restore).toBe(RESTORE);
    for (const [nom, commande] of Object.entries(pkg.scripts)) {
      if (nom === "worker" || nom === "backup" || nom === "restore") continue;
      expect(commande, nom).not.toMatch(/NODE_OPTIONS|--import|--require|(^|\s)-r(\s|=|$)|--loader|--experimental-loader/i);
    }
  });

  it("aucun hook npm pre/post pour worker, backup, restore", () => {
    for (const nom of ["worker", "backup", "restore"]) {
      expect(Object.keys(pkg.scripts)).not.toContain(`pre${nom}`);
      expect(Object.keys(pkg.scripts)).not.toContain(`post${nom}`);
    }
  });

  it("les autres scripts tsx (db:migrate, db:seed, create-admin, mock:xibo) n'ont pas bougé", () => {
    expect(pkg.scripts["db:migrate"]).toBe("tsx --conditions=react-server --env-file-if-exists=.env.local scripts/db-migrate.ts");
    expect(pkg.scripts["db:seed"]).toBe("tsx --conditions=react-server scripts/seed.ts");
    expect(pkg.scripts["create-admin"]).toBe("tsx --conditions=react-server --env-file-if-exists=.env.local scripts/create-admin.ts");
    expect(pkg.scripts["mock:xibo"]).toBe("tsx mock-xibo/index.ts");
  });

  it("tsx dans dependencies seulement (ni devDependencies, ni optional, ni peer), même version qu'avant (^4.23.15)", () => {
    expect(pkg.dependencies.tsx).toBe("^4.23.15");
    expect(Object.keys(pkg.devDependencies)).not.toContain("tsx");
    expect(Object.keys(pkg.optionalDependencies ?? {})).not.toContain("tsx");
    expect(Object.keys(pkg.peerDependencies ?? {})).not.toContain("tsx");
    expect(pkg.overrides, "aucun « overrides » (il pourrait remplacer tsx)").toBeUndefined();
  });

  it("lock : la racine reprend exactement dependencies et devDependencies de package.json", () => {
    expect(lock.lockfileVersion).toBe(3);
    const racine = lock.packages[""]!;
    expect(racine.dependencies).toEqual(pkg.dependencies);
    expect(racine.devDependencies).toEqual(pkg.devDependencies);
  });

  it("lock : tsx vient du même registre que next, version qui respecte ^4.23.15, sans marque dev / devOptional", () => {
    const tsx = lock.packages["node_modules/tsx"]!;
    expect(tsx).toBeDefined();
    expect(tsx.version).toMatch(/^4\.(2[3-9]|[3-9]\d)\.\d+$/);
    // Même registre que les autres paquets du lock (celui de next), pas un fichier local ni un dépôt git.
    const registre = new URL(lock.packages["node_modules/next"]!.resolved!).origin;
    expect(new URL(tsx.resolved!).origin).toBe(registre);
    expect(new URL(tsx.resolved!).pathname).toBe(`/tsx/-/tsx-${tsx.version}.tgz`);
    expect(tsx.integrity).toMatch(/^sha512-/);
    expect(tsx.link).toBeUndefined();
    expect(tsx.dev).toBeUndefined();
    expect(tsx.devOptional).toBeUndefined();
  });

  it("lock : toute la descendance de tsx (esbuild, @esbuild/*, get-tsconfig…) est installée par « npm ci --omit=dev »", () => {
    const vus = new Set<string>();
    const pile = ["node_modules/tsx"];
    while (pile.length > 0) {
      const cle = pile.pop()!;
      if (vus.has(cle)) continue;
      vus.add(cle);
      const e = lock.packages[cle]!;
      expect(e.dev, `${cle} marqué dev`).toBeUndefined();
      // devOptional = installé seulement avec les dépendances de développement ou en optionnel de dev.
      expect(e.devOptional, `${cle} marqué devOptional`).toBeUndefined();
      const deps = { ...e.dependencies, ...e.optionalDependencies };
      for (const nom of Object.keys(deps)) {
        const cible = resoudre(cle, nom);
        if (cible === null) {
          expect(e.optionalDependencies?.[nom], `${cle} → ${nom} absent du lock`).toBeDefined();
          continue;
        }
        pile.push(cible);
      }
      for (const nom of Object.keys(e.peerDependencies ?? {})) {
        if (e.peerDependenciesMeta?.[nom]?.optional) continue;
        const cible = resoudre(cle, nom);
        if (cible) pile.push(cible);
      }
    }
    expect([...vus]).toContain("node_modules/esbuild");
  });

  it("node_modules : le tsx installé est celui du lock et `--import tsx` trouve son point d'entrée", () => {
    const installe = JSON.parse(lire("node_modules/tsx/package.json")) as { version: string; exports: Record<string, unknown> };
    expect(installe.version).toBe(lock.packages["node_modules/tsx"]!.version);
    const entree = installe.exports["."];
    const chemin = typeof entree === "string" ? entree : (entree as { import?: string; default?: string }).import ?? (entree as { default?: string }).default;
    expect(chemin, JSON.stringify(entree)).toBeTruthy();
    expect(fs.existsSync(path.join(REPO, "node_modules/tsx", chemin!))).toBe(true);
  });
});

describe("T104 QA — README, docs/installation.md, docs/decisions.md", () => {
  const readme = lire("README.md");
  const guide = lire("docs/installation.md");
  const decisions = lire("docs/decisions.md");
  const sansNpm = (commande: string) => `/usr/bin/${commande.replace("--env-file-if-exists=", "--env-file=")}`;

  it("installation.md : chaque ExecStart qui lance du TypeScript = la commande du script, sans npm, avec --env-file=.env.local", () => {
    const lignes = guide.match(/^ExecStart=.*$/gm) ?? [];
    const ts = lignes.filter((l) => /\.ts(\s|$)/.test(l));
    expect(ts.sort()).toEqual([`ExecStart=${sansNpm(BACKUP)}`, `ExecStart=${sansNpm(WORKER)}`].sort());
    for (const l of lignes) {
      expect(l, "service lancé par npm ou par l'exécutable tsx").not.toMatch(/\bnpm\b|\bnpx\b|\/tsx\b|ExecStart=\S*tsx\s/);
      expect(l).not.toMatch(/--import(?! tsx )/);
    }
  });

  it("installation.md : service du worker — KillMode=mixed, Restart=always, TimeoutStopSec, WorkingDirectory à la racine de l'app", () => {
    const debut = guide.indexOf(`ExecStart=${sansNpm(WORKER)}`);
    expect(debut).toBeGreaterThan(0);
    const bloc = guide.slice(guide.lastIndexOf("```", debut), guide.indexOf("```", debut));
    for (const ligne of ["WorkingDirectory=/srv/tevee/app", "Environment=NODE_ENV=production", "Restart=always", "KillMode=mixed", "TimeoutStopSec="]) {
      expect(bloc).toContain(ligne);
    }
  });

  it("installation.md : plus d'avertissement « --omit=dev, le worker ne démarrerait plus » ; le dépannage parle de « Cannot find package 'tsx' »", () => {
    expect(guide).not.toMatch(/omit=dev[^\n]*worker ne d[ée]marrerait/);
    expect(guide).not.toMatch(/installés avec `--omit=dev` : relancez/);
    expect(guide).toContain("Cannot find package 'tsx'");
  });

  it("README : commande en service = la commande du script, et jamais `tsx src/worker/index.ts` comme commande à lancer", () => {
    expect(readme).toContain("`node --conditions=react-server --import tsx src/worker/index.ts`");
    expect(readme).toContain("`node --conditions=react-server --env-file-if-exists=.env.local --import tsx …`");
    expect(readme).not.toMatch(/`(npx )?tsx (--conditions=react-server )?(--env-file\S* )?src\/worker\/index\.ts`/);
    expect(readme).not.toMatch(/jamais avec `npm ci --omit=dev`/);
    expect(readme).not.toMatch(/tsx`, qui est une dépendance de développement/);
  });

  it("decisions.md : section T104 qui note le passage de tsx dans dependencies et l'exception exacte", () => {
    const titre = /\n## \d{4}-\d{2}-\d{2} — T104 /.exec(decisions);
    expect(titre).not.toBeNull();
    const debut = titre!.index + 1;
    const fin = decisions.indexOf("\n## ", debut);
    const section = decisions.slice(debut, fin < 0 ? undefined : fin);
    expect(section).toContain("TSX_IMPORT_SCRIPTS");
    expect(section).toMatch(/dépendances de développement aux dépendances/);
  });
});
