// T05b : connexion client → Mes écrans → voyants → « Rafraîchir la capture » → message.
// Données de démonstration (npm run db:seed) : Le Comptoir a « Vitrine »
// (en ligne, à jour) et « Terrasse » (hors ligne depuis 2 h, avec une capture
// posée par scripts/e2e-capture.ts). Le worker ne
// tourne pas ici : la tâche de capture reste en attente (« déjà demandée » au
// 2e clic, et dès le 1er clic pour le 2e projet qui partage la même base).
import { expect, test } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";

test("client : Mes écrans, voyants, alerte hors ligne, rafraîchir la capture", async ({ page }) => {
  await page.goto("/ecrans");
  await expect(page).toHaveURL(/\/connexion$/);
  await page.getByLabel("E-mail").fill("gerant@lecomptoir.example.com");
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/ecrans$/);

  await expect(page.getByRole("heading", { level: 1, name: "Mes écrans" })).toBeVisible();
  await expect(page.getByTestId("resume-ecrans")).toHaveText("2 écrans · 1 à jour · 1 hors ligne");
  const cartes = page.getByTestId("carte-ecran");
  await expect(cartes).toHaveCount(2);
  const terrasse = cartes.filter({ has: page.getByRole("heading", { name: "Terrasse" }) });
  const vitrine = cartes.filter({ has: page.getByRole("heading", { name: "Vitrine" }) });
  await expect(vitrine.getByTestId("voyant")).toHaveText("En ligne · à jour");
  await expect(terrasse.getByTestId("voyant")).toHaveText("Hors ligne");
  const alertes = page.getByRole("region", { name: "Alertes" });
  await expect(alertes.getByTestId("alerte-hors-ligne").filter({ hasText: "L'écran « Terrasse » ne répond plus depuis 2 h" })).toBeVisible();
  await expect(page.getByText("Boulangerie Martin")).toHaveCount(0);

  // Capture de Terrasse : l'image s'affiche (chargée avec le cookie de session)
  // et l'ouvrir ne déconnecte pas.
  const img = terrasse.getByRole("img", { name: "Dernière capture de l'écran Terrasse" });
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBeGreaterThan(0);
  await expect(terrasse.getByText(/^Capture de /)).toBeVisible();
  const src = (await img.getAttribute("src"))!;
  expect(src).toMatch(/^\/ecrans\/demo-screen-comptoir-terrasse\/capture\?v=\d+$/);
  const image = await page.request.get(src, { maxRedirects: 0 });
  expect(image.status()).toBe(200);
  expect(image.headers()["content-type"]).toBe("image/png");
  expect(image.headers()["x-content-type-options"]).toBe("nosniff");
  expect(image.headers()["cache-control"]).toMatch(/^private/);
  expect(image.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie")).toEqual([]);
  await page.reload();
  await expect(page).toHaveURL(/\/ecrans$/);
  await expect(page.getByRole("heading", { level: 1, name: "Mes écrans" })).toBeVisible();

  // Sur téléphone : une seule colonne.
  if ((page.viewportSize()?.width ?? 1000) < 640) {
    const [a, b] = [(await cartes.nth(0).boundingBox())!, (await cartes.nth(1).boundingBox())!];
    expect(a.x).toBe(b.x);
    expect(b.y).toBeGreaterThan(a.y + a.height - 1);
  }

  const bouton = vitrine.getByRole("button", { name: /Rafraîchir la capture/ });
  const box = (await bouton.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(44);
  await bouton.click();
  await expect(vitrine.getByRole("status")).toHaveText(/^Capture (déjà )?demandée/);
  // L'action rafraîchit la page : la carte montre que la capture est en cours
  // (le worker ne tourne pas ici, la tâche reste en attente).
  await expect(vitrine).toContainText("Pas encore de capture · mise à jour en cours");
  await bouton.click();
  await expect(vitrine.getByRole("status")).toHaveText(/^Capture déjà demandée/);

  await vitrine.getByRole("link", { name: /Modifier/ }).click();
  await expect(page).toHaveURL(/\/ecrans\/demo-screen-comptoir-vitrine$/);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Vitrine");

  // Écran d'un autre client : 404.
  const autre = await page.goto("/ecrans/demo-screen-martin-caisse");
  expect(autre?.status()).toBe(404);
  const autreImage = await page.goto("/ecrans/demo-screen-martin-caisse/capture");
  expect(autreImage?.status()).toBe(404);
});
