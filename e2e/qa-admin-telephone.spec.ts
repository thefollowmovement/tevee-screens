// QA T14r — cas limites des pages de l'équipe Tevee avec le client
// « QA Noms longs » (noms SANS ESPACE à la longueur maximale, voir
// e2e/qa-noms-longs.ts et scripts/e2e-qa-telephone.ts) :
// 1. bandeau « Vous êtes dans l'espace de <client> » quand l'admin ouvre
//    l'espace de ce client sur téléphone (360 px), en français et en anglais ;
// 2. formulaires de la fiche client en état d'erreur à 360 px (restaurant au
//    nom déjà pris, compte à l'e-mail déjà utilisé) : rien n'est enregistré ;
// 3. téléphone étroit (320 px) : mêmes pages admin que e2e/admin-telephone.spec.ts ;
// 4. ordinateur (1024 px) : bandeau, confirmation « Retirer du client ».
// Comptes dédiés qa-longs-admin-fr / qa-longs-admin-en (une session par
// contexte : ouvrir l'espace d'un client ne touche pas aux autres parcours).
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3193 npx playwright test e2e/qa-admin-telephone.spec.ts
import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { adminEn } from "../src/i18n/admin/en";
import { adminFr } from "../src/i18n/admin/fr";
import { en } from "../src/i18n/en";
import { fr } from "../src/i18n/fr";
import { QA_LONG } from "./qa-noms-longs";
import { DEMO_PASSWORD, expectNoHorizontalScroll, expectTargetsBigEnough, MIN_TARGET, WIDTH } from "./telephone-outils";

const CLIENT_ID = "e2e-client-qa-longs";

const ACCOUNTS = [
  { locale: "fr" as const, email: "qa-longs-admin-fr@example.com", ip: "198.51.173.1", d: fr, a: adminFr },
  { locale: "en" as const, email: "qa-longs-admin-en@example.com", ip: "198.51.173.2", d: en, a: adminEn },
];
type Account = (typeof ACCOUNTS)[number];

async function login(page: Page, account: Account) {
  await page.goto("/connexion");
  await page.getByRole("button", { name: account.locale === "en" ? "English" : "Français", exact: true }).click();
  await page.getByLabel(account.d["login.email"]).fill(account.email);
  await page.getByLabel(account.d["login.password"]).fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: account.d["login.submit"], exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
}

async function newContext(browser: Browser, info: TestInfo, ip: string, width: number) {
  return browser.newContext({
    ...info.project.use,
    viewport: { width, height: 760 },
    extraHTTPHeaders: { "x-forwarded-for": ip },
  });
}

/** Aucun élément visible du bandeau ne dépasse à droite, et « Quitter » fait au moins 44 × 44 px. */
async function expectBannerFits(page: Page, width: number, step: string, leave: string) {
  const banner = page.getByTestId("bandeau-espace");
  await expect(banner, step).toBeVisible();
  await expect(banner, step).toContainText(QA_LONG.client);
  // Un élément rogné par un parent qui ne laisse pas déborder (`truncate` sur
  // ordinateur : « … ») ne compte pas : il n'élargit pas la page.
  const overflow = await banner.evaluate((el, w) => {
    const clipped = (node: Element) => {
      for (let p = node.parentElement; p && p !== el.parentElement; p = p.parentElement)
        if (getComputedStyle(p).overflowX !== "visible") return true;
      return false;
    };
    const out: string[] = [];
    for (const child of [el, ...Array.from(el.querySelectorAll("*"))]) {
      const r = child.getBoundingClientRect();
      if (r.width > 0 && r.right > w + 0.5 && !clipped(child)) out.push(`${child.tagName} → ${Math.round(r.right)}`);
    }
    return out;
  }, width);
  expect.soft(overflow, `${step} : le bandeau dépasse ${width} px`).toEqual([]);
  const box = await banner.getByRole("button", { name: leave, exact: true }).boundingBox();
  expect.soft(box && box.width >= MIN_TARGET - 0.5 && box.height >= MIN_TARGET - 0.5, `${step} : « ${leave} » ≥ 44 × 44 px (${JSON.stringify(box)})`).toBe(true);
  expect.soft(box && box.x >= 0 && box.x + box.width <= width + 0.5, `${step} : « ${leave} » visible en entier`).toBe(true);
}

