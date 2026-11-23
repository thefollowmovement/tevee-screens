import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// ALERTE RAPIDE SEULEMENT. La garantie est le test d'architecture
// src/architecture/import-boundaries.test.ts (T06d), qui résout chaque import
// avec TypeScript puis `realpath` et ne lit aucun commentaire eslint-disable.
//
// Frontières d'import (isolation des clients). Quatre familles de modules
// sensibles, chacune avec sa liste de dossiers autorisés ; tout le reste du
// code ne peut pas les importer, ni statiquement (`import`, `export … from`,
// `import x = require()`), ni dynamiquement (`import()`, `require()`).
//
// | Module                                        | Autorisé dans                                     |
// |-----------------------------------------------|---------------------------------------------------|
// | base brute (unsafe-system, client, pilotes)   | src/server/db, src/server/auth, src/worker, scripts/, mock-xibo/, tests |
// | auth/internal* (attribution sans tâche Xibo)  | src/server/auth, src/server/screens, src/worker (sauf fichiers index), tests |
// | auth/repositories* (ex. assignInTx)           | src/server/auth, tests                            |
// | fichiers de test (test-utils, test-fixtures, *.test) | tests seulement                            |
//
// Tout autre dossier du dépôt (lib/, e2e/…) : zone par défaut, tout interdit.
//
// « tests » = *.test.ts(x), mock-xibo/**/*.test.mts (ce que Vitest exécute),
// test-utils.ts(x), test-fixtures.ts(x), dossiers test-utils/ et
// test-fixtures/. Ils n'ont aucune frontière, mais le code applicatif ne peut
// pas les importer (sinon ils serviraient de relais).
//
// Règles générales, partout hors tests :
// - chemin d'import non normalisé (« // », « /./ », « dossier/../ ») refusé :
//   TypeScript et les bundlers le résolvent quand même vers le vrai module ;
// - `import()` / `require()` dont l'argument n'est pas une chaîne fixe
//   (variable, concaténation, gabarit avec `${…}`) refusé : le lint ne
//   pourrait pas savoir quel module est chargé ;
// - `require` seulement en appel direct avec chaîne fixe, ou `require.resolve`.
//
// Chaque famille a des motifs pour `no-restricted-imports` (syntaxe gitignore,
// insensible à la casse) et une expression régulière équivalente pour
// `no-restricted-syntax` (imports dynamiques, `require`, `import x = require`).

// Base brute : le client Drizzle brut (et les pilotes de base) ne s'importent
// que dans la garde d'accès, le module base lui-même, le worker, les scripts
// système et les tests. Tout le reste passe par `@/server/auth`. Pas de motif
// relatif nu (« ./client ») : d'autres modules ont leur propre `client.ts`
// (ex. le client Xibo dans src/server/xibo/).
const RAW_DB_MESSAGE =
  "Accès brut à la base interdit ici : passez par la garde « @/server/auth » (voir src/server/db/unsafe-system.ts).";
const DB_DRIVER_MESSAGE = "Pilote de base interdit ici : passez par la garde « @/server/auth ».";
const RAW_DB = [
  {
    patterns: [
      "**/db/unsafe-system",
      "**/db/unsafe-system.*",
      "**/db/client",
      "**/db/client.*",
      // Ressources uniques du processus (la base brute y est rangée, T05b).
      "**/db/process-singleton",
      "**/db/process-singleton.*",
    ],
    regex: String.raw`(^|\/)db\/(unsafe-system|client|process-singleton)($|\.|\/)`,
    message: RAW_DB_MESSAGE,
  },
  {
    patterns: [
      "drizzle-orm/pglite",
      "drizzle-orm/postgres-js",
      "drizzle-orm/*/migrator",
      "postgres",
      "@electric-sql/pglite",
    ],
    regex: String.raw`^(drizzle-orm\/(pglite|postgres-js)|postgres|@electric-sql\/pglite)($|\/)|^drizzle-orm\/.+\/migrator`,
    message: DB_DRIVER_MESSAGE,
  },
];

