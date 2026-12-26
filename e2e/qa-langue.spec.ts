// T16a — QA : choix de la langue dans un vrai navigateur. Clic « English » sur
// la page de connexion, message d'erreur en anglais, connexion (la langue
// enregistrée — français — fait foi), passage en anglais dans « Réglages »,
// effet immédiat et durable, déconnexion (la page de connexion reprend le
// cookie). Boutons de langue ≥ 44 px. Compte de démonstration (voir README).
import { expect, test, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";
const EMAIL = "gerant@lecomptoir.example.com";

const htmlLang = (page: Page) => page.locator("html").getAttribute("lang");

async function expectLanguageButtons(page: Page, active: "Français" | "English") {
  for (const name of ["Français", "English"] as const) {
    const button = page.getByRole("button", { name, exact: true });
    await expect(button).toHaveAttribute("aria-pressed", String(name === active));
    const box = (await button.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
  }
}

test("langue : connexion en anglais, langue enregistrée qui fait foi, Réglages, déconnexion", async ({ page }) => {
  await page.goto("/connexion");
  expect(await htmlLang(page)).toBe("fr");
  await expect(page.getByRole("heading", { level: 1, name: "Connexion" })).toBeVisible();
  await expectLanguageButtons(page, "Français");

  // Clic « English » : page recalculée tout de suite, <html lang> compris.
  await page.getByRole("button", { name: "English", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
  await expect.poll(() => htmlLang(page)).toBe("en");
  await expectLanguageButtons(page, "English");

  // Erreur de connexion en anglais.
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password").fill("mauvais-mot-de-passe");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Incorrect email or password.")).toBeVisible();

  // Connexion : la langue enregistrée du compte (français) fait foi.
  await page.getByLabel("Password").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  await expect(page.getByRole("link", { name: "Mes écrans", exact: true }).first()).toBeVisible();
  expect(await htmlLang(page)).toBe("fr");

  // Réglages → English : effet immédiat, puis toujours là après rechargement.
  await page.goto("/reglages");
  await expectLanguageButtons(page, "Français");
  await page.getByRole("button", { name: "English", exact: true }).click();
  await expect(page.getByRole("link", { name: "My screens", exact: true }).first()).toBeVisible();
  await expect.poll(() => htmlLang(page)).toBe("en");
  await expectLanguageButtons(page, "English");
  await page.reload();
  await expect(page.getByRole("button", { name: "Sign out" }).first()).toBeVisible();
  expect(await htmlLang(page)).toBe("en");

  // Retour au français (le compte de démonstration reste comme avant).
  await page.getByRole("button", { name: "Français", exact: true }).click();
  await expect(page.getByRole("link", { name: "Mes écrans", exact: true }).first()).toBeVisible();
  await expect.poll(() => htmlLang(page)).toBe("fr");

  // Déconnexion : la page de connexion reprend la langue du cookie (anglais).
  await page.getByRole("button", { name: "Se déconnecter" }).first().click();
  await expect(page).toHaveURL(/\/connexion$/);
  await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
  expect(await htmlLang(page)).toBe("en");

  // Cookie forgé : retour au français, rien d'injecté.
  await page.context().addCookies([
    { name: "tevee.langue", value: "%22%3E%3Cscript%3E", url: page.url() },
  ]);
  await page.reload();
  expect(await htmlLang(page)).toBe("fr");
  await expect(page.getByRole("heading", { level: 1, name: "Connexion" })).toBeVisible();
});
