// T40 : page « introuvable » au nom de Tevee, dans un vrai navigateur : adresse
// inconnue et écran d'un autre client, connecté ou non, code de réponse
// inchangé (404). La page d'erreur imprévue n'a pas de parcours ici : il
// faudrait une page qui casse exprès dans l'application
// (voir src/app/error.t40.test.tsx).
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3140 npx playwright test e2e/pages-erreur.spec.ts
import { expect, test, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";
/** Écran de « Bistrot Babel » (scripts/e2e-langue.ts) : existe, mais pas chez Le Comptoir. */
const OTHER_CLIENT = "/ecrans/e2e-screen-bistrot-babel-ardoise";

async function openNotFound(page: Page, url: string): Promise<string> {
  const response = await page.goto(url);
  expect(response?.status(), url).toBe(404);
  await expect(page.getByRole("heading", { level: 1, name: "Page introuvable" })).toBeVisible();
  const text = await page.locator("body").innerText();
  expect(text, url).not.toMatch(/404|not found|xibo|bistrot|ardoise/i);
  return text;
}

test("sans être connecté : adresse inconnue → page Tevee, puis l'accueil mène à la connexion", async ({ page }) => {
  await openNotFound(page, "/adresse-inconnue");
  const home = page.getByRole("link", { name: "Revenir à l'accueil" });
  expect((await home.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await home.click();
  await expect(page).toHaveURL(/\/connexion$/);
});

test("commerçant : même page pour un écran inexistant, celui d'un autre client et une page de l'équipe Tevee", async ({ page }) => {
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill("gerant@lecomptoir.example.com");
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/ecrans$/);

  const missing = await openNotFound(page, "/ecrans/nexiste-pas");
  expect(await openNotFound(page, OTHER_CLIENT)).toBe(missing);
  expect(await openNotFound(page, "/adresse-inconnue")).toBe(missing);
  expect(await openNotFound(page, "/admin")).toBe(missing);
  await page.getByRole("link", { name: "Revenir à l'accueil" }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
});
