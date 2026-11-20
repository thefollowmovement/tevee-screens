// T12 : alertes. Données : scripts/e2e-alertes.ts (Terrasse hors ligne, deux
// envois de média en échec chez Le Comptoir, un écran introuvable réservé à
// l'équipe Tevee). Les deux projets (ordinateur, téléphone) partagent la base :
// chacun marque UNE alerte « tâche en échec » comme traitée.
import { expect, test, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";

async function login(page: Page, email: string) {
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

test("client : résumé sur Mes écrans, page Alertes sans jargon ni alerte réservée", async ({ page }) => {
  await login(page, "gerant@lecomptoir.example.com");
  await expect(page).toHaveURL(/\/ecrans$/);
  const region = page.getByRole("region", { name: "Alertes" });
  await expect(region.getByTestId("resume-alertes")).toContainText(/\d+ alertes? en cours pour votre commerce/);
  // E-mail d'alerte non réglé ici : jamais de promesse « l'équipe est prévenue ».
  await expect(page.getByText("L'équipe Tevee est prévenue.")).toHaveCount(0);
  const lien = region.getByRole("link", { name: "Voir les alertes" });
  expect((await lien.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await lien.click();
  await expect(page).toHaveURL(/\/alertes$/);
  await expect(page.getByRole("heading", { level: 1, name: "Alertes" })).toBeVisible();
  const liste = page.getByRole("region", { name: "Alertes de votre commerce" });
  await expect(liste.getByText("L'écran « Terrasse » ne répond plus")).toBeVisible();
  await expect(liste.getByText("L'envoi du média « Café + croissant 3 € » vers vos écrans n'a pas abouti.").first()).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/xibo|api\/library|introuvable/i);
  // Aucun role="alert" dans la page (le seul de la page est l'annonceur de navigation de Next, hors de <main>).
  await expect(page.locator("main [role=alert]")).toHaveCount(0);
});

test("autre client : ne voit pas les alertes du Comptoir", async ({ page }) => {
  await login(page, "contact@boulangerie-martin.example.com");
  await expect(page).toHaveURL(/\/ecrans$/);
  await page.goto("/alertes");
  await expect(page.getByTestId("aucune-alerte")).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/Terrasse|Café/);
});

test("admin : voit les alertes avec le détail technique, filtre, marque une alerte comme traitée", async ({ page }) => {
  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  const section = page.getByRole("region", { name: "Alertes ouvertes" });
  await expect(section).toBeVisible();
  await expect(page.getByTestId("alertes-client").first()).toContainText(/alerte/);

  await section.getByRole("link", { name: "Tâche en échec" }).click();
  await expect(page).toHaveURL(/\/admin\?type=job_failed#alertes$/);
  const cartes = section.getByTestId("alerte-admin");
  const avant = await cartes.count();
  expect(avant).toBeGreaterThanOrEqual(1);
  await expect(cartes.first()).toHaveAttribute("data-type", "job_failed");
  await cartes.first().getByText("Détail technique").click();
  await expect(cartes.first().getByTestId("detail-technique")).toContainText("Xibo a répondu 500");

  const bouton = cartes.first().getByRole("button", { name: /Marquer comme traitée/ });
  expect((await bouton.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await bouton.click();
  await expect(page).toHaveURL(/\/admin\?alerte=traitee&type=job_failed#alertes$/);
  await expect(page.getByRole("status")).toHaveText("Alerte marquée comme traitée.");
  await expect(section.getByTestId("alerte-admin")).toHaveCount(avant - 1);

  // Tracé dans le journal d'audit.
  await page.getByRole("link", { name: "Journal" }).first().click();
  await expect(page).toHaveURL(/\/admin\/journal$/);
  await expect(page.getByRole("heading", { level: 1, name: "Journal" })).toBeVisible();
  await page.getByLabel("Action").selectOption("alert.handle");
  await page.getByRole("button", { name: "Filtrer" }).click();
  await expect(page).toHaveURL(/action=alert\.handle/);
  await expect(page.getByTestId("ligne-journal").first()).toContainText("Alerte marquée comme traitée");
  await expect(page.getByTestId("ligne-journal").first()).toContainText("Admin Tevee");
});

test("client : le journal d'audit est introuvable (404)", async ({ page }) => {
  await login(page, "gerant@lecomptoir.example.com");
  await expect(page).toHaveURL(/\/ecrans$/);
  const response = await page.goto("/admin/journal");
  expect(response?.status()).toBe(404);
});
