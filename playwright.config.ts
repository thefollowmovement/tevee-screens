// Parcours de bout en bout (navigateur réel) : `npm run build` puis `npm run e2e`.
// Hors de `npm run check` : il faut un navigateur. Si `npx playwright install
// chromium` échoue (réseau), pointer PLAYWRIGHT_CHROME_PATH vers un Chrome déjà
// installé (ex. /usr/bin/google-chrome).
// Le serveur de test utilise une base PGlite jetable (.pglite/e2e) remplie avec
// les données de démonstration, et une clé de signature générée à chaque lancement.
import { randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

const PORT = 3460;
const executablePath = process.env.PLAYWRIGHT_CHROME_PATH || undefined;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  use: {
    baseURL: `http://localhost:${PORT}`,
    launchOptions: executablePath ? { executablePath } : {},
  },
  projects: [
    { name: "ordinateur", use: { ...devices["Desktop Chrome"] } },
    { name: "telephone", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: `rm -rf .pglite/e2e && mkdir -p .pglite && npm run db:seed && npx next start -p ${PORT}`,
    url: `http://localhost:${PORT}/connexion`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      DATABASE_URL: "pglite:./.pglite/e2e",
      BETTER_AUTH_SECRET: randomBytes(32).toString("base64"),
      BETTER_AUTH_URL: `http://localhost:${PORT}`,
    },
  },
});
