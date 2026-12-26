// QA T40 : essais pour casser la page « introuvable » dans un vrai navigateur :
// identifiants abîmés, français et anglais, commerçant, admin, admin dans
// l'espace d'un client, non connecté, téléphone de 360 px.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3140 npx playwright test e2e/qa-pages-erreur.spec.ts
import { expect, test, type Page } from "@playwright/test";
import { DEMO_PASSWORD, expectNoHorizontalScroll, smallTargets, WIDTH } from "./telephone-outils";

const FR = "Cette page n'existe pas ou n'est plus disponible. Vérifiez l'adresse, ou revenez à l'accueil.";
const EN = "This page doesn't exist or is no longer available. Check the address, or go back to the home page.";

/** Écran et campagne qui existent, chez « Le Petit Zinc » (scripts/e2e-telephone.ts). */
const OTHER = {
  screen: "/ecrans/e2e-screen-petit-zinc-comptoir",
  campaign: "/campagnes/e2e-campaign-petit-zinc-live/modifier",
};
/** Identifiants abîmés : caractère nul, invisibles, trop long, injection, émoji, barre encodée. */
const BROKEN_IDS = ["%00", "a%00b", "%E2%80%8B", "%20", "x".repeat(2000), "'%20OR%201=1--", "%F0%9F%8D%95", "..%2F..%2Fadmin", "%253Cscript%253E"];

async function login(page: Page, email: string) {
  await page.goto("/connexion");
  await page.locator("input[type=email]").fill(email);
  await page.locator("input[type=password]").fill(DEMO_PASSWORD);
  await page.locator("form button[type=submit]").last().click();
  await page.waitForURL(/\/(ecrans|admin)$/);
}

/** Ouvre l'adresse, vérifie le code 404 et la page entière ; renvoie titre + texte. */
async function notFound(page: Page, url: string, locale: "fr" | "en") {
  const response = await page.goto(url);
  const label = url.slice(0, 80);
  expect(response?.status(), label).toBe(404);
  expect(new URL(page.url()).pathname, `${label} : aucune redirection`).toBe(new URL(url, page.url()).pathname);
  await expect(page.locator("html"), label).toHaveAttribute("lang", locale);
  await expect(page.getByRole("heading", { level: 1 }), label).toHaveText(locale === "fr" ? "Page introuvable" : "Page not found");
  await expect(page.locator("main p"), label).toHaveText(locale === "fr" ? FR : EN);
  await expect(page.locator("main a"), label).toHaveCount(1);
  await expect(page.locator("main a"), label).toHaveAttribute("href", "/");
  return { title: await page.title(), text: await page.locator("body").innerText() };
}

test("commerçant (FR) : identifiant abîmé, inexistant ou d'un autre client → même page, même titre d'onglet", async ({ page }) => {
  await login(page, "gerant@lecomptoir.example.com");
  for (const [prefix, suffix, other] of [
    ["/ecrans/", "", OTHER.screen],
    ["/campagnes/", "/modifier", OTHER.campaign],
  ] as const) {
    const missing = await notFound(page, `${prefix}nexiste-pas${suffix}`, "fr");
    expect(await notFound(page, other, "fr")).toEqual(missing);
    for (const id of BROKEN_IDS) expect(await notFound(page, `${prefix}${id}${suffix}`, "fr"), id.slice(0, 40)).toEqual(missing);
  }
  // Pages de l'équipe Tevee : rien ne dit qu'elles existent.
  const unknown = await notFound(page, "/admin/nexiste-pas", "fr");
  for (const url of ["/admin/clients", "/admin/clients/e2e-client-petit-zinc", "/admin/ecrans/e2e-screen-petit-zinc-comptoir"]) {
    expect((await notFound(page, url, "fr")).text).toBe(unknown.text);
  }
});

