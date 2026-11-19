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
