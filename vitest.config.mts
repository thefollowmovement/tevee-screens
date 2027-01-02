import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { AVANCE_ENV, joursAvance } from "./scripts/horloge-avancee.mjs";

// T38 : `TEST_AVANCE_JOURS=366 npx vitest run` avance l'horloge des tests.
const avance = joursAvance(process.env[AVANCE_ENV]);
const preload = new URL("./scripts/horloge-avancee.preload.mjs", import.meta.url);

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // "server-only" lève une erreur hors de Next.js : module vide en test.
      "server-only": fileURLToPath(
        new URL("./src/test-utils/server-only-vide.ts", import.meta.url),
      ),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}", "mock-xibo/**/*.test.{ts,mts}"],
    // Fuseau métier du projet : les tests de dates tournent en heure de Paris.
    env: { TZ: "Europe/Paris" },
    execArgv: avance > 0 ? ["--import", preload.href] : [],
    // T34 : une base PGlite migrée archivée une fois par lancement ; les bases
    // en mémoire des tests en repartent (voir docs/decisions.md).
    globalSetup: ["./src/test-utils/pglite-instantane.global-setup.ts"],
    setupFiles: ["./src/test-utils/pglite-instantane.setup.ts"],
    // Les tests PGlite dépassent les 5 s par défaut quand la machine est chargée.
    testTimeout: 20_000,
    // Création des bancs (migration PGlite, Xibo simulé) : lente sur une machine chargée.
    hookTimeout: 60_000,
  },
});
