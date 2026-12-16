// T52 — mot de passe perdu : l'équipe Tevee donne un nouveau mot de passe
// initial ; l'appareil connecté du commerçant est déconnecté, l'ancien mot de
// passe est refusé, le nouveau marche. Nom et e-mail très longs, à 360 px sur
// téléphone. Données : le client et son utilisateur sont créés par le parcours.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npx playwright test e2e/mot-de-passe.spec.ts
import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { longWord } from "./qa-noms-longs";
import { DEMO_PASSWORD, expectNoHorizontalScroll, expectTargetsBigEnough, WIDTH } from "./telephone-outils";

const onPhone = (info: TestInfo) => info.project.name === "telephone";

async function fillLogin(page: Page, email: string, password: string) {
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

/** Navigateur à part (ses cookies, son adresse) avec le formulaire de connexion envoyé. */
async function signIn(browser: Browser, info: TestInfo, email: string, password: string, n: number): Promise<Page> {
  const context = await browser.newContext({
    ...info.project.use,
    ...(onPhone(info) ? { viewport: { width: WIDTH, height: 760 } } : {}),
    extraHTTPHeaders: { "x-forwarded-for": `198.51.179.${n + (onPhone(info) ? 20 : 0)}` },
  });
  const page = await context.newPage();
  await page.goto("/connexion");
  await fillLogin(page, email, password);
  return page;
}

async function checkPhone(page: Page, info: TestInfo, step: string) {
  if (!onPhone(info)) return;
  await expectNoHorizontalScroll(page, step);
  await expectTargetsBigEnough(page, step);
}

test("mot de passe perdu : nouveau mot de passe montré une fois, ancien refusé, appareils déconnectés", async ({ browser }, info) => {
  const format = info.project.name;
  const name = longWord("Gerante", 100);
  const email = `${longWord("gerante", 60).toLowerCase()}@t52-${format}.example.com`;
  const admin = await signIn(browser, info, "parcours-admin@example.com", DEMO_PASSWORD, 1);
  await expect(admin).toHaveURL(/\/admin$/);
  await admin.goto("/admin/clients");
  const newClient = admin.getByRole("form", { name: "Nouveau client" });
  await newClient.getByLabel("Nom du commerce").fill(`T52 ${format}`);
  await newClient.getByRole("button", { name: "Créer le client" }).click();
  await expect(admin).toHaveURL(/\/admin\/clients\/[^/?]+\?client=cree$/);

  const newUser = admin.getByRole("form", { name: /^Nouvel utilisateur pour/ });
  await newUser.getByLabel("Nom").fill(name);
  await newUser.getByLabel("E-mail").fill(email);
  await newUser.getByRole("button", { name: "Créer l'utilisateur" }).click();
  const notice = admin.getByTestId("mot-de-passe-initial");
  await expect(notice).toContainText(email);
  const oldPassword = (await notice.locator("code").innerText()).trim();
  await admin.reload();
  await expect(notice).toHaveCount(0);

  const device = await signIn(browser, info, email, oldPassword, 2);
  await expect(device).toHaveURL(/\/ecrans$/);

  // Rien ne part avant la confirmation.
  const open = admin.getByRole("button", { name: /^Nouveau mot de passe initial/ });
  const dialog = admin.getByRole("dialog", { name: `Nouveau mot de passe pour ${name} ?`, exact: true });
  await open.click();
  await expect(dialog).toContainText(email);
  await checkPhone(admin, info, "confirmation du nouveau mot de passe");
  await dialog.getByRole("button", { name: "Annuler", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  await device.reload();
  await expect(device).toHaveURL(/\/ecrans$/);

  // Double clic : une seule demande.
  let sent = 0;
  admin.on("request", (r) => {
    if (r.method() === "POST" && r.headers()["next-action"] !== undefined) sent++;
  });
  await open.click();
  await dialog.getByRole("button", { name: "Oui, changer le mot de passe", exact: true }).dblclick({ force: true });
  await expect(notice).toContainText(`Nouveau mot de passe pour ${name} (${email})`);
  expect(sent).toBe(1);
  const newPassword = (await notice.locator("code").innerText()).trim();
  expect(newPassword).not.toBe(oldPassword);
  await checkPhone(admin, info, "nouveau mot de passe affiché");

  // L'appareil connecté est déconnecté ; l'ancien mot de passe est refusé, le nouveau marche.
  await device.goto("/ecrans");
  await expect(device).toHaveURL(/\/connexion$/);
  await fillLogin(device, email, oldPassword);
  await expect(device.locator("main").getByRole("alert")).toHaveText("E-mail ou mot de passe incorrect.");
  await fillLogin(device, email, newPassword);
  await expect(device).toHaveURL(/\/ecrans$/);

  // Montré une seule fois.
  await admin.reload();
  await expect(open).toBeVisible();
  expect(await admin.content()).not.toContain(newPassword);
  expect(admin.url()).not.toContain(newPassword);
  for (const page of [device, admin]) await page.context().close();
});
