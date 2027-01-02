/**
 * Verrou d'import par résolution réelle (T06d).
 *
 * Pour chaque fichier source du dépôt, on relève tous les modules chargés à
 * l'exécution (`import`, `export … from`, `import x = require()`, `import()`,
 * `require()`, `new URL(…, import.meta.url)` quel que soit l'appel autour), on les résout avec
 * TypeScript (mêmes options que `tsconfig.json`, donc l'alias `@/`), puis on
 * passe le chemin obtenu par `realpath` (liens symboliques neutralisés). Les
 * zones sont décidées sur ce chemin réel, jamais sur le texte de l'import :
 * échappements, antislashs, `//`, `/./`, `x/../`, relais par un autre dossier
 * ou lien symbolique aboutissent tous au même fichier réel.
 *
 * Chaque import est résolu avec plusieurs jeux de conditions (react-server,
 * node…) et chaque cible est contrôlée. Une cible dans le dépôt qui n'a pas été
 * parcourue (dossier généré, node_modules imbriqué…) est refusée.
 *
 * ESLint garde des règles équivalentes pour alerter dans l'éditeur, mais la
 * garantie, c'est ce contrôle (il ne lit aucun commentaire `eslint-disable`).
 * Voir docs/decisions.md (T06d).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";

export type Violation = {
  /** Fichier importateur, relatif à la racine (séparateurs `/`). */
  file: string;
  line: number;
  /** Cible réelle (relative à la racine si elle est dans le dépôt), ou ce qui a été lu. */
  target: string;
  rule: string;
};

export type BoundaryOptions = {
  /** Motifs `include` de Vitest (fichiers de test réellement exécutés). */
  testInclude: readonly string[];
  /** Utilitaires de test nommés un par un (en plus de `src/test-utils/**`). */
  testHelpers?: readonly string[];
  /** Modules intégrés de Node sans préfixe `node:` (`fs`, `path`…), fournis par l'appelant. */
  builtinModules?: readonly string[];
};

/**
 * Utilitaires de test existants, exemptés un par un (en plus de
 * `src/test-utils/**`). Un nouvel utilitaire s'ajoute ici, en revue de code.
 */
export const EXISTING_TEST_HELPERS = [
  "src/server/auth/test-fixtures.ts",
  "src/server/xibo/test-utils.ts",
  "src/worker/test-utils.ts",
] as const;

const CODE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
/** Pure déclaration TypeScript (`x.d.ts`), lue seulement si un import l'atteint. */
const DECLARATION_FILE = /\.d\.(ts|mts|cts)$/;
/**
 * Extensions non-code connues : ces fichiers ne peuvent rien relayer (aucun
 * import). Un import qui atteint un fichier qui n'est ni du code analysé ni
 * l'un de ceux-ci (sans extension, extension inconnue) est refusé : un bundler
 * pourrait le charger comme du code. Un fichier que rien n'importe ne fait
 * jamais échouer le contrôle.
 */
const ASSET_FILE =
  /\.(css|scss|sass|less|png|jpe?g|gif|webp|avif|heic|heif|svg|ico|bmp|woff2?|ttf|otf|eot|json|md|txt|html|xml|webmanifest|sql|ya?ml|mp4|m4v|mov|webm|mp3|m4a|aac|wav|ogg|flac|vtt|pdf|csv|map|zip|gz)$/i;
/** Dossiers générés (voir .gitignore), non parcourus à la racine : une cible dedans est refusée. */
const SKIPPED_AT_ROOT = new Set([
  ".git",
  "node_modules",
  ".next",
  "out",
  "dist",
  "build",
  "coverage",
  "playwright-report",
  "test-results",
  ".pglite",
  ".storage",
]);

// ---------------------------------------------------------------------------
// Zones (chemins relatifs à la racine, séparateurs « / »)
// ---------------------------------------------------------------------------

/** Next publie ces fichiers comme des routes : jamais des tests, quel que soit leur nom. */
function isRouteTree(rel: string): boolean {
  return /^(src\/)?(app|pages)\//.test(rel);
}

/** Fichier exempté des frontières (test réellement exécuté ou utilitaire de test). */
export function isTestFile(rel: string, options: BoundaryOptions): boolean {
  if (isRouteTree(rel)) return false;
  if (rel.startsWith("src/test-utils/")) return true;
  if ((options.testHelpers ?? EXISTING_TEST_HELPERS).includes(rel)) return true;
  return options.testInclude.some((glob) => path.posix.matchesGlob(rel, glob));
}

/** Fichier qui ressemble à un test : jamais importable par le code de l'application. */
function looksLikeTestFile(rel: string, options: BoundaryOptions): boolean {
  if (isTestFile(rel, options)) return true;
  const base = path.posix.basename(rel);
  return /\.test(\.|$)/i.test(base) || /(^|\/)(test-utils|test-fixtures)/i.test(rel);
}

function isRootFile(rel: string): boolean {
  return !rel.includes("/");
}

function isIndexFile(rel: string): boolean {
  return /^index\./.test(path.posix.basename(rel));
}

const under = (rel: string, dir: string) => rel.startsWith(`${dir}/`);

function isEntryPoint(rel: string): boolean {
  return ["scripts", "mock-xibo", "e2e"].some((d) => under(rel, d)) || isRootFile(rel);
}

type Family = {
  rule: string;
  /** La cible réelle appartient-elle à cette famille ? (`rel` = null si hors du dépôt) */
  matches: (rel: string | null, abs: string) => boolean;
  /** Le fichier importateur (pas un test) a-t-il le droit de l'atteindre ? */
  allowedFrom: (importer: string) => boolean;
};

/**
 * Fichiers racine qui ont droit à la base brute (T06e). Aucun aujourd'hui :
 * `drizzle.config.ts` ne fait que nommer le schéma et le dossier de sortie.
 * Les autres fichiers racine (configurations d'outils) n'en ont pas besoin.
 */
export const ROOT_FILES_WITH_RAW_DATABASE: readonly string[] = [];

/**
 * Exceptions EXACTES (fichier importateur → cible réelle), une par ligne, avec
 * leur raison (voir docs/decisions.md, T06f, « Intégration de develop »). À
 * relire par un humain (Mehdi) ; ne jamais y mettre un dossier ni un motif.
 *
 * Tests Vitest de T05b rangés sous src/app/ (donc contrôlés comme du code,
 * T06d) qui démarrent le Xibo simulé : ce ne sont pas des fichiers de route
 * de Next (nom en `.test.tsx`), aucun code de l'application ne peut les
 * importer (règle « fichier de test »), et mock-xibo/server.ts n'a pas accès
 * à la base.
 */
export const EXACT_IMPORT_EXCEPTIONS: readonly { from: string; to: string }[] = [
  { from: "src/app/ecrans.test.tsx", to: "mock-xibo/server.ts" },
  { from: "src/app/ecrans.qa.test.tsx", to: "mock-xibo/server.ts" },
  { from: "src/app/ecrans-tour2.qa.test.tsx", to: "mock-xibo/server.ts" },
  { from: "src/app/ecrans-tour3.qa.test.tsx", to: "mock-xibo/server.ts" },
];

const FAMILIES: Family[] = [
  {
    rule:
      "base brute (db/unsafe-system, db/client, db/process-singleton, pilotes) : réservée à src/server/db, src/server/auth, src/worker, scripts/, mock-xibo/, aux fichiers racine de ROOT_FILES_WITH_RAW_DATABASE et aux tests",
    matches: (rel, abs) => {
      const p = abs.split(path.sep).join("/");
      return (
        (rel !== null && /^src\/server\/db\/(unsafe-system|client|process-singleton)(\.|\/|$)/.test(rel)) ||
        /\/node_modules\/(postgres|@electric-sql\/pglite)(\/|$)/.test(p) ||
        /\/node_modules\/drizzle-orm\/(pglite|postgres-js)(\/|$)/.test(p) ||
        /\/node_modules\/drizzle-orm\/[^/]+\/migrator/.test(p)
      );
    },
    allowedFrom: (f) =>
      ["src/server/db", "src/server/auth", "src/worker", "scripts", "mock-xibo"].some((d) => under(f, d)) ||
      ROOT_FILES_WITH_RAW_DATABASE.includes(f),
  },
  {
    rule:
      "module interne de la garde (src/server/auth/internal) : réservé à src/server/auth, src/server/screens et src/worker (sauf fichiers index.*) et aux tests",
    matches: (rel) => rel !== null && /^src\/server\/auth\/internal/.test(rel),
    allowedFrom: (f) =>
      under(f, "src/server/auth") ||
      ((under(f, "src/server/screens") || under(f, "src/worker")) && !isIndexFile(f)),
  },
  {
    rule: "dépôts de la garde (src/server/auth/repositories) : réservés à src/server/auth et aux tests",
    matches: (rel) => rel !== null && /^src\/server\/auth\/repositories/.test(rel),
    allowedFrom: (f) => under(f, "src/server/auth"),
  },
  {
    // scripts/ et mock-xibo/ ont droit à la base brute (et les fichiers
    // racine peuvent importer scripts/) : importés depuis un autre dossier
    // (src/, lib/…), ils la relaieraient.
    rule:
      "point d'entrée hors application (scripts/, mock-xibo/, e2e/, fichiers racine) : importable seulement depuis scripts/, mock-xibo/, e2e/, les fichiers racine et les tests (relais)",
    matches: (rel) => rel !== null && isEntryPoint(rel),
    allowedFrom: (f) => isEntryPoint(f),
  },
];

/**
 * Modules qui chargent du code sans import visible : `createRequire` et
 * `Module._load` (`module`), `vm`, et les chargeurs TypeScript à la volée
 * (`jiti`, `tsx/esm/api`, `ts-node`…). Sous-chemins compris.
 */
const FORBIDDEN_MODULES = /^(node:)?(module|vm)$|^(jiti|tsx|ts-node|esbuild-register|@swc\/register)(\/|$)/;

// ---------------------------------------------------------------------------
// Lecture des fichiers
// ---------------------------------------------------------------------------

type Listing = {
  /** Tous les fichiers parcourus (toutes extensions), chemins relatifs. */
  all: Set<string>;
  /** Fichiers de code à analyser (hors pures déclarations `.d.ts`). */
  files: string[];
  /** Problèmes trouvés pendant le parcours (liens, node_modules ou package.json imbriqués…). */
  problems: Violation[];
};

const SYMLINK_RULE = "lien symbolique vers un dossier ou un fichier de code : interdit (il masquerait le vrai chemin d'un module)";

/** Fichiers connus de git (suivis + non suivis non ignorés), ou rien hors d'un dépôt git. */
function gitFiles(root: string): string[] {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

/** Champs interdits dans le package.json racine, avec la raison affichée. */
const ROOT_PACKAGE_FORBIDDEN_FIELDS = [
  ["imports", "ses conditions ne sont pas toutes contrôlables par le verrou"],
  ["exports", "ses conditions ne sont pas toutes contrôlables par le verrou"],
  ["browser", "il remplace des fichiers dans le code envoyé au navigateur, sans que TypeScript le sache"],
  ["babel", "ses plugins peuvent réécrire les imports pendant la compilation"],
  ["postcss", "configuration PostCSS hors liste blanche"],
] as const;

/**
 * Parcourt le dépôt (dossiers générés exceptés) et y ajoute tout ce que git
 * connaît. Contrôle au passage les entrées qui ne doivent pas exister.
 */
export function listSourceFiles(root: string): Listing {
  const all = new Set<string>();
  const problems: Violation[] = [];
  const problem = (file: string, target: string, rule: string) => problems.push({ file, line: 0, target, rule });

  const visitFile = (rel: string) => {
    if (all.has(rel)) return;
    const abs = path.join(root, rel);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(abs);
    } catch {
      return; // supprimé du disque mais encore connu de git
    }
    const parts = rel.split("/");
    if (parts.slice(0, -1).includes("node_modules")) return; // signalé au niveau du dossier
    if (lst.isSymbolicLink()) {
      const real = realpath(abs);
      const isDir = real !== null && fs.statSync(real).isDirectory();
      if (isDir || CODE_FILE.test(rel) || (real !== null && CODE_FILE.test(real)) || real === null) {
        problem(rel, real ? relOrAbs(root, real).label : "(cible absente)", SYMLINK_RULE);
      }
      if (!isDir) all.add(rel);
      return;
    }
    if (!lst.isFile()) return;
    all.add(rel);
  };

  const walk = (dir: string, rel: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (!rel && SKIPPED_AT_ROOT.has(entry.name)) continue;
      if (entry.name === "node_modules") {
        problem(childRel, childRel, "node_modules imbriqué : interdit (paquets locaux non contrôlés)");
        continue;
      }
      if (entry.isDirectory()) walk(path.join(dir, entry.name), childRel);
      else visitFile(childRel);
    }
  };
  walk(root, "");
  for (const rel of gitFiles(root)) {
    const parts = rel.split("/");
    if (parts[0] === "node_modules" || parts[0] === ".git") continue;
    const nested = parts.indexOf("node_modules");
    if (nested > 0) {
      const dir = parts.slice(0, nested + 1).join("/");
      if (!problems.some((p) => p.file === dir)) problem(dir, dir, "node_modules imbriqué : interdit (paquets locaux non contrôlés)");
      continue;
    }
    visitFile(rel);
  }
  const files = [...all].filter((f) => CODE_FILE.test(f) && !DECLARATION_FILE.test(f)).sort();
  // package.json imbriqué : ses champs `imports`, `exports`, `type` changent la
  // résolution des fichiers de son dossier. Refusé dès que ce dossier (sous-
  // dossiers compris) contient du code ; permis ailleurs (ex. .github/).
  for (const rel of [...all].sort()) {
    if (!/(^|\/)package\.json$/.test(rel) || !rel.includes("/")) continue;
    const scope = rel.slice(0, -"package.json".length);
    if (rel.startsWith("src/")) {
      // T06f : sous src/, aucun package.json, même sans code à côté (un dossier
      // `theme.css/` avec un package.json « style » est résolu par Tailwind).
      problem(rel, rel, "package.json imbriqué sous src/ : interdit (il change la résolution des modules et des @import CSS)");
    } else if (files.some((f) => f.startsWith(scope))) {
      problem(rel, rel, "package.json imbriqué dans un dossier de code : interdit (ses champs imports / exports / type changent la résolution des modules)");
    }
  }
  // package.json racine : pas de champ `imports` ni `exports` (leurs conditions
  // — production, module, development… — ne sont pas toutes connues du
  // verrou), ni `browser` (remplacement de fichiers côté navigateur), ni
  // `babel` / `postcss` (configuration de compilation hors liste blanche).
  const rootPackage = path.join(root, "package.json");
  if (fs.existsSync(rootPackage)) {
    let pkg: unknown;
    try {
      pkg = JSON.parse(fs.readFileSync(rootPackage, "utf8"));
    } catch {
      problem("package.json", "package.json", "package.json racine illisible");
    }
    for (const [field, why] of ROOT_PACKAGE_FORBIDDEN_FIELDS) {
      if (pkg && typeof pkg === "object" && field in pkg) {
        problem("package.json", `"${field}"`, `champ « ${field} » interdit dans le package.json racine (${why})`);
      }
    }
  }
  problems.push(...checkNextConfig(root));
  return { all, files, problems };
}

