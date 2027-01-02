// T06b : vue d'ensemble admin, attribution d'un écran détecté, création d'un
// client et d'un utilisateur, désactivation. Données : `npm run db:seed`
// (écran « Nouvel écran » non attribué). Pas de worker ici : la préparation
// reste « en cours » (jamais de faux succès). Les deux projets (ordinateur,
// téléphone) partagent la base : chacun crée son propre client ; seul le
// projet « ordinateur » attribue l'écran détecté (il n'y en a qu'un).
import { expect, test, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";

async function login(page: Page, email: string, password = DEMO_PASSWORD) {
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

test("admin : crée un client et un utilisateur, attribue l'écran détecté, puis désactive l'utilisateur", async ({ page, browser }, testInfo) => {
  const suffix = testInfo.project.name;
  const clientName = `Institut Éclat ${suffix}`;
  const email = `ines.${suffix}@eclat.example.com`;

  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole("heading", { level: 1, name: "Vue d'ensemble" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Chiffres clés" })).toContainText("Non attribués");
  await expect(page.locator("main [role=alert]")).toHaveCount(0);

  // Nouveau client.
  await page.getByRole("link", { name: "+ Nouveau client" }).click();
  await expect(page).toHaveURL(/\/admin\/clients#nouveau-client$/);
  const nouveau = page.getByRole("form", { name: "Nouveau client" });
  await nouveau.getByLabel("Nom du commerce").fill(clientName);
  await nouveau.getByLabel("Ville (facultatif)").fill("Asnières");
  await nouveau.getByRole("button", { name: "Créer le client" }).click();
  await expect(page).toHaveURL(/\/admin\/clients\/[^/?]+\?client=cree$/);
  await expect(page.getByRole("heading", { level: 1, name: clientName })).toBeVisible();

  // Nouvel utilisateur : mot de passe initial affiché une seule fois.
  const formUser = page.getByRole("form", { name: `Nouvel utilisateur pour ${clientName}` });
  await formUser.getByLabel("Nom").fill("Inès K.");
  await formUser.getByLabel("E-mail").fill(email);
  await formUser.getByRole("button", { name: "Créer l'utilisateur" }).click();
  const bloc = page.getByTestId("mot-de-passe-initial");
  await expect(bloc).toContainText("il ne sera plus affiché");
  const password = (await bloc.locator("code").innerText()).trim();
  expect(password).toMatch(/^[A-Za-z0-9]{5}(-[A-Za-z0-9]{5}){3}$/);
  await expect(page.getByTestId("utilisateur").filter({ hasText: email })).toBeVisible();
  const clientUrl = page.url().replace(/\?.*$/, "");
  await page.goto(clientUrl);
  await expect(page.getByTestId("mot-de-passe-initial")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(password);

  // L'utilisateur se connecte avec ce mot de passe (autre navigateur).
  const other = await browser.newContext({ extraHTTPHeaders: { "X-Forwarded-For": `198.51.100.${suffix === "ordinateur" ? 20 : 21}` } });
  const userPage = await other.newPage();
  await login(userPage, email, password);
  await expect(userPage).toHaveURL(/\/ecrans$/);

  if (suffix === "ordinateur") {
    // Attribution de l'écran détecté à ce client.
    await page.goto("/admin");
    const detectes = page.getByRole("list", { name: "Écrans à attribuer" });
    const carte = detectes.getByTestId("ecran-detecte").filter({ hasText: "Nouvel écran" });
    await expect(carte).toContainText("Écran Xibo n° 4");
    // Libellé « Client et restaurant » (T15a2) : les données de démonstration ont un client à plusieurs restaurants.
    await carte.getByLabel("Client et restaurant", { exact: true }).selectOption({ label: clientName });
    await expect(carte.getByLabel("Nom affiché au client")).toHaveValue("Nouvel écran");
    await carte.getByLabel("Nom affiché au client").fill("Accueil");
    await carte.getByRole("button", { name: /Attribuer et préparer l'écran/ }).click();
    await expect(page).toHaveURL(/\/admin\/ecrans\/[^/?]+\?demande=attribution$/);
    await expect(page.getByRole("heading", { level: 1, name: "Accueil" })).toBeVisible();
    const suivi = page.getByTestId("suivi-preparation");
    await expect(suivi).toContainText("Préparation en cours");
    await expect(suivi).not.toContainText("Écran prêt");
    await suivi.getByText("Détail technique").click();
    await expect(page.getByTestId("detail-technique-tache")).toContainText("Essais");

    // Le client voit son écran (sans jargon).
    await userPage.reload();
    await expect(userPage.getByRole("heading", { name: "Accueil" })).toBeVisible();
    await expect(userPage.locator("main")).not.toContainText(/xibo|playlist|layout/i);
  }

  // Désactivation de l'utilisateur : sa session est refusée à la requête suivante.
  await page.goto(clientUrl);
  const ligne = page.getByTestId("utilisateur").filter({ hasText: email });
  await ligne.getByRole("button", { name: /^Désactiver/ }).click();
  await ligne.getByRole("dialog").getByRole("button", { name: "Oui, désactiver", exact: true }).click();
  await expect(page).toHaveURL(/\?utilisateur=desactive$/);
  await expect(page.getByTestId("utilisateur").filter({ hasText: email })).toContainText("désactivé");
  await userPage.goto("/ecrans");
  await expect(userPage).toHaveURL(/\/connexion$/);
  await other.close();
});

test("téléphone : tableau des clients en cartes, zones cliquables ≥ 44 px", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "telephone", "vérification propre au téléphone");
  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  const ligne = page.getByTestId("ligne-client").filter({ hasText: "Le Comptoir" });
  const box = (await ligne.boundingBox())!;
  const viewport = page.viewportSize()!;
  // Carte pleine largeur (pas de tableau qui déborde).
  expect(box.width).toBeLessThanOrEqual(viewport.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
  await expect(ligne.getByText("Écrans :")).toBeVisible();
  for (const target of [
    ligne.getByRole("button", { name: /Ouvrir son espace/ }),
    ligne.getByRole("link", { name: /Gérer/ }),
  ]) {
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
});
