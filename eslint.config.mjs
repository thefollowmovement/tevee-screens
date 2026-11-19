import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// Isolation des clients : le client Drizzle brut (et les pilotes de base) ne
// s'importent que dans la garde d'accès, le module base lui-même, le worker,
// les scripts système et les tests. Tout le reste passe par `@/server/auth`.
// Pas de motif relatif nu (« ./client ») : d'autres modules ont leur propre
// `client.ts` (ex. le client Xibo dans src/server/xibo/).
const RAW_DB_PATTERNS = [
  {
    group: [
      "**/server/db/unsafe-system",
      "**/server/db/client",
      "**/db/unsafe-system",
      "**/db/client",
    ],
    message:
      "Accès brut à la base interdit ici : passez par la garde « @/server/auth » (voir src/server/db/unsafe-system.ts).",
  },
  {
    group: [
      "drizzle-orm/pglite",
      "drizzle-orm/postgres-js",
      "drizzle-orm/*/migrator",
      "postgres",
      "@electric-sql/pglite",
    ],
    message: "Pilote de base interdit ici : passez par la garde « @/server/auth ».",
  },
];

// Modules internes de la garde (ex. attribution d'un écran sans tâche Xibo) :
// réservés aux tests, au worker et au code serveur, jamais à l'interface.
const INTERNAL_AUTH_PATTERN = {
  group: ["**/server/auth/internal", "**/server/auth/internal/*", "**/auth/internal", "**/auth/internal/*"],
  message:
    "Module interne de la garde : réservé aux tests et au code serveur. Utilisez assignScreen / unassignScreen (@/server/screens/assignment).",
};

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
  {
    files: ["src/**/*.{ts,tsx,mts,js,jsx,mjs}"],
    ignores: [
      "src/server/db/**",
      "src/server/auth/**",
      "src/worker/**",
      "src/**/*.test.{ts,tsx}",
    ],
    rules: {
      "no-restricted-imports": ["error", { patterns: RAW_DB_PATTERNS }],
    },
  },
  // Attribution d'un écran : l'interface passe obligatoirement par
  // assignScreen / unassignScreen (src/server/screens/assignment.ts), qui
  // créent la tâche de préparation Xibo. L'attribution SANS tâche Xibo n'est
  // plus exposée par la garde (`data.screens` n'a pas de méthode `assign`) :
  // elle vit dans src/server/auth/internal/screens-assign.ts, dont l'import est
  // interdit ici. Le lint refuse aussi toute écriture de `screens.assign`
  // (point, crochets, chaînage optionnel, destructuration, renommage), pour
  // qu'elle ne réapparaisse pas par mégarde.
  {
    files: ["src/app/**/*.{ts,tsx,mts,js,jsx,mjs}"],
    ignores: ["src/**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [...RAW_DB_PATTERNS, INTERNAL_AUTH_PATTERN] },
      ],
      "no-restricted-syntax": [
        "error",
        { selector: SCREENS_ASSIGN_SELECTOR, message: SCREENS_ASSIGN_MESSAGE },
      ],
    },
  },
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
