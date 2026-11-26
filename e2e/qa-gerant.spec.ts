// T15c3 — QA de bout en bout du compte gérant (données `npm run db:seed` :
// Le Comptoir avec Bastille/Vitrine et Montmartre/Terrasse).
// 1. L'admin crée un compte sans restriction, puis règle ses restaurants avec
//    le formulaire repliable : la confirmation est lisible, les cases restent
//    dans l'état enregistré, « aucune case » est refusé.
// 2. Le gérant est connecté dans un autre navigateur pendant que l'admin le
//    limite à Bastille : effet immédiat au rechargement, `?restaurant=<id de
//    Montmartre>` forgé ne montre rien de Montmartre.
import { expect, test, type Browser, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";
const MONTMARTRE = "demo-restaurant-comptoir-montmartre";

async function login(page: Page, email: string, password = DEMO_PASSWORD) {
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

/** Autre navigateur (les réglages du projet, dont la taille d'écran, sont repris). */
async function newPage(browser: Browser, ip: string) {
  const context = await browser.newContext({ extraHTTPHeaders: { "X-Forwarded-For": ip } });
  return context.newPage();
}

test("QA gérant : réglage de l'accès, effet immédiat sur la session ouverte, filtre forgé", async ({ browser }, testInfo) => {
  const suffix = testInfo.project.name;
  const email = `qa-gerant.${suffix}@lecomptoir.example.com`;
  const name = `QA Gérant ${suffix}`;
  const admin = await newPage(browser, suffix === "ordinateur" ? "203.0.113.61" : "203.0.113.71");
  const gerant = await newPage(browser, suffix === "ordinateur" ? "203.0.113.62" : "203.0.113.72");

  // --- L'admin crée un compte avec accès à tous les restaurants.
  await login(admin, "admin@example.com");
  await expect(admin).toHaveURL(/\/admin$/);
  await admin.goto("/admin/clients/demo-client-comptoir");
  const formUser = admin.getByRole("form", { name: "Nouvel utilisateur pour Le Comptoir" });
  await formUser.getByLabel("Nom").fill(name);
  await formUser.getByLabel("E-mail").fill(email);
  await formUser.getByRole("button", { name: "Créer l'utilisateur" }).click();
  const bloc = admin.getByTestId("mot-de-passe-initial");
  await expect(bloc).toContainText("il ne sera plus affiché");
  await expect(admin.getByTestId("acces-nouveau-compte")).toHaveCount(0);
  const password = (await bloc.locator("code").innerText()).trim();

  const ligne = admin.getByTestId("utilisateur").filter({ hasText: email });
  await expect(ligne.getByTestId("acces-utilisateur")).toHaveText("Tous les restaurants");

  // --- Le gérant se connecte (autre navigateur) : il voit les deux restaurants.
  await login(gerant, email, password);
  await expect(gerant).toHaveURL(/\/ecrans$/);
  await expect(gerant.locator("main")).toContainText("Terrasse");

  // --- « Seulement ces restaurants » sans case : refusé.
  await ligne.getByText("Restaurants de ce compte").click();
  const reglage = ligne.getByRole("form", { name: `Restaurants de ${name}` });
  await reglage.getByRole("radio", { name: "Seulement ces restaurants :" }).check();
  await reglage.getByRole("button", { name: "Enregistrer l'accès" }).click();
  await expect(reglage).toContainText("Cochez au moins un restaurant.");
  await expect(ligne.getByTestId("acces-utilisateur")).toHaveText("Tous les restaurants");

  // --- Limité à Bastille : confirmation, libellé, cases dans l'état enregistré.
  await reglage.getByRole("checkbox", { name: "Le Comptoir Bastille" }).check();
  await reglage.getByRole("button", { name: "Enregistrer l'accès" }).click();
  await expect(reglage).toContainText(`Accès de ${name} enregistré : limité à Le Comptoir Bastille.`);
  await expect(ligne.getByTestId("acces-utilisateur")).toHaveText("Limité à : Le Comptoir Bastille");
  // Rechargement : le formulaire, juste après l'envoi, ne montre pas l'état enregistré
  // (voir le test `test.fail` plus bas) ; après rechargement, il est juste.
  await admin.reload();
  await ligne.getByText("Restaurants de ce compte").click();
  await expect(reglage.getByRole("checkbox", { name: "Le Comptoir Bastille" })).toBeChecked();
  await expect(reglage.getByRole("checkbox", { name: "Le Comptoir Montmartre" })).not.toBeChecked();
  await expect(reglage.getByRole("radio", { name: "Seulement ces restaurants :" })).toBeChecked();
  expect(await admin.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // --- Effet immédiat sur la session déjà ouverte du gérant.
  await gerant.reload();
  await expect(gerant.getByRole("heading", { name: "Vitrine" })).toBeVisible();
  await expect(gerant.locator("main")).not.toContainText("Terrasse");
  await expect(gerant.locator("main")).not.toContainText("Montmartre");
  await expect(gerant.getByTestId("filtre-restaurant")).toHaveCount(0);

  // --- Filtre forgé vers Montmartre : rien de Montmartre.
  for (const path of [`/ecrans?restaurant=${MONTMARTRE}`, `/campagnes?restaurant=${MONTMARTRE}`]) {
    await gerant.goto(path);
    await expect(gerant.locator("main")).not.toContainText("Terrasse");
    await expect(gerant.locator("main")).not.toContainText("Montmartre");
  }
  // Écran de Montmartre ouvert directement : introuvable.
  const response = await gerant.goto("/ecrans/demo-screen-comptoir-terrasse");
  expect(response?.status()).toBe(404);

  // --- Retour à « tous » : la Terrasse revient pour le gérant.
  await reglage.getByRole("radio", { name: "Accès à tous les restaurants" }).check();
  await expect(reglage.getByRole("checkbox", { name: "Le Comptoir Bastille" })).not.toBeChecked();
  await reglage.getByRole("button", { name: "Enregistrer l'accès" }).click();
  await expect(reglage).toContainText(`Accès de ${name} enregistré : tous les restaurants.`);
  await expect(ligne.getByTestId("acces-utilisateur")).toHaveText("Tous les restaurants");
  await gerant.goto("/ecrans");
  await expect(gerant.locator("main")).toContainText("Terrasse");

  await admin.context().close();
  await gerant.context().close();
});

// BUG (T15c3, tour 1) : après « Enregistrer l'accès », React remet le formulaire
// à son état d'origine (celui du premier affichage) alors que l'état interne et
// le libellé disent l'accès enregistré. Le formulaire montre alors « Accès à tous
// les restaurants » sans case cochée pour un compte qui vient d'être limité ;
// un second clic sur « Enregistrer l'accès » (sans rien toucher) rend au gérant
// l'accès à TOUS les restaurants. Attendu : le formulaire montre l'accès
// enregistré, et un second envoi ne change rien.
test("QA gérant : après « Enregistrer l'accès », le formulaire montre l'accès enregistré ; un second envoi ne l'élargit pas", async ({
  browser,
}, testInfo) => {
  test.fail(true, "bug T15c3 : formulaire remis à l'état du premier affichage après l'envoi");
  const suffix = testInfo.project.name;
  const email = `qa-renvoi.${suffix}@lecomptoir.example.com`;
  const name = `QA Renvoi ${suffix}`;
  const admin = await newPage(browser, suffix === "ordinateur" ? "203.0.113.63" : "203.0.113.73");
  await login(admin, "admin@example.com");
  await expect(admin).toHaveURL(/\/admin$/);
  await admin.goto("/admin/clients/demo-client-comptoir");
  const formUser = admin.getByRole("form", { name: "Nouvel utilisateur pour Le Comptoir" });
  await formUser.getByLabel("Nom").fill(name);
  await formUser.getByLabel("E-mail").fill(email);
  await formUser.getByRole("button", { name: "Créer l'utilisateur" }).click();
  await expect(admin.getByTestId("mot-de-passe-initial")).toBeVisible();

  const ligne = admin.getByTestId("utilisateur").filter({ hasText: email });
  await ligne.getByText("Restaurants de ce compte").click();
  const reglage = ligne.getByRole("form", { name: `Restaurants de ${name}` });
  await reglage.getByRole("checkbox", { name: "Le Comptoir Bastille" }).check();
  await reglage.getByRole("button", { name: "Enregistrer l'accès" }).click();
  await expect(reglage).toContainText(`Accès de ${name} enregistré : limité à Le Comptoir Bastille.`);

  // Second envoi sans rien toucher : l'accès doit rester limité à Bastille.
  await reglage.getByRole("button", { name: "Enregistrer l'accès" }).click();
  await admin.waitForLoadState("networkidle");
  await admin.reload();
  await expect(admin.getByTestId("utilisateur").filter({ hasText: email }).getByTestId("acces-utilisateur")).toHaveText(
    "Limité à : Le Comptoir Bastille",
    { timeout: 5_000 },
  );
  await admin.context().close();
});

// BUG (même cause) : formulaire « Nouvel utilisateur » après une première
// création limitée à Bastille. Le formulaire est vidé et affiche « Accès à tous
// les restaurants », mais l'état interne garde Bastille : dès que l'admin coche
// Montmartre pour le second compte, Bastille se re-coche toute seule et le
// second compte est créé limité à Bastille + Montmartre (attendu : Montmartre).
test("QA gérant : deux créations de suite, la case cochée du second compte le limite bien", async ({ browser }, testInfo) => {
  test.fail(true, "bug T15c3 : formulaire remis à l'état du premier affichage après l'envoi");
  const suffix = testInfo.project.name;
  const admin = await newPage(browser, suffix === "ordinateur" ? "203.0.113.64" : "203.0.113.74");
  await login(admin, "admin@example.com");
  await expect(admin).toHaveURL(/\/admin$/);
  await admin.goto("/admin/clients/demo-client-comptoir");
  const formUser = admin.getByRole("form", { name: "Nouvel utilisateur pour Le Comptoir" });
  const acces = formUser.getByRole("group", { name: "Accès du compte" });

  const first = `qa-premier.${suffix}@lecomptoir.example.com`;
  await formUser.getByLabel("Nom").fill(`QA Premier ${suffix}`);
  await formUser.getByLabel("E-mail").fill(first);
  await acces.getByRole("checkbox", { name: "Le Comptoir Bastille" }).check();
  await formUser.getByRole("button", { name: "Créer l'utilisateur" }).click();
  await expect(admin.getByTestId("acces-nouveau-compte")).toContainText("Limité à : Le Comptoir Bastille");

  const second = `qa-second.${suffix}@lecomptoir.example.com`;
  await formUser.getByLabel("Nom").fill(`QA Second ${suffix}`);
  await formUser.getByLabel("E-mail").fill(second);
  await acces.getByRole("checkbox", { name: "Le Comptoir Montmartre" }).check();
  // Comme au premier affichage : cocher une case choisit « Seulement ces restaurants ».
  await expect(acces.getByRole("radio", { name: "Seulement ces restaurants :" })).toBeChecked({ timeout: 5_000 });
  await formUser.getByRole("button", { name: "Créer l'utilisateur" }).click();
  await expect(admin.getByTestId("mot-de-passe-initial")).toContainText(second);
  await expect(admin.getByTestId("utilisateur").filter({ hasText: second }).getByTestId("acces-utilisateur")).toHaveText(
    "Limité à : Le Comptoir Montmartre",
    { timeout: 5_000 },
  );
  await admin.context().close();
});
