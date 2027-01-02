// T15c3 : l'admin crée un compte gérant limité à Bastille sur la page du
// client « Le Comptoir » (données `npm run db:seed` : Bastille avec la
// Vitrine, Montmartre avec la Terrasse), se déconnecte ; le gérant se
// connecte avec le mot de passe affiché et ne voit que Bastille. Les deux
// projets (ordinateur, téléphone) partagent la base : chacun crée son compte.
import { expect, test, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";

async function login(page: Page, email: string, password = DEMO_PASSWORD) {
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

test("admin : crée un gérant limité à Bastille ; le gérant ne voit que Bastille", async ({ page }, testInfo) => {
  const suffix = testInfo.project.name;
  const email = `lea.${suffix}@lecomptoir.example.com`;

  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  await page.goto("/admin/clients/demo-client-comptoir");
  await expect(page.getByRole("heading", { level: 1, name: "Le Comptoir" })).toBeVisible();

  // Nouvel utilisateur limité à Bastille.
  const formUser = page.getByRole("form", { name: "Nouvel utilisateur pour Le Comptoir" });
  await formUser.getByLabel("Nom").fill(`Léa ${suffix}`);
  await formUser.getByLabel("E-mail").fill(email);
  const acces = formUser.getByRole("group", { name: "Accès du compte" });
  await expect(acces.getByRole("radio", { name: "Accès à tous les restaurants" })).toBeChecked();
  await acces.getByRole("checkbox", { name: "Le Comptoir Bastille" }).check();
  await expect(acces.getByRole("radio", { name: "Seulement ces restaurants :" })).toBeChecked();
  await formUser.getByRole("button", { name: "Créer l'utilisateur" }).click();
  const bloc = page.getByTestId("mot-de-passe-initial");
  await expect(bloc).toContainText("il ne sera plus affiché");
  await expect(bloc).toContainText("Limité à : Le Comptoir Bastille");
  const password = (await bloc.locator("code").innerText()).trim();

  // La ligne du compte dit son accès en clair.
  const ligne = page.getByTestId("utilisateur").filter({ hasText: email });
  await expect(ligne.getByTestId("acces-utilisateur")).toHaveText("Limité à : Le Comptoir Bastille");
  await ligne.getByText("Restaurants de ce compte").click();
  await expect(ligne.getByRole("checkbox", { name: "Le Comptoir Bastille" })).toBeChecked();
  await expect(ligne.getByRole("checkbox", { name: "Le Comptoir Montmartre" })).not.toBeChecked();
  // Cases, choix et boutons du compte : au moins 44 px de haut, sans débordement.
  // T51 : la fenêtre de confirmation est dans la ligne ; on l'ouvre, sinon ses boutons mesurent 0.
  await ligne.getByRole("button", { name: /^Désactiver/ }).click();
  await expect(ligne.getByRole("dialog")).toBeVisible();
  const heights = await ligne.locator("summary, input:not([type=hidden]), button, label").evaluateAll((els) =>
    els.map((el) => ({ text: (el.textContent ?? "").trim().slice(0, 40), h: el.getBoundingClientRect().height })),
  );
  expect(heights.filter((x) => x.h < 44)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await ligne.getByRole("dialog").getByRole("button", { name: "Annuler", exact: true }).click();
  await expect(ligne.getByRole("dialog")).toBeHidden();
  if (process.env.E2E_CAPTURE) await ligne.screenshot({ path: `${process.env.E2E_CAPTURE}/acces-${suffix}.png` });

  // Déconnexion de l'admin, connexion du gérant avec le mot de passe affiché.
  await page.getByRole("button", { name: "Se déconnecter" }).first().click();
  await expect(page).toHaveURL(/\/connexion$/);
  await login(page, email, password);
  await expect(page).toHaveURL(/\/ecrans$/);
  await expect(page.getByRole("heading", { name: "Vitrine" })).toBeVisible();
  const main = page.locator("main");
  await expect(main).not.toContainText("Terrasse");
  await expect(main).not.toContainText("Montmartre");
  await expect(page.getByTestId("filtre-restaurant")).toHaveCount(0);
});
