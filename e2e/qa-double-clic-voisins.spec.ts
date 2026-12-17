// QA T57 — usage normal après la protection contre le double appui : deux
// lignes différentes touchées coup sur coup, éléments retirés à la suite au
// rythme d'une personne (650 ms) alors que le serveur est lent, triple appui,
// coupure du réseau. Compte en anglais du « Comptoir des Voisins », un client à
// part par format d'écran (scripts/e2e-voisins.ts, T75b) : aucun autre parcours
// ne touche à son écran ni à sa campagne.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npx playwright test e2e/qa-double-clic-voisins.spec.ts
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { DEMO_PASSWORD, WIDTH } from "./telephone-outils";

const onPhone = (info: TestInfo) => info.project.name === "telephone";

async function open(browser: Browser, info: TestInfo, path: string, n: number): Promise<Page> {
  const context = await browser.newContext({
    ...info.project.use,
    viewport: onPhone(info) ? { width: WIDTH, height: 760 } : { width: 1280, height: 768 },
    extraHTTPHeaders: { "x-forwarded-for": `198.51.158.${n + (onPhone(info) ? 100 : 0)}` },
  });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(`english.${info.project.name}@voisins.example.com`);
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  await page.goto(path);
  await page.waitForLoadState("networkidle");
  return page;
}

async function center(target: Locator) {
  await target.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Un appui ; au doigt, Chrome compte lui-même le rang (`rank` ne sert qu'à la souris). */
async function tap(page: Page, info: TestInfo, at: { x: number; y: number }, rank = 1) {
  if (onPhone(info)) return page.touchscreen.tap(at.x, at.y);
  await page.mouse.move(at.x, at.y);
  await page.mouse.down({ clickCount: rank });
  await page.mouse.up({ clickCount: rank });
}

/** Demandes envoyées par les boutons : ralenties de `delay` ms, ou coupées (`"cut"`). */
async function slowActions(page: Page, delay: number | "cut") {
  await page.unrouteAll({ behavior: "wait" });
  await page.route("**/*", async (route) => {
    const r = route.request();
    if (r.method() !== "POST" || r.headers()["next-action"] === undefined || r.postData() === "[]") return route.fallback();
    if (delay === "cut") return route.abort();
    await new Promise((resolve) => setTimeout(resolve, delay));
    return route.fallback();
  });
}

test("QA T57 modifier l'écran (anglais) : deux lignes coup sur coup, trois « Remove » à 650 ms avec un serveur lent, triple appui", async ({ browser }, info) => {
  const page = await open(browser, info, `/ecrans/e2e-screen-voisins-${info.project.name}`, 10);
  const items = page.getByTestId("element-ecran");
  const names = () => items.getByRole("heading").allTextContents();
  const remove = () => items.first().getByRole("button", { name: /^Remove “/ });
  const add = (n: number) => page.getByTestId("mini-media").nth(n).getByRole("button", { name: /^Add “/ });
  await expect(items).toHaveCount(4);
  await slowActions(page, 900);

  // Deux lignes différentes, sans pause : les deux comptent, dans l'ordre.
  const wanted = (await page.getByTestId("mini-media").locator("span.text-sm").allTextContents()).slice(1, 3);
  await add(2).evaluate((el) => el.scrollIntoView({ block: "center" }));
  const [one, two] = await Promise.all([1, 2].map(async (n) => (await add(n).boundingBox())!));
  await page.evaluate(() => {
    const ranks: number[] = [];
    Object.assign(window, { ranks });
    window.addEventListener("mousedown", (e) => ranks.push(e.detail), true);
  });
  for (const box of [one!, two!]) await tap(page, info, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  expect(await page.evaluate(() => (window as unknown as { ranks: number[] }).ranks), "nouvelle série sur l’autre ligne (au doigt, rang compté par Chrome)").toEqual([1, 1]);
  await expect(items).toHaveCount(6, { timeout: 15_000 });
  expect((await names()).slice(4)).toEqual(wanted);

  // Au même endroit, au rythme d'une personne, sans attendre la réponse.
  await page.waitForTimeout(700);
  for (let n = 0; n < 3; n++) {
    await tap(page, info, await center(remove()));
    await page.waitForTimeout(650);
  }
  await page.waitForLoadState("networkidle");
  await expect(items).toHaveCount(3, { timeout: 15_000 });

  // Triple appui : un seul élément.
  await page.waitForTimeout(700);
  const at = await center(remove());
  for (const rank of [1, 2, 3]) await tap(page, info, at, rank);
  await page.waitForTimeout(1_500);
  await page.waitForLoadState("networkidle");
  await expect(items).toHaveCount(2);
  await page.reload();
  await expect(items, "enregistré côté serveur").toHaveCount(2);

  await page.unrouteAll({ behavior: "wait" });
  const bar = page.locator("form", { has: page.getByTestId("compteur-modifications") });
  await bar.getByRole("button", { name: "Discard", exact: true }).click();
  await page.waitForTimeout(700);
  await page.getByRole("button", { name: /^Yes, discard/ }).click();
  await expect(items).toHaveCount(4);
  await page.context().close();
});

test("QA T57 campagnes (anglais) : serveur lent, appuis pendant l'attente, puis coupure du réseau — les boutons resservent", async ({ browser }, info) => {
  const page = await open(browser, info, "/campagnes", 11);
  const button = (verb: string) => page.getByRole("button", { name: `${verb} “Promo partagée”`, exact: true });
  await slowActions(page, 1_500);
  const pause = await center(button("Pause"));
  await tap(page, info, pause);
  await expect(button("Pause")).toBeDisabled();
  // Impatience : deux appuis séparés sur le bouton grisé, sans effet et sans suite.
  for (let n = 0; n < 2; n++) {
    await page.waitForTimeout(550);
    await tap(page, info, pause);
  }
  await expect(button("Resume")).toBeEnabled({ timeout: 15_000 });
  await page.waitForTimeout(700);
  await expect(button("Resume")).toBeEnabled();
  await tap(page, info, await center(button("Resume")));
  await expect(button("Pause")).toBeEnabled({ timeout: 15_000 });

  await slowActions(page, "cut");
  await page.waitForTimeout(700);
  const at = await center(button("Pause"));
  await tap(page, info, at, 1);
  await tap(page, info, at, 2);
  await page.waitForTimeout(1_000);
  await page.unrouteAll({ behavior: "wait" });
  await page.goto("/campagnes");
  await expect(button("Pause"), "rien n'est parti").toBeEnabled();
  for (const [verb, next] of [["Pause", "Resume"], ["Resume", "Pause"]] as const) {
    await page.waitForTimeout(700);
    await tap(page, info, await center(button(verb)));
    await expect(button(next)).toBeEnabled();
  }
  await page.context().close();
});
