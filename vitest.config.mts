import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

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
    // Les tests PGlite dépassent les 5 s par défaut quand la machine est chargée.
    testTimeout: 20_000,
    // Création des bancs (migration PGlite, Xibo simulé) : lente sur une machine chargée.
    hookTimeout: 60_000,
  },
});
