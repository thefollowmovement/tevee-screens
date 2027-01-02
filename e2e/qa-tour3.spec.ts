// T04 tour 3 — parcours QA contre `next start` (TRUSTED_PROXY_HOPS=1) :
// limite de 30 échecs par IP, inondation sans effet, « Ouvrir » depuis un
// onglet /admin périmé.
import { expect, test, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";

async function submit(page: Page, email: string, password: string) {
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/connexion"),
    page.getByRole("button", { name: "Se connecter" }).click(),
  ]);
  // Attendre que React ait remis le formulaire à zéro : sinon le remplissage
  // suivant est effacé et l'envoi part vide (non compté, voir décisions T04).
  await expect(page.getByLabel("Mot de passe")).toHaveValue("");
  await expect(page.getByRole("button", { name: "Se connecter" })).toBeEnabled();
}

test("limite par IP : 30 échecs (e-mails tous différents), la 31e est refusée même avec le bon mot de passe ; une autre IP passe", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const net = info.project.name === "telephone" ? 2 : 1;
  const context = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": `198.20.${net}.1` } });
  const page = await context.newPage();
  await page.goto("/connexion");
  for (let i = 0; i < 30; i++) {
    await submit(page, `ip-${net}-${i}@ex.fr`, "mauvais-mot-de-passe");
    await expect(page.getByText("E-mail ou mot de passe incorrect.")).toBeVisible();
  }
  await submit(page, "gerant@lecomptoir.example.com", DEMO_PASSWORD);
  await expect(page.getByText(/Trop de tentatives/)).toBeVisible();
  await expect(page).toHaveURL(/\/connexion$/);
  await context.close();

  const other = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": `198.20.${net}.2` } });
  const p2 = await other.newPage();
  await p2.goto("/connexion");
  await p2.getByLabel("E-mail").fill("gerant@lecomptoir.example.com");
  await p2.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await p2.getByRole("button", { name: "Se connecter" }).click();
  await expect(p2).toHaveURL(/\/ecrans$/);
  await other.close();
});

test("inondation (mot de passe vide, e-mail sans @) depuis une IP : sans effet, la connexion normale passe ensuite", async ({ browser }, info) => {
  const net = info.project.name === "telephone" ? 2 : 1;
  const context = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": `198.21.${net}.1` } });
  const page = await context.newPage();
  await page.goto("/connexion");
  for (let i = 0; i < 40; i++) {
    await submit(page, i % 2 ? `bidon-${i}@ex.fr` : `bidon-${i}`, i % 2 ? "" : "un-mot-de-passe");
    await expect(page.getByText("E-mail ou mot de passe incorrect.")).toBeVisible();
  }
  await page.getByLabel("E-mail").fill("contact@boulangerie-martin.example.com");
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  await context.close();
});

test("« Ouvrir » depuis un onglet /admin périmé : l'espace choisi remplace l'autre, le bandeau le dit dans les deux onglets", async ({ browser }, info) => {
  const net = info.project.name === "telephone" ? 2 : 1;
  const context = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": `198.22.${net}.1` } });
  const onglet1 = await context.newPage();
  await onglet1.goto("/connexion");
  await onglet1.getByLabel("E-mail").fill("admin@example.com");
  await onglet1.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await onglet1.getByRole("button", { name: "Se connecter" }).click();
  await expect(onglet1).toHaveURL(/\/admin$/);
  const onglet2 = await context.newPage();
  await onglet2.goto("/admin");
  await onglet2.getByRole("button", { name: /Ouvrir son espace.*Boulangerie Martin/ }).click();
  await expect(onglet2.getByTestId("bandeau-espace")).toContainText("Boulangerie Martin");
  // Onglet 1 affiche encore /admin (périmé) et ouvre Le Comptoir.
  await onglet1.getByRole("button", { name: /Ouvrir son espace.*Le Comptoir/ }).click();
  await expect(onglet1).toHaveURL(/\/ecrans$/);
  await expect(onglet1.getByTestId("bandeau-espace")).toContainText("Le Comptoir");
  await onglet2.getByRole("link", { name: "Planning", exact: true }).click();
  await expect(onglet2.getByTestId("bandeau-espace")).toContainText("Le Comptoir");
  await context.close();
});
