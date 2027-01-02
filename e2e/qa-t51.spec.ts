// QA T51 — cas limites dans un vrai navigateur (ordinateur, puis 360 px) :
// - fenêtre de confirmation : clavier seul, Échap, retour du focus, taille des
//   boutons, rien ne déborde, en français et en anglais, avec des noms très longs ;
// - double clic sur « Oui, désactiver », client ou utilisateur déjà désactivé
//   dans un autre onglet ;
// - création refusée plusieurs fois puis réussie, mot de passe jamais réaffiché ;
// - raison sous « Jusqu'à la fermeture » et message des réglages.
// Données : les clients désactivés ici sont créés par le parcours lui-même.
// « QA Noms longs » est seulement regardé (fenêtres ouvertes puis refermées).
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3251 npx playwright test e2e/qa-t51.spec.ts
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { translateAdmin } from "../src/i18n/admin";
import { translate } from "../src/i18n";
import { QA_LONG } from "./qa-noms-longs";
import { DEMO_PASSWORD, expectNoHorizontalScroll, expectTargetsBigEnough, MIN_TARGET, WIDTH } from "./telephone-outils";

const onPhone = (info: TestInfo) => info.project.name === "telephone";

async function signIn(browser: Browser, info: TestInfo, email: string, n: number, locale: "fr" | "en" = "fr"): Promise<Page> {
  const context = await browser.newContext({
    ...info.project.use,
    ...(onPhone(info) ? { viewport: { width: WIDTH, height: 640 } } : {}),
    extraHTTPHeaders: { "x-forwarded-for": `198.51.178.${n + (onPhone(info) ? 50 : 0)}` },
  });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByRole("button", { name: locale === "en" ? "English" : "Français", exact: true }).click();
  await page.getByLabel(translate(locale, "login.email")).fill(email);
  await page.getByLabel(translate(locale, "login.password")).fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: translate(locale, "login.submit"), exact: true }).click();
  await expect(page).not.toHaveURL(/\/connexion/);
  return page;
}

/** Crée un client par le formulaire ; rend l'adresse de sa fiche. */
async function createClient(admin: Page, name: string): Promise<string> {
  await admin.goto("/admin/clients");
  const form = admin.getByRole("form", { name: "Nouveau client" });
  await form.getByLabel("Nom du commerce").fill(name);
  await form.getByRole("button", { name: "Créer le client" }).click();
  await expect(admin).toHaveURL(/\/admin\/clients\/[^/?]+\?client=cree$/);
  return admin.url().split("?")[0]!;
}

async function createUser(admin: Page, name: string, email: string) {
  const form = admin.getByRole("form", { name: /^Nouvel utilisateur pour/ });
  await form.getByLabel("Nom").fill(name);
  await form.getByLabel("E-mail").fill(email);
  await form.getByRole("button", { name: "Créer l'utilisateur" }).click();
  await expect(admin.getByTestId("mot-de-passe-initial")).toContainText(email);
}

/** Envois d'actions serveur (formulaires) depuis cette page. */
function countActions(page: Page): () => number {
  let n = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.headers()["next-action"] !== undefined) n++;
  });
  return () => n;
}

/** Fenêtre entière dans l'écran, deux boutons assez grands et visibles sans défiler. */
async function expectDialogFits(page: Page, dialog: Locator, step: string) {
  const viewport = page.viewportSize()!;
  const box = (await dialog.boundingBox())!;
  expect(box.x, step).toBeGreaterThanOrEqual(0);
  expect(box.y, step).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, step).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height, step).toBeLessThanOrEqual(viewport.height);
  const inner = await dialog.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  expect(inner.scroll, `${step} : largeur du contenu`).toBeLessThanOrEqual(inner.client);
  const buttons = await dialog.getByRole("button").all();
  expect(buttons).toHaveLength(2);
  for (const button of buttons) {
    const b = (await button.boundingBox())!;
    expect(b.height, step).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(b.width, step).toBeGreaterThanOrEqual(MIN_TARGET);
    await expect(button).toBeInViewport({ ratio: 1 });
  }
  if (viewport.width === WIDTH) {
    await expectNoHorizontalScroll(page, step);
    await expectTargetsBigEnough(page, step);
  }
}