/**
 * Clés de next.config qui changent la résolution des modules sans que
 * TypeScript le sache (alias, conditions, extensions, configuration webpack).
 */
const FORBIDDEN_NEXT_CONFIG_KEYS = new Set(["resolveAlias", "webpack", "conditionNames", "resolveExtensions", "turbo"]);

/** Contrôle de next.config.* à la racine : aucune clé qui détourne la résolution. */
export function checkNextConfig(root: string): Violation[] {
  const violations: Violation[] = [];
  for (const name of fs.readdirSync(root).sort()) {
    if (!NEXT_CONFIG_FILE.test(name)) continue;
    if (!isFileOrLinkToFile(path.join(root, name))) continue; // refusé par checkBuildConfig (T212)
    const sf = ts.createSourceFile(name, fs.readFileSync(path.join(root, name), "utf8"), ts.ScriptTarget.Latest, true, scriptKind(name));
    const visit = (node: ts.Node): void => {
      let key: string | undefined;
      if (
        ts.isPropertyAssignment(node) ||
        ts.isShorthandPropertyAssignment(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isPropertySignature(node)
      ) {
        key = keyText(node.name);
      } else if (ts.isPropertyAccessExpression(node)) {
        key = node.name.text;
      } else if (ts.isElementAccessExpression(node) && isFixedString(node.argumentExpression)) {
        key = node.argumentExpression.text;
      } else if (ts.isBindingElement(node)) {
        key = keyText(node.propertyName ?? node.name);
      }
      if (key !== undefined && FORBIDDEN_NEXT_CONFIG_KEYS.has(key)) {
        violations.push({
          file: name,
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          target: key,
          rule: `clé « ${key} » interdite dans next.config (alias, conditions ou extensions de résolution invisibles pour le verrou)`,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Configuration de compilation : liste blanche exacte (T06e)
// ---------------------------------------------------------------------------
//
// next.config, PostCSS, Babel, tsconfig et package.json changent la façon dont
// Next compile et résout les modules (alias, chargeurs, conditions…) sans que
// TypeScript le sache. Au lieu de chercher des clés dangereuses dans le texte,
// on compare leur valeur réelle à une liste blanche exacte. Pour la changer :
// faire relire le nouveau fichier par un humain (Mehdi), puis recopier ici la
// nouvelle valeur. Voir docs/decisions.md (T06e).

/**
 * next.config autorisé, à l'identique (objet exporté, phases build et dev).
 * `poweredByHeader: false` : seule exception ajoutée à T06e (T113, décision de
 * Mehdi du 2026-12-25) ; exacte comme le reste, donc `true`, une autre valeur
 * ou la clé absente sont refusés.
 */
export const NEXT_CONFIG_WHITELIST = {
  serverExternalPackages: ["@electric-sql/pglite"],
  poweredByHeader: false,
  turbopack: { rules: { "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" } } },
};
/** `compilerOptions.paths` autorisé dans tsconfig.json ; `moduleSuffixes` et `rootDirs` absents. */
export const TSCONFIG_PATHS_WHITELIST = { "@/*": ["./src/*"] };
/** Scripts de package.json lus par Next, à l'identique s'ils existent. */
export const PACKAGE_SCRIPTS_WHITELIST: Readonly<Record<string, string>> = {
  build: "next build",
  dev: "next dev",
  start: "next start",
};

/**
 * Seule exception à l'interdiction des crochets de chargement dans un script
 * de package.json (T104, décision de Mehdi du 2026-12-24) : ces trois scripts
 * lancent Node directement avec le chargeur `tsx` (`--import tsx`, un seul
 * processus, l'arrêt propre du worker n'est plus coupé par le relais de
 * l'exécutable `tsx`). Comparaison de la commande ENTIÈRE, caractère pour
 * caractère : `--import=tsx`, `--import tsx/esm`, un deuxième `--import`, un
 * autre fichier, `NODE_OPTIONS`, `&&`… restent refusés. Aucun autre script
 * n'en profite.
 */
export const TSX_IMPORT_SCRIPTS: Readonly<Record<string, string>> = {
  worker: "node --conditions=react-server --env-file-if-exists=.env.local --import tsx src/worker/index.ts",
  backup: "node --conditions=react-server --env-file-if-exists=.env.local --import tsx scripts/backup.ts",
  restore: "node --conditions=react-server --env-file-if-exists=.env.local --import tsx scripts/restore.ts",
};

const HUMAN_REVIEW = "à relire par un humain, puis mettre à jour la liste blanche dans import-boundaries.ts";
const NEXT_CONFIG_CHANGED = `next.config modifié : ${HUMAN_REVIEW} (NEXT_CONFIG_WHITELIST ; voir docs/decisions.md, T06e)`;
const FUNCTION_SETTING =
  "réglage sous forme de fonction (headers, redirects, rewrites, webpack…) : jamais accepté dans next.config — passer par src/proxy.ts, ou faire évoluer le verrou par une décision";
const POSTCSS_FORBIDDEN =
  "configuration PostCSS interdite (le dépôt n'en a pas : Tailwind passe par turbopack.rules ; ses plugins exécutent du code pendant la compilation) — en ajouter une demande une décision (docs/decisions.md, T06e)";
const TSCONFIG_CHANGED = `tsconfig.json modifié (paths, moduleSuffixes ou rootDirs) : ${HUMAN_REVIEW}`;
const BABEL_FORBIDDEN = "configuration Babel interdite (ses plugins peuvent réécrire les imports pendant la compilation)";
const NESTED_NEXT_CONFIG = "next.config hors de la racine interdit (`next build dossier/` le chargerait sans contrôle)";
const ENV_FILE =
  "fichier .env* suivi par git (ou dépôt sans git) : interdit, sauf .env.example — Next lit ces fichiers avant next.config (les .env.local ignorés par git restent permis)";
const ENV_SYMLINK =
  "lien symbolique vers un fichier .env* (.env, .env.local, .env.production…) suivi par git (ou dépôt sans git) : interdit, que la cible existe ou non — un script pourrait écrire par ce lien le fichier de réglages de l'exploitant, lu ensuite par --env-file-if-exists=.env.local (voir docs/decisions.md, T206)";
/** Variables internes de Next (ex. configuration entière remplacée) ; écrit en deux morceaux pour ne pas se signaler lui-même. */
const NEXT_PRIVATE = ["__NEXT", "PRIVATE_"].join("_");
const NEXT_PRIVATE_RULE = `variable interne ${NEXT_PRIVATE}… interdite dans le dépôt (Next la lit à la place de next.config)`;
const NPMRC = "fichier .npmrc interdit (node-options et autres réglages npm s'appliquent à npm run build et npm run check)";
const PACKAGE_MANAGER_FILES = new Set([".yarnrc", ".yarnrc.yml", "bunfig.toml", ".pnpmfile.cjs"]);
const PACKAGE_MANAGER_RC =
  "configuration de gestionnaire de paquets interdite (.yarnrc, .yarnrc.yml, bunfig.toml, .pnpmfile.cjs : options de Node, crochets d'installation)";
const CSS_IMPORT_NOT_CSS = "@import local vers un fichier qui n'est pas du .css : interdit (Tailwind l'inclurait sans contrôle)";
const CSS_IMPORT_OUTSIDE = "@import local hors du dépôt : interdit";
const CSS_IMPORT_NOT_FILE =
  "@import local dont la cible n'est pas un fichier .css ordinaire (dossier, lien symbolique ou absent) : interdit (Tailwind résout un dossier par son package.json)";
const ROOT_SPECIAL =
  "fichier spécial de Next à la racine (instrumentation, middleware, proxy, app/, pages/) : interdit — il remplacerait celui de src/ ; ces fichiers vivent dans src/";
const SCRIPT_CHANGED = `script de package.json hors liste blanche (build, dev, start lancent Next) : ${HUMAN_REVIEW} (PACKAGE_SCRIPTS_WHITELIST)`;
const SCRIPT_HOOK =
  "NODE_OPTIONS, --require, -r, --import ou --loader dans un script de package.json : interdit (code exécuté avant Next ou les tests ; de même --test-reporter, et les fichiers de réglages --env-file, --env-file-if-exists, --experimental-config-file, --experimental-default-config-file et --userconfig, qui peuvent contenir NODE_OPTIONS ou node-options ; de même --globalconfig de npm et les variables npm_config_userconfig et npm_config_globalconfig, en toute casse) — seules exceptions : la commande exacte de TSX_IMPORT_SCRIPTS pour worker, backup et restore (`node … --import tsx <fichier>`), le mot exact `--env-file-if-exists=.env.local` (sans autre mention de .env.local, ni cd, pushd, env -C ou env --chdir, dans le même script), et `-r` dans une commande qui commence par rm, cp ou grep (voir docs/decisions.md, T158)";
const SCRIPT_SHELL =
  "caractère interdit dans un script de package.json (guillemets ' \", barre oblique inverse \\, $, `, jokers * ? [ ], accolades { }, ou tout caractère hors ASCII imprimable : tabulation, retour à la ligne, espace insécable…) : npm passe la commande au shell, qui s'en sert pour recoller ou fabriquer un mot (`--im''port` devient `--import`) — écrire la commande en mots simples séparés par des espaces (voir docs/decisions.md, T110)";
const CSS_DIRECTIVE = "@plugin / @config dans un fichier CSS : interdit (Tailwind exécute ces modules JavaScript pendant la compilation)";
const DATA_ONLY =
  "un fichier de configuration doit rester une simple déclaration de données (import type, const, littéraux, export default) : pas d'import à l'exécution, d'appel, de clé calculée, d'étalement « ... », de variable d'environnement, de clé ou d'export nommé « __esModule » ou « default »";

/**
 * Fichiers qui ressemblent à une configuration de Next, insensible à la casse
 * (sous macOS/Windows, Next charge aussi `Next.config.ts`) : tous sont soumis à
 * `checkDataOnly` et à l'évaluation, même ceux que Next ne lit pas.
 */
const NEXT_CONFIG_FILE = /^next\.config\.(ts|mts|cts|js|mjs|cjs)$/i;
/**
 * Noms que Next cherche réellement à la racine, à la casse près (T162). Relevé
 * dans le Next installé (16.4.6) : constante `CONFIG_FILES` de
 * `node_modules/next/dist/shared/lib/constants.js`, lue par `loadConfig`
 * (`node_modules/next/dist/server/config.js`, recherche `find-up` dans cet
 * ordre : le premier trouvé est chargé). `next.config.mts` n'y figure que si
 * Node sait lire TypeScript (`process.features.typescript`, même condition que
 * Next). `.cjs`, `.cts` et les autres variantes ne sont jamais chargés (Next
 * s'arrête avec « not supported » s'il ne trouve qu'eux). Comparé au code de
 * Next installé par `build-config.t162.test.ts`. Sert à refuser plusieurs
 * fichiers lus par Next à la racine.
 */
export const NEXT_CONFIG_LOADED_NAMES: readonly string[] = [
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  ...(process.features.typescript ? ["next.config.mts"] : []),
];
const NEXT_CONFIG_SEVERAL = `plusieurs fichiers de configuration lus par Next à la racine : Next n'en charge qu'un (le premier trouvé dans l'ordre ${NEXT_CONFIG_LOADED_NAMES.join(", ")}) — n'en garder qu'un, next.config.ts (T162)`;
const nextConfigNotFile = (name: string) =>
  `${name} n'est pas un fichier ordinaire (dossier, lien vers un dossier, lien cassé…) : Next ne peut pas le lire comme configuration — le supprimer ou le renommer (T212)`;

/**
 * Fichier, ou lien qui mène à un fichier (T212). Même test que la recherche de
 * Next (`find-up` de `loadConfig` : `stat`, qui suit les liens, puis
 * `isFile()`) : un dossier, un lien vers un dossier, un lien cassé ou un tube
 * ne sont jamais chargés par Next, et le verrou ne les lit pas.
 */
function isFileOrLinkToFile(abs: string): boolean {
  try {
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
}
const POSTCSS_CONFIG_FILE = /^\.?postcss(rc|\.config)(\.[a-z]+)?$/i;
const ROOT_SPECIAL_FILE = /^(instrumentation(-client)?|middleware|proxy)\.[a-z]+$/i;
const STYLE_FILE = /\.(css|scss|sass|less)$/i;
const BABEL_CONFIG_FILE = /^(\.babelrc|babel\.config)(\.[a-z]+)?$/i;
/** Phases avec lesquelles Next appelle une configuration exportée sous forme de fonction. */
const NEXT_PHASES = [
  { phase: "phase-production-build", nodeEnv: "production", label: "build" },
  { phase: "phase-development-server", nodeEnv: "development", label: "dev" },
] as const;

/**
 * Clés refusées partout dans les données d'un fichier de configuration (T113) :
 * l'évaluateur du verrou déballe `.default` d'un objet `__esModule`, le
 * chargeur de Next ne le fait pas toujours (selon l'extension et le type du
 * paquet). Sans ces clés, les deux lisent forcément le même objet. Refusées
 * aussi comme nom d'un export écrit à part (`export const __esModule`, T162).
 */
const MODULE_WRAPPER_KEYS = new Set(["__esModule", "default"]);

/**
 * Contrôle « données seulement » d'un fichier de configuration JS/TS : sans
 * appel, import à l'exécution, accès à `process`… la valeur évaluée ne peut
 * pas dépendre de qui l'évalue (le verrou ou `next build`).
 */
export function checkDataOnly(rel: string, source: string): Violation[] {
  const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, scriptKind(rel));
  const consts = new Set<string>();
  const violations: Violation[] = [];
  const refuse = (node: ts.Node) => {
    const text = node.getText(sf).replace(/\s+/g, " ");
    violations.push({
      file: rel,
      line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      target: text.length > 60 ? `${text.slice(0, 57)}...` : text,
      rule: DATA_ONLY,
    });
  };
  const unwrap = (e: ts.Expression): ts.Expression => {
    let n = e;
    while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n)) {
      n = n.expression;
    }
    return n;
  };
  /** Premier nœud qui n'est pas une donnée littérale, ou null. */
  const nonData = (e: ts.Expression): ts.Node | null => {
    const n = unwrap(e);
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isNumericLiteral(n)) return null;
    if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(n.kind)) return null;
    if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(n.operand)) return null;
    if (ts.isIdentifier(n)) return consts.has(n.text) ? null : n;
    if (ts.isArrayLiteralExpression(n)) {
      for (const el of n.elements) {
        if (ts.isSpreadElement(el)) return el;
        const bad = nonData(el);
        if (bad) return bad;
      }
      return null;
    }
    if (ts.isObjectLiteralExpression(n)) {
      for (const p of n.properties) {
        // T113 : `__esModule` / `default` dans les données feraient lire au
        // verrou (qui déballe `.default`) un autre objet que celui de Next.
        if (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && MODULE_WRAPPER_KEYS.has(p.name.text)) return p;
        if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name))) {
          const bad = nonData(p.initializer);
          if (bad) return bad;
        } else if (!(ts.isShorthandPropertyAssignment(p) && !p.objectAssignmentInitializer && consts.has(p.name.text))) {
          return p;
        }
      }
      return null;
    }
    return n;
  };
  /** Valeur exportée : donnée, ou fonction (`(phase) => ({…})`) qui renvoie une donnée. */
  const nonExportable = (e: ts.Expression): ts.Node | null => {
    const n = unwrap(e);
    if (!ts.isArrowFunction(n) && !ts.isFunctionExpression(n)) return nonData(n);
    return nonFunction(n);
  };
  const nonFunction = (fn: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration): ts.Node | null => {
    if (fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) || fn.asteriskToken) return fn;
    for (const p of fn.parameters) {
      if (!ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken || consts.has(p.name.text)) return p;
    }
    const body = fn.body;
    if (!body) return fn;
    if (!ts.isBlock(body)) return nonData(body);
    const [only] = body.statements;
    if (body.statements.length !== 1 || !only || !ts.isReturnStatement(only) || !only.expression) return body;
    return nonData(only.expression);
  };
  const isModuleExports = (e: ts.Expression) =>
    ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "module" && e.name.text === "exports";

  for (const st of sf.statements) {
    let bad: ts.Node | null = null;
    if (ts.isImportDeclaration(st)) {
      bad = st.importClause?.isTypeOnly ? null : st;
    } else if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isEmptyStatement(st)) {
      bad = null;
    } else if (ts.isVariableStatement(st)) {
      if (!(st.declarationList.flags & ts.NodeFlags.Const) || st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) {
        bad = st;
      } else {
        const exported = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
        for (const d of st.declarationList.declarations) {
          // T162 : `export const __esModule = true` fait du module entier un
          // objet `__esModule` (même raison que MODULE_WRAPPER_KEYS).
          if (exported && ts.isIdentifier(d.name) && MODULE_WRAPPER_KEYS.has(d.name.text)) bad ??= d;
          else if (!ts.isIdentifier(d.name) || !d.initializer) bad ??= d;
          else bad ??= nonData(d.initializer);
          if (ts.isIdentifier(d.name)) consts.add(d.name.text);
        }
      }
    } else if (ts.isExportAssignment(st)) {
      bad = nonExportable(st.expression);
    } else if (ts.isFunctionDeclaration(st)) {
      const isDefault = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      bad = isDefault ? nonFunction(st) : st;
    } else if (ts.isExpressionStatement(st)) {
      const e = st.expression;
      if (ts.isStringLiteral(e)) bad = null; // directive "use strict"
      else if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken && isModuleExports(e.left)) {
        bad = nonExportable(e.right);
      } else bad = st;
    } else {
      bad = st;
    }
    if (bad) refuse(bad);
  }
  return violations;
}

