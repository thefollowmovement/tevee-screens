import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// Frontières d'import (isolation des clients). Trois familles de modules
// sensibles, chacune avec sa liste de dossiers autorisés ; tout le reste de
// src/ ne peut pas les importer, ni statiquement (`import`, `export … from`),
// ni dynamiquement (`import()`, `require()`).
//
// | Module                                   | Autorisé dans                                   |
// |------------------------------------------|-------------------------------------------------|
// | base brute (unsafe-system, client, pilotes) | server/db, server/auth, worker, tests        |
// | server/auth/internal* (attribution sans Xibo) | server/auth, server/screens, worker, tests |
// | server/auth/repositories* (ex. assignInTx)  | server/auth, tests                           |
//
// « tests » = *.test.ts(x), test-utils, test-fixtures (fichiers ou dossiers).
// Chaque famille a des motifs pour `no-restricted-imports` (syntaxe gitignore)
// et une expression régulière équivalente pour les imports dynamiques
// (`no-restricted-syntax`).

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
    ],
    regex: String.raw`(^|\/)db\/(unsafe-system|client)($|\.|\/)`,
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

// Module interne de la garde (attribution d'un écran sans tâche Xibo).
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

// Fichiers de test (et leurs utilitaires) : aucune frontière d'import.
const TEST_FILES = [
  "src/**/*.test.{ts,tsx}",
  "src/**/test-utils.{ts,tsx}",
  "src/**/test-utils/**",
  "src/**/test-fixtures.{ts,tsx}",
  "src/**/test-fixtures/**",
];

/** Sélecteurs `no-restricted-syntax` pour `import()` et `require()`. */
function dynamicImportSelectors({ regex, message }) {
  return [
    // import("…") et import('…')
    { selector: `ImportExpression[source.value=/${regex}/]`, message },
    // import(`…`) : on regarde chaque morceau fixe du gabarit
    { selector: `ImportExpression > TemplateLiteral > TemplateElement[value.raw=/${regex}/]`, message },
    // require("…")
    {
      selector: `CallExpression[callee.name='require'] > Literal.arguments[value=/${regex}/]`,
      message,
    },
  ];
}

/**
 * Bloc de configuration pour une zone de src/ : interdit les familles de
 * modules données (imports statiques et dynamiques), plus d'éventuels
 * sélecteurs supplémentaires. ESLint applique le DERNIER bloc qui correspond à
 * un fichier pour une même règle : chaque zone doit donc lister TOUTES ses
 * interdictions.
 */
function importZone({ files, ignores = [], restricted, extraSyntax = [] }) {
  return {
    files,
    ignores: [...ignores, ...TEST_FILES],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: restricted.map(({ patterns, message }) => ({ group: patterns, message })) },
      ],
      "no-restricted-syntax": ["error", ...restricted.flatMap(dynamicImportSelectors), ...extraSyntax],
    },
  };
}

const SRC = "{ts,tsx,mts,js,jsx,mjs}";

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
  // src/server/auth/** n'a aucune frontière.
  importZone({
    files: [`src/**/*.${SRC}`],
    ignores: ["src/server/auth/**"],
    restricted: [...RAW_DB, AUTH_INTERNAL, AUTH_REPOSITORIES],
  }),
  // Attribution d'un écran : l'interface passe obligatoirement par
  // assignScreen / unassignScreen (src/server/screens/assignment.ts), qui
  // créent la tâche de préparation Xibo. L'attribution SANS tâche Xibo n'est
  // plus exposée par la garde (`data.screens` n'a pas de méthode `assign`) :
  // elle vit dans src/server/auth/internal/screens-assign.ts, dont l'import est
  // interdit partout sauf dans la garde, src/server/screens, le worker et les
  // tests. Dans src/app/, le lint refuse aussi toute écriture de
  // `screens.assign` (point, crochets, chaînage optionnel, destructuration,
  // renommage), pour qu'elle ne réapparaisse pas par mégarde.
  importZone({
    files: [`src/app/**/*.${SRC}`],
    restricted: [...RAW_DB, AUTH_INTERNAL, AUTH_REPOSITORIES],
    extraSyntax: [{ selector: SCREENS_ASSIGN_SELECTOR, message: SCREENS_ASSIGN_MESSAGE }],
  }),
  importZone({
    files: [`src/server/screens/**/*.${SRC}`],
    restricted: [...RAW_DB, AUTH_REPOSITORIES],
  }),
  importZone({
    files: [`src/server/db/**/*.${SRC}`],
    restricted: [AUTH_INTERNAL, AUTH_REPOSITORIES],
  }),
  importZone({
    files: [`src/worker/**/*.${SRC}`],
    restricted: [AUTH_REPOSITORIES],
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
