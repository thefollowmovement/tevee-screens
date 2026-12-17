// T04 : connexion client → /ecrans ; connexion admin → ouvrir un espace →
// bandeau → quitter. Comptes de démonstration (voir README).
import { expect, test, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";

async function login(page: Page, email: string, password = DEMO_PASSWORD) {
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

test("client : redirigé vers la connexion, erreur générique, puis Mes écrans ; /admin en 404", async ({ page }) => {
  await page.goto("/ecrans");
  await expect(page).toHaveURL(/\/connexion$/);
  await login(page, "gerant@lecomptoir.example.com", "mauvais-mot-de-passe");
  await expect(page.getByText("E-mail ou mot de passe incorrect.")).toBeVisible();
  await login(page, "gerant@lecomptoir.example.com");
  await expect(page).toHaveURL(/\/ecrans$/);
  await expect(page.getByRole("heading", { level: 1, name: "Mes écrans" })).toBeVisible();
  await expect(page.getByTestId("bandeau-espace")).toHaveCount(0);

  const response = await page.goto("/admin");
  expect(response?.status()).toBe(404);

  await page.goto("/ecrans");
  await page.getByRole("button", { name: "Se déconnecter" }).first().click();
  await expect(page).toHaveURL(/\/connexion$/);
  await page.goto("/ecrans");
  await expect(page).toHaveURL(/\/connexion$/);
});

test("admin : ouvrir l'espace d'un client, bandeau visible partout, quitter", async ({ page }) => {
  await page.goto("/");
  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  await page.getByRole("button", { name: /Ouvrir son espace.*Le Comptoir/ }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  const bandeau = page.getByTestId("bandeau-espace");
  await expect(bandeau).toBeVisible();
  await expect(bandeau).toContainText("Vous êtes dans l'espace de Le Comptoir");
  await page.getByRole("link", { name: "Planning", exact: true }).click();
  await expect(page).toHaveURL(/\/planning$/);
  await expect(bandeau).toBeInViewport();
  // Sur ordinateur, le menu latéral commence sous le bandeau (même après défilement).
  if ((page.viewportSize()?.width ?? 0) >= 768) {
    await page.mouse.wheel(0, 2000);
    const b = (await bandeau.boundingBox())!;
    const menu = (await page.locator("aside").boundingBox())!;
    expect(menu.y).toBeGreaterThanOrEqual(b.y + b.height - 1);
    const logo = page.getByRole("img", { name: "tevee" }).first();
    await expect(logo).toBeVisible();
  }
  await bandeau.getByRole("button", { name: "Quitter" }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByTestId("bandeau-espace")).toHaveCount(0);
});

test("la police Albert Sans est chargée depuis notre serveur", async ({ page }) => {
  await page.goto("/connexion");
  const families = await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family);
  });
  expect(families.some((f) => /albert/i.test(f))).toBe(true);
});