/**
 * Script lancé dans un processus Node séparé (avec `tsx`) : charge le fichier
 * de configuration comme Next, appelle la fonction exportée avec la phase,
 * attend la promesse, puis décrit la valeur en JSON. Fonctions, accesseurs,
 * Proxy, classes, symboles et prototypes modifiés apparaissent comme des
 * marqueurs `{ "$": … }`, jamais égaux à la liste blanche. Le résultat est
 * préfixé par un jeton tiré avant le chargement.
 *
 * IMPORTANT : la forme « données seulement » (checkDataOnly) est la garantie ;
 * l'évaluateur seul n'est pas fiable face à du code hostile (une configuration
 * qui exécute du code peut remplacer `Array.prototype.map`, `JSON.stringify`…
 * et fausser la description). Ne jamais assouplir checkDataOnly. L'évaluation
 * sert à donner la valeur exacte et le chemin qui diffère, et à refuser une
 * valeur différente quand la forme est correcte.
 */
const CONFIG_EVALUATOR = `
import { randomUUID } from "node:crypto";
import { types } from "node:util";
const nonce = randomUUID();
const write = process.stdout.write.bind(process.stdout);
const { ownKeys } = Reflect;
const { getOwnPropertyDescriptor: gopd, getPrototypeOf, prototype: objectProto, fromEntries } = Object;
const { isArray, prototype: arrayProto } = Array;
const { isProxy } = types;
const stringify = JSON.stringify;
const protoKeys = (p) => ownKeys(p).map(String).sort().join(",");
const before = [protoKeys(objectProto), protoKeys(arrayProto)].join("|");
write(nonce + "\\n");
const [url, phase] = process.argv.slice(1);
const seen = new Set();
function describe(x) {
  if (x === null || typeof x === "string" || typeof x === "boolean") return x;
  if (typeof x === "number") return Number.isFinite(x) ? x : { $: String(x) };
  if (typeof x === "undefined") return { $: "undefined" };
  if (typeof x === "function") return { $: "fonction" };
  if (typeof x !== "object") return { $: typeof x };
  if (isProxy(x)) return { $: "Proxy" };
  if (seen.has(x)) return { $: "référence circulaire" };
  seen.add(x);
  try {
    const proto = getPrototypeOf(x);
    const keys = ownKeys(x);
    const value = (k) => { const d = gopd(x, k); return d && "value" in d ? describe(d.value) : { $: "accesseur" }; };
    if (isArray(x)) {
      if (proto !== arrayProto) return { $: "tableau dérivé" };
      const items = keys.filter((k) => k !== "length");
      if (items.some((k) => typeof k !== "string" || String(Number(k)) !== k)) return { $: "tableau avec propriétés" };
      if (items.length !== x.length) return { $: "tableau à trous" };
      return items.map(value);
    }
    if (proto !== objectProto && proto !== null) return { $: "objet non simple" };
    return fromEntries(keys.map((k) => typeof k === "symbol" ? ["$symbole", { $: "symbole" }] : [k, value(k)]));
  } finally {
    seen.delete(x);
  }
}
let result;
try {
  const ns = await import(url);
  let config = ns.default;
  if (config && typeof config === "object" && !isProxy(config) && gopd(config, "__esModule")?.value === true) config = config.default;
  if (phase && typeof config === "function") config = config(phase, { defaultConfig: {} });
  config = await config;
  result = describe(config);
  if ([protoKeys(objectProto), protoKeys(arrayProto)].join("|") !== before) result = { $: "prototype Object/Array modifié" };
} catch (error) {
  result = { $: "erreur", message: String(error && error.message || error).slice(0, 200) };
}
write(nonce + " " + stringify(result) + "\\n");
`;

/**
 * Chargeur TypeScript `tsx` (dépendance de développement du dépôt qui contient
 * ce fichier), trouvé par son point d'entrée public (`exports["."]`).
 */
function tsxLoader(): string | null {
  const dir = path.resolve(import.meta.dirname, "../../node_modules/tsx");
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { exports?: Record<string, unknown> };
    const entry = pkg.exports?.["."];
    return typeof entry === "string" && fs.existsSync(path.join(dir, entry)) ? path.join(dir, entry) : null;
  } catch {
    return null;
  }
}

/** Délai d'une évaluation ; le processus est tué par SIGKILL (un SIGTERM ignoré ne le retient pas). */
export const EVALUATION_TIMEOUT_MS = 10_000;
/** Modèle de permissions de Node : `--permission` (Node ≥ 22.13), sinon `--experimental-permission`. */
const PERMISSION_FLAG = process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission";

type Evaluation = { ok: true; value: unknown } | { ok: false; error: string; timedOut?: boolean };

/**
 * Évalue un fichier de configuration dans un processus séparé (phase Next, ou
 * null). Bac à sable du modèle de permissions de Node : aucune écriture hors
 * d'un dossier temporaire privé (cache de tsx), aucun sous-processus ;
 * environnement neutre ; tué par SIGKILL après `timeoutMs`. La lecture et le
 * réseau ne sont pas coupés (Node 22 ne sait pas couper le réseau).
 */
