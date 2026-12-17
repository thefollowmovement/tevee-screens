// QA T40 tour 2 : bouton « Réessayer » de la page d'erreur imprévue, dans un
// vrai navigateur contre `next start` : panne qui dure, appuis répétés, serveur
// lent ou muet, réseau coupé, départ pendant l'essai.
// Aucune page cassée exprès dans l'application : la panne est provoquée DANS le
// navigateur, en faisant échouer l'affichage du menu (src/components/nav-links.tsx,
// `startsWith("/planning/")`) tant que `panne` est dans sessionStorage.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3140 npx playwright test e2e/qa-reessayer.spec.ts
import { expect, test, type Page, type Route } from "@playwright/test";
import { DEMO_PASSWORD, expectNoHorizontalScroll, smallTargets, WIDTH } from "./telephone-outils";

const FR = { heading: "Cette page n'a pas pu s'afficher", retry: "Réessayer", retrying: "Nouvel essai…", home: "Revenir à l'accueil" };
const EN = { heading: "This page couldn't be displayed", retry: "Try again", retrying: "Trying again…", home: "Back to the home page" };

async function login(page: Page, email: string) {
  await page.goto("/connexion");
  await page.locator("input[type=email]").fill(email);
  await page.locator("input[type=password]").fill(DEMO_PASSWORD);
  await page.locator("form button[type=submit]").last().click();
  await page.waitForURL(/\/ecrans$/);
}

const setBroken = (page: Page, broken: boolean) =>
  page.evaluate((on) => (on ? sessionStorage.setItem("panne", "1") : sessionStorage.removeItem("panne")), broken);

/** Ouvre « Mes écrans » en panne. */
async function openBroken(page: Page, t = FR, email = "gerant@lecomptoir.example.com") {
  await page.addInitScript(() => {
    const original = String.prototype.startsWith;
    String.prototype.startsWith = function (search: string, position?: number) {
      if (search === "/planning/" && sessionStorage.getItem("panne")) throw new Error("secret ECONNREFUSED 10.0.0.1");
      return original.call(this, search, position);
    };
  });
  await login(page, email);
  await setBroken(page, true);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.heading);
}

/** Retient les demandes de page du routeur (`_rsc`) jusqu'à `release()`. */
async function holdServer(page: Page) {
  const held: Route[] = [];
  let count = 0;
  await page.route(/[?&]_rsc=/, (route) => {
    // Pages préchargées par les liens du menu : sans rapport avec l'essai.
    if (route.request().headers()["next-router-prefetch"]) return route.continue();
    count += 1;
    held.push(route);
  });
  return {
    count: () => count,
    release: async () => {
      for (const route of held.splice(0)) await route.continue().catch(() => undefined);
    },
  };
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

test("panne qui dure : essai visible, un seul appel malgré 6 appuis, puis le bouton revient et resservira", async ({ page }) => {
  await openBroken(page);
  const alert = page.locator("main [role=alert]");
  await expect(alert).toContainText(FR.heading);
  expect(await page.locator("body").innerText()).not.toMatch(/secret|ECONNREFUSED|10\.0\.0\.1/);

  const server = await holdServer(page);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const before = await alert.elementHandle();
    await button(page, FR.retry).dblclick();
    await expect(button(page, FR.retrying)).toHaveAttribute("aria-disabled", "true");
    await button(page, FR.retrying).click({ clickCount: 3, force: true });
    await button(page, FR.retrying).press("Enter");
    await page.waitForTimeout(300);
    expect(server.count(), "une seule demande par essai").toBe(attempt);
    await expect(page).toHaveURL(/\/ecrans$/);
    await server.release();
    await expect(button(page, FR.retry)).toHaveAttribute("aria-disabled", "false");
    // Message neuf dans la page : annoncé de nouveau aux lecteurs d'écran.
    expect(await before!.evaluate((node) => node.isConnected)).toBe(false);
    await expect(alert).toHaveCount(1);
  }

  // Panne finie : la page revient, sans rechargement complet.
  await page.evaluate(() => ((window as unknown as { sameTab?: boolean }).sameTab = true));
  await setBroken(page, false);
  await button(page, FR.retry).click();
  await expect(button(page, FR.retrying)).toBeVisible();
  await server.release();
  await expect(page.getByRole("link", { name: "Planning", exact: true })).toBeVisible();
  await expect(alert).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { sameTab?: boolean }).sameTab)).toBe(true);
});

