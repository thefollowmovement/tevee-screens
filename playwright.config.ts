// Parcours de bout en bout (navigateur réel) : `npm run build` puis `npm run e2e`.
// Hors de `npm run check` : il faut un navigateur. Si `npx playwright install
// chromium` échoue (réseau), pointer PLAYWRIGHT_CHROME_PATH vers un Chrome déjà
// installé (ex. /usr/bin/google-chrome).
// Le serveur de test utilise une base PGlite jetable (.pglite/e2e) remplie avec
// les données de démonstration, et une clé de signature générée à chaque lancement.
import { randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 3106);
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
    // Une capture de démonstration est posée sur « Terrasse » (scripts/e2e-capture.ts)
    // et des alertes sont ouvertes (scripts/e2e-alertes.ts). Un client à part,
    // « Le Petit Zinc », est rempli pour la revue téléphone avec données
    // (scripts/e2e-telephone.ts, T14o) : les autres parcours ne le voient pas.
    // QA T14o : client « QA Noms longs » (scripts/e2e-qa-telephone.ts), noms
    // très longs sans espace, seulement avec E2E_QA_NOMS_LONGS=1 : ses noms font
    // déborder le tableau de bord admin à 360 px et gênent e2e/alertes.spec.ts.
    command: `rm -rf .pglite/e2e .storage/e2e && npm run db:seed && npx tsx --conditions=react-server scripts/e2e-capture.ts && npx tsx --conditions=react-server scripts/e2e-alertes.ts && npx tsx --conditions=react-server scripts/e2e-telephone.ts${process.env.E2E_QA_NOMS_LONGS ? " && npx tsx --conditions=react-server scripts/e2e-qa-telephone.ts" : ""} && npx next start -p ${PORT}`,
    url: `http://localhost:${PORT}/connexion`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      DATABASE_URL: "pglite:./.pglite/e2e",
      STORAGE_DIR: "./.storage/e2e",
      BETTER_AUTH_SECRET: randomBytes(32).toString("base64"),
      BETTER_AUTH_URL: `http://localhost:${PORT}`,
      // `next start` tourne en mode production : http accepté seulement parce
      // que c'est la machine locale (voir src/server/auth/config.ts).
      AUTORISER_HTTP_LOCAL: "1",
      // Les tests jouent le rôle d'un proxy : chaque contexte envoie sa propre
      // adresse dans X-Forwarded-For (dernière valeur = adresse retenue).
      TRUSTED_PROXY_HOPS: "1",
    },
  },
});