for (const locale of ["fr", "en"] as const) {
  test(`QA T51 : fenêtres de confirmation au clavier, noms très longs, compte en ${locale}`, async ({ browser }, info) => {
    const a = (key: Parameters<typeof translateAdmin>[1], params?: Record<string, string>) => translateAdmin(locale, key, params as never);
    const admin = await signIn(browser, info, `qa-longs-admin-${locale}@example.com`, locale === "fr" ? 1 : 2, locale);
    await admin.goto("/admin/clients/e2e-client-qa-longs");
    const sent = countActions(admin);
    const clientButton = admin.getByRole("button", { name: a("admin.client.deactivate"), exact: true });
    const userButton = admin.getByTestId("utilisateur").first().getByRole("button", { name: new RegExp(`^${a("admin.client.deactivateUser")}`) });

    for (const [what, open, text] of [
      ["client", clientButton, a("admin.deactivate.clientText")],
      ["utilisateur", userButton, a("admin.deactivate.userText")],
    ] as const) {
      const step = `${locale} ${what}`;
      // Ouverture au clavier : le focus entre dans la fenêtre, sur « Annuler » (le choix sans risque).
      await open.focus();
      await admin.keyboard.press("Enter");
      const dialog = admin.getByRole("dialog");
      await expect(dialog, step).toBeVisible();
      await expect(dialog).toHaveAccessibleDescription(text);
      if (what === "client") await expect(dialog).toHaveAccessibleName(a("admin.deactivate.title", { name: QA_LONG.client }));
      const cancel = dialog.getByRole("button", { name: a("admin.deactivate.cancel"), exact: true });
      const confirm = dialog.getByRole("button", { name: a("admin.deactivate.confirm"), exact: true });
      await expect(cancel).toBeFocused();
      await expectDialogFits(admin, dialog, step);
      // La page derrière est inerte : la touche Tab ne l'atteint pas.
      await admin.keyboard.press("Tab");
      await expect(confirm).toBeFocused();
      for (let i = 0; i < 4; i++) {
        await admin.keyboard.press("Tab");
        expect(
          await admin.evaluate(() => document.activeElement === document.body || document.activeElement?.closest("dialog") !== null),
          `${step} : le focus sort de la fenêtre`,
        ).toBe(true);
      }
      await admin.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(open, `${step} : focus après Échap`).toBeFocused();
      // « Annuler » au clavier : même retour du focus.
      await admin.keyboard.press("Space");
      await expect(cancel).toBeFocused();
      await admin.keyboard.press("Enter");
      await expect(dialog).toBeHidden();
      await expect(open, `${step} : focus après Annuler`).toBeFocused();
    }
    expect(sent(), "rien n'est envoyé sans « Oui »").toBe(0);
    await admin.reload();
    await expect(clientButton).toBeVisible();
    await expect(userButton).toBeVisible();
    await admin.context().close();
  });
}

