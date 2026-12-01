// T14r — pages de l'équipe Tevee sur téléphone (360 px), en français puis en
// anglais, avec le client « QA Noms longs » (scripts/e2e-qa-telephone.ts :
// noms SANS ESPACE à la longueur maximale des formulaires). Pages : vue
// d'ensemble (/admin : chiffres clés, cartes clients, écran détecté à
// attribuer, préparation en échec, alertes ouvertes), /admin/clients, fiche
// du client (gérants, restaurants, écrans, formulaires, confirmation de
// retrait), fiche d'un écran attribué et d'un écran détecté (suivi de
// préparation, attribution), /admin/ecarts, /admin/journal (filtré sur ce
// client). Exigences (docs/decisions.md, T14o et T14r) : aucun défilement
// horizontal de la page, zones cliquables ≥ 44 × 44 px (règle et exceptions
// de e2e/telephone-outils.ts), et les noms longs bien présents (sinon le
// test ne prouve rien).
// Un dernier test (projet « ordinateur ») vérifie que ces pages ne débordent
// pas non plus à 1024 et 1280 px avec ces noms.
// Comptes dédiés (qa-longs-admin-fr / qa-longs-admin-en, langue posée en
// base) : la langue de admin@example.com n'est jamais modifiée. Rien n'est
// enregistré : le parcours ouvre et referme des boîtes de confirmation.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3191 npx playwright test e2e/admin-telephone.spec.ts --project=telephone
import { expect, test, type Page } from "@playwright/test";
import { adminEn } from "../src/i18n/admin/en";
import { adminFr } from "../src/i18n/admin/fr";
import { en } from "../src/i18n/en";
import { fr } from "../src/i18n/fr";
import { QA_LONG } from "./qa-noms-longs";
import { DEMO_PASSWORD, expectNoHorizontalScroll, expectTargetsBigEnough, WIDTH } from "./telephone-outils";

const CLIENT_ID = "e2e-client-qa-longs";

const ACCOUNTS = [
  { locale: "fr" as const, email: "qa-longs-admin-fr@example.com", ip: "198.51.172.1", d: fr, a: adminFr },
  { locale: "en" as const, email: "qa-longs-admin-en@example.com", ip: "198.51.172.2", d: en, a: adminEn },
];

async function checkPage(page: Page, step: string) {
  await expect(page.locator("main").first(), step).toBeVisible();
  await expectNoHorizontalScroll(page, step, { soft: true });
  await expectTargetsBigEnough(page, step, { soft: true });
}