// Module interne de la garde. Depuis T06f, le dossier src/server/auth/internal/
// n'existe plus (l'attribution sans tâche Xibo vit dans src/test-utils/) ; la
// famille reste pour qu'un futur module interne soit protégé d'office.
// `auth/**/internal*` couvre aussi les chemins détournés
// (« auth/./internal », « auth/../auth/internal », extension « .ts »).
const AUTH_INTERNAL = {
  patterns: ["**/auth/internal*", "**/auth/**/internal*"],
  regex: String.raw`(^|\/)auth\/(.*\/)?internal`,
  message:
    "Module interne de la garde : réservé à src/server/auth, src/server/screens, au worker et aux tests. Utilisez assignScreen / unassignScreen (@/server/screens/assignment).",
};

// Dépôts de la garde (fonctions brutes comme `assignInTx`, qui écrivent sans
// les contrôles de `getDataAccess()`) : réservés à la garde et aux tests.
const AUTH_REPOSITORIES = {
  patterns: ["**/auth/repositories*", "**/auth/**/repositories*"],
  regex: String.raw`(^|\/)auth\/(.*\/)?repositories`,
  message:
    "Dépôt interne de la garde : réservé à src/server/auth et aux tests. Passez par getDataAccess() (@/server/auth).",
};

// Fichiers de test (et leurs utilitaires) : aucune frontière d'import, sauf
// sous src/app, src/pages, app/ et pages/ (routes Next, voir plus bas)...
// Les fichiers de test exemptés sont exactement ceux que Vitest exécute
// (voir `include` dans vitest.config.mts), plus les utilitaires de test.
// Un `x.test.mts` dans src/ n'est pas exécuté par Vitest : il n'est pas exempté.
const TEST_FILES = [
  "**/*.test.{ts,tsx}",
  "mock-xibo/**/*.test.mts",
  "**/test-utils.{ts,tsx}",
  "**/test-utils/**",
  "**/test-fixtures.{ts,tsx}",
  "**/test-fixtures/**",
];
// ... donc le code applicatif ne doit jamais les importer (relais).
const TEST_IMPORTS = {
  patterns: ["**/test-utils*", "**/test-fixtures*", "**/*.test", "**/*.test.*"],
  regex: String.raw`(^|\/)(test-utils|test-fixtures)|\.test($|\.)`,
  message: "Fichier de test importé par le code de l'application : interdit (il échappe aux frontières d'import).",
};

const ALL_EXT = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";

// Chemin non normalisé : « // », « /./ » (ou « /. » final), ou un segment
// « .. » qui n'est pas dans la suite de « ./ » / « ../ » en tête du chemin
// (« x/../ », « .x/../ », « .../../ »). Lecture de la 3e branche : on saute
// le préfixe `(./|../)*`, le segment suivant ne doit être ni « . » ni « .. »
// (sinon il ferait encore partie du préfixe), et un « .. » apparaît plus loin.
// Restent permis : « ../../x », « ./../x », « .. », « . », « ./.well-known ».
const UNNORMALIZED_PATH = String.raw`\/\/|\/\.(\/|$)|^(\.\.?\/)*(?!\.\.?(\/|$))[^\/]+\/(.*\/)?\.\.(\/|$)`;
const UNNORMALIZED_MESSAGE =
  "Chemin d'import non normalisé (« // », « /./ » ou « dossier/../ ») : écrivez le chemin direct du module.";
const REQUIRE_MESSAGE =
  "`require` utilisé autrement qu'en appel direct avec un chemin fixe (ou `require.resolve`) : interdit hors des tests.";
const NON_LITERAL_MESSAGE =
  "import() / require() avec un chemin calculé : interdit hors des tests (écrivez le chemin en toutes lettres).";

// Argument fixe = chaîne, ou gabarit sans `${…}`.
const FIXED = (arg) => `:matches([${arg}.type='Literal'], [${arg}.type='TemplateLiteral'][${arg}.expressions.length=0])`;

/**
 * Sélecteurs qui visent la chaîne d'un import, quelle que soit sa forme :
 * `import … from`, `export … from`, `import x = require()`, `import()`,
 * `require()` (chaîne ou gabarit sans `${…}`).
 */