test("QA T51 : double clic sur « Oui, désactiver », et client ou utilisateur déjà désactivé dans un autre onglet", async ({ browser }, info) => {
  const format = info.project.name;
  const admin = await signIn(browser, info, "parcours-admin@example.com", 3);
  const url = await createClient(admin, `QA T51 double ${format}`);
  await createUser(admin, "Zoé QA", `zoe.${format}@qa-t51.example.com`);
  await createUser(admin, "Yan QA", `yan.${format}@qa-t51.example.com`);
  // Deux onglets périmés, ouverts quand tout est actif.
  const staleUser = await admin.context().newPage();
  await staleUser.goto(url);
  const staleClient = await admin.context().newPage();
  await staleClient.goto(url);
  const row = (page: Page, name: string) => page.getByTestId("utilisateur").filter({ hasText: name });

  // Utilisateur : double clic → un seul envoi, l'autre utilisateur n'est pas touché, aucune autre fenêtre ouverte.
  await admin.goto(url);
  const sent = countActions(admin);
  await row(admin, "Zoé QA").getByRole("button", { name: /^Désactiver/ }).click();
  await admin.getByRole("dialog", { name: "Désactiver Zoé QA ?" }).getByRole("button", { name: "Oui, désactiver" }).dblclick();
  await expect(admin).toHaveURL(/\?utilisateur=desactive$/);
  await expect(row(admin, "Zoé QA")).toContainText("désactivé");
  await expect(row(admin, "Zoé QA").getByRole("button", { name: /^Réactiver/ })).toBeEnabled();
  await expect(row(admin, "Yan QA")).not.toContainText("désactivé");
  await expect(admin.getByRole("dialog")).toHaveCount(0);
  expect(sent()).toBe(1);

  // Même utilisateur depuis l'onglet périmé : toujours désactivé, pas d'erreur.
  await row(staleUser, "Zoé QA").getByRole("button", { name: /^Désactiver/ }).click();
  await staleUser.getByRole("dialog").getByRole("button", { name: "Oui, désactiver" }).click();
  await expect(staleUser).toHaveURL(/\?utilisateur=desactive$/);
  await expect(row(staleUser, "Zoé QA").getByRole("button", { name: /^Réactiver/ })).toBeVisible();

  // Client : double clic.
  await admin.goto(url);
  const before = sent();
  await admin.getByRole("button", { name: "Désactiver le client", exact: true }).click();
  await admin.getByRole("dialog").getByRole("button", { name: "Oui, désactiver" }).dblclick();
  await expect(admin).toHaveURL(/\?client=desactive$/);
  await expect(admin.getByRole("button", { name: "Réactiver le client", exact: true })).toBeVisible();
  await expect(admin.getByRole("dialog")).toHaveCount(0);
  expect(sent() - before).toBe(1);

  // Client déjà désactivé, onglet périmé : reste désactivé, page normale.
  await staleClient.getByRole("button", { name: "Désactiver le client", exact: true }).click();
  await staleClient.getByRole("dialog").getByRole("button", { name: "Oui, désactiver" }).click();
  await expect(staleClient).toHaveURL(/\?client=desactive$/);
  await expect(staleClient.getByRole("button", { name: "Réactiver le client", exact: true })).toBeVisible();

  // Réactiver en un clic, puis de nouveau « Désactiver » : la fenêtre ne s'ouvre pas toute seule et resservira.
  await admin.getByRole("button", { name: "Réactiver le client", exact: true }).click();
  await expect(admin).toHaveURL(/\?client=reactive$/);
  await expect(admin.getByRole("dialog")).toHaveCount(0);
  await admin.getByRole("button", { name: "Désactiver le client", exact: true }).click();
  await expect(admin.getByRole("dialog")).toBeVisible();
  await admin.context().close();
});