export function evaluateConfigFile(
  root: string,
  rel: string,
  phase: string | null,
  nodeEnv: "production" | "development" = "production",
  timeoutMs = EVALUATION_TIMEOUT_MS,
): Evaluation {
  const loader = tsxLoader();
  if (!loader) return { ok: false, error: "chargeur tsx introuvable (node_modules/tsx)" };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t06e-eval-"));
  const env: NodeJS.ProcessEnv = { NODE_ENV: nodeEnv, TMPDIR: tmp };
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  let stdout: string;
  try {
    stdout = execFileSync(
      process.execPath,
      [
        PERMISSION_FLAG,
        "--allow-worker", // les crochets de chargement de tsx tournent dans un worker (soumis aux mêmes permissions)
        // Lecture permise partout : tsx sonde des chemins hors du dépôt (casse du
        // système de fichiers) ; le réseau n'étant pas coupé, restreindre la
        // lecture ne protégerait rien de plus.
        "--allow-fs-read=*",
        `--allow-fs-write=${tmp}`,
        "--no-warnings",
        "--import",
        pathToFileURL(loader).href,
        "--input-type=module",
        "-e",
        CONFIG_EVALUATOR,
        pathToFileURL(path.join(root, rel)).href,
        phase ?? "",
      ],
      {
        cwd: root,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
      },
    );
  } catch (error) {
    const e = error as { stderr?: unknown; signal?: unknown; code?: unknown };
    if (e.signal === "SIGKILL" || e.code === "ETIMEDOUT") {
      return { ok: false, timedOut: true, error: `délai dépassé (${Math.round(timeoutMs / 1000)} s), processus tué` };
    }
    const stderr = String(e.stderr ?? "").trim().split("\n").slice(-3).join(" ");
    return { ok: false, error: stderr || String(error) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const [nonce, ...lines] = stdout.split("\n");
  const line = lines.find((l) => nonce && l.startsWith(`${nonce} `));
  if (!nonce || !line) return { ok: false, error: "aucun résultat (le processus s'est arrêté pendant le chargement)" };
  const value: unknown = JSON.parse(line.slice(nonce.length + 1));
  if (isRecord(value) && value.$ === "erreur") return { ok: false, error: String(value.message) };
  return { ok: true, value };
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** Chemins où `actual` diffère de `expected` (ex. `turbopack.rules["*.yaml"]`). */
export function configDifferences(actual: unknown, expected: unknown, at = ""): string[] {
  if (isDeepStrictEqual(actual, expected)) return [];
  // Marqueurs `{ $: … }` : fonction, accesseur… (évaluation), absente / en trop (ci-dessous).
  const marker = (x: unknown) => (isRecord(x) && "$" in x ? String(x.$) : null);
  const note = marker(actual) ?? marker(expected);
  if (!isRecord(actual) || !isRecord(expected) || note !== null) {
    return [`${at || "(configuration entière)"}${note === null ? "" : ` (${note})`}`];
  }
  const keys = [...new Set([...Object.keys(actual), ...Object.keys(expected)])].sort();
  return keys.flatMap((k) => {
    const sub = /^[A-Za-z_$][\w$]*$/.test(k) ? (at ? `${at}.${k}` : k) : `${at}[${JSON.stringify(k)}]`;
    return configDifferences(Object.hasOwn(actual, k) ? actual[k] : { $: "absente" }, Object.hasOwn(expected, k) ? expected[k] : { $: "en trop" }, sub);
  });
}

/**
 * Contrôle des fichiers qui influencent la compilation ou le lancement de Next
 * (T06e) : next.config (valeur exacte, racine seulement), PostCSS et Babel
 * (interdits), tsconfig.json (`paths`, `moduleSuffixes`, `rootDirs`), `.env*`
 * et variables internes de Next, `.npmrc`, fichiers spéciaux de Next à la
 * racine, scripts de package.json, directives `@plugin` / `@config` en CSS.
 * `gitKnown` : fichiers que git ne masque pas (vide si git indisponible).
 */
export function checkBuildConfig(
  root: string,
  all: ReadonlySet<string>,
  compilerOptions: ts.CompilerOptions,
  gitKnown: ReadonlySet<string>,
): Violation[] {
  const violations: Violation[] = [];
  const add = (file: string, target: string, rule: string) => violations.push({ file, line: 0, target, rule });

  const candidates = fs.readdirSync(root).sort().filter((name) => NEXT_CONFIG_FILE.test(name));
  // T212 : un dossier (ou un lien cassé, vers un dossier…) à ce nom est refusé
  // sans être lu ; Next l'ignore, il ne compte donc pas dans « plusieurs ».
  const nextConfigs = candidates.filter((name) => isFileOrLinkToFile(path.join(root, name)));
  for (const name of candidates) if (!nextConfigs.includes(name)) add(name, name, nextConfigNotFile(name));
  const loadedConfigs = nextConfigs.filter((name) => NEXT_CONFIG_LOADED_NAMES.includes(name));
  // T162 : plusieurs fichiers lus par Next → refus de ceux en trop (tous sauf
  // next.config.ts, le fichier du dépôt). Chacun reste contrôlé ci-dessous,
  // comme les fichiers que Next ne lit pas (`.cjs`, `.cts`, autre casse).
  if (loadedConfigs.length > 1) {
    for (const name of loadedConfigs) if (name !== "next.config.ts") add(name, loadedConfigs.join(", "), NEXT_CONFIG_SEVERAL);
  }
  for (const name of nextConfigs) {
    violations.push(...checkDataOnly(name, fs.readFileSync(path.join(root, name), "utf8")));
    const byTarget = new Map<string, string[]>();
    for (const { phase, nodeEnv, label } of NEXT_PHASES) {
      const evaluation = evaluateConfigFile(root, name, phase, nodeEnv);
      const diffs = evaluation.ok ? configDifferences(evaluation.value, NEXT_CONFIG_WHITELIST) : [`évaluation impossible : ${evaluation.error}`];
      const target = diffs.join(", ");
      byTarget.set(target, [...(byTarget.get(target) ?? []), label]);
      if (!evaluation.ok && evaluation.timedOut) break; // inutile d'attendre une deuxième fois
    }
    for (const [target, labels] of byTarget) {
      if (!target) continue;
      const hint = target.includes("(fonction)") ? ` — ${FUNCTION_SETTING}` : "";
      add(name, target, `${NEXT_CONFIG_CHANGED} (phase ${labels.join(" et ")})${hint}`);
    }
  }

  const rootDirsReported = new Set<string>();
  const stylesSeen = new Set<string>();
  for (const rel of [...all].sort()) {
    const base = path.posix.basename(rel);
    const top = rel.split("/")[0]!;
    if (BABEL_CONFIG_FILE.test(base)) add(rel, base, BABEL_FORBIDDEN);
    if (POSTCSS_CONFIG_FILE.test(base)) add(rel, base, POSTCSS_FORBIDDEN);
    if (rel.includes("/") && NEXT_CONFIG_FILE.test(base)) add(rel, base, NESTED_NEXT_CONFIG);
    if (base.toLowerCase() === ".npmrc") add(rel, base, NPMRC);
    if (PACKAGE_MANAGER_FILES.has(base.toLowerCase())) add(rel, base, PACKAGE_MANAGER_RC);
    if (isRootFile(rel) && ROOT_SPECIAL_FILE.test(base)) add(rel, base, ROOT_SPECIAL);
    if (rel.includes("/") && /^(app|pages)$/i.test(top) && !rootDirsReported.has(top)) {
      rootDirsReported.add(top);
      add(`${top}/`, `${top}/`, ROOT_SPECIAL);
    }
    const isEnv = /^\.env/i.test(base);
    const versioned = gitKnown.size === 0 || gitKnown.has(rel);
    if (isEnv && base !== ".env.example" && versioned) add(rel, base, ENV_FILE);
    const envTarget = versioned ? envSymlinkTarget(path.join(root, rel)) : null;
    if (envTarget !== null) add(rel, envTarget, ENV_SYMLINK);
    if (/^src\/architecture\/[^/]+\.test\.ts$/.test(rel)) continue; // les tests du verrou citent ces mots
    const text = readSmallText(path.join(root, rel));
    if (text === null) continue;
    const privateAt = text.indexOf(NEXT_PRIVATE);
    if (privateAt >= 0) add(rel, `ligne ${lineOf(text, privateAt)}`, NEXT_PRIVATE_RULE);
    if (STYLE_FILE.test(base)) checkStyleFile(root, rel, add, stylesSeen);
  }

  const tsDiffs = [
    ...configDifferences(compilerOptions.paths ?? { $: "absente" }, TSCONFIG_PATHS_WHITELIST, "paths"),
    ...(compilerOptions.moduleSuffixes !== undefined ? ["moduleSuffixes"] : []),
    ...(compilerOptions.rootDirs !== undefined ? ["rootDirs"] : []),
  ];
  if (tsDiffs.length > 0) add("tsconfig.json", tsDiffs.join(", "), TSCONFIG_CHANGED);

  violations.push(...checkPackageScripts(root));
  return violations;
}

/**
 * Cible d'un lien symbolique dont le dernier morceau s'appelle `.env` ou
 * commence par `.env` (T206), sans tenir compte des majuscules (macOS) : la
 * cible écrite dans le lien, ou, si elle se résout, le vrai fichier (lien vers
 * un lien). Que la cible existe ou non. Null pour un fichier ordinaire ou un
 * lien vers autre chose.
 */
function envSymlinkTarget(abs: string): string | null {
  let written: string;
  try {
    if (!fs.lstatSync(abs).isSymbolicLink()) return null;
    written = fs.readlinkSync(abs);
  } catch {
    return null;
  }
  const real = realpath(abs);
  for (const target of [written, real]) {
    if (target !== null && /^\.env/i.test(path.basename(target))) return written;
  }
  return null;
}

/** Scripts du package.json racine : build/dev/start à l'identique, aucun crochet de chargement (sauf TSX_IMPORT_SCRIPTS, à l'identique). */
function checkPackageScripts(root: string): Violation[] {
  const violations: Violation[] = [];
  let scripts: unknown;
  try {
    scripts = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts?: unknown }).scripts;
  } catch {
    return violations; // absent ou illisible : signalé par listSourceFiles
  }
  if (!isRecord(scripts)) return violations;
  for (const [name, command] of Object.entries(scripts)) {
    const add = (rule: string) => violations.push({ file: "package.json", line: 0, target: `scripts.${name}`, rule });
    if (Object.hasOwn(PACKAGE_SCRIPTS_WHITELIST, name) && command !== PACKAGE_SCRIPTS_WHITELIST[name]) add(SCRIPT_CHANGED);
    if (/^(pre|post)(build|dev|start)$/.test(name)) add(SCRIPT_CHANGED);
    const tsxImportAllowed = Object.hasOwn(TSX_IMPORT_SCRIPTS, name) && command === TSX_IMPORT_SCRIPTS[name];
    if (typeof command !== "string") add(SCRIPT_HOOK);
    else if (!tsxImportAllowed) {
      const hook = findLoaderHook(command);
      if (hook !== null) add(`${SCRIPT_HOOK}${hook.why ? ` — ${hook.why}` : ""} — trouvé : ${hook.found}`);
    }
    if (typeof command === "string") {
      const special = SHELL_SPECIAL_CHAR.exec(command);
      if (special) add(`${SCRIPT_SHELL} — trouvé : ${describeChar(special[0])}`);
    }
  }
  return violations;
}

/**
 * Caractères avec lesquels le shell de `npm run` recolle ou fabrique un mot
 * (T110) : guillemets et `\` (recollage), `$` et `` ` `` (variables,
 * substitutions, `${IFS}`), jokers `* ? [ ]` (un nom de fichier devient un
 * argument), `{ }` (expansion d'accolades quand `sh` est bash), et tout ce qui
 * n'est pas de l'ASCII imprimable (tabulation, retour à la ligne, espaces
 * insécables ou invisibles : la commande lue ne serait plus celle exécutée).
 * Drapeau `u` : un caractère hors du plan de base (emoji) est trouvé en entier,
 * le message donne son vrai code.
 */
const SHELL_SPECIAL_CHAR = /['"\\$`*?[\]{}]|[^\x20-\x7e]/u;

/**
 * Options qui font charger un module : `NODE_OPTIONS` (cherché n'importe où),
 * ou une option bordée, avant et après, par un blanc, un guillemet, `=`, ou un
 * opérateur du shell `< > | & ; ( )` (`--import</dev/null ./x.mjs` : le shell
 * coupe avant la redirection, Node reçoit `--import` puis `./x.mjs`).
 * `--test-reporter` charge le module qu'on lui donne (T158). `--env-file`,
 * `--env-file-if-exists`, `--experimental-config-file`,
 * `--experimental-default-config-file` (Node 22.24 : lit `node.config.json`)
 * et `--userconfig` (npm) lisent un fichier de réglages qui peut contenir
 * `NODE_OPTIONS=--import=…`, `"nodeOptions": { "import": … }` ou
 * `node-options=…` (T158) ; `--globalconfig` (npm) aussi (T206). npm lit
 * aussi ces deux options écrites avec un seul tiret (`-userconfig=…`, T206,
 * tour 2) ou avec trois tirets ou plus (`---userconfig=…` : npm 10 retire tous
 * les tirets du début, T206, tour 3) ; les abréviations (`--usercon=…`)
 * restent une limite connue.
 * `-r` est traité à part (voir `hasForbiddenShortR`).
 * Groupe 1 ou 2 : le nom trouvé, repris dans le message.
 */
const LOADER_HOOK =
  /(NODE_OPTIONS)|(?:^|[\s"'=<>|&;()])(--require|--import|--loader|--experimental-loader|--test-reporter|--env-file-if-exists|--env-file|--experimental-config-file|--experimental-default-config-file|-+userconfig|-+globalconfig)(?:[\s"'=<>|&;()]|$)/;

/**
 * Variables d'environnement de npm qui choisissent un fichier de réglages
 * (T206) : `npm_config_userconfig` et `npm_config_globalconfig`. npm les lit
 * en toute casse (`NPM_CONFIG_USERCONFIG`, `Npm_Config_UserConfig`) : cherchées
 * n'importe où, comme NODE_OPTIONS, sans tenir compte des majuscules (`-` pour
 * le texte où `_` est lu comme `-`).
 */
const NPM_CONFIG_FILE_VAR = /npm[_-]config[_-](?:user|global)config/i;

/**
 * Seule forme permise d'un fichier de réglages (T110, T158) : le mot exact
 * `--env-file-if-exists=.env.local`, entre deux espaces (ou le début, la fin)
 * dans la commande TELLE QU'ÉCRITE. `.env.local` est le fichier de
 * l'exploitant, hors du dépôt. `--env_file-if-exists=.env.local`,
 * `…=.env.local/../x`, `…=.env.localx`, `--env-file=.env.local` ne sont pas ce
 * mot : ils restent refusés.
 */
const ENV_LOCAL_WORD = /(?<=^| )--env-file-if-exists=\.env\.local(?= |$)/g;

/** Option courte `-r` de Node, avec les mêmes bordures que LOADER_HOOK. */
const SHORT_R = /(?:^|[\s"'=<>|&;()])-r(?:[\s"'=<>|&;()]|$)/;

/**
 * Séparateurs de commandes du shell : `&&`, `||`, `;`, `|`, `&`, `(`, `)`.
 * Un `&` ou un `|` collé juste après `<` ou `>` fait partie d'une redirection
 * (`2>&1`, `>&fichier`, `>|fichier`) : ce n'est pas un séparateur, la
 * commande continue (`node >|cp -r ./x.cjs a.js` lance bien `node -r`).
 */
const COMMAND_SEPARATOR = /[;()]|(?<![<>])[&|]/;

/** Morceau de commande dont le premier mot est exactement rm, cp ou grep. */
const R_COMMAND = /^ *(?:rm|cp|grep)(?: |$)/;

/**
 * Texte qui peut faire lancer autre chose que le vrai rm, cp ou grep :
 * `hash -p <programme> cp` (bash, le sh de macOS) ou un `PATH` changé vers un
 * dossier du dépôt. Avec l'un d'eux, `-r` n'est permis nulle part.
 */
const REDEFINES_COMMAND = /PATH|(?:^|[\s"'=<>|&;()])hash(?:[\s"'=<>|&;()]|$)/;

/**
 * Le fichier lu par le mot exact ne doit pas pouvoir être fabriqué par un
 * script (T158) : toute autre mention de `.env.local` est refusée (`cp
 * docs/notes.txt .env.local`, `prebackup` qui l'écrit, `.next/t/.env.local`),
 * sans tenir compte des majuscules (sous macOS, `.ENV.LOCAL` est le même
 * fichier).
 */
const ENV_LOCAL_MENTION = /\.env\.local/i;

/**
 * `cd` et `pushd` (mots exacts, mêmes bordures que les options) : refusés dans
 * un script qui contient le mot exact, sinon le `.env.local` lu serait celui
 * d'un autre dossier.
 */
const CHANGE_DIR = /(?:^|[\s"'=<>|&;()])(cd|pushd)(?:[\s"'=<>|&;()]|$)/;

/**
 * Le mot `env` (ou un chemin qui finit par `/env`), mêmes bordures que les
 * options (T206) : GNU env change de dossier avec `-C <dossier>`, `-C<dossier>`,
 * `--chdir <dossier>`, `--chdir=<dossier>` (voir `envChangesDir`).
 */
const ENV_COMMAND = /(?:^|[\s"'=<>|&;()])(?:[^\s"'=<>|&;()]*\/)?env(?=[\s"'=<>|&;()]|$)/g;

/** Mot de commande `env` (ou chemin qui finit par `/env`) dans une liste de mots. */
const ENV_WORD = /^(?:.*\/)?env$/;

/**
 * Fin des options de `env` : un séparateur du shell (`;`, `(`, `)`, `&&`,
 * `||`, `|`, `&`). Un `&` ou un `|` collé juste après `<` ou `>`, et `&>`
 * (bash), sont des redirections : la commande continue.
 */
const ENV_OPTIONS_END = /[;()]|(?<![<>])[&|](?!>)/;

/**
 * Mots et redirections d'une commande, coupés comme sh les coupe (T206,
 * tour 3) : une redirection (`<`, `>`, `>>`, `<<`, `<<-`, `<<<`, `<>`, `<&`,
 * `>&`, `>|`, `&>`, `&>>`) termine le mot qui la précède même sans blanc
 * (`-Senv>/dev/null` : mot `-Senv`, redirection `>`, cible `/dev/null`).
 * Groupe 1 : une redirection ; sinon un mot (blancs et guillemets sont des
 * bordures). `<<<`, `&>` et `&>>` sont des redirections de bash ; sous dash,
 * `&` termine la commande (ENV_OPTIONS_END), donc la règle ne peut que refuser
 * en trop.
 * Numéro de flux (T208) : un seul chiffre collé devant l'opérateur (`2>`),
 * comme dash, le sh de npm sous Debian/Ubuntu : `12>x` y donne le mot `12` puis
 * la redirection `>x`, et env reçoit `12`. Sous bash, `12>x` est une
 * redirection : la règle refuse alors en trop (`env -u 12>x -C docs` refusé).
 * `&>` et `&>>` ne prennent pas de numéro de flux : sous bash, `1&>x` donne le
 * mot `1` puis la redirection `&>x` (`env -u 1&>x -C docs` retire `1` et change
 * de dossier : refusé). `{nom}>` de bash est déjà refusé par la règle des
 * caractères du shell.
 */
const SHELL_TOKEN = /(\d?(?:<<<|<<-|<<|<>|<&|>&|>>|>\||[<>])|&>>?)|[^\s"'<>&|]+/g;

/** Raison du refus d'un changement de dossier (`cd`, `pushd`, `env -C`) à côté du mot exact. */
const OTHER_DIR_WHY = "interdit avec --env-file-if-exists=.env.local (le fichier lu serait celui d'un autre dossier)";

/** Ce que la règle a trouvé (`found`) et, si besoin, pourquoi c'est refusé (`why`). */
type LoaderHook = { found: string; why?: string };

/**
 * Cherche un crochet de chargement (ou null). Le mot exact permis
 * (ENV_LOCAL_WORD) est d'abord remplacé, dans la commande telle qu'écrite, par
 * un mot neutre (pas par un blanc : le premier mot d'une commande ne doit pas
 * changer pour la règle de `-r`). La recherche se fait ensuite dans ce texte,
 * puis sans guillemets ni `\` (le mot vu par Node), puis avec `_` lu comme
 * `-` (Node accepte `--experimental_loader`).
 */
function findLoaderHook(command: string): LoaderHook | null {
  const written = command.replace(ENV_LOCAL_WORD, "ENV_LOCAL");
  const readsEnvLocal = written !== command;
  const unquoted = written.replace(/['"\\]/g, "");
  const texts = [written, unquoted, unquoted.replaceAll("_", "-")];
  for (const text of texts) {
    const found = LOADER_HOOK.exec(text);
    if (found) return { found: found[1] ?? found[2]! };
    const npmVar = NPM_CONFIG_FILE_VAR.exec(text);
    if (npmVar) return { found: npmVar[0], why: "variable de npm qui choisit le fichier de réglages lu (il peut contenir node-options)" };
    if (hasForbiddenShortR(text)) {
      return REDEFINES_COMMAND.test(text)
        ? { found: "-r", why: "la commande contient PATH ou hash, qui peuvent faire lancer un autre programme que rm, cp ou grep" }
        : { found: "-r" };
    }
  }
  // Ensuite seulement (le message nomme d'abord une option) : .env.local, cd.
  for (const text of texts) {
    if (ENV_LOCAL_MENTION.test(text)) {
      return { found: ".env.local", why: "seul le mot exact --env-file-if-exists=.env.local peut citer ce fichier (un script pourrait l'écrire avant de le lire)" };
    }
    const cd = readsEnvLocal ? CHANGE_DIR.exec(text) : null;
    if (cd) return { found: cd[1]!, why: OTHER_DIR_WHY };
    const envCd = readsEnvLocal ? envChangesDir(text) : null;
    if (envCd !== null) return { found: envCd, why: OTHER_DIR_WHY };
  }
  return null;
}

/**
 * Changement de dossier par `env` (T206) : lit les options qui suivent chaque
 * mot `env` comme GNU env (getopt, arrêt au premier mot qui n'est pas une
 * option : `env FOO=1 tar -C x` ne change pas de dossier). Trouvé : `-C` dans
 * un groupe d'options courtes (`-C docs`, `-Cdocs`, `-iC docs`), ou
 * `--chdir` et ses abréviations (`--c`, `--ch`…, avec ou sans `=`). Les
 * arguments de `-u` / `--unset` et `-a` / `--argv0` (coreutils 9.5) sont
 * sautés ; celui de `-S` / `--split-string` est relu comme des options (env le
 * découpe et le lit ainsi). Un mot `env` (ou `…/env`) rencontré comme commande
 * relance la lecture des options (`env -Senv -C docs` : le second env change de
 * dossier, tour 2). Un argument de `-S` qui commence par `#` est un
 * commentaire pour env (jusqu'à la fin de cet argument) : il ne donne aucun
 * mot et la lecture continue sur les mots suivants (`env -S#x -C docs` change
 * de dossier, tour 3). Les redirections (`>log`, `2> log`, `-Senv>log`) et
 * leur cible sont retirées avant la lecture (voir `commandWords`). Rend
 * `env <option>` ou null.
 * `tar -C`, `git -C`, `make -C` ne sont pas concernés (pas de mot `env`).
 */
function envChangesDir(text: string): string | null {
  for (const m of text.matchAll(ENV_COMMAND)) {
    const rest = text.slice(m.index + m[0].length).split(ENV_OPTIONS_END)[0]!;
    const words = commandWords(rest);
    while (words.length > 0) {
      const word = words.shift()!;
      if (ENV_WORD.test(word)) continue; // un second env lit ses propres options
      if (word === "--" || !word.startsWith("-") || word === "-") break;
      if (word.startsWith("--")) {
        const eq = word.indexOf("=");
        const name = eq < 0 ? word : word.slice(0, eq);
        const value = eq < 0 ? undefined : word.slice(eq + 1);
        const isPrefixOf = (long: string) => name.length >= 3 && long.startsWith(name);
        if (isPrefixOf("--chdir")) return `env ${word}`;
        if ((isPrefixOf("--unset") || isPrefixOf("--argv0")) && value === undefined) words.shift();
        if (isPrefixOf("--split-string")) {
          const arg = value ?? words.shift();
          if (arg && !arg.startsWith("#")) words.unshift(arg);
        }
        continue;
      }
      for (let i = 1; i < word.length; i++) {
        const c = word[i];
        if (c === "C") return `env ${word}`;
        if (c === "u" || c === "a" || c === "S") {
          const arg = word.slice(i + 1) || words.shift();
          if (c === "S" && arg && !arg.startsWith("#")) words.unshift(arg);
          break;
        }
      }
    }
  }
  return null;
}

/**
 * Mots reçus par la commande (ses arguments), dans l'ordre : le texte est coupé
 * comme sh le coupe (SHELL_TOKEN), puis chaque redirection et sa cible (le mot
 * qui la suit) sont retirées (`env -u>/dev/null FOO -C docs` : env reçoit
 * `-u FOO -C docs`).
 */
function commandWords(text: string): string[] {
  const words: string[] = [];
  let target = false;
  for (const m of text.matchAll(SHELL_TOKEN)) {
    if (m[1] !== undefined) target = true;
    else if (target) target = false;
    else words.push(m[0]);
  }
  return words;
}

/**
 * `-r` est permis seulement dans un morceau de commande (entre deux
 * séparateurs du shell) qui commence par rm, cp ou grep (`rm -r .next`,
 * `grep -r motif src`) ; partout ailleurs c'est l'option `--require` de Node.
 * Les autres options (`--require`…) restent refusées même après rm.
 */
function hasForbiddenShortR(text: string): boolean {
  if (!SHORT_R.test(text)) return false;
  if (REDEFINES_COMMAND.test(text)) return true;
  return text.split(COMMAND_SEPARATOR).some((part) => SHORT_R.test(part) && !R_COMMAND.test(part));
}

function describeChar(c: string): string {
  const code = `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
  return /^[\x21-\x7e]$/.test(c) ? `« ${c} » (${code})` : code;
}

/**
 * Fichier de style : `@plugin` / `@config` refusés (commentaires `/* … *\/`
 * retirés avant la recherche). Les `@import` / `@reference` locaux (`./`,
 * `../`) sont suivis, quelle que soit l'extension de la cible : une cible qui
 * n'est pas du `.css` est refusée, et la même recherche s'y applique.
 */
function checkStyleFile(root: string, rel: string, add: (file: string, target: string, rule: string) => void, seen: Set<string>): void {
  if (seen.has(rel)) return;
  seen.add(rel);
  const raw = readSmallText(path.join(root, rel));
  if (raw === null) return;
  // Un même signalement peut sortir de plusieurs lectures : on le garde une fois.
  const reported = new Set<string>();
  const report = (target: string, rule: string) => {
    const key = `${target}\0${rule}`;
    if (reported.has(key)) return;
    reported.add(key);
    add(rel, target, rule);
  };
  const followed = new Set<string>();
  for (const text of cssVisibleTexts(raw)) {
    for (const directive of text.matchAll(/@(plugin|config)\b/gi)) {
      report(`ligne ${lineOf(text, directive.index)} : ${directive[0]}`, CSS_DIRECTIVE);
    }
    for (const m of text.matchAll(/@(?:import|reference)\s+(?:url\(\s*)?(["']?)(\.{1,2}\/[^"')\s;]*)\1/gi)) {
      const spec = m[2]!.replace(/[?#].*$/, "");
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      const where = `ligne ${lineOf(text, m.index)} : ${spec}`;
      if (target.startsWith("../")) {
        report(where, CSS_IMPORT_OUTSIDE);
        continue;
      }
      if (!/\.css$/i.test(target)) report(where, CSS_IMPORT_NOT_CSS);
      // Tailwind résout aussi un DOSSIER (`theme.css/` avec un package.json
      // « style ») : la cible doit être un fichier ordinaire qui existe (T06f).
      if (!isRegularFile(path.join(root, target))) report(where, CSS_IMPORT_NOT_FILE);
      if (!followed.has(target)) {
        followed.add(target);
        checkStyleFile(root, target, add, seen);
      }
    }
  }
}

/** Fichier ordinaire (ni dossier, ni lien symbolique, ni absent). */
function isRegularFile(abs: string): boolean {
  try {
    return fs.lstatSync(abs).isFile();
  } catch {
    return false;
  }
}

/**
 * Texte CSS « visible » : commentaires `/* … *\/` remplacés par des espaces
 * (retours à la ligne gardés), en sautant les chaînes `"…"` et `'…'` (T06f :
 * `content: "/*"` n'ouvre pas de commentaire). Les lecteurs CSS ne sont pas
 * tous d'accord sur les détails : chaîne coupée ou non par un retour à la
 * ligne, antislash hors d'une chaîne, antislash DANS un commentaire (Tailwind
 * 4 saute le caractère suivant : `/* \*\/` ne ferme pas le commentaire),
 * `url(…)` sans guillemets (opaque pour la norme CSS). On renvoie une lecture
 * par variante, et un `@plugin` visible dans l'UNE d'elles est refusé. Un
 * passage n'est donc effacé que s'il est un commentaire pour toutes les
 * lectures : la règle n'est jamais plus lâche que le vrai parseur. Un
 * commentaire jamais fermé n'est pas effacé (Tailwind le lit comme du texte).
 */
export function cssVisibleTexts(raw: string): string[] {
  const variants = new Set<string>();
  for (const newlineEndsString of [true, false]) {
    for (const escapesOutsideStrings of [true, false]) {
      for (const escapesInComments of [true, false]) {
        for (const opaqueUrl of [true, false]) {
          variants.add(stripCssComments(raw, { newlineEndsString, escapesOutsideStrings, escapesInComments, opaqueUrl }));
        }
      }
    }
  }
  return [...variants];
}

type CssReading = {
  newlineEndsString: boolean;
  escapesOutsideStrings: boolean;
  escapesInComments: boolean;
  opaqueUrl: boolean;
};

function stripCssComments(raw: string, reading: CssReading): string {
  const { newlineEndsString, escapesOutsideStrings, escapesInComments, opaqueUrl } = reading;
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const c = raw[i]!;
    const unquotedUrl = opaqueUrl && (c === "u" || c === "U") ? /^url\(\s*(?!["'\s])/i.exec(raw.slice(i, i + 64)) : null;
    if (c === "\\" && escapesOutsideStrings) {
      out += raw.slice(i, i + 2);
      i += 2;
    } else if (unquotedUrl) {
      // url(…) sans guillemets : rien n'y ouvre de commentaire, jusqu'à « ) ».
      const close = raw.indexOf(")", i + unquotedUrl[0].length);
      const j = close < 0 ? raw.length : close + 1;
      out += raw.slice(i, j);
      i = j;
    } else if (c === '"' || c === "'") {
      // Chaîne : jusqu'au même guillemet non échappé (ou au retour à la ligne,
      // selon la variante, ou à la fin du texte).
      let j = i + 1;
      while (j < raw.length && raw[j] !== c) {
        if (raw[j] === "\\") j += 2;
        else if (newlineEndsString && raw[j] === "\n") break;
        else j += 1;
      }
      if (j < raw.length && raw[j] === c) j += 1;
      j = Math.min(j, raw.length);
      out += raw.slice(i, j);
      i = j;
    } else if (c === "/" && raw[i + 1] === "*") {
      let end = -1;
      for (let j = i + 2; j < raw.length - 1; j++) {
        if (escapesInComments && raw[j] === "\\") j += 1;
        else if (raw[j] === "*" && raw[j + 1] === "/") {
          end = j;
          break;
        }
      }
      if (end < 0) {
        out += raw.slice(i); // jamais fermé : laissé visible
        break;
      }
      out += raw.slice(i, end + 2).replace(/[^\n]/g, " ");
      i = end + 2;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** Contenu texte d'un fichier de moins de 2 Mo, sinon null. */
function readSmallText(abs: string): string | null {
  try {
    const st = fs.statSync(abs);
    return st.isFile() && st.size < 2 * 1024 * 1024 ? fs.readFileSync(abs, "utf8") : null;
  } catch {
    return null;
  }
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

type Usage =
  | { kind: "module"; specifier: string; line: number; mode: ts.ResolutionMode }
  | { kind: "url"; specifier: string; line: number }
  | { kind: "syntax"; line: number; rule: string; text: string };

const NON_LITERAL =
  "import() / require() / new URL(…, import.meta.url) avec un chemin calculé : interdit hors des tests (écrivez le chemin en toutes lettres)";
const REQUIRE_MISUSE =
  "`require` utilisé autrement qu'en appel direct avec un chemin fixe ou en `require.resolve` : interdit hors des tests";
const LOADER_TRICK =
  "chargement de module détourné (createRequire, module.require, Module._load, getBuiltinModule, mainModule, require interne du bundler, chargeur à la volée) : interdit hors des tests";
const EVAL = "eval / Function() : exécution de code construit à la volée, interdite hors des tests";
/**
 * `with { … }` / `assert { … }` sur un import, un `export … from` ou en
 * deuxième argument d'`import()` : Turbopack accepte `turbopackLoader` /
 * `turbopackAs` (chargeur maison par import, sans next.config). Le dépôt n'en
 * utilise aucun, pas même `{ type: "json" }` : tout est refusé (T06e).
 */
const IMPORT_ATTRIBUTE = "attribut d'import interdit (chargeur Turbopack possible)";
/** Seules propriétés d'`import.meta` permises hors des tests (T06f). */
const IMPORT_META_ALLOWED = new Set(["url", "dirname", "filename"]);
const IMPORT_META_URL =
  "import.meta.url hors liste blanche : permis seulement en 2e argument direct de new URL(\"chemin fixe\", import.meta.url) ou URL.parse(\"chemin fixe\", import.meta.url) avec le URL global (aucun URL déclaré ni réaffecté dans le fichier), ou seul argument de fileURLToPath(import.meta.url) importé de node:url (nom ni redéclaré ni réaffecté) — pas de variable, fonction maison, gabarit, concaténation, ternaire, ?. ni as";

/** Liaison créée par un `import` (valeur, pas `import type`). */
type ImportBinding = {
  module: string;
  /** Nom importé, `"default"` ou `"*"` (espace de noms). */
  imported: string;
  typeOnly: boolean;
};

/**
 * Ce que le fichier déclare et réaffecte, relevé sans résolution de portée
 * (analyse conservatrice, T14b) : un nom déclaré deux fois (import puis
 * paramètre ou variable qui le masque) ou réaffecté n'importe où dans le
 * fichier perd le bénéfice de la liste blanche d'`import.meta.url`.
 */
type FileBindings = {
  /** Nombre de déclarations de valeur par nom (variable, paramètre, fonction, classe, enum et membre d'enum, namespace, import). */
  declarations: Map<string, number>;
  imports: Map<string, ImportBinding>;
  /**
   * Noms (variables ou propriétés `x.nom`, `x["nom"]`) écrits par une
   * affectation, `++`/`--` ou une déstructuration, et objets nommés passés en
   * 1er argument d'un modificateur (`Object.assign(x, …)`, `Reflect.set(x, …)`…).
   */
  written: Set<string>;
};

function bindingNames(name: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  for (const el of name.elements) if (!ts.isOmittedExpression(el)) bindingNames(el.name, out);
}

function collectFileBindings(sf: ts.SourceFile): FileBindings {
  const declarations = new Map<string, number>();
  const imports = new Map<string, ImportBinding>();
  const written = new Set<string>();
  const declare = (name: string) => declarations.set(name, (declarations.get(name) ?? 0) + 1);
  const allIdentifiers = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) written.add(n.text);
    ts.forEachChild(n, allIdentifiers);
  };
  const write = (target: ts.Expression) => {
    const t = stripWrappers(target);
    if (ts.isIdentifier(t)) written.add(t.text);
    else if (ts.isPropertyAccessExpression(t)) written.add(t.name.text);
    else if (ts.isElementAccessExpression(t) && isFixedString(t.argumentExpression)) written.add(t.argumentExpression.text);
    // Déstructuration (`({ URL } = x)`, `[URL] = x`) : tous les noms du motif, par prudence.
    else if (ts.isObjectLiteralExpression(t) || ts.isArrayLiteralExpression(t)) allIdentifiers(t);
  };

  const visit = (node: ts.Node): void => {
    if (isTypeOnlyNode(node)) return;
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      const names: string[] = [];
      bindingNames(node.name, names);
      names.forEach(declare);
    } else if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isClassDeclaration(node) ||
        ts.isClassExpression(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isModuleDeclaration(node) ||
        ts.isImportEqualsDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      declare(node.name.text);
    } else if (ts.isImportDeclaration(node) && node.importClause && isFixedString(node.moduleSpecifier)) {
      const clause = node.importClause;
      const source = node.moduleSpecifier.text;
      const add = (local: string, imported: string, typeOnly: boolean) => {
        declare(local);
        imports.set(local, { module: source, imported, typeOnly: clause.isTypeOnly || typeOnly });
      };
      if (clause.name) add(clause.name.text, "default", false);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) add(bindings.name.text, "*", false);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const s of bindings.elements) add(s.name.text, (s.propertyName ?? s.name).text, s.isTypeOnly);
      }
    } else if (ts.isEnumMember(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      // Dans le corps de l'enum, un membre se lit par son nom nu (`URL` = `E.URL`).
      declare(node.name.text);
    } else if (ts.isCallExpression(node) && isObjectMutator(node.expression)) {
      const target = node.arguments[0] && stripWrappers(node.arguments[0]);
      if (target && ts.isIdentifier(target)) written.add(target.text);
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) write(node.left);
    } else if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
      if (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) write(node.operand);
    } else if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
      write(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { declarations, imports, written };
}

/** Fonctions qui modifient l'objet reçu en 1er argument (T14b, tour 2). */
const OBJECT_MUTATORS: Record<string, readonly string[]> = {
  Object: ["assign", "defineProperty", "defineProperties", "setPrototypeOf"],
  Reflect: ["set", "defineProperty", "setPrototypeOf"],
};

function isObjectMutator(callee: ts.Expression): boolean {
  const c = stripWrappers(callee);
  if (!ts.isPropertyAccessExpression(c) && !ts.isElementAccessExpression(c)) return false;
  const obj = stripWrappers(c.expression);
  const key = ts.isPropertyAccessExpression(c) ? c.name.text : isFixedString(c.argumentExpression) ? c.argumentExpression.text : "";
  return ts.isIdentifier(obj) && (OBJECT_MUTATORS[obj.text]?.includes(key) ?? false);
}

const NODE_URL_MODULE = /^(node:)?url$/;
/** Objets globaux qui portent `URL` : modifiés dans le fichier, `URL` n'est plus sûr. */
const GLOBAL_OBJECTS = ["URL", "globalThis", "window", "self", "global"];

/** `URL` (identifiant nu) désigne-t-il sûrement le `URL` global ? */
function isGlobalUrl(callee: ts.Expression, b: FileBindings): boolean {
  return (
    ts.isIdentifier(callee) &&
    callee.text === "URL" &&
    !b.declarations.has("URL") &&
    !GLOBAL_OBJECTS.some((name) => b.written.has(name))
  );
}

/** Nom local déclaré une seule fois, par un import de valeur de `node:url` / `url`, et jamais réaffecté. */
function nodeUrlImport(local: string, b: FileBindings): ImportBinding | null {
  const imp = b.imports.get(local);
  if (!imp || imp.typeOnly || !NODE_URL_MODULE.test(imp.module)) return null;
  if (b.declarations.get(local) !== 1 || b.written.has(local)) return null;
  return imp;
}

/**
 * Liste blanche d'`import.meta.url` (T06f tour 3, resserrée par T14b), sur le
 * nœud `import.meta` : `import.meta.url` écrit tel quel (sans parenthèses,
 * `as`, `!`, `?.`), et placé seulement :
 * - en 2e argument direct de `new URL("chemin fixe", import.meta.url)` ou de
 *   `URL.parse("chemin fixe", import.meta.url)` (2 arguments exactement), où
 *   `URL` est le `URL` global : aucun `URL` déclaré (variable, paramètre,
 *   fonction, classe, membre d'enum, import, y compris `import { URL } from
 *   "node:url"`) ni réaffecté dans le fichier, aucun `x.parse = …` pour
 *   `URL.parse`, aucun `URL` / `globalThis` / `window` / `self` / `global`
 *   passé à `Object.assign`, `Object.defineProperty`, `Reflect.set`…, appel
 *   sans `globalThis.`, `window.`, `(URL)`… Le 1er argument est relevé comme
 *   un import (voir `collectUsages`) ;
 * - seul argument de `fileURLToPath(import.meta.url)` où `fileURLToPath` est
 *   un import de valeur de `node:url` / `url` : nommé (`{ fileURLToPath }`,
 *   `{ fileURLToPath as f }` puis `f(…)`), ou `x.fileURLToPath(…)` avec
 *   `import * as x` / `import x from`. Refusé si le nom local est déclaré
 *   ailleurs dans le fichier (paramètre ou variable qui le masque), réaffecté
 *   ou passé à `Object.assign(x, …)` et autres modificateurs, si l'import est
 *   `import type` ou vient d'un autre module.
 * Toute autre place (fonction maison à 2 paramètres, méthode d'objet, autre
 * `new`, variable, `return`, propriété, gabarit, concaténation, ternaire,
 * `new URL(import.meta.url)`) est refusée : Turbopack suit ces détours.
 * Dans un `with (…) { }`, aucun nom n'est sûr : refusé.
 */
function isAllowedImportMetaUrl(meta: ts.MetaProperty, b: FileBindings): boolean {
  const url = meta.parent;
  if (!url || !ts.isPropertyAccessExpression(url) || url.expression !== meta || url.questionDotToken) return false;
  for (let a: ts.Node | undefined = url; a; a = a.parent) if (ts.isWithStatement(a)) return false;
  const p = url.parent;
  if (!p || !(ts.isCallExpression(p) || ts.isNewExpression(p))) return false;
  const args = p.arguments ?? [];
  if (ts.isCallExpression(p) && p.questionDotToken) return false;

  if (args.length === 2 && args[1] === url) {
    if (!isFixedString(stripWrappers(args[0]!))) return false;
    if (ts.isNewExpression(p)) return isGlobalUrl(p.expression, b);
    const callee = p.expression;
    return (
      ts.isPropertyAccessExpression(callee) &&
      !callee.questionDotToken &&
      callee.name.text === "parse" &&
      !b.written.has("parse") &&
      isGlobalUrl(callee.expression, b)
    );
  }
  if (ts.isCallExpression(p) && args.length === 1 && args[0] === url) {
    const callee = p.expression;
    if (ts.isIdentifier(callee)) return nodeUrlImport(callee.text, b)?.imported === "fileURLToPath";
    if (
      ts.isPropertyAccessExpression(callee) &&
      !callee.questionDotToken &&
      callee.name.text === "fileURLToPath" &&
      ts.isIdentifier(callee.expression) &&
      !b.written.has("fileURLToPath")
    ) {
      const imported = nodeUrlImport(callee.expression.text, b)?.imported;
      return imported === "*" || imported === "default";
    }
  }
  return false;
}
const IMPORT_META =
  "import.meta autre que .url, .dirname, .filename : interdit hors des tests (import.meta.glob, webpackContext… chargent des modules sans import visible)";

const SENSITIVE_NAMES = new Set([
  "createRequire",
  "getBuiltinModule",
  "mainModule",
  "_load",
  "_compile",
  "_resolveFilename",
]);
/** Clés dont l'extraction par déstructuration masquerait un chargement ou un eval. */
const DESTRUCTURED_KEYS = new Set(["require", "eval", "Function", ...SENSITIVE_NAMES]);

/** Texte d'une clé de propriété (identifiant, chaîne, `["chaîne"]`), sinon undefined. */
function keyText(key: ts.Node | undefined): string | undefined {
  if (!key) return undefined;
  if (ts.isIdentifier(key) || ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) return key.text;
  if (ts.isComputedPropertyName(key) && isFixedString(key.expression)) return key.expression.text;
  return undefined;
}

/** Littéral objet à gauche d'une affectation (`({ require: r } = module)`), même imbriqué. */
function isDestructuringTarget(node: ts.Node): boolean {
  let child = node;
  let p = node.parent;
  while (
    p &&
    (ts.isObjectLiteralExpression(p) ||
      ts.isArrayLiteralExpression(p) ||
      ts.isParenthesizedExpression(p) ||
      ts.isSpreadAssignment(p) ||
      ts.isSpreadElement(p) ||
      (ts.isPropertyAssignment(p) && p.initializer === child))
  ) {
    child = p;
    p = p.parent;
  }
  if (!p) return false;
  if (ts.isBinaryExpression(p)) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === child;
  if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return p.initializer === child;
  return false;
}
const BUNDLER_REQUIRE = /^__\w*require\w*__$/i;

function scriptKind(file: string): ts.ScriptKind {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.(ts|mts|cts)$/.test(file)) return ts.ScriptKind.TS;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

function isFixedString(node: ts.Node | undefined): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
}

function stripWrappers(node: ts.Expression): ts.Expression {
  let n = node;
  while (
    ts.isParenthesizedExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isSatisfiesExpression(n) ||
    ts.isTypeAssertionExpression(n)
  ) {
    n = n.expression;
  }
  return n;
}

/** Nom d'une déclaration ou d'une propriété (pas une lecture de variable). */
function isNamePosition(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p)) return p.name === id;
  if (ts.isQualifiedName(p)) return p.right === id;
  if (
    ts.isPropertyAssignment(p) ||
    ts.isPropertyDeclaration(p) ||
    ts.isMethodDeclaration(p) ||
    ts.isPropertySignature(p) ||
    ts.isMethodSignature(p) ||
    ts.isGetAccessorDeclaration(p) ||
    ts.isSetAccessorDeclaration(p) ||
    ts.isEnumMember(p) ||
    ts.isJsxAttribute(p)
  ) {
    return p.name === id;
  }
  if (ts.isBindingElement(p)) return p.propertyName === id;
  if (ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) return p.label === id;
  return false;
}

/** Type pur (effacé à l'exécution) : on n'y descend pas. */
function isTypeOnlyNode(node: ts.Node): boolean {
  if (ts.isExpressionWithTypeArguments(node)) return false;
  return (
    ts.isTypeNode(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) // `declare module "x"`
  );
}

/** Relève tous les modules chargés et les formes interdites d'un fichier. */
export function collectUsages(fileName: string, code: string): Usage[] {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  const bindings = collectFileBindings(sf);
  const usages: Usage[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const isCjsFile = /\.(cjs|cts)$/.test(fileName);
  const esm: ts.ResolutionMode = isCjsFile ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext;
  const syntax = (n: ts.Node, rule: string) =>
    usages.push({ kind: "syntax", line: lineOf(n), rule, text: n.getText(sf).slice(0, 80) });
  const moduleUse = (n: ts.Node, specifier: string, mode: ts.ResolutionMode) =>
    usages.push({ kind: "module", specifier, line: lineOf(n), mode });

  // (b) Par prudence : tout appel ou `new` dont le 2e argument CONTIENT
  // `import.meta` (n'importe où dans le sous-arbre) est un import de son 1er
  // argument. La liste blanche de (a), plus bas, refuse déjà ces formes.
  const containsImportMeta = (n: ts.Node): boolean =>
    (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) ||
    (ts.forEachChild(n, (c) => (containsImportMeta(c) ? true : undefined)) ?? false);

  const visit = (node: ts.Node): void => {
    if (isTypeOnlyNode(node)) return;

    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly && isFixedString(node.moduleSpecifier)) {
        moduleUse(node, node.moduleSpecifier.text, esm);
      }
      if (node.attributes) syntax(node.attributes, IMPORT_ATTRIBUTE);
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !node.isTypeOnly && isFixedString(node.moduleSpecifier)) {
        moduleUse(node, node.moduleSpecifier.text, esm);
      }
      if (node.attributes) syntax(node.attributes, IMPORT_ATTRIBUTE);
      if (!node.moduleSpecifier) ts.forEachChild(node, visit);
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference)) {
        if (!node.isTypeOnly && isFixedString(node.moduleReference.expression)) {
          moduleUse(node, node.moduleReference.expression.text, ts.ModuleKind.CommonJS);
        }
        return;
      }
    }

    if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (isFixedString(arg)) moduleUse(node, arg.text, esm);
        else syntax(node, NON_LITERAL);
        if (node.arguments.length > 1) syntax(node.arguments[1]!, IMPORT_ATTRIBUTE);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        if (isFixedString(arg)) moduleUse(node, arg.text, ts.ModuleKind.CommonJS);
        else syntax(node, NON_LITERAL);
      }
      const callee = stripWrappers(node.expression);
      if (
        (ts.isIdentifier(callee) && callee.text === "Function") ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "Function")
      ) {
        syntax(node, EVAL);
      }
    }

    if (ts.isNewExpression(node)) {
      const callee = stripWrappers(node.expression);
      if (
        (ts.isIdentifier(callee) && callee.text === "Function") ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "Function")
      ) {
        syntax(node, EVAL);
      }
      // new Worker(new URL(<calculé>)) : refusé même sans import.meta.
      const calleeName = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      const first = node.arguments?.[0] && stripWrappers(node.arguments[0]);
      if (/Worker$/.test(calleeName) && first && ts.isNewExpression(first)) {
        const urlCallee = stripWrappers(first.expression);
        if (ts.isIdentifier(urlCallee) && urlCallee.text === "URL" && !isFixedString(first.arguments?.[0] && stripWrappers(first.arguments[0]))) {
          syntax(node, NON_LITERAL);
        }
      }
    }

    // new URL("…", import.meta.url) (T06f) : quel que soit l'appel autour
    // (Worker renommé, URL rangée dans une constante, `.href`…), Turbopack
    // copie la cible ou en fait un point d'entrée de fil d'exécution. Tout
    // appel ou `new` dont le 2e argument dépend d'`import.meta` (ou d'une
    // variable qui en vient) est donc relevé comme un import de son 1er
    // argument ; un chemin calculé est refusé.
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.kind !== ts.SyntaxKind.ImportKeyword) {
      const args = node.arguments ?? [];
      if (args.length >= 2 && containsImportMeta(args[1]!)) {
        const first = stripWrappers(args[0]!);
        if (isFixedString(first)) usages.push({ kind: "url", specifier: first.text, line: lineOf(node) });
        else syntax(node, NON_LITERAL);
      }
    }
    // `const { require: r } = module`, `({ eval: e } = globalThis)`…
    if (ts.isBindingElement(node) || ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && isDestructuringTarget(node))) {
      const key = ts.isBindingElement(node)
        ? keyText(node.propertyName ?? node.name)
        : keyText(node.name);
      if (key !== undefined && DESTRUCTURED_KEYS.has(key)) {
        syntax(node, key === "eval" || key === "Function" ? EVAL : LOADER_TRICK);
      }
    }
    if (ts.isIdentifier(node) && !isNamePosition(node)) {
      const name = node.text;
      const p = node.parent;
      if (name === "require") {
        const directCall = ts.isCallExpression(p) && p.expression === node;
        const resolve = ts.isPropertyAccessExpression(p) && p.expression === node && p.name.text === "resolve";
        if (!directCall && !resolve) syntax(p ?? node, REQUIRE_MISUSE);
      } else if (name === "eval") {
        syntax(p ?? node, EVAL);
      }
    }
    if (ts.isIdentifier(node) && (SENSITIVE_NAMES.has(node.text) || BUNDLER_REQUIRE.test(node.text))) {
      syntax(node.parent ?? node, LOADER_TRICK);
    }
    if (ts.isPropertyAccessExpression(node)) {
      const obj = stripWrappers(node.expression);
      const objName = ts.isIdentifier(obj) ? obj.text : "";
      const globalObject = ["module", "globalThis", "global", "self", "window"].includes(objName);
      if (node.name.text === "eval" && globalObject) syntax(node, EVAL);
      if (node.name.text === "require" && globalObject) syntax(node, LOADER_TRICK);
      // (module as any).constructor._load(…) : le chargeur interne de Node.
      if (node.name.text === "constructor" && objName === "module") syntax(node, LOADER_TRICK);
    }
    // import.meta : seulement `.url`, `.dirname`, `.filename` (T06f). Turbopack
    // charge des modules par `import.meta.glob(…)` sans import visible ;
    // `webpackContext` et toute future propriété sont refusés de la même façon,
    // même derrière `as …`, `!`, `satisfies` ou des parenthèses.
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      let child: ts.Node = node;
      let p = node.parent;
      while (
        p &&
        (ts.isParenthesizedExpression(p) ||
          ts.isNonNullExpression(p) ||
          ts.isAsExpression(p) ||
          ts.isSatisfiesExpression(p) ||
          ts.isTypeAssertionExpression(p))
      ) {
        child = p;
        p = p.parent;
      }
      const allowed = p !== undefined && ts.isPropertyAccessExpression(p) && p.expression === child && IMPORT_META_ALLOWED.has(p.name.text);
      if (!allowed) syntax(p ?? node, IMPORT_META);
      else if (ts.isPropertyAccessExpression(p) && p.name.text === "url" && !isAllowedImportMetaUrl(node, bindings)) syntax(p, IMPORT_META_URL);
    }
    if (ts.isElementAccessExpression(node) && isFixedString(node.argumentExpression)) {
      const key = node.argumentExpression.text;
      if (DESTRUCTURED_KEYS.has(key) || key === "constructor" || BUNDLER_REQUIRE.test(key)) {
        syntax(node, LOADER_TRICK);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return usages;
}

// ---------------------------------------------------------------------------
// Résolution
// ---------------------------------------------------------------------------

function loadCompilerOptions(root: string): ts.CompilerOptions {
  const configPath = path.join(root, "tsconfig.json");
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(`tsconfig.json illisible : ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
    },
  });
  if (!parsed) throw new Error(`tsconfig.json introuvable dans ${root}`);
  return parsed.options;
}

/**
 * Jeux de conditions essayés pour chaque import (`imports` / `exports` des
 * package.json) : Next charge `react-server` côté serveur, `node`, `import` ou
 * `require` selon le cas. Chaque cible obtenue est contrôlée.
 */
const CONDITION_SETS: readonly (readonly string[])[] = [
  [],
  ["react-server"],
  ["node"],
  ["react-server", "node"],
  ["import"],
  ["require"],
  ["default"],
  ["browser"],
];

type Resolution =
  | { ok: true; targets: string[]; warnings: string[] }
  | { ok: false; reason: string };

/** Paquet sans types : on retrouve au moins son dossier dans node_modules. */
function findPackageDir(fromDir: string, specifier: string, root: string): string | null {
  const parts = specifier.split("/");
  const pkg = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, "node_modules", pkg);
    if (fs.existsSync(candidate)) return path.join(candidate, ...parts.slice(pkg.split("/").length));
    if (dir === root || path.dirname(dir) === dir) return null;
    dir = path.dirname(dir);
  }
}

function realpath(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/** Chemin réel d'un fichier existant (pas un dossier), sinon null. */
function existingFile(p: string): string | null {
  const real = realpath(p);
  if (!real) return null;
  try {
    return fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

const ok = (targets: string[], warnings: string[] = []): Resolution => ({ ok: true, targets, warnings });

function makeResolver(root: string, options: ts.CompilerOptions, builtins: ReadonlySet<string>) {
  const variants = CONDITION_SETS.map((set) => {
    const o: ts.CompilerOptions = { ...options, customConditions: [...(options.customConditions ?? []), ...set] };
    return { o, cache: ts.createModuleResolutionCache(root, (x) => x, o) };
  });
  const pathsBase =
    (options as ts.CompilerOptions & { pathsBasePath?: string }).pathsBasePath ?? options.baseUrl ?? root;

  /** Fichier visé tel quel (sans deviner d'extension) : ce que prend un bundler s'il existe. */
  const exactCandidates = (specifier: string, importerAbs: string): string[] => {
    if (/^\.\.?(\/|$)/.test(specifier) || specifier.startsWith("/")) {
      return [path.resolve(path.dirname(importerAbs), specifier)];
    }
    const out: string[] = [];
    for (const [pattern, substitutions] of Object.entries(options.paths ?? {})) {
      const star = pattern.indexOf("*");
      let captured: string | null = null;
      if (star === -1) {
        if (specifier === pattern) captured = "";
      } else {
        const pre = pattern.slice(0, star);
        const post = pattern.slice(star + 1);
        if (specifier.startsWith(pre) && specifier.endsWith(post) && specifier.length >= pre.length + post.length) {
          captured = specifier.slice(pre.length, specifier.length - post.length);
        }
      }
      if (captured === null) continue;
      for (const sub of substitutions) out.push(path.resolve(pathsBase, sub.replace("*", captured)));
    }
    return out;
  };

  return (specifier: string, importerAbs: string, mode: ts.ResolutionMode): Resolution => {
    if (/^node:/.test(specifier) || builtins.has(specifier)) {
      return ok([`node:${specifier.replace(/^node:/, "")}`]);
    }
    const looksLocal = /^(\.|\/|@\/|#)/.test(specifier) || specifier.includes("\\");
    const targets: string[] = [];
    for (const { o, cache } of variants) {
      const resolved = ts.resolveModuleName(specifier, importerAbs, o, ts.sys, cache, undefined, mode).resolvedModule
        ?.resolvedFileName;
      if (!resolved) continue;
      const real = realpath(resolved);
      if (!real) return { ok: false, reason: `résolu vers ${resolved}, fichier illisible` };
      if (!targets.includes(real)) targets.push(real);
    }
    const exact = exactCandidates(specifier, importerAbs)
      .map(existingFile)
      .filter((f): f is string => f !== null);

    if (targets.length === 0) {
      // Fichier que TypeScript ne résout pas (CSS, image, fichier sans extension…) :
      // seulement s'il existe au chemin exact.
      if (exact.length > 0) return ok([...new Set(exact)]);
      if (looksLocal) return { ok: false, reason: "chemin local non résolu par TypeScript" };
      const pkgPath = findPackageDir(path.dirname(importerAbs), specifier, root);
      const real = pkgPath ? (realpath(pkgPath) ?? realpath(path.dirname(pkgPath))) : null;
      if (real) return ok([real]);
      return { ok: false, reason: "module introuvable (ni résolu par TypeScript, ni dans node_modules)" };
    }

    const warnings: string[] = [];
    // Un fichier existe au chemin exact mais TypeScript en a choisi un autre
    // (ex. « relais » sans extension et « relais.ts ») : le bundler prend le
    // fichier exact. On contrôle les deux et on refuse l'ambiguïté.
    for (const file of exact) {
      if (!targets.includes(file)) {
        warnings.push("résolution ambiguë : un fichier existe au chemin exact et TypeScript en choisit un autre");
        targets.push(file);
      }
    }
    // Un chemin local qui mène à des fichiers différents selon les conditions
    // (`imports` conditionnels) : suspect, refusé.
    const inRepo = targets.filter((t) => {
      const rel = path.relative(root, t);
      return !rel.startsWith("..") && !rel.split(path.sep).includes("node_modules");
    });
    if (looksLocal && new Set(inRepo).size > 1 && warnings.length === 0) {
      warnings.push("résolution qui dépend des conditions (react-server, node, import…) : refusée pour un chemin local");
    }
    return ok(targets, warnings);
  };
}

// ---------------------------------------------------------------------------
// Contrôle
// ---------------------------------------------------------------------------

/** Chemin existant qui ne diffère de `abs` que par la casse (systèmes insensibles à la casse), sinon null. */
function caseInsensitiveMatch(abs: string): string | null {
  const parts = path.resolve(abs).split(path.sep).filter(Boolean);
  let current = path.parse(path.resolve(abs)).root;
  for (const part of parts) {
    let entries: string[];
    try {
      entries = fs.readdirSync(current);
    } catch {
      return null;
    }
    const found = entries.find((e) => e === part) ?? entries.find((e) => e.toLowerCase() === part.toLowerCase());
    if (found === undefined) return null;
    current = path.join(current, found);
  }
  return realpath(current);
}

function relOrAbs(root: string, abs: string): { rel: string | null; label: string } {
  if (abs.startsWith("node:")) return { rel: null, label: abs };
  const rel = path.relative(root, abs).split(path.sep).join("/");
  if (rel.startsWith("../") || rel === ".." || path.isAbsolute(rel)) return { rel: null, label: abs };
  return { rel, label: rel };
}

const NOT_CODE_NOR_ASSET =
  "cible ni code analysé ni fichier non-code connu : interdite (un bundler pourrait la charger comme du code)";
const NOT_SCANNED =
  "cible non contrôlée par le verrou (dossier non parcouru, node_modules imbriqué…) : interdite";

/**
 * Contrôle complet d'un dépôt (ou d'un dossier de fixtures) : renvoie la liste
 * des violations, vide si tout est conforme.
 */
export function checkImportBoundaries(rootDir: string, options: BoundaryOptions): Violation[] {
  const root = fs.realpathSync.native(rootDir);
  const compilerOptions = loadCompilerOptions(root);
  const resolve = makeResolver(root, compilerOptions, new Set(options.builtinModules ?? []));
  const listing = listSourceFiles(root);
  const violations: Violation[] = [...listing.problems, ...checkBuildConfig(root, listing.all, compilerOptions, new Set(gitFiles(root)))];

  // node_modules racine (lien symbolique compris) : paquets installés.
  const rootNodeModules = [path.join(root, "node_modules"), realpath(path.join(root, "node_modules"))].filter(
    (d): d is string => d !== null,
  );
  const inRootNodeModules = (abs: string) =>
    rootNodeModules.some((d) => {
      const rel = path.relative(d, abs);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });

  // File de travail : une pure déclaration `.d.ts` atteinte par un import est
  // un fichier que le bundler compilera ; on l'ajoute à la liste à analyser.
  const queue = [...listing.files];
  const queued = new Set(queue);

  for (let i = 0; i < queue.length; i++) {
    const file = queue[i]!;
    if (isTestFile(file, options)) continue;
    const abs = path.join(root, file);
    // T212 : lien cassé (ou vers autre chose qu'un fichier) : déjà refusé par
    // listSourceFiles (SYMLINK_RULE) ; le lire lèverait ENOENT.
    if (!isFileOrLinkToFile(abs)) continue;
    const usages = collectUsages(file, fs.readFileSync(abs, "utf8"));
    for (const usage of usages) {
      if (usage.kind === "syntax") {
        violations.push({ file, line: usage.line, target: usage.text, rule: usage.rule });
        continue;
      }
      const { specifier, line } = usage;
      if (usage.kind === "module" && FORBIDDEN_MODULES.test(specifier)) {
        violations.push({ file, line, target: specifier, rule: LOADER_TRICK });
        continue;
      }
      let resolution: Resolution;
      if (usage.kind === "url") {
        // URL absolue (https:, data:…) : pas un fichier du dépôt.
        if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) continue;
        // Dossier (`new URL("../../../drizzle/", import.meta.url)`) : rien n'est compilé.
        if (/\/$/.test(specifier.replace(/[?#].*$/, ""))) continue;
        // Résolue comme le fait le navigateur ou Node : relative au fichier
        // (`x.ts`, `./x`, `../x`, `/x`, `%2e%2e`…), requête et ancre ignorées.
        let wanted: string | null = null;
        try {
          wanted = fileURLToPath(new URL(specifier, pathToFileURL(abs)));
        } catch {
          wanted = null;
        }
        // Fichier absent : rien à copier ni à compiler (permis, comme avant
        // T06f). Mais un fichier qui existe avec une autre casse serait trouvé
        // sous macOS/Windows : on le contrôle alors.
        const real = wanted === null ? null : (realpath(wanted) ?? caseInsensitiveMatch(wanted));
        if (real === null) continue;
        if (fs.statSync(real).isDirectory()) continue; // dossier (ex. drizzle/) : rien n'est compilé
        resolution = ok([real]);
      } else {
        resolution = resolve(specifier, abs, usage.mode);
      }
      if (!resolution.ok) {
        violations.push({ file, line, target: `"${specifier}"`, rule: resolution.reason });
        continue;
      }
      for (const warning of resolution.warnings) {
        violations.push({ file, line, target: `"${specifier}"`, rule: warning });
      }
      for (const targetAbs of resolution.targets) {
        if (targetAbs.startsWith("node:")) continue;
        const target = relOrAbs(root, targetAbs);
        const packaged = inRootNodeModules(targetAbs);
        if (!packaged) {
          if (target.rel === null) {
            violations.push({ file, line, target: target.label, rule: "cible hors du dépôt (ni dans node_modules)" });
            continue;
          }
          if (!listing.all.has(target.rel)) {
            violations.push({ file, line, target: target.label, rule: NOT_SCANNED });
            continue;
          }
          if (DECLARATION_FILE.test(target.rel) && !queued.has(target.rel)) {
            queue.push(target.rel);
            queued.add(target.rel);
          }
          // Fichier non-code (CSS, image, JSON…) : il n'importe rien, ne relaie rien.
          if (ASSET_FILE.test(target.rel)) continue;
          // Ni code analysé ni non-code connu (sans extension, extension
          // inconnue, où qu'il soit : docs/, .github/, fichier caché…) : un
          // bundler pourrait le charger comme du code sans qu'on l'ait lu.
          if (!CODE_FILE.test(target.rel) || !queued.has(target.rel)) {
            violations.push({ file, line, target: target.label, rule: NOT_CODE_NOR_ASSET });
            continue;
          }
        }
        const exact = !packaged && EXACT_IMPORT_EXCEPTIONS.some((e) => e.from === file && e.to === target.rel);
        for (const family of FAMILIES) {
          if (family.matches(packaged ? null : target.rel, targetAbs) && !family.allowedFrom(file) && !exact) {
            violations.push({ file, line, target: target.label, rule: family.rule });
          }
        }
        // (Exception : un point d'entrée hors application — fichier racine comme
        // vitest.config.mts, scripts/… — peut désigner un utilitaire de test par
        // new URL : Next ne le compile pas.)
        const urlFromEntryPoint = usage.kind === "url" && isEntryPoint(file);
        if (!packaged && target.rel !== null && looksLikeTestFile(target.rel, options) && !urlFromEntryPoint) {
          violations.push({
            file,
            line,
            target: target.label,
            rule: "fichier de test importé par du code qui n'est pas un test (il échappe aux frontières)",
          });
        }
      }
    }
  }
  return violations;
}

export function formatViolations(violations: readonly Violation[]): string {
  return violations.map((v) => `${v.file}:${v.line} → ${v.target} → ${v.rule}`).join("\n");
}
