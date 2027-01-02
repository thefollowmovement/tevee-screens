// T14o — revue téléphone AVEC données, à 360 px, en français ET en anglais.
// Le client « Le Petit Zinc » est rempli avant le lancement du serveur par
// scripts/e2e-telephone.ts (deux restaurants, deux écrans avec du contenu,
// trois médias prêts, une campagne en diffusion, une programmée, une terminée,
// une diffusion express en cours, une alerte). Pour chaque page : (a) pas de
// défilement horizontal ; (b) chaque zone cliquable visible de `main` et du
// menu fait au moins 44 × 44 px (exceptions : voir e2e/telephone-outils.ts et
// docs/decisions.md, « 2026-12-01 — T14o ») ; (c) les données sont bien
// affichées (sinon le test ne prouverait rien).
// Comptes : gerant@petitzinc.example.com (français) et
// manager@petitzinc.example.com (anglais, langue posée par le script).
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3171 npx playwright test e2e/telephone-donnees.spec.ts --project=telephone
import { expect, test, type Page } from "@playwright/test";
import { en } from "../src/i18n/en";
import { fr } from "../src/i18n/fr";
import { DEMO_PASSWORD, expectNoHorizontalScroll, expectTargetsBigEnough, WIDTH } from "./telephone-outils";

type Dict = Record<keyof typeof fr, string>;

const SCREEN = "e2e-screen-petit-zinc-comptoir";
const CAMPAIGN = "e2e-campaign-petit-zinc-live";

/**
 * Bloc « Aujourd'hui » de « Mes écrans » (T122) : au moins un créneau du jour
 * visible (« Formule midi », toute la journée), et la pastille d'état de
 * chaque créneau visible en entier : dans la largeur du téléphone, dans sa
 * ligne, texte pas coupé.
 */
async function expectTodaySlotFits(page: Page, d: Dict) {
  const slots = page.getByTestId("creneau-du-jour");
  await expect(slots.first()).toBeVisible();
  await expect(slots.filter({ hasText: "Formule midi" }).first()).toBeVisible();
  const count = await slots.count();
  for (let i = 0; i < count; i++) {
    const slot = slots.nth(i);
    const phase = await slot.getAttribute("data-phase");
    // Sans `data-phase`, le texte attendu ne veut rien dire : le dire tout de suite (T171).
    expect(phase, `créneau ${i} : data-phase absent`).toBeTruthy();
    const expected = d[`screens.slot.${phase}` as keyof Dict];
    expect(expected, `créneau ${i} : data-phase inconnu (« ${phase} »)`).toBeTruthy();
    // La pastille d'état de la ligne (T171 : trouvée par son nom, plus par sa place).
    const badge = slot.getByTestId("etat-creneau");
    await expect(badge).toHaveCount(1);
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText(expected);
    const box = await badge.boundingBox();
    const line = await slot.boundingBox();
    expect(box, `créneau ${i} : pastille sans taille`).not.toBeNull();
    expect(line).not.toBeNull();
    expect(box!.width).toBeGreaterThan(0);
    expect(box!.x, `créneau ${i} : pastille coupée à gauche`).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, `créneau ${i} : pastille hors de l'écran`).toBeLessThanOrEqual(WIDTH);
    expect(box!.x).toBeGreaterThanOrEqual(line!.x - 0.5);
    expect(box!.x + box!.width, `créneau ${i} : pastille hors de sa ligne`).toBeLessThanOrEqual(line!.x + line!.width + 0.5);
    expect(box!.y + box!.height).toBeLessThanOrEqual(line!.y + line!.height + 0.5);
    // Texte entier : rien de caché par la largeur ou la hauteur de la pastille.
    const clipped = await badge.evaluate((el) => el.scrollWidth > el.clientWidth + 0.5 || el.scrollHeight > el.clientHeight + 0.5);
    expect(clipped, `créneau ${i} : texte de la pastille coupé`).toBe(false);
  }
}