function sourceSelectors(regex, message) {
  const re = `/${regex}/i`;
  return [
    `ImportDeclaration[source.value=${re}]`,
    `ExportNamedDeclaration[source.value=${re}]`,
    `ExportAllDeclaration[source.value=${re}]`,
    `TSImportEqualsDeclaration > TSExternalModuleReference > Literal[value=${re}]`,
    `ImportExpression[source.value=${re}]`,
    // `value.cooked` = la chaîne réellement chargée (échappements \x69, \u{69},
    // continuations de ligne décodés), pas le texte tel qu'écrit.
    `ImportExpression > TemplateLiteral > TemplateElement[value.cooked=${re}]`,
    `CallExpression[callee.name='require'] > Literal.arguments[value=${re}]`,
    `CallExpression[callee.name='require'] > TemplateLiteral.arguments > TemplateElement[value.cooked=${re}]`,
  ].map((selector) => ({ selector, message }));
}

const IMPORT_ATTRIBUTE_MESSAGE = "attribut d'import interdit (chargeur Turbopack possible)";
const IMPORT_META_URL_MESSAGE =
  "import.meta.url hors liste blanche : seulement new URL(\"chemin fixe\", import.meta.url) (2e argument direct) ou fileURLToPath(import.meta.url).";
const IMPORT_META_MESSAGE =
  "import.meta autre que .url, .dirname, .filename : interdit hors des tests (import.meta.glob, webpackContext… chargent des modules sans import visible).";

/** Règles générales, appliquées à toutes les zones hors tests. */
const GENERAL_SYNTAX = [
  ...sourceSelectors(UNNORMALIZED_PATH, UNNORMALIZED_MESSAGE),
  // `with { turbopackLoader: … }` (ou `assert { … }`) : chargeur maison par import (T06e).
  {
    selector: ":matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration)[attributes.length>0]",
    message: IMPORT_ATTRIBUTE_MESSAGE,
  },
  { selector: "ImportExpression[options.type]", message: IMPORT_ATTRIBUTE_MESSAGE },
  // import.meta : seulement .url, .dirname, .filename (T06f). `import.meta.glob`
  // (Turbopack) charge des modules sans import visible. Derrière `as …`, `!`
  // ou `satisfies`, le parent n'est plus l'accès direct : refusé aussi.
  {
    selector:
      "MetaProperty[meta.name='import'][property.name='meta']:not(MemberExpression[computed=false]:matches([property.name='url'], [property.name='dirname'], [property.name='filename']) > MetaProperty.object)",
    message: IMPORT_META_MESSAGE,
  },
  // import.meta.url en liste blanche (T06f, tour 3) : seulement en 2e argument
  // direct d'un appel ou d'un new (new URL("chemin fixe", import.meta.url)), ou
  // seul argument de fileURLToPath(…). Variable, fonction, gabarit,
  // concaténation, ternaire, `?.`, `as` : refusés (Turbopack suit ces détours).
  {
    selector: [
      "MemberExpression[object.type='MetaProperty'][object.meta.name='import'][property.name='url']",
      ":not(:matches(CallExpression, NewExpression) > MemberExpression.arguments:nth-child(2)[optional=false])",
      ":not(CallExpression:matches([callee.name='fileURLToPath'], [callee.property.name='fileURLToPath'])[arguments.length=1] > MemberExpression.arguments[optional=false])",
    ].join(""),
    message: IMPORT_META_URL_MESSAGE,
  },
  { selector: `ImportExpression:not(${FIXED("source")})`, message: NON_LITERAL_MESSAGE },
  { selector: `CallExpression[callee.name='require']:not(${FIXED("arguments.0")})`, message: NON_LITERAL_MESSAGE },
  // new URL(<calculé>, import.meta.url) (T06f) : Turbopack en fait une copie ou
  // un fil d'exécution ; le chemin doit être écrit en toutes lettres.
  {
    selector: `:matches(NewExpression, CallExpression)[arguments.1.type='MemberExpression'][arguments.1.object.type='MetaProperty']:not(${FIXED("arguments.0")})`,
    message: NON_LITERAL_MESSAGE,
  },
  // `require` ne s'écrit qu'en appel direct `require("…")` / `` require(`…`) ``
  // ou en `require.resolve(…)`. Tout le reste (`require!(…)`,
  // `(require as any)(…)`, `(require satisfies NodeRequire)(…)`, `(0, require)`,
  // `const r = require`, `require.call(…)`) est refusé : une fois les types
  // effacés, ces formes chargent un module sans que le lint voie lequel.
  // (`x.require` et une clé `require` d'objet, de classe ou de type ne sont pas visés.)
  {
    selector: [
      "Identifier[name='require']",
      ":not(MemberExpression[computed=false] > Identifier.property)",
      ":not(:matches(Property, PropertyDefinition, MethodDefinition, TSPropertySignature, TSMethodSignature) > Identifier.key)",
      `:not(CallExpression${FIXED("arguments.0")} > Identifier.callee)`,
      ":not(MemberExpression[computed=false][property.name='resolve'] > Identifier.object)",
    ].join(""),
    message: REQUIRE_MESSAGE,
  },
];

