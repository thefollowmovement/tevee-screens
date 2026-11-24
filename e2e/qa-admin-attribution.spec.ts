// T06b — QA (tour 1), navigateur réel : accès refusé aux commerçants, double
// clic sur les formulaires de création (client, utilisateur), boîte de
// confirmation du retrait, affichage téléphone des pages d'un écran et d'un
// client. Ne modifie pas les données de démonstration partagées avec les
// autres parcours (crée ses propres clients, n'attribue ni ne retire rien).
import { expect, test, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";

async function login(page: Page, email: string, password = DEMO_PASSWORD) {
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

test("commerçant : toutes les pages admin répondent 404", async ({ browser }, testInfo) => {
  const context = await browser.newContext({
    extraHTTPHeaders: { "X-Forwarded-For": `198.51.100.${testInfo.project.name === "ordinateur" ? 40 : 41}` },
  });
  const page = await context.newPage();
  await login(page, "gerant@lecomptoir.example.com");
  await expect(page).toHaveURL(/\/ecrans$/);
  for (const url of [
    "/admin",
    "/admin/clients",
    "/admin/clients/demo-client-martin",
    "/admin/ecrans/demo-screen-martin-caisse",
  ]) {
    const response = await page.goto(url);
    expect(response?.status(), url).toBe(404);
    await expect(page.locator("body"), url).not.toContainText("Boulangerie Martin");
  }
  await context.close();
});

test("double clic sur « Créer le client » puis « Créer l'utilisateur » : un seul client, un seul compte, mot de passe affiché", async ({ page }, testInfo) => {
  const suffix = `${testInfo.project.name}-${Date.now()}`;
  const clientName = `QA Double ${suffix}`;
  const email = `double.${suffix}@qa.example.com`;
  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);

  await page.goto("/admin/clients");
  const nouveau = page.getByRole("form", { name: "Nouveau client" });
  await nouveau.getByLabel("Nom du commerce").fill(clientName);
  await nouveau.getByRole("button", { name: "Créer le client" }).dblclick();
  await expect(page).toHaveURL(/\/admin\/clients\/[^/?]+\?client=cree$/);
  await page.goto("/admin/clients");
  await expect(page.getByRole("list", { name: "Liste des clients" }).getByText(clientName, { exact: true })).toHaveCount(1);
  await page.getByRole("link", { name: `Gérer : ${clientName}` }).click();
  await expect(page.getByRole("heading", { level: 1, name: clientName })).toBeVisible();

  const formUser = page.getByRole("form", { name: `Nouvel utilisateur pour ${clientName}` });
  await formUser.getByLabel("Nom").fill("Double Clic");
  await formUser.getByLabel("E-mail").fill(email);
  await formUser.getByRole("button", { name: "Créer l'utilisateur" }).dblclick();
  // Le mot de passe initial doit rester affiché (pas écrasé par un « e-mail déjà utilisé »).
  const bloc = page.getByTestId("mot-de-passe-initial");
  await expect(bloc).toBeVisible();
  const password = (await bloc.locator("code").innerText()).trim();
  expect(password).toMatch(/^[A-Za-z0-9]{5}(-[A-Za-z0-9]{5}){3}$/);
  expect(page.url()).not.toContain(password);
  await expect(page.getByTestId("utilisateur").filter({ hasText: email })).toHaveCount(1);
});

test("« Retirer du client » : la boîte de confirmation se ferme sans rien faire (Annuler, Échap)", async ({ page }) => {
  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  await page.goto("/admin/ecrans/demo-screen-martin-caisse");
  const url = page.url();
  const open = page.getByRole("button", { name: /^Retirer du client/ });
  await open.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Boulangerie Martin");
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(dialog).toBeHidden();
  await open.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(page.url()).toBe(url);
  await page.reload();
  await expect(page.getByText("Attribué à")).toContainText("Boulangerie Martin");
});

test("téléphone : pages d'un écran et d'un client sans débordement, zones cliquables ≥ 44 px", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "telephone", "vérification propre au téléphone");
  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  const tooSmall: string[] = [];
  for (const url of ["/admin/ecrans/demo-screen-martin-caisse", "/admin/clients/demo-client-martin", "/admin/clients", "/admin"]) {
    await page.goto(url);
    const viewport = page.viewportSize()!;
    expect(await page.evaluate(() => document.documentElement.scrollWidth), url).toBeLessThanOrEqual(viewport.width + 1);
    const targets = page.locator("main button:visible, main a:visible, main select:visible, main input:not([type=hidden]):visible");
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
  expect(tooSmall).toEqual([]);
});
