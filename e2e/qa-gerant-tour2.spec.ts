// T15c3 tour 2 — QA de bout en bout des formulaires d'accès (données `npm run db:seed` :
// Le Comptoir avec Bastille/Montmartre, Boulangerie Martin avec un seul restaurant).
// 1. Plusieurs envois de suite : limiter → tout rétablir → limiter à un autre
//    restaurant → renvoyer sans rien toucher.
// 2. Deux comptes sur la même page : le formulaire de l'un n'influence pas l'autre.
// 3. Sans JavaScript (envoi avant le chargement du script) : création limitée et
//    réglage de l'accès fonctionnent encore.
// 4. Client à un seul restaurant : ni le compte créé ni ses pages ne parlent de « restaurant ».
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";
const BASTILLE = "Le Comptoir Bastille";
const MONTMARTRE = "Le Comptoir Montmartre";

async function login(page: Page, email: string, password = DEMO_PASSWORD) {
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

async function newPage(browser: Browser, ip: string) {
  const context = await browser.newContext({ extraHTTPHeaders: { "X-Forwarded-For": ip } });
  return context.newPage();
}

async function adminOnComptoir(browser: Browser, ip: string) {
  const admin = await newPage(browser, ip);
  await login(admin, "admin@example.com");
  await expect(admin).toHaveURL(/\/admin$/);
  await admin.goto("/admin/clients/demo-client-comptoir");
  return admin;
}

async function createUser(admin: Page, clientName: string, name: string, email: string) {
  const formUser = admin.getByRole("form", { name: `Nouvel utilisateur pour ${clientName}` });
  await formUser.getByLabel("Nom").fill(name);
  await formUser.getByLabel("E-mail").fill(email);
  await formUser.getByRole("button", { name: "Créer l'utilisateur" }).click();
  const bloc = admin.getByTestId("mot-de-passe-initial");
  await expect(bloc).toContainText(email);
  return (await bloc.locator("code").innerText()).trim();
}

async function expectForm(reglage: Locator, expected: { limited: boolean; bastille: boolean; montmartre: boolean }) {
  const radioLimite = reglage.getByRole("radio", { name: "Seulement ces restaurants :" });
  const radioTous = reglage.getByRole("radio", { name: "Accès à tous les restaurants" });
  if (expected.limited) await expect(radioLimite).toBeChecked();
  else await expect(radioTous).toBeChecked();
  const b = reglage.getByRole("checkbox", { name: BASTILLE });
  const m = reglage.getByRole("checkbox", { name: MONTMARTRE });
  if (expected.bastille) await expect(b).toBeChecked();
  else await expect(b).not.toBeChecked();
  if (expected.montmartre) await expect(m).toBeChecked();
  else await expect(m).not.toBeChecked();
}

test("QA tour 2 : limiter → tout rétablir → limiter à un autre → renvoyer tel quel ; l'accès suit chaque envoi", async ({
  browser,
}, testInfo) => {
  const suffix = testInfo.project.name;
  const email = `qa-sequence.${suffix}@lecomptoir.example.com`;
  const name = `QA Séquence ${suffix}`;
  const admin = await adminOnComptoir(browser, suffix === "ordinateur" ? "203.0.113.81" : "203.0.113.91");
  await createUser(admin, "Le Comptoir", name, email);

  const ligne = admin.getByTestId("utilisateur").filter({ hasText: email });
  const label = ligne.getByTestId("acces-utilisateur");
  await ligne.getByText("Restaurants de ce compte").click();
  const reglage = ligne.getByRole("form", { name: `Restaurants de ${name}` });
  const save = reglage.getByRole("button", { name: "Enregistrer l'accès" });

  // 1. Limiter à Bastille.
  await reglage.getByRole("checkbox", { name: BASTILLE }).check();
  await save.click();
  await expect(reglage).toContainText(`enregistré : limité à ${BASTILLE}.`);
  await expect(label).toHaveText(`Limité à : ${BASTILLE}`);
  await expectForm(reglage, { limited: true, bastille: true, montmartre: false });

  // 2. Tout rétablir.
  await reglage.getByRole("radio", { name: "Accès à tous les restaurants" }).check();
  await save.click();
  await expect(reglage).toContainText("enregistré : tous les restaurants.");
  await expect(label).toHaveText("Tous les restaurants");
  await expectForm(reglage, { limited: false, bastille: false, montmartre: false });

  // 3. Limiter à Montmartre (Bastille ne doit pas revenir).
  await reglage.getByRole("checkbox", { name: MONTMARTRE }).check();
  await expectForm(reglage, { limited: true, bastille: false, montmartre: true });
  await save.click();
  await expect(reglage).toContainText(`enregistré : limité à ${MONTMARTRE}.`);
  await expect(label).toHaveText(`Limité à : ${MONTMARTRE}`);
  await expectForm(reglage, { limited: true, bastille: false, montmartre: true });

  // 4. Renvoyer sans rien toucher, deux fois : rien ne change.
  for (let i = 0; i < 2; i++) {
    await save.click();
    await expect(save).toBeEnabled();
    await expectForm(reglage, { limited: true, bastille: false, montmartre: true });
  }
  await admin.waitForLoadState("networkidle");
  await admin.reload();
  const again = admin.getByTestId("utilisateur").filter({ hasText: email });
  await expect(again.getByTestId("acces-utilisateur")).toHaveText(`Limité à : ${MONTMARTRE}`);
  await again.getByText("Restaurants de ce compte").click();
  await expectForm(again.getByRole("form", { name: `Restaurants de ${name}` }), {
    limited: true,
    bastille: false,
    montmartre: true,
  });
  await admin.context().close();
});

test("QA tour 2 : deux comptes sur la même page, le formulaire de l'un n'influence pas l'autre", async ({
  browser,
}, testInfo) => {
  const suffix = testInfo.project.name;
  const admin = await adminOnComptoir(browser, suffix === "ordinateur" ? "203.0.113.82" : "203.0.113.92");
  const a = { email: `qa-duo-a.${suffix}@lecomptoir.example.com`, name: `QA Duo A ${suffix}` };
  const b = { email: `qa-duo-b.${suffix}@lecomptoir.example.com`, name: `QA Duo B ${suffix}` };
  await createUser(admin, "Le Comptoir", a.name, a.email);
  await createUser(admin, "Le Comptoir", b.name, b.email);

  const ligneA = admin.getByTestId("utilisateur").filter({ hasText: a.email });
  const ligneB = admin.getByTestId("utilisateur").filter({ hasText: b.email });
  await ligneA.getByText("Restaurants de ce compte").click();
  await ligneB.getByText("Restaurants de ce compte").click();
  const formA = ligneA.getByRole("form", { name: `Restaurants de ${a.name}` });
  const formB = ligneB.getByRole("form", { name: `Restaurants de ${b.name}` });

  // B : Montmartre coché mais pas encore enregistré. A : limité à Bastille, enregistré.
  await formB.getByRole("checkbox", { name: MONTMARTRE }).check();
  await formA.getByRole("checkbox", { name: BASTILLE }).check();
  await formA.getByRole("button", { name: "Enregistrer l'accès" }).click();
  await expect(formA).toContainText(`Accès de ${a.name} enregistré : limité à ${BASTILLE}.`);
  await expect(ligneA.getByTestId("acces-utilisateur")).toHaveText(`Limité à : ${BASTILLE}`);
  // B n'a pas bougé côté serveur, et sa case Bastille n'est pas cochée par l'envoi de A.
  await expect(ligneB.getByTestId("acces-utilisateur")).toHaveText("Tous les restaurants");
  await expect(formB.getByRole("checkbox", { name: BASTILLE })).not.toBeChecked();
  await expect(formB).not.toContainText("enregistré");

  // B enregistré : Montmartre seul ; A reste Bastille seul.
  await formB.getByRole("checkbox", { name: MONTMARTRE }).check();
  await formB.getByRole("button", { name: "Enregistrer l'accès" }).click();
  await expect(formB).toContainText(`Accès de ${b.name} enregistré : limité à ${MONTMARTRE}.`);
  await expect(ligneB.getByTestId("acces-utilisateur")).toHaveText(`Limité à : ${MONTMARTRE}`);
  await expect(ligneA.getByTestId("acces-utilisateur")).toHaveText(`Limité à : ${BASTILLE}`);
  await expectForm(formA, { limited: true, bastille: true, montmartre: false });
  await expectForm(formB, { limited: true, bastille: false, montmartre: true });

  await admin.waitForLoadState("networkidle");
  await admin.reload();
  await expect(admin.getByTestId("utilisateur").filter({ hasText: a.email }).getByTestId("acces-utilisateur")).toHaveText(
    `Limité à : ${BASTILLE}`,
  );
  await expect(admin.getByTestId("utilisateur").filter({ hasText: b.email }).getByTestId("acces-utilisateur")).toHaveText(
    `Limité à : ${MONTMARTRE}`,
  );
  await admin.context().close();
});

test("QA tour 2 : sans JavaScript, la création d'un gérant limité et le réglage de l'accès fonctionnent", async ({
  browser,
}, testInfo) => {
  const suffix = testInfo.project.name;
  const ip = suffix === "ordinateur" ? "203.0.113.83" : "203.0.113.93";
  const withJs = await adminOnComptoir(browser, ip);
  const storageState = await withJs.context().storageState();
  await withJs.context().close();
  const context = await browser.newContext({
    storageState,
    javaScriptEnabled: false,
    extraHTTPHeaders: { "X-Forwarded-For": ip },
  });
  const admin = await context.newPage();
  await admin.goto("/admin/clients/demo-client-comptoir");

  const email = `qa-sansjs.${suffix}@lecomptoir.example.com`;
  const name = `QA Sans JS ${suffix}`;
  const formUser = admin.getByRole("form", { name: "Nouvel utilisateur pour Le Comptoir" });
  await formUser.getByLabel("Nom").fill(name);
  await formUser.getByLabel("E-mail").fill(email);
  const acces = formUser.getByRole("group", { name: "Accès du compte" });
  // Sans script, cocher une case ne choisit pas le bouton radio : l'admin le choisit lui-même.
  await acces.getByRole("radio", { name: "Seulement ces restaurants :" }).check();
  await acces.getByRole("checkbox", { name: BASTILLE }).check();
  await formUser.getByRole("button", { name: "Créer l'utilisateur" }).click();
  await admin.waitForLoadState("load");
  const bloc = admin.getByTestId("mot-de-passe-initial");
  await expect(bloc).toContainText(email);
  await expect(bloc).toContainText(`Limité à : ${BASTILLE}`);
  expect((await bloc.locator("code").innerText()).trim().length).toBeGreaterThan(8);

  await admin.goto("/admin/clients/demo-client-comptoir");
  const ligne = admin.getByTestId("utilisateur").filter({ hasText: email });
  await expect(ligne.getByTestId("acces-utilisateur")).toHaveText(`Limité à : ${BASTILLE}`);

  // Réglage sans script : passer à Montmartre seul.
  await ligne.getByText("Restaurants de ce compte").click();
  const reglage = ligne.getByRole("form", { name: `Restaurants de ${name}` });
  await expectForm(reglage, { limited: true, bastille: true, montmartre: false });
  await reglage.getByRole("checkbox", { name: BASTILLE }).uncheck();
  await reglage.getByRole("checkbox", { name: MONTMARTRE }).check();
  await reglage.getByRole("button", { name: "Enregistrer l'accès" }).click();
  await admin.waitForLoadState("load");
  await admin.goto("/admin/clients/demo-client-comptoir");
  await expect(admin.getByTestId("utilisateur").filter({ hasText: email }).getByTestId("acces-utilisateur")).toHaveText(
    `Limité à : ${MONTMARTRE}`,
  );
  await context.close();
});

test("QA tour 2 : client à un seul restaurant — le compte créé n'a pas de choix d'accès et ses pages ne disent jamais « restaurant »", async ({
  browser,
}, testInfo) => {
  const suffix = testInfo.project.name;
  const admin = await newPage(browser, suffix === "ordinateur" ? "203.0.113.84" : "203.0.113.94");
  await login(admin, "admin@example.com");
  await expect(admin).toHaveURL(/\/admin$/);
  await admin.goto("/admin/clients/demo-client-martin");
  const formUser = admin.getByRole("form", { name: "Nouvel utilisateur pour Boulangerie Martin" });
  await expect(formUser.getByRole("group", { name: "Accès du compte" })).toHaveCount(0);
  await expect(formUser).not.toContainText(/restaurant/i);
  const email = `qa-unique.${suffix}@boulangerie-martin.example.com`;
  const password = await createUser(admin, "Boulangerie Martin", `QA Unique ${suffix}`, email);
  await expect(admin.getByTestId("acces-nouveau-compte")).toHaveCount(0);
  const ligne = admin.getByTestId("utilisateur").filter({ hasText: email });
  await expect(ligne).not.toContainText(/restaurant/i);
  await expect(ligne.getByTestId("acces-restaurants")).toHaveCount(0);
  await admin.context().close();

  const gerant = await newPage(browser, suffix === "ordinateur" ? "203.0.113.85" : "203.0.113.95");
  await login(gerant, email, password);
  await expect(gerant).toHaveURL(/\/ecrans$/);
  for (const path of ["/ecrans", "/campagnes", "/planning", "/reglages", "/mediatheque"]) {
    await gerant.goto(path);
    await expect(gerant.locator("body")).not.toContainText(/restaurant/i);
  }
  await gerant.context().close();
});

test("QA tour 2 : création refusée (e-mail déjà pris) avec Bastille coché — le formulaire ne change pas l'accès en silence", async ({
  browser,
}, testInfo) => {
  const suffix = testInfo.project.name;
  const admin = await adminOnComptoir(browser, suffix === "ordinateur" ? "203.0.113.86" : "203.0.113.96");
  const email = `qa-doublon.${suffix}@lecomptoir.example.com`;
  await createUser(admin, "Le Comptoir", `QA Doublon ${suffix}`, email);

  const formUser = admin.getByRole("form", { name: "Nouvel utilisateur pour Le Comptoir" });
  const acces = formUser.getByRole("group", { name: "Accès du compte" });
  await formUser.getByLabel("Nom").fill(`QA Doublon bis ${suffix}`);
  await formUser.getByLabel("E-mail").fill(email);
  await acces.getByRole("checkbox", { name: BASTILLE }).check();
  await formUser.getByRole("button", { name: "Créer l'utilisateur" }).click();
  await expect(formUser.getByRole("alert")).toBeVisible();
  const nom = await formUser.getByLabel("Nom").inputValue();
  const mail = await formUser.getByLabel("E-mail").inputValue();
  const limite = await acces.getByRole("radio", { name: "Seulement ces restaurants :" }).isChecked();
  const bastille = await acces.getByRole("checkbox", { name: BASTILLE }).isChecked();
  // Soit tout est gardé (texte + Bastille), soit tout est vidé (texte + « tous ») :
  // jamais le texte gardé avec l'accès revenu à « tous » (un renvoi créerait un compte complet).
  // Constaté le 2026-11-26 : tout est vidé (l'admin doit tout ressaisir, non bloquant).
  const keptText = nom !== "" || mail !== "";
  expect({ keptText, limite, bastille }).toEqual(
    keptText ? { keptText, limite: true, bastille: true } : { keptText, limite: false, bastille: false },
  );
  // Aucun compte créé pour ce second essai.
  await expect(admin.getByTestId("utilisateur").filter({ hasText: `QA Doublon bis ${suffix}` })).toHaveCount(0);
  await admin.context().close();
});

// Limite constatée (non bloquante, à décider par le Chef) : sans script (ou avant son
// chargement), cocher une case ne choisit pas « Seulement ces restaurants ». Le
// formulaire part avec « tous » + la case, le serveur ignore la case et crée un compte
// avec accès à TOUS les restaurants. Ce test vérifie au moins que ce n'est pas
// silencieux : pas de ligne « Limité à » dans la confirmation, et la ligne du compte
// dit « Tous les restaurants ». (Piste : refuser « tous » accompagné de cases cochées.)
test("QA tour 2 : sans JavaScript, une case cochée sans choisir « Seulement ces restaurants » donne un accès complet, affiché comme tel", async ({
  browser,
}, testInfo) => {
  const suffix = testInfo.project.name;
  const ip = suffix === "ordinateur" ? "203.0.113.87" : "203.0.113.97";
  const withJs = await adminOnComptoir(browser, ip);
  const storageState = await withJs.context().storageState();
  await withJs.context().close();
  const context = await browser.newContext({ storageState, javaScriptEnabled: false, extraHTTPHeaders: { "X-Forwarded-For": ip } });
  const admin = await context.newPage();
  await admin.goto("/admin/clients/demo-client-comptoir");
  const email = `qa-sansjs-case.${suffix}@lecomptoir.example.com`;
  const formUser = admin.getByRole("form", { name: "Nouvel utilisateur pour Le Comptoir" });
  await formUser.getByLabel("Nom").fill(`QA Sans JS case ${suffix}`);
  await formUser.getByLabel("E-mail").fill(email);
  await formUser.getByRole("group", { name: "Accès du compte" }).getByRole("checkbox", { name: BASTILLE }).check();
  await formUser.getByRole("button", { name: "Créer l'utilisateur" }).click();
  await admin.waitForLoadState("load");
  await expect(admin.getByTestId("mot-de-passe-initial")).toContainText(email);
  await expect(admin.getByTestId("acces-nouveau-compte")).toHaveCount(0);
  await admin.goto("/admin/clients/demo-client-comptoir");
  await expect(admin.getByTestId("utilisateur").filter({ hasText: email }).getByTestId("acces-utilisateur")).toHaveText(
    "Tous les restaurants",
  );
  await context.close();
});