/**
 * Bloc de configuration pour une zone : interdit les familles de modules
 * données (imports statiques et dynamiques), applique les règles générales,
 * plus d'éventuels sélecteurs supplémentaires. ESLint applique le DERNIER
 * bloc qui correspond à un fichier pour une même règle : chaque zone doit donc
 * lister TOUTES ses interdictions. Les fichiers de test sont exclus, sauf si
 * `exemptTests` vaut false (arborescences de routes Next).
 */
// `Symbol.for("tevee.…")` (T05b) donne accès aux ressources uniques du
// processus rangées sur globalThis, dont la base brute
// (src/server/db/process-singleton.ts) : réservé à src/server/db et à la garde
// (src/server/auth). Refusé dans toutes les autres zones (worker compris).
const PROCESS_RESOURCE_MESSAGE = "Ressource réservée à la base et à la garde : passez par « @/server/auth ».";
const PROCESS_RESOURCE_SYNTAX = [
  {
    selector: "CallExpression[callee.object.name='Symbol'][callee.property.name='for'] > Literal[value=/^tevee\\./]",
    message: PROCESS_RESOURCE_MESSAGE,
  },
  {
    selector:
      "CallExpression[callee.object.name='Symbol'][callee.property.name='for'] > TemplateLiteral > TemplateElement:first-child[value.raw=/^tevee\\./]",
    message: PROCESS_RESOURCE_MESSAGE,
  },
];

function importZone({ files, restricted, extraSyntax = [], exemptTests = true, processResources = false }) {
  return {
    files,
    ...(exemptTests ? { ignores: TEST_FILES } : {}),
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: restricted.map(({ patterns, message }) => ({ group: patterns, message })) },
      ],
      "no-restricted-syntax": [
        "error",
        ...GENERAL_SYNTAX,
        ...restricted.flatMap(({ regex, message }) => sourceSelectors(regex, message)),
        ...(processResources ? [] : PROCESS_RESOURCE_SYNTAX),
        ...extraSyntax,
      ],
    },
  };
}

