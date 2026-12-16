// T48 — équipe Tevee : désactiver puis réactiver un client (T32), et relancer un
// arrêt incomplet (T33). Phrases d'explication, états affichés, session du
// commerçant coupée, connexion refusée puis rétablie ; un autre client n'est
// jamais touché.
//
// Données : scripts/e2e-parcours.ts, un client par format d'écran (son état
// change pendant le parcours). Pas de worker ici : l'arrêt et la remise en
// route restent « en cours » (jamais « Tout est arrêté » à tort) ; l'arrêt en
// échec du « Vieux Four » est préparé en base.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npx playwright test e2e/admin-desactivation.spec.ts
import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { DEMO_PASSWORD, expectNoHorizontalScroll, expectTargetsBigEnough, WIDTH } from "./telephone-outils";

const ADMIN = "parcours-admin@example.com";
const TEMOIN = { email: "gerant@laverriere.example.com", id: "e2e-client-verriere", screen: "Grande salle" };

const DEACTIVATE_HELP =
  "Désactiver coupe tout sur les écrans du client : sa liste habituelle, ses campagnes et sa diffusion express. À la réactivation, sa liste et ses campagnes en diffusion reviennent (pas la diffusion express arrêtée).";
const REACTIVATE_HELP =
  "Réactiver remet sur ses écrans sa liste habituelle et ses campagnes en diffusion ; celles en pause restent en pause ; la diffusion express arrêtée ne revient pas.";

const onPhone = (info: TestInfo) => info.project.name === "telephone";

/** Navigateur à part (ses cookies, son adresse) avec le formulaire de connexion envoyé. */
async function signIn(browser: Browser, info: TestInfo, email: string, n: number): Promise<Page> {
  const context = await browser.newContext({
    ...info.project.use,
    ...(onPhone(info) ? { viewport: { width: WIDTH, height: 760 } } : {}),
    extraHTTPHeaders: { "x-forwarded-for": `198.51.177.${n + (onPhone(info) ? 20 : 0)}` },
  });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  return page;
}

async function checkPhone(page: Page, info: TestInfo, step: string) {
  if (!onPhone(info)) return;
  await expectNoHorizontalScroll(page, step);
  await expectTargetsBigEnough(page, step);
}