test("serveur muet : au bout de 15 s le bouton revient, l'appui suivant recharge vraiment la page", async ({ page }) => {
  await openBroken(page);
  await holdServer(page);
  await button(page, FR.retry).click();
  await page.waitForTimeout(12_000);
  await expect(button(page, FR.retrying)).toBeVisible();
  await expect(button(page, FR.retry)).toBeVisible({ timeout: 6_000 });
  await setBroken(page, false);
  await button(page, FR.retry).click();
  await expect(page.getByRole("link", { name: "Planning", exact: true })).toBeVisible();
});

test("réponse très en retard (après 15 s) et panne qui dure : l'essai suivant est de nouveau visible", async ({ page }) => {
  await openBroken(page);
  const server = await holdServer(page);
  await button(page, FR.retry).click();
  await expect(button(page, FR.retrying)).toBeVisible();
  await expect(button(page, FR.retry)).toBeVisible({ timeout: 20_000 });
  await server.release();
  await page.waitForTimeout(1_500);
  await button(page, FR.retry).click();
  await expect(button(page, FR.retrying)).toBeVisible();
  await server.release();
  await expect(button(page, FR.retry)).toBeVisible();
});

test("départ vers l'accueil pendant l'essai : la réponse en retard ne ramène pas la page d'erreur", async ({ page }) => {
  await openBroken(page);
  const errors: string[] = [];
  const server = await holdServer(page);
  await button(page, FR.retry).click();
  await expect(button(page, FR.retrying)).toBeVisible();
  await setBroken(page, false);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.getByRole("link", { name: FR.home }).click();
  await expect(page.getByRole("link", { name: "Planning", exact: true })).toBeVisible();
  await server.release();
  await page.waitForTimeout(500);
  await expect(page.getByRole("heading", { name: FR.heading })).toHaveCount(0);
  expect(errors).toEqual([]);
});

// Next recharge alors l'adresse entière : le navigateur montre SA page « pas de
// connexion » (hors de portée de l'application), à la même adresse.
test("réseau coupé pendant l'appui : l'adresse n'est pas perdue, la page revient avec le réseau", async ({ page, context }) => {
  await openBroken(page);
  const address = page.url();
  await context.setOffline(true);
  await button(page, FR.retry).click();
  // Le bouton « Nouvel essai… » ne reste pas bloqué sous les yeux du commerçant.
  await expect(button(page, FR.retrying)).toHaveCount(0);
  await context.setOffline(false);
  await page.reload();
  expect(page.url()).toBe(address);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(FR.heading);
  await setBroken(page, false);
  await button(page, FR.retry).click();
  await expect(page.getByRole("link", { name: "Planning", exact: true })).toBeVisible();
});

test("compte en anglais, 360 px : essai dit en anglais, rien ne dépasse, boutons assez grands", async ({ page }) => {
  await page.setViewportSize({ width: WIDTH, height: 640 });
  await openBroken(page, EN, "manager@petitzinc.example.com");
  const server = await holdServer(page);
  await button(page, EN.retry).click();
  await expect(button(page, EN.retrying)).toBeVisible();
  await expectNoHorizontalScroll(page, "essai en cours");
  expect(await smallTargets(page)).toEqual([]);
  expect(await page.locator("main").innerText()).not.toMatch(/essai|accueil|secret/i);
  await server.release();
  await expect(button(page, EN.retry)).toBeVisible();
});