// `screens.assign` sous toutes ses formes courantes. `S` = expression qui
// désigne les dépôts d'écrans (`screens`, `x.screens`, `x['screens']`),
// `A` = la clé `assign` (identifiant ou chaîne).
const S_OBJ = ":matches([object.name='screens'], [object.property.name='screens'], [object.property.value='screens'])";
const A_PROP = ":matches([property.name='assign'], [property.value='assign'])";
const A_KEY = "Property:matches([key.name='assign'], [key.value='assign'])";
const SCREENS_ASSIGN_SELECTOR = [
  // data.screens.assign, screens.assign, data.screens?.assign, data.screens['assign']
  `MemberExpression${S_OBJ}${A_PROP}`,
  // const { assign } = data.screens ; const { assign: a } = screens
  `VariableDeclarator:matches([init.name='screens'], [init.property.name='screens'], [init.property.value='screens']) > ObjectPattern > ${A_KEY}`,
  // ({ assign } = data.screens)
  `AssignmentExpression:matches([right.name='screens'], [right.property.name='screens'], [right.property.value='screens']) > ObjectPattern > ${A_KEY}`,
  // const { screens: { assign } } = data ; ({ screens: { assign } }) en paramètre
  `Property:matches([key.name='screens'], [key.value='screens']) > ObjectPattern > ${A_KEY}`,
].join(", ");
const SCREENS_ASSIGN_MESSAGE =
  "screens.assign est réservé aux tests et au code interne : utilisez assignScreen / unassignScreen (@/server/screens/assignment).";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Zones, de la plus générale à la plus précise (la dernière l'emporte).
  // Zone par défaut : tout le dépôt (un nouveau dossier racine comme lib/ ou
  // e2e/ ne doit pas pouvoir servir de relais). Tout est interdit.
  importZone({
    files: [`**/*.${ALL_EXT}`],
    restricted: [...RAW_DB, AUTH_INTERNAL, AUTH_REPOSITORIES, TEST_IMPORTS],
  }),
  // scripts/ et mock-xibo/ : base brute permise, mais ni module interne ni
  // dépôts de la garde. Les fichiers racine n'y ont plus droit depuis T06e
  // (liste ROOT_FILES_WITH_RAW_DATABASE du test d'architecture, vide).
  importZone({
    files: [`scripts/**/*.${ALL_EXT}`, `mock-xibo/**/*.${ALL_EXT}`],
    restricted: [AUTH_INTERNAL, AUTH_REPOSITORIES, TEST_IMPORTS],
  }),
  importZone({
    files: [`src/**/*.${ALL_EXT}`],
    restricted: [...RAW_DB, AUTH_INTERNAL, AUTH_REPOSITORIES, TEST_IMPORTS],
  }),
  // Attribution d'un écran : l'interface passe obligatoirement par
  // assignScreen / unassignScreen (src/server/screens/assignment.ts), qui
  // créent la tâche de préparation Xibo. L'attribution SANS tâche Xibo n'est
  // plus exposée par la garde (`data.screens` n'a pas de méthode `assign`) :
  // depuis T06f, elle n'existe que dans src/test-utils/screens-assign.ts
  // (réservé aux tests). Dans src/app/, le lint refuse aussi toute écriture de
  // `screens.assign` (point, crochets, chaînage optionnel, destructuration,
  // renommage), pour qu'elle ne réapparaisse pas par mégarde.
  // Arborescences de routes Next (src/app, src/pages, et app/, pages/ à la
  // racine, prioritaires pour Next) : aucun fichier n'y est exempté comme test,
  // quel que soit son nom (`src/app/test-utils/page.tsx` est une route publiée).
  importZone({
    files: [`src/app/**/*.${ALL_EXT}`, `src/pages/**/*.${ALL_EXT}`, `app/**/*.${ALL_EXT}`, `pages/**/*.${ALL_EXT}`],
    restricted: [...RAW_DB, AUTH_INTERNAL, AUTH_REPOSITORIES, TEST_IMPORTS],
    extraSyntax: [{ selector: SCREENS_ASSIGN_SELECTOR, message: SCREENS_ASSIGN_MESSAGE }],
    exemptTests: false,
  }),
  importZone({
    files: [`src/server/screens/**/*.${ALL_EXT}`],
    restricted: [...RAW_DB, AUTH_REPOSITORIES, TEST_IMPORTS],
  }),
  importZone({
    files: [`src/server/db/**/*.${ALL_EXT}`],
    restricted: [AUTH_INTERNAL, AUTH_REPOSITORIES, TEST_IMPORTS],
    processResources: true,
  }),
  importZone({
    files: [`src/worker/**/*.${ALL_EXT}`],
    restricted: [AUTH_REPOSITORIES, TEST_IMPORTS],
  }),
  // Fichiers index (« barils ») de src/server/screens et du worker : pas de
  // module interne, pour qu'il ne soit pas réexposé par `@/server/screens`.
  importZone({
    files: [`src/server/screens/**/index.${ALL_EXT}`],
    restricted: [...RAW_DB, AUTH_INTERNAL, AUTH_REPOSITORIES, TEST_IMPORTS],
  }),
  importZone({
    files: [`src/worker/**/index.${ALL_EXT}`],
    restricted: [AUTH_INTERNAL, AUTH_REPOSITORIES, TEST_IMPORTS],
  }),
  // La garde elle-même : seulement les règles générales et l'interdiction
  // d'importer un fichier de test.
  importZone({
    files: [`src/server/auth/**/*.${ALL_EXT}`],
    restricted: [TEST_IMPORTS],
    processResources: true,
  }),
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
