// T06b — QA (tour 2), navigateur réel : zones cliquables ≥ 44 px de TOUS les
// liens et boutons des pages admin sur téléphone (menu compris, page d'un
// client sans écran, journal), adresses forgées avec caractère nul ou de
// contrôle (404, jamais une page d'erreur), bandeau « … lancé » absent quand
// aucune tâche n'est active. Crée son propre client ; n'attribue ni ne retire rien.
import { expect, test, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";

async function login(page: Page, email: string, password = DEMO_PASSWORD) {
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

async function newEmptyClient(page: Page, name: string): Promise<string> {
  await page.goto("/admin/clients");
  const nouveau = page.getByRole("form", { name: "Nouveau client" });
  await nouveau.getByLabel("Nom du commerce").fill(name);
  await nouveau.getByRole("button", { name: "Créer le client" }).click();
  await expect(page).toHaveURL(/\/admin\/clients\/[^/?]+\?client=cree$/);
  return page.url().replace(/\?.*$/, "").replace(/^https?:\/\/[^/]+/, "");
}

test("téléphone : tous les liens et boutons de toutes les pages admin (menu compris) font au moins 44 px de haut", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "telephone", "vérification propre au téléphone");
  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  const emptyClient = await newEmptyClient(page, `QA Sans écran ${Date.now()}`);
  const urls = [
    "/admin",
    "/admin/clients",
    "/admin/clients/demo-client-martin",
    "/admin/clients/demo-client-comptoir",
    emptyClient,
    "/admin/ecrans/demo-screen-martin-caisse",
    "/admin/ecrans/demo-screen-comptoir-vitrine",
    "/admin/ecrans/demo-screen-non-attribue",
    "/admin/journal",
  ];
  const tooSmall: string[] = [];
  for (const url of urls) {
    const response = await page.goto(url);
    expect(response?.status(), url).toBe(200);
    const viewport = page.viewportSize()!;
    expect(await page.evaluate(() => document.documentElement.scrollWidth), url).toBeLessThanOrEqual(viewport.width + 1);
    const targets = page.locator(
      "body a:visible, body button:visible, body select:visible, body summary:visible, body input:not([type=hidden]):visible",
    );
    const n = await targets.count();
    expect(n, url).toBeGreaterThan(0);
    for (let i = 0; i < n; i++) {
      const target = targets.nth(i);
      const box = await target.boundingBox();
      if (!box) continue;
      if (box.height < 44) {
        const label = (await target.getAttribute("aria-label")) ?? (await target.innerText().catch(() => "")) ?? "";
        tooSmall.push(`${url} : « ${label.trim().slice(0, 60)} » (${Math.round(box.height)} px)`);
      }
    }
  }
  // La page du client sans écran contient bien le lien « vue d'ensemble » (correctif du tour 2).
  await page.goto(emptyClient);
  await expect(page.getByRole("link", { name: "vue d'ensemble", exact: true })).toBeVisible();
  // La page d'un écran attribué contient bien le lien « Attribué à … » (correctif du tour 2).
  await page.goto("/admin/ecrans/demo-screen-martin-caisse");
  await expect(page.getByRole("link", { name: "Boulangerie Martin" })).toBeVisible();
  expect(tooSmall).toEqual([]);
});

test("adresses forgées avec caractère nul ou de contrôle : 404 propre, jamais une page d'erreur", async ({ page }) => {
  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  for (const url of [
    "/admin/ecrans/a%00b",
    "/admin/ecrans/%00",
    "/admin/ecrans/a%07b",
    "/admin/ecrans/a%0Ab",
    "/admin/ecrans/a%7Fb",
    "/admin/clients/a%00b",
    "/admin/clients/%00",
    "/admin/clients/a%1Fb",
  ]) {
    const response = await page.goto(url);
    expect(response?.status(), url).toBe(404);
  }
  // Paramètres d'adresse avec caractère nul : page rendue normalement.
  for (const url of ["/admin?q=a%00b", "/admin/ecrans/demo-screen-martin-caisse?demande=%00", "/admin/clients/demo-client-martin?erreur=%00"]) {
    const response = await page.goto(url);
    expect(response?.status(), url).toBe(200);
  }
});

test("bandeau « Préparation en cours » absent quand aucune tâche n'est active (adresse rechargée ou recopiée)", async ({ page }) => {
  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  for (const demande of ["attribution", "retrait", "relance"]) {
    await page.goto(`/admin/ecrans/demo-screen-martin-caisse?demande=${demande}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    // Aucune préparation active sur cet écran de démonstration : aucun « … lancé ».
    if (await page.getByTestId("suivi-preparation").count()) {
      const etat = await page.getByTestId("suivi-preparation").getAttribute("data-etat");
      test.skip(["pending", "running", "waiting", "retrying"].includes(etat ?? ""), "tâche active dans les données");
    }
    await expect(page.locator("main")).not.toContainText("Préparation en cours : l'écran est attribué");
    await expect(page.locator("main")).not.toContainText("Retrait en cours : l'écran n'est plus attribué");
    await expect(page.locator("main")).not.toContainText("Nouvel essai lancé");
  }
});
