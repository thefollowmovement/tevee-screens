// QA T59 — messages justes dans un vrai navigateur : bouton d'une campagne
// touché sans JavaScript, ou avant que la page soit prête ; aide « hors
// ligne » et refus de la diffusion express. Campagne « Goûter » du « Double
// Zinc » (remise en diffusion à la fin) ; « Bistrot Babel » : aucun écran
// prêt, « Patio » hors ligne (rien n'est modifié).
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npx playwright test e2e/qa-t59-messages.spec.ts
import { expect, test, type Browser, type BrowserContextOptions, type Page, type TestInfo } from "@playwright/test";
import { DEMO_PASSWORD, WIDTH } from "./telephone-outils";

const onPhone = (info: TestInfo) => info.project.name === "telephone";

/** Connexion (avec JavaScript), puis page neuve avec les mêmes cookies et les options demandées. */
async function open(browser: Browser, info: TestInfo, email: string, n: number, options: BrowserContextOptions = {}): Promise<Page> {
  const common: BrowserContextOptions = {
    ...info.project.use,
    viewport: onPhone(info) ? { width: WIDTH, height: 760 } : { width: 1280, height: 768 },
    extraHTTPHeaders: { "x-forwarded-for": `198.51.159.${n + (onPhone(info) ? 100 : 0)}` },
  };
  const first = await browser.newContext(common);
  const login = await first.newPage();
  await login.goto("/connexion");
  await login.getByLabel("E-mail").fill(email);
  await login.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await login.getByRole("button", { name: "Se connecter" }).click();
  await expect(login).toHaveURL(/\/ecrans$/);
  const storageState = await first.storageState();
  await first.close();
  return (await browser.newContext({ ...common, ...options, storageState })).newPage();
}
const zinc = (info: TestInfo) => `${info.project.name}@double-zinc.example.com`;

/** Messages affichés sous les boutons, ligne par ligne. */
function campaignRow(page: Page) {
  const row = page.getByTestId("campagne").filter({ has: page.getByRole("heading", { name: "Goûter", exact: true }) });
  const answers = page.getByTestId("campagne").locator('p[role="status"], p[role="alert"]');
  return {
    press: (name: "Pause" | "Reprendre") => row.getByRole("button", { name: `${name} « Goûter »`, exact: true }).click(),
    /** Un seul message dans toute la liste, et sous cette campagne. */
    async expectOnlyAnswer(text: RegExp) {
      await expect(answers).toHaveCount(1);
      await expect(row.locator('p[role="status"]')).toHaveText(text);
    },
    button: (name: "Pause" | "Reprendre") => row.getByRole("button", { name: `${name} « Goûter »`, exact: true }),
    answers,
  };
}

test("QA T59 campagnes : sans JavaScript, « Pause » puis « Reprendre » — la réponse est sous la campagne, une seule à la fois", async ({ browser }, info) => {
  const page = await open(browser, info, zinc(info), 1, { javaScriptEnabled: false });
  await page.goto("/campagnes");
  const row = campaignRow(page);
  await expect(row.answers).toHaveCount(0);
  await row.press("Pause");
  await expect(row.button("Reprendre")).toBeVisible();
  await row.expectOnlyAnswer(/pause/i);
  await row.press("Reprendre");
  await expect(row.button("Pause")).toBeVisible();
  await row.expectOnlyAnswer(/repris|remis/i);
  await page.context().close();
});

test("QA T59 campagnes : « Pause » touché avant que la page soit prête — réponse affichée, gardée quand elle devient prête, remplacée par la suivante", async ({ browser }, info) => {
  const page = await open(browser, info, zinc(info), 2);
  // Réseau lent : les scripts de la page n'arrivent pas tant qu'on ne les libère pas.
  let release: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/_next\/static\/.*\.js/, async (route) => {
    await ready;
    await route.continue().catch(() => undefined);
  });
  await page.goto("/campagnes", { waitUntil: "commit" });
  const row = campaignRow(page);
  await row.press("Pause");
  await expect(row.button("Reprendre")).toBeVisible();
  await row.expectOnlyAnswer(/pause/i);
  release();
  await page.waitForLoadState("networkidle");
  await row.expectOnlyAnswer(/pause/i);
  await page.waitForTimeout(700);
  await row.press("Reprendre");
  await expect(row.button("Pause")).toBeEnabled();
  await row.expectOnlyAnswer(/repris|remis/i);
  await page.context().close();
});

test("QA T59 diffusion express : aucun écran prêt, l'un hors ligne — pas d'aide « hors ligne », refus sans position fausse", async ({ browser }, info) => {
  const page = await open(browser, info, "equipe@bistrot-babel.example.com", 4);
  const help = page.getByText(/Les écrans hors ligne ne sont pas cochés d'office|Offline screens aren't checked by default/);
  await page.goto("/diffusion-express");
  await page.waitForLoadState("networkidle");
  await expect(page.getByTestId("ecran-choix").filter({ hasText: /Hors ligne|Offline/ })).toHaveCount(1);
  await expect(help).toHaveCount(0);
  await page.getByRole("button", { name: /^(Diffuser maintenant|Broadcast now)$/ }).click();
  await expect(page.getByTestId("erreur-formulaire")).toHaveText(/^(Vérifiez les champs signalés dans le formulaire|Check the fields marked in the form)\.$/);
  await expect(page.getByTestId("erreur-champ-mediaId")).toBeVisible();
  await expect(help).toHaveCount(0);
  await page.context().close();
});