/** Page → vérification des données affichées (avant les mesures). */
const PAGES: { path: string; data: (page: Page, d: Dict) => Promise<void> }[] = [
  {
    path: "/ecrans",
    data: async (page, d) => {
      await expect(page.getByTestId("carte-ecran")).toHaveCount(2);
      await expect(page.getByTestId("carte-ecran").filter({ hasText: "Comptoir" })).toHaveCount(1);
      await expect(page.getByTestId("carte-ecran").filter({ hasText: "Salle" })).toHaveCount(1);
      await expectTodaySlotFits(page, d);
    },
  },
  {
    path: `/ecrans/${SCREEN}`,
    data: async (page, d) => {
      await expect(page.getByTestId("element-ecran")).toHaveCount(2);
      await expect(page.getByTestId("element-ecran").first()).toContainText("Menu du jour");
      await expect(page.getByRole("button", { name: d["editor.publish"] })).toBeVisible();
      // Réglages d'un élément (durée, période) ouverts : leurs champs et boutons sont mesurés aussi.
      const details = page.getByTestId("element-ecran").first().locator("details").first();
      await details.locator("summary").click();
      await expect(details).toHaveAttribute("open", "");
    },
  },
  {
    path: "/mediatheque",
    data: async (page, d) => {
      await expect(page.getByTestId("carte-media")).toHaveCount(3);
      await expect(page.getByTestId("etat-media").filter({ hasText: d["mediaState.ready"] })).toHaveCount(3);
    },
  },
  {
    path: "/campagnes",
    data: async (page) => {
      await expect(page.getByTestId("campagne")).toHaveCount(3);
    },
  },
  {
    path: "/campagnes?onglet=en-diffusion",
    data: async (page) => {
      await expect(page.getByTestId("campagne")).toHaveCount(1);
      await expect(page.getByTestId("campagne").first()).toHaveAttribute("data-etat", "live");
      await expect(page.getByTestId("campagne").first()).toContainText("Formule midi");
    },
  },
  {
    path: "/campagnes?onglet=programmees",
    data: async (page) => {
      await expect(page.getByTestId("campagne")).toHaveCount(1);
      await expect(page.getByTestId("campagne").first()).toHaveAttribute("data-etat", "next");
      await expect(page.getByTestId("campagne").first()).toContainText("Soirées jazz");
    },
  },
  {
    path: "/campagnes?onglet=terminees",
    data: async (page) => {
      await expect(page.getByTestId("campagne")).toHaveCount(1);
      await expect(page.getByTestId("campagne").first()).toHaveAttribute("data-etat", "ended");
      await expect(page.getByTestId("campagne").first()).toContainText("Fête des vendanges");
    },
  },
  {
    path: `/campagnes/${CAMPAIGN}/modifier`,
    data: async (page, d) => {
      await expect(page.locator("main input[name=name]")).toHaveValue("Formule midi");
      await expect(page.getByRole("button", { name: d["campaignForm.save"] })).toBeVisible();
    },
  },
  {
    path: "/diffusion-express",
    data: async (page, d) => {
      await expect(page.getByTestId("diffusion")).toHaveCount(1);
      await expect(page.getByTestId("diffusion").first()).toHaveAttribute("data-statut", "live");
      await expect(page.getByTestId("statut-diffusion").first()).toHaveText(d["expressStatus.live"]);
      await expect(page.getByRole("button", { name: d["express.stopLabel"].replace("{name}", "Menu du jour") })).toBeVisible();
    },
  },
  {
    path: "/planning",
    data: async (page) => {
      // Version téléphone : la liste par jour (la grille est réservée à l'ordinateur).
      await expect(page.getByTestId("liste-planning")).toBeVisible();
      await expect(page.getByTestId("grille-planning")).toBeHidden();
      const today = page.getByTestId("jour-planning").filter({ has: page.locator("[data-testid=ligne-planning]") });
      await expect(today.first()).toBeVisible();
      const lines = page.getByTestId("liste-planning").getByTestId("ligne-planning");
      // Une ligne par jour de la semaine pour la campagne « toute la journée » (attente avec nouvel essai).
      await expect(lines.filter({ hasText: "Formule midi" })).toHaveCount(7);
      await expect(page.getByTestId("liste-planning")).toContainText("Formule midi");
      await expect(page.getByTestId("liste-planning")).toContainText("Menu du jour");
    },
  },
  {
    path: "/alertes",
    data: async (page) => {
      // L'alerte du Petit Zinc (envoi en échec de son média « Dessert maison »), et elle seule.
      await expect(page.getByTestId("alerte-client")).toHaveCount(1);
      await expect(page.getByTestId("alerte-client").filter({ hasText: "Dessert maison" })).toBeVisible();
    },
  },
  {
    path: "/reglages",
    data: async (page, d) => {
      await expect(page.getByRole("button", { name: new RegExp(`^${d["restaurantForm.save"]}`) }).first()).toBeVisible();
      await expect(page.locator("main")).toContainText("Le Petit Zinc Gare");
    },
  },
];

const accounts = [
  { locale: "fr" as const, email: "gerant@petitzinc.example.com", ip: "198.51.170.1" },
  { locale: "en" as const, email: "manager@petitzinc.example.com", ip: "198.51.170.2" },
];

for (const account of accounts) {
  test(`téléphone 360 px avec données, compte en ${account.locale} : pas de débordement, zones cliquables ≥ 44 px`, async ({
    browser,
  }, info) => {
    test.skip(info.project.name !== "telephone", "Vérification téléphone seulement");
    test.setTimeout(300_000);
    const d: Dict = account.locale === "en" ? en : fr;
    const context = await browser.newContext({
      ...info.project.use,
      viewport: { width: WIDTH, height: 760 },
      extraHTTPHeaders: { "x-forwarded-for": account.ip },
    });
    const page = await context.newPage();
    try {
      await page.goto("/connexion");
      await page.getByRole("button", { name: account.locale === "en" ? "English" : "Français", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: d["login.heading"] })).toBeVisible();
      await page.getByLabel(d["login.email"]).fill(account.email);
      await page.getByLabel(d["login.password"]).fill(DEMO_PASSWORD);
      await page.getByRole("button", { name: d["login.submit"], exact: true }).click();
      await expect(page).toHaveURL(/\/ecrans$/);

      for (const { path, data } of PAGES) {
        const step = `${account.locale} ${path}`;
        await page.goto(path);
        await expect(page.locator("html"), step).toHaveAttribute("lang", account.locale);
        await expect(page.locator("main").first(), step).toBeVisible();
        await data(page, d);
        await expectNoHorizontalScroll(page, step);
        await expectTargetsBigEnough(page, step, { soft: true });

        if (path === "/diffusion-express") {
          // Boîte de confirmation « Arrêter » : ses boutons aussi ; on annule (rien n'est arrêté).
          await page.getByRole("button", { name: d["express.stopLabel"].replace("{name}", "Menu du jour") }).click();
          const dialog = page.getByRole("dialog");
          await expect(dialog).toBeVisible();
          await expectNoHorizontalScroll(page, `${step} (confirmation)`);
          await expectTargetsBigEnough(page, `${step} (confirmation)`, { soft: true });
          await dialog.getByRole("button", { name: d["express.stopCancel"], exact: true }).click();
          await expect(dialog).toBeHidden();
          await expect(page.getByTestId("diffusion").first()).toHaveAttribute("data-statut", "live");
        }
      }
    } finally {
      await context.close();
    }
  });
}