test("compte en anglais, téléphone de 360 px : page en anglais, rien ne dépasse, bouton assez grand, retour à ses écrans", async ({ page }) => {
  await page.setViewportSize({ width: WIDTH, height: 640 });
  await login(page, "manager@petitzinc.example.com");
  for (const url of ["/ecrans/nexiste-pas", "/ecrans/e2e-screen-bistrot-babel-ardoise", "/campagnes/nexiste-pas/modifier", `/${"inconnue".repeat(60)}`]) {
    const { text } = await notFound(page, url, "en");
    expect(text).not.toMatch(/introuvable|accueil|babel|ardoise|404/i);
    await expectNoHorizontalScroll(page, url.slice(0, 40));
    expect(await smallTargets(page)).toEqual([]);
  }
  await page.locator("main a").click();
  await expect(page).toHaveURL(/\/ecrans$/);
});

test("admin (EN) : client et écran inexistants ou abîmés ; dans l'espace d'un client, l'écran d'un autre client", async ({ page }) => {
  await login(page, "qa-longs-admin-en@example.com");
  for (const url of ["/admin/clients/nexiste-pas", "/admin/ecrans/nexiste-pas", "/admin/clients/%00", "/admin/ecrans/a%00b", "/admin/nexiste-pas"]) {
    await notFound(page, url, "en");
  }
  await page.locator("main a").click();
  await expect(page).toHaveURL(/\/admin$/);

  await page.goto("/admin/clients/e2e-client-petit-zinc");
  await page.getByRole("button", { name: /open/i }).first().click();
  await expect(page).toHaveURL(/\/ecrans$/);
  const missing = await notFound(page, "/ecrans/nexiste-pas", "en");
  expect(await notFound(page, "/ecrans/e2e-screen-bistrot-babel-ardoise", "en")).toEqual(missing);
  // L'accueil ramène à l'espace ouvert, dont l'écran reste accessible.
  await page.locator("main a").click();
  await expect(page).toHaveURL(/\/ecrans$/);
  expect((await page.goto(OTHER.screen))?.status()).toBe(200);
});

test("sans être connecté : langue du cookie, pas de boucle, page protégée → connexion", async ({ page, context, baseURL }) => {
  await notFound(page, "/adresse/inconnue/profonde", "fr");
  for (const [value, locale] of [
    ["en", "en"],
    ["EN-us", "fr"],
  ] as const) {
    await context.addCookies([{ name: "tevee.langue", value, url: baseURL! }]);
    await notFound(page, "/adresse-inconnue", locale);
  }
  // Session fausse ou périmée : la page s'affiche, et l'accueil mène à la connexion.
  await context.addCookies([{ name: "tevee.session_token", value: "faux.jeton", url: baseURL! }]);
  await notFound(page, "/adresse-inconnue", "fr");
  await page.locator("main a").click();
  await expect(page).toHaveURL(/\/connexion$/);
  for (const url of [OTHER.screen, "/ecrans/nexiste-pas", "/admin/clients/nexiste-pas"]) {
    await page.goto(url);
    await expect(page).toHaveURL(/\/connexion$/);
  }
});

test("navigateur sans JavaScript : la page introuvable et son lien marchent", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
  const page = await context.newPage();
  await notFound(page, "/adresse-inconnue", "fr");
  await page.locator("main a").click();
  await expect(page).toHaveURL(/\/connexion$/);
  await context.close();
});

// Adresse tronquée ou mal recopiée (« % » seul) : Next ne sait pas la décoder.
// Hors d'une page à identifiant, la page Tevee s'affiche déjà ; une fois
// connecté, l'adresse d'un écran ou d'une campagne doit faire pareil.
test("adresse mal encodée : page Tevee, jamais « Internal Server Error »", async ({ page }) => {
  await page.goto("/%E0%A4%A");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Page introuvable");
  await login(page, "gerant@lecomptoir.example.com");
  for (const url of ["/ecrans/demo%", "/ecrans/%E0%A4%A", "/campagnes/%ff/modifier"]) {
    await page.goto(url);
    expect.soft(await page.locator("body").innerText(), url).toContain("Page introuvable");
  }
});
