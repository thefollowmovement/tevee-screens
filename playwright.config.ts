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
    // Un autre client à part, « Bistrot Babel » (scripts/e2e-langue.ts, T14q),
    // sert aux parcours en anglais qui refusent tout mot français sur la page :
    // ils ne voient pas les médias ajoutés au Comptoir par d'autres parcours.
    // « La Fabrique » (scripts/e2e-editeur.ts, T14q) sert à e2e/qa-modifier-ecran,
    // qui vide la liste de son écran : Le Comptoir reste intact pour les autres.
    // Règle (docs/decisions.md, T14q) : un parcours qui a besoin d'un état
    // exact a ses propres données, préparées ici par un script scripts/e2e-*.ts.
    // QA T14o : client « QA Noms longs » (scripts/e2e-qa-telephone.ts), noms
    // très longs sans espace ; chargé à chaque lancement depuis T14r (pages de
    // l'équipe Tevee corrigées et vérifiées à 360 px : e2e/admin-telephone.spec.ts).
    // T48 : « La Verrière », « Chez Nino … » et « Le Vieux Four … »
    // (scripts/e2e-parcours.ts) pour e2e/campagne-formulaire et
    // e2e/admin-desactivation (clients dont l'état change pendant le parcours).
    // T55 : « Le Double Zinc », un par format d'écran (scripts/e2e-confirmations.ts),
    // pour e2e/confirmation-commercant. QA T55 : « Atelier Trois Appuis »
    // (scripts/e2e-qa-confirmations.ts) pour e2e/qa-confirmation-commercant.
    // T74 : « Le Grand Comptoir » (scripts/e2e-lisibilite.ts) pour e2e/lisibilite.t74.
    // T75b : « Comptoir des Voisins » (scripts/e2e-voisins.ts) pour e2e/qa-double-clic-voisins.
    // T127 : « Café du Double Clic » (scripts/e2e-double-clic.ts) pour e2e/double-clic-voisins (T57).
    // T172 : « Le Relais Éteint » (scripts/e2e-hors-ligne.ts) pour e2e/express-hors-ligne.t172.
    command: `rm -rf .pglite/e2e .storage/e2e && npm run db:seed && npx tsx --conditions=react-server scripts/e2e-capture.ts && npx tsx --conditions=react-server scripts/e2e-alertes.ts && npx tsx --conditions=react-server scripts/e2e-telephone.ts && npx tsx --conditions=react-server scripts/e2e-langue.ts && npx tsx --conditions=react-server scripts/e2e-editeur.ts && npx tsx --conditions=react-server scripts/e2e-qa-telephone.ts && npx tsx --conditions=react-server scripts/e2e-parcours.ts && npx tsx --conditions=react-server scripts/e2e-confirmations.ts && npx tsx --conditions=react-server scripts/e2e-qa-confirmations.ts && npx tsx --conditions=react-server scripts/e2e-lisibilite.ts && npx tsx --conditions=react-server scripts/e2e-voisins.ts && npx tsx --conditions=react-server scripts/e2e-double-clic.ts && npx tsx --conditions=react-server scripts/e2e-hors-ligne.ts && npx next start -p ${PORT}`,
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
