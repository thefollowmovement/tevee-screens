// T07b : Médiathèque dans un vrai navigateur (ordinateur et téléphone).
// Le worker ne tourne pas pendant ces tests (base PGlite propre au serveur
// Next) : un média importé reste « Envoi vers les écrans… ». Le passage à
// « Prêt » et la suppression effective sont testés contre le Xibo simulé dans
// src/server/media/library.test.ts.
import { expect, test, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";
/** PNG 1 × 1 valide (lisible par ffprobe si le serveur l'a). */
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

async function login(page: Page, email: string) {
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

test("Médiathèque : connexion, import par le bouton, état d'envoi, suppression refusée avec la liste des endroits", async ({ page }, testInfo) => {
  await page.goto("/mediatheque");
  await expect(page).toHaveURL(/\/connexion$/);
  await login(page, "gerant@lecomptoir.example.com");
  await expect(page).toHaveURL(/\/ecrans$/);
  await page.getByRole("link", { name: "Médiathèque" }).click();
  await expect(page).toHaveURL(/\/mediatheque$/);
  await expect(page.getByRole("heading", { level: 1, name: "Médiathèque" })).toBeVisible();
  // Média de démonstration du Comptoir ; jamais ceux de la boulangerie.
  await expect(page.getByRole("heading", { name: "Café + croissant 3 €" })).toBeVisible();
  await expect(page.getByText("Croissants du jour")).toHaveCount(0);

  // Import par le bouton « Choisir des fichiers » (vrai <label> relié au champ fichier).
  const name = `Promo ${testInfo.project.name}.png`;
  await page.getByLabel("Choisir des fichiers").setInputFiles({ name, mimeType: "image/png", buffer: TINY_PNG });
  await expect(page.getByText("Reçu : envoi vers les écrans en cours")).toBeVisible();
  const card = page.getByTestId("carte-media").filter({ has: page.getByRole("heading", { name }) });
  await expect(card).toBeVisible();
  await expect(card.getByTestId("etat-media")).toHaveText(/Envoi vers les écrans…|Prêt/);

  // Fichier refusé (contrôle avant envoi) : message clair, les autres fichiers ne sont pas bloqués.
  await page.getByLabel("Choisir des fichiers").setInputFiles([
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("bonjour") },
  ]);
  await expect(page.getByRole("alert").filter({ hasText: "Format non pris en charge" })).toBeVisible();

  // Recherche côté serveur (paramètre d'URL).
  await page.getByLabel("Rechercher un média").fill("croissant");
  await page.getByRole("button", { name: "Rechercher" }).click();
  await expect(page).toHaveURL(/\/mediatheque\?q=croissant$/);
  await expect(page.getByTestId("carte-media")).toHaveCount(1);
  await page.getByRole("link", { name: "Voir tous les médias" }).click();
  await expect(page.getByTestId("carte-media").first()).toBeVisible();

  // Suppression d'un média utilisé : boîte de dialogue, puis refus avec la liste des endroits.
  const cafe = page.getByTestId("carte-media").filter({ has: page.getByRole("heading", { name: "Café + croissant 3 €" }) });
  await cafe.getByRole("button", { name: /^Supprimer/ }).click();
  const dialog = page.getByRole("dialog", { name: "Supprimer « Café + croissant 3 € » ?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(dialog).toBeHidden();
  await cafe.getByRole("button", { name: /^Supprimer/ }).click();
  await dialog.getByRole("button", { name: "Oui, supprimer" }).click();
  const refusal = cafe.getByRole("alert");
  await expect(refusal).toContainText("encore utilisé");
  await expect(refusal.getByRole("listitem")).toHaveText(["L'écran « Vitrine »"]);

  // Pendant l'envoi vers les écrans, la suppression n'est pas proposée (elle serait refusée).
  if ((await card.getByTestId("etat-media").textContent())?.includes("Envoi")) {
    await expect(card.getByRole("button", { name: /^Supprimer/ })).toHaveCount(0);
  }

  // Zones cliquables d'au moins 44 px.
  for (const target of [page.getByText("Choisir des fichiers"), cafe.getByRole("button", { name: /^Supprimer/ })]) {
    const box = (await target.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
});

test("Médiathèque : fichier d'un autre commerce introuvable, non connecté refusé", async ({ page, request }) => {
  // Non connecté : 401 sur les fichiers.
  const anonymous = await request.get("/api/medias/00000000-0000-4000-8000-000000000003/fichier");
  expect(anonymous.status()).toBe(401);
  // La boulangerie ne lit pas le média du Comptoir.
  await page.goto("/connexion");
  await login(page, "contact@boulangerie-martin.example.com");
  await expect(page).toHaveURL(/\/ecrans$/);
  const other = await page.request.get("/api/medias/00000000-0000-4000-8000-000000000003/fichier");
  expect(other.status()).toBe(404);
  expect(other.headers()["x-content-type-options"]).toBe("nosniff");
});