for (const account of ACCOUNTS) {
  test(`QA T14r : bandeau de l'espace « QA Noms longs » ouvert par l'équipe Tevee à 360 px, compte en ${account.locale}`, async ({ browser }, info) => {
    test.skip(info.project.name !== "telephone", "Vérification téléphone seulement");
    test.setTimeout(180_000);
    const { d, a } = account;
    const context = await newContext(browser, info, account.ip, WIDTH);
    const page = await context.newPage();
    const step = (p: string) => `${account.locale} espace ouvert ${p}`;
    try {
      await login(page, account);
      await page.goto(`/admin/clients/${CLIENT_ID}`);
      await page.getByRole("button", { name: new RegExp(`^${a["admin.openSpace"]}.*${QA_LONG.client}`) }).click({ timeout: 15_000 });
      await expect(page).toHaveURL(/\/ecrans$/);
      await expect(page.locator("main")).toContainText(QA_LONG.screenA);
      await expectBannerFits(page, WIDTH, step("/ecrans"), d["banner.leave"]);
      await expectNoHorizontalScroll(page, step("/ecrans"), { soft: true });
      await expectTargetsBigEnough(page, step("/ecrans"), { soft: true });

      await page.goto("/mediatheque");
      await expect(page.locator("main")).toContainText(QA_LONG.mediaA);
      await expectBannerFits(page, WIDTH, step("/mediatheque"), d["banner.leave"]);
      await expectNoHorizontalScroll(page, step("/mediatheque"), { soft: true });

      // Quitter l'espace : retour à la vue d'ensemble de l'équipe Tevee, plus de bandeau.
      await page.getByTestId("bandeau-espace").getByRole("button", { name: d["banner.leave"], exact: true }).click({ timeout: 15_000 });
      await expect(page).toHaveURL(/\/admin$/);
      await expect(page.getByTestId("bandeau-espace")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test(`QA T14r : formulaires de la fiche « QA Noms longs » en erreur à 360 px, compte en ${account.locale}`, async ({ browser }, info) => {
    test.skip(info.project.name !== "telephone", "Vérification téléphone seulement");
    test.setTimeout(180_000);
    const { a } = account;
    const context = await newContext(browser, info, account.ip, WIDTH);
    const page = await context.newPage();
    const step = (p: string) => `${account.locale} fiche client ${p}`;
    try {
      await login(page, account);
      await page.goto(`/admin/clients/${CLIENT_ID}`);
      const restaurants = await page.getByTestId("restaurant").count();
      const users = await page.getByTestId("utilisateur").count();

      // Restaurant au nom déjà pris (100 caractères sans espace) : refusé, le nom reste dans le champ.
      const restaurantForm = page.getByRole("form", { name: a["admin.newRestaurant.form"].replace("{client}", QA_LONG.client) });
      await restaurantForm.getByLabel(a["admin.newRestaurant.name"]).fill(QA_LONG.restaurantA);
      await restaurantForm.getByRole("button", { name: a["admin.newRestaurant.submit"], exact: true }).click({ timeout: 15_000 });
      await expect(restaurantForm.getByRole("alert")).toBeVisible();
      await expect(restaurantForm.getByLabel(a["admin.newRestaurant.name"])).toHaveValue(QA_LONG.restaurantA);
      await expectNoHorizontalScroll(page, step("restaurant refusé"), { soft: true });
      await expectTargetsBigEnough(page, step("restaurant refusé"), { soft: true });

      // Compte à l'e-mail déjà utilisé, nom de 100 caractères : refusé.
      const userForm = page.getByRole("form", { name: a["admin.newUser.form"].replace("{client}", QA_LONG.client) });
      await userForm.getByLabel(a["admin.newUser.name"], { exact: true }).fill(QA_LONG.client);
      await userForm.getByLabel(a["admin.newUser.email"], { exact: true }).fill("qa-longs-fr@example.com");
      await userForm.getByRole("button", { name: a["admin.newUser.submit"], exact: true }).click({ timeout: 15_000 });
      await expect(userForm.getByRole("alert")).toBeVisible();
      await expect(page.getByTestId("mot-de-passe-initial")).toHaveCount(0);
      await expectNoHorizontalScroll(page, step("compte refusé"), { soft: true });
      await expectTargetsBigEnough(page, step("compte refusé"), { soft: true });

      // Rien n'a été enregistré.
      await page.reload();
      await expect(page.getByTestId("restaurant")).toHaveCount(restaurants);
      await expect(page.getByTestId("utilisateur")).toHaveCount(users);
    } finally {
      await context.close();
    }
  });
}

test("QA T14r : pages de l'équipe Tevee à 320 px avec des noms très longs (français)", async ({ browser }, info) => {
  test.skip(info.project.name !== "telephone", "Vérification téléphone seulement");
  test.setTimeout(180_000);
  const narrow = 320;
  const context = await newContext(browser, info, "198.51.173.3", narrow);
  const page = await context.newPage();
  try {
    await login(page, ACCOUNTS[0]);
    for (const [path, name] of [
      ["/admin", QA_LONG.client],
      ["/admin/clients", QA_LONG.client],
      [`/admin/clients/${CLIENT_ID}`, QA_LONG.restaurantA],
      ["/admin/ecrans/e2e-screen-qa-longs-a", QA_LONG.screenA],
      ["/admin/ecrans/e2e-screen-qa-longs-nouveau", QA_LONG.screenNew],
      ["/admin/ecarts", QA_LONG.mediaA],
      [`/admin/journal?client=${CLIENT_ID}`, QA_LONG.restaurantA],
    ] as const) {
      await page.goto(path);
      await expect(page.locator("main"), path).toContainText(name);
      const scroll = await page.evaluate(() => document.documentElement.scrollWidth);
      expect.soft(scroll, `320 px ${path} : défilement horizontal`).toBeLessThanOrEqual(narrow);
    }
  } finally {
    await context.close();
  }
});

test("QA T14r : ordinateur 1024 px — bandeau de l'espace et confirmation « Retirer du client » avec des noms très longs", async ({ browser }, info) => {
  test.skip(info.project.name !== "ordinateur", "Vérification ordinateur seulement");
  test.setTimeout(180_000);
  const width = 1024;
  const context = await browser.newContext({
    ...info.project.use,
    viewport: { width, height: 800 },
    extraHTTPHeaders: { "x-forwarded-for": "198.51.173.4" },
  });
  const page = await context.newPage();
  try {
    await login(page, ACCOUNTS[0]);
    await page.goto(`/admin/clients/${CLIENT_ID}`);
    await page.getByRole("button", { name: new RegExp(`^${adminFr["admin.screen.remove"]}.*${QA_LONG.screenA}`) }).click({ timeout: 15_000 });
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const box = await dialog.boundingBox();
    expect.soft(box && box.x >= 0 && box.x + box.width <= width, `1024 px confirmation dans la fenêtre (${JSON.stringify(box)})`).toBe(true);
    const scroll = await page.evaluate(() => document.documentElement.scrollWidth);
    expect.soft(scroll, "1024 px confirmation : défilement horizontal").toBeLessThanOrEqual(width);
    await dialog.getByRole("button", { name: adminFr["admin.remove.cancel"], exact: true }).click();
    await expect(dialog).toBeHidden();

    await page.getByRole("button", { name: new RegExp(`^${adminFr["admin.openSpace"]}.*${QA_LONG.client}`) }).click({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/ecrans$/);
    await expectBannerFits(page, width, "1024 px espace ouvert", fr["banner.leave"]);
    expect.soft(await page.evaluate(() => document.documentElement.scrollWidth), "1024 px /ecrans : défilement horizontal").toBeLessThanOrEqual(width);
    await page.getByTestId("bandeau-espace").getByRole("button", { name: fr["banner.leave"], exact: true }).click({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/admin$/);
  } finally {
    await context.close();
  }
});