test("désactiver un client coupe l'accès du commerçant, le réactiver le rétablit ; un autre client n'est pas touché", async ({ browser }, info) => {
  const format = info.project.name;
  const client = { id: `e2e-client-nino-${format}`, name: `Chez Nino ${format}`, email: `nino.${format}@cheznino.example.com` };

  // Le commerçant et un autre client ont chacun une session ouverte.
  const nino = await signIn(browser, info, client.email, 1);
  await expect(nino).toHaveURL(/\/ecrans$/);
  await expect(nino.getByRole("heading", { name: "Four à pizza" })).toBeVisible();
  const temoin = await signIn(browser, info, TEMOIN.email, 2);
  await expect(temoin).toHaveURL(/\/ecrans$/);

  // Fiche du client : actif, et la phrase dit ce que fait le bouton.
  const admin = await signIn(browser, info, ADMIN, 3);
  await expect(admin).toHaveURL(/\/admin$/);
  await admin.goto(`/admin/clients/${client.id}`);
  const header = admin.locator("header").filter({ has: admin.getByRole("heading", { level: 1, name: client.name, exact: true }) });
  const help = admin.getByTestId("aide-etat-client");
  const state = admin.getByTestId("etat-ecrans-client");
  const notice = (message: string) => admin.getByRole("status").filter({ hasText: message });
  await expect(header).toContainText("Nice · Client actif");
  await expect(help).toHaveText(DEACTIVATE_HELP);
  await expect(state).toHaveCount(0);
  const deactivate = admin.getByRole("button", { name: "Désactiver le client", exact: true });
  await expect(deactivate).toHaveAccessibleDescription(DEACTIVATE_HELP);
  await checkPhone(admin, info, "fiche d'un client actif");

  // Désactivation : écran + campagne + diffusion express à retirer, rien n'est dit « arrêté » avant de l'être.
  // T51 : rien n'est fait avant « Oui, désactiver » ; « Annuler » et Échap ferment la fenêtre.
  const confirmation = admin.getByRole("dialog", { name: `Désactiver ${client.name} ?`, exact: true });
  await deactivate.click();
  await expect(confirmation).toBeVisible();
  await checkPhone(admin, info, "confirmation de la désactivation");
  await confirmation.getByRole("button", { name: "Annuler", exact: true }).click();
  await expect(confirmation).toBeHidden();
  await deactivate.click();
  await admin.keyboard.press("Escape");
  await expect(confirmation).toBeHidden();
  await expect(deactivate).toBeFocused();
  await expect(header).toContainText("Nice · Client actif");
  await deactivate.click();
  await confirmation.getByRole("button", { name: "Oui, désactiver", exact: true }).click();
  await expect(admin).toHaveURL(new RegExp(`/admin/clients/${client.id}\\?client=desactive$`));
  await expect(notice("Client désactivé : ses utilisateurs ne peuvent plus se connecter.")).toBeVisible();
  await expect(header).toContainText("Nice · Client désactivé");
  await expect(help).toHaveText(REACTIVATE_HELP);
  await expect(admin.getByRole("button", { name: /^Ouvrir son espace/ })).toHaveCount(0);
  await expect(state.getByRole("heading", { name: "Sur les écrans du client" })).toBeVisible();
  await expect(state.getByRole("status")).toHaveText("Arrêt en cours sur les écrans (avancement : 0/3).");
  await expect(state.getByRole("status")).toHaveAttribute("data-etat", "stopping");
  await expect(state).toContainText("1 campagne suspendue (client désactivé) : elle reviendra à la réactivation.");
  await expect(admin.getByRole("button", { name: "Relancer l'arrêt" })).toHaveCount(0);
  await checkPhone(admin, info, "fiche d'un client désactivé");

  // La session ouverte du commerçant est coupée, et il ne peut plus se connecter.
  await nino.goto("/ecrans");
  await expect(nino).toHaveURL(/\/connexion$/);
  await nino.getByLabel("E-mail").fill(client.email);
  await nino.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await nino.getByRole("button", { name: "Se connecter" }).click();
  await expect(nino.locator("main").getByRole("alert")).toHaveText("E-mail ou mot de passe incorrect.");
  await expect(nino).toHaveURL(/\/connexion$/);
  await nino.goto("/campagnes");
  await expect(nino).toHaveURL(/\/connexion$/);

  // L'autre client : session toujours ouverte, écran toujours là, fiche inchangée.
  await temoin.reload();
  await expect(temoin).toHaveURL(/\/ecrans$/);
  await expect(temoin.getByRole("heading", { name: TEMOIN.screen })).toBeVisible();
  await admin.goto(`/admin/clients/${TEMOIN.id}`);
  await expect(admin.locator("header").filter({ has: admin.getByRole("heading", { level: 1, name: "La Verrière", exact: true }) })).toContainText(
    "Lille · Client actif",
  );
  await expect(state).toHaveCount(0);

  // Réactivation : écran + campagne à remettre (pas la diffusion express).
  await admin.goto(`/admin/clients/${client.id}`);
  await admin.getByRole("button", { name: "Réactiver le client", exact: true }).click();
  await expect(admin).toHaveURL(new RegExp(`/admin/clients/${client.id}\\?client=reactive$`));
  await expect(notice("Client réactivé.")).toBeVisible();
  await expect(header).toContainText("Nice · Client actif");
  await expect(help).toHaveText(DEACTIVATE_HELP);
  await expect(state.getByRole("status")).toHaveText("Remise en route en cours sur les écrans (avancement : 0/2).");
  await expect(state.getByRole("status")).toHaveAttribute("data-etat", "resuming");
  await expect(state).not.toContainText("suspendue");

  // Le commerçant se reconnecte et retrouve son écran et sa campagne, toujours « en diffusion ».
  const back = await signIn(browser, info, client.email, 4);
  await expect(back).toHaveURL(/\/ecrans$/);
  await expect(back.getByRole("heading", { name: "Four à pizza" })).toBeVisible();
  await back.goto("/campagnes");
  const campaign = back.getByTestId("campagne");
  await expect(campaign).toHaveCount(1);
  await expect(campaign.getByRole("heading", { name: "Pizza à emporter" })).toBeVisible();
  await expect(campaign.getByTestId("etat-campagne")).toHaveText("En diffusion maintenant");

  for (const page of [nino, temoin, admin, back]) await page.context().close();
});

test("arrêt incomplet d'un client désactivé : l'échec est dit, « Relancer l'arrêt » redemande le retrait sans le réactiver", async ({ browser }, info) => {
  const name = `Le Vieux Four ${info.project.name}`;
  const id = `e2e-client-vieux-four-${info.project.name}`;
  const admin = await signIn(browser, info, ADMIN, 5);
  await expect(admin).toHaveURL(/\/admin$/);
  await admin.goto(`/admin/clients/${id}`);
  const header = admin.locator("header").filter({ has: admin.getByRole("heading", { level: 1, name, exact: true }) });
  const state = admin.getByTestId("etat-ecrans-client");
  await expect(header).toContainText("Metz · Client désactivé");
  await expect(state.getByRole("status")).toHaveAttribute("data-etat", "stopFailed");
  await expect(state.getByRole("status")).toHaveText(
    "Arrêt incomplet (en échec : 1/1). Une alerte a été ouverte ; pour réessayer, utilisez « Relancer l'arrêt ».",
  );
  const retry = state.getByRole("button", { name: "Relancer l'arrêt", exact: true });
  await expect(retry).toHaveAccessibleDescription(
    "Recommence le retrait de la diffusion (liste habituelle, campagnes, diffusion express) sur les écrans du client, sans le réactiver.",
  );
  await checkPhone(admin, info, "fiche avec un arrêt incomplet");

  await retry.click();
  await expect(admin).toHaveURL(new RegExp(`/admin/clients/${id}\\?client=arret-relance$`));
  await expect(
    admin.getByRole("status").filter({
      hasText: "Arrêt relancé : le retrait de la diffusion recommence sur les écrans du client, qui reste désactivé.",
    }),
  ).toBeVisible();
  await expect(state.getByRole("status")).toHaveText("Arrêt en cours sur les écrans (avancement : 0/1).");
  await expect(state.getByRole("status")).toHaveAttribute("data-etat", "stopping");
  await expect(retry).toHaveCount(0);
  await expect(header).toContainText("Metz · Client désactivé");
  await admin.context().close();
});