for (const account of ACCOUNTS) {
  test(`T14r : pages de l'équipe Tevee à 360 px avec des noms très longs, compte en ${account.locale}`, async ({ browser }, info) => {
    test.skip(info.project.name !== "telephone", "Vérification téléphone seulement");
    test.setTimeout(300_000);
    const { d, a } = account;
    const context = await browser.newContext({
      ...info.project.use,
      viewport: { width: WIDTH, height: 760 },
      extraHTTPHeaders: { "x-forwarded-for": account.ip },
    });
    const page = await context.newPage();
    const step = (p: string) => `${account.locale} admin ${p}`;
    try {
      await page.goto("/connexion");
      await page.getByRole("button", { name: account.locale === "en" ? "English" : "Français", exact: true }).click();
      await page.getByLabel(d["login.email"]).fill(account.email);
      await page.getByLabel(d["login.password"]).fill(DEMO_PASSWORD);
      await page.getByRole("button", { name: d["login.submit"], exact: true }).click();
      await expect(page).toHaveURL(/\/admin$/);
      await expect(page.locator("html")).toHaveAttribute("lang", account.locale);

      // Vue d'ensemble : carte du client, écran détecté (et son menu de clients), préparation en échec.
      await expect(page.getByTestId("ligne-client").filter({ hasText: QA_LONG.client })).toHaveCount(1);
      const detected = page.getByTestId("ecran-detecte").filter({ hasText: QA_LONG.screenNew });
      await expect(detected).toHaveCount(1);
      await expect(detected.locator("select option", { hasText: QA_LONG.client }).first()).toBeAttached();
      await expect(page.getByTestId("preparation").filter({ hasText: QA_LONG.screenNew })).toHaveAttribute("data-etat", "failed");
      // Alertes du client : « Détail technique » ouvert (message technique avec les noms longs).
      const alerts = page.getByTestId("alerte-admin").filter({ hasText: QA_LONG.client });
      expect(await alerts.count(), step("/admin alertes du client")).toBeGreaterThan(0);
      for (const summary of await alerts.locator("summary").all()) await summary.click({ timeout: 15_000 });
      await expect(alerts.first().getByTestId("detail-technique")).toBeVisible();
      await checkPage(page, step("/admin (détails des alertes ouverts)"));

      await page.goto("/admin/clients");
      await expect(page.locator("main")).toContainText(QA_LONG.client);
      await checkPage(page, step("/admin/clients"));

      // Fiche du client : gérants, restaurants (formulaires), écrans (changer de restaurant, retirer).
      await page.goto(`/admin/clients/${CLIENT_ID}`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(QA_LONG.client);
      await expect(page.getByTestId("utilisateur")).toHaveCount(2);
      await expect(page.getByTestId("restaurant").filter({ hasText: QA_LONG.restaurantA })).toHaveCount(1);
      await expect(page.locator("main")).toContainText(QA_LONG.screenA);
      await checkPage(page, step("/admin/clients/[id]"));
      await page.getByRole("button", { name: new RegExp(`^${a["admin.screen.remove"]}.*${QA_LONG.screenA}`) }).click({ timeout: 15_000 });
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(QA_LONG.screenA);
      await checkPage(page, step("/admin/clients/[id] (confirmation du retrait)"));
      await dialog.getByRole("button", { name: a["admin.remove.cancel"], exact: true }).click({ timeout: 15_000 });
      await expect(dialog).toBeHidden();

      // Écran attribué : changer de restaurant, changer de client, retirer.
      await page.goto("/admin/ecrans/e2e-screen-qa-longs-a");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(QA_LONG.screenA);
      await expect(page.locator("main")).toContainText(QA_LONG.client);
      await checkPage(page, step("/admin/ecrans/[id] (attribué)"));

      // Écran détecté : suivi du retrait en échec (« Réessayer », détail technique) et attribution.
      await page.goto("/admin/ecrans/e2e-screen-qa-longs-nouveau");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(QA_LONG.screenNew);
      const suivi = page.getByTestId("suivi-preparation");
      await expect(suivi).toHaveAttribute("data-etat", "failed");
      await suivi.locator("summary").click({ timeout: 15_000 });
      await expect(page.getByTestId("detail-technique-tache")).toBeVisible();
      await expect(page.locator("main select option", { hasText: QA_LONG.client }).first()).toBeAttached();
      await checkPage(page, step("/admin/ecrans/[id] (détecté, détail ouvert)"));

      await page.goto("/admin/ecarts");
      const card = page.getByTestId("ecart-ecran").filter({ hasText: QA_LONG.screenA });
      await expect(card).toHaveCount(1);
      await expect(card).toContainText(QA_LONG.mediaA);
      await expect(card).toContainText(QA_LONG.client);
      for (const summary of await card.locator("summary").all()) await summary.click({ timeout: 15_000 });
      await checkPage(page, step("/admin/ecarts (détails ouverts)"));

      await page.goto("/admin/journal");
      await expect(page.locator("main select option", { hasText: QA_LONG.client }).first()).toBeAttached();
      await checkPage(page, step("/admin/journal"));
      await page.goto(`/admin/journal?client=${CLIENT_ID}`);
      await expect(page.getByTestId("ligne-journal").filter({ hasText: QA_LONG.restaurantA })).toHaveCount(1);
      await expect(page.getByTestId("dans-espace").filter({ hasText: QA_LONG.client }).first()).toBeVisible();
      await checkPage(page, step("/admin/journal (filtré sur le client)"));
    } finally {
      await context.close();
    }
  });
}

test("T14r : les mêmes pages sur ordinateur (1024 et 1280 px) ne débordent pas non plus avec ces noms", async ({ browser }, info) => {
  test.skip(info.project.name !== "ordinateur", "Vérification ordinateur seulement");
  // Vu pendant T14r : le tableau des clients de /admin (1280 px : page de 1538 px)
  // et la liste des écrans de la fiche client (1024 px : 1178 px) s'élargissaient
  // avec un nom sans espace.
  test.setTimeout(180_000);
  const context = await browser.newContext({ ...info.project.use, extraHTTPHeaders: { "x-forwarded-for": "198.51.172.3" } });
  const page = await context.newPage();
  try {
    await page.goto("/connexion");
    await page.getByRole("button", { name: "Français", exact: true }).click();
    await page.getByLabel(fr["login.email"]).fill("qa-longs-admin-fr@example.com");
    await page.getByLabel(fr["login.password"]).fill(DEMO_PASSWORD);
    await page.getByRole("button", { name: fr["login.submit"], exact: true }).click();
    await expect(page).toHaveURL(/\/admin$/);
    for (const width of [1024, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      for (const [path, name] of [
        ["/admin", QA_LONG.client],
        ["/admin/clients", QA_LONG.client],
        [`/admin/clients/${CLIENT_ID}`, QA_LONG.restaurantA],
        ["/admin/ecrans/e2e-screen-qa-longs-a", QA_LONG.screenA],
        ["/admin/ecrans/e2e-screen-qa-longs-nouveau", QA_LONG.screenNew],
        ["/admin/ecarts", QA_LONG.mediaA],
        [`/admin/journal?client=${CLIENT_ID}`, QA_LONG.restaurantA],
      ] as const) {
        await page.goto(path);
        await expect(page.locator("main"), path).toContainText(name);
        const scroll = await page.evaluate(() => document.documentElement.scrollWidth);
        expect.soft(scroll, `${width} px ${path} : défilement horizontal`).toBeLessThanOrEqual(width);
      }
    }
  } finally {
    await context.close();
  }
});
