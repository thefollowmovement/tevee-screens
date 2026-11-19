import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // `server-only` lève une erreur hors des composants serveur de Next ; en
      // test (Node pur) on le remplace par son module vide.
      "server-only": fileURLToPath(new URL("./node_modules/server-only/empty.js", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}", "mock-xibo/**/*.test.{ts,mts}"],
    // Fuseau métier du projet : les tests de dates tournent en heure de Paris.
    env: { TZ: "Europe/Paris" },
    // Les tests PGlite dépassent les 5 s par défaut quand la machine est chargée.
    testTimeout: 20_000,
  },
});