test("QA T51 : création refusée plusieurs fois (saisie gardée) puis réussie (formulaire vide), mot de passe jamais réaffiché", async ({ browser }, info) => {
  const format = info.project.name;
  const admin = await signIn(browser, info, "parcours-admin@example.com", 4);

  // Client : un nom fait d'espaces passe le contrôle du navigateur, pas celui du serveur.
  await admin.goto("/admin/clients");
  const newClient = admin.getByRole("form", { name: "Nouveau client" });
  await newClient.getByLabel("Ville (facultatif)").fill("Sète");
  for (let i = 0; i < 2; i++) {
    await newClient.getByLabel("Nom du commerce").fill("   ");
    await newClient.getByRole("button", { name: "Créer le client" }).click();
    await expect(newClient.getByRole("alert")).toBeVisible();
    await expect(newClient.getByRole("button", { name: "Créer le client" })).toBeEnabled();
    await expect(newClient.getByLabel("Ville (facultatif)")).toHaveValue("Sète");
    await expect(newClient.getByLabel("Nom du commerce")).toHaveValue("   ");
  }
  await newClient.getByLabel("Nom du commerce").fill(`QA T51 saisie ${format}`);
  await newClient.getByRole("button", { name: "Créer le client" }).click();
  await expect(admin).toHaveURL(/\?client=cree$/);
  await expect(admin.locator("main")).toContainText("Sète");
  // Retour à la liste par un lien : le formulaire repart vide.
  await admin.goto("/admin/clients");
  await expect(newClient.getByLabel("Nom du commerce")).toHaveValue("");
  await expect(newClient.getByLabel("Ville (facultatif)")).toHaveValue("");

  // Utilisateur du Comptoir (deux restaurants) : e-mail déjà pris, deux refus de suite.
  await admin.goto("/admin/clients/demo-client-comptoir");
  const form = admin.getByRole("form", { name: "Nouvel utilisateur pour Le Comptoir" });
  const bastille = form.getByRole("checkbox", { name: "Le Comptoir Bastille" });
  const montmartre = form.getByRole("checkbox", { name: "Le Comptoir Montmartre" });
  await form.getByLabel("Nom").fill(`QA T51 ${format}`);
  await form.getByLabel("E-mail").fill("gerant@lecomptoir.example.com");
  await montmartre.check();
  for (let i = 0; i < 2; i++) {
    await form.getByRole("button", { name: "Créer l'utilisateur" }).click();
    await expect(form.getByRole("alert")).toBeVisible();
    await expect(form.getByRole("button", { name: "Créer l'utilisateur" })).toBeEnabled();
    await expect(form.getByLabel("Nom")).toHaveValue(`QA T51 ${format}`);
    await expect(form.getByLabel("E-mail")).toHaveValue("gerant@lecomptoir.example.com");
    await expect(form.getByRole("radio", { name: "Seulement ces restaurants :" })).toBeChecked();
    await expect(montmartre).toBeChecked();
    await expect(bastille).not.toBeChecked();
  }
  const email = `qa-t51.${format}@lecomptoir.example.com`;
  await form.getByLabel("E-mail").fill(email);
  await form.getByRole("button", { name: "Créer l'utilisateur" }).click();
  const created = admin.getByTestId("mot-de-passe-initial");
  await expect(created).toContainText(email);
  const password = (await created.locator("code").innerText()).trim();
  await expect(form.getByLabel("Nom")).toHaveValue("");
  await expect(form.getByLabel("E-mail")).toHaveValue("");
  await expect(form.getByRole("radio", { name: "Accès à tous les restaurants" })).toBeChecked();
  await expect(montmartre).not.toBeChecked();
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(admin.getByTestId("utilisateur").filter({ hasText: email })).toContainText("Le Comptoir Montmartre");
  // Refus suivant : le mot de passe disparaît ; rechargement : il ne revient pas.
  await form.getByLabel("Nom").fill("Autre");
  await form.getByLabel("E-mail").fill(email);
  await form.getByRole("button", { name: "Créer l'utilisateur" }).click();
  await expect(form.getByRole("alert")).toBeVisible();
  expect(await admin.content()).not.toContain(password);
  await admin.reload();
  expect(await admin.content()).not.toContain(password);
  await admin.context().close();
});

test("QA T51 : sans heure de fermeture — raison et lien sous « Jusqu'à la fermeture », message des réglages", async ({ browser }, info) => {
  const page = await signIn(browser, info, "contact@boulangerie-martin.example.com", 5);
  await page.goto("/diffusion-express");
  const option = page.getByRole("radio", { name: /^Jusqu'à la fermeture/ });
  await expect(option).toBeDisabled();
  await expect(option).toHaveAccessibleDescription("Indiquez d'abord l'heure de fermeture de votre commerce.");
  const link = page.getByRole("link", { name: "Indiquer l'heure de fermeture" });
  expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(MIN_TARGET);
  if (onPhone(info)) {
    await expectNoHorizontalScroll(page, "diffusion express sans heure de fermeture");
    await expectTargetsBigEnough(page, "diffusion express sans heure de fermeture");
  }
  await link.click();
  await expect(page).toHaveURL(/\/reglages$/);

  const save = page.getByRole("button", { name: "Enregistrer", exact: true }).first();
  const time = page.getByRole("textbox", { name: "Heure de fermeture" });
  await save.click();
  await expect(page.getByRole("status").filter({ hasText: "Heure de fermeture pas encore indiquée." })).toBeVisible();
  await time.fill("19:30");
  await save.click();
  await expect(page.getByText("Enregistré : fermeture à 19:30.")).toBeVisible();
  await page.getByRole("button", { name: "Effacer l'heure" }).click();
  await expect(page.getByText("Enregistré : heure de fermeture effacée.")).toBeVisible();
  await save.click();
  await expect(page.getByText("Enregistré. Heure de fermeture pas encore indiquée.")).toBeVisible();
  await page.context().close();
});
