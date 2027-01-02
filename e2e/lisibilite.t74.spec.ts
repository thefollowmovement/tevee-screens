// T74 : deux points de lisibilité, en français et en anglais. (1) À 390 px, la
// barre « 1 modification pas encore publiée » tient sur deux lignes : le texte,
// puis les deux boutons (≥ 44 px, rien de coupé). (2) À 1280 px, un nom long coupé
// par un chevauchement dans la grille du planning se lit en entier au clic, au
// clavier et au toucher.
// Données : client à part « Le Grand Comptoir » (scripts/e2e-lisibilite.ts).
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3174 npx playwright test e2e/lisibilite.t74.spec.ts --project=ordinateur
// T74_CAPTURES=<dossier hors du dépôt> : enregistre les captures.
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { en } from "../src/i18n/en";
import { fr } from "../src/i18n/fr";
import { DEMO_PASSWORD } from "./telephone-outils";

const CAPTURES = process.env.T74_CAPTURES;
const capture = async (page: Page, name: string) => {
  if (CAPTURES) await page.screenshot({ path: `${CAPTURES}/${name}.png` });
};
const ACCOUNTS = [
  { locale: "fr" as const, d: fr as Record<keyof typeof fr, string>, email: "gerant@grandcomptoir.example.com", ip: "198.51.185.1" },
  { locale: "en" as const, d: en as Record<keyof typeof fr, string>, email: "manager@grandcomptoir.example.com", ip: "198.51.185.2" },
];
const LONG = "Formule déjeuner de l'hiver avec café gourmand offert";

async function open(browser: Browser, account: (typeof ACCOUNTS)[number], size: { width: number; height: number }, hasTouch = false) {
  const context = await browser.newContext({
    viewport: size,
    hasTouch,
    extraHTTPHeaders: { "x-forwarded-for": `${account.ip}` },
  });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByRole("button", { name: account.locale === "en" ? "English" : "Français", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: account.d["login.heading"] })).toBeVisible();
  await page.getByLabel(account.d["login.email"]).fill(account.email);
  await page.getByLabel(account.d["login.password"]).fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: account.d["login.submit"], exact: true }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  return page;
}
/** Contenu plus grand que sa boîte : du texte est coupé. */
const clipped = (l: Locator) => l.evaluate((el) => el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1);

for (const account of ACCOUNTS) {
  const { d, locale } = account;

  test(`${locale}, 390 px : barre de publication compacte`, async ({ browser }, info) => {
    test.skip(info.project.name !== "ordinateur", "Largeurs fixées par le test : un seul projet suffit");
    const page = await open(browser, account, { width: 390, height: 844 });
    await page.goto("/ecrans/e2e-screen-grand-comptoir");
    const bar = page.getByRole("region", { name: d["editor.publishRegion"], exact: true });
    const counter = page.getByTestId("compteur-modifications");
    await expect(counter).toHaveText(d["editor.pending.one"].replace("{count}", "1"));
    await capture(page, `barre-390-${locale}`);
    const text = (await counter.boundingBox())!;
    expect(text.height, "le compteur tient sur une ligne").toBeLessThan(30);
    expect((await bar.boundingBox())!.height, "hauteur de la barre").toBeLessThan(125);
    const buttons = [d["editor.cancel"], d["editor.publish"]].map((name) => bar.getByRole("button", { name, exact: true }));
    const [cancel, publish] = [(await buttons[0]!.boundingBox())!, (await buttons[1]!.boundingBox())!];
    expect(Math.abs(cancel.y + cancel.height / 2 - publish.y - publish.height / 2), "boutons sur la même ligne").toBeLessThan(2);
    for (const [i, box] of [cancel, publish].entries()) {
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(await clipped(buttons[i]!)).toBe(false);
    }
    expect(await clipped(counter)).toBe(false);
    await page.context().close();
  });

  test(`${locale}, 1280 px : nom long lisible dans la grille du planning`, async ({ browser }, info) => {
    test.skip(info.project.name !== "ordinateur", "Largeurs fixées par le test : un seul projet suffit");
    const page = await open(browser, account, { width: 1280, height: 900 }, true);
    await page.goto("/planning");
    const block = page.getByTestId("grille-planning").getByTestId("bloc-planning").filter({ hasText: LONG }).first();
    const button = block.getByRole("button");
    const name = block.locator("span[aria-hidden=true]").first();
    await block.scrollIntoViewIfNeeded();
    await capture(page, `planning-1280-${locale}-ferme`);
    const closed = (await block.boundingBox())!;
    const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight);

    const expectOpen = async () => {
      await expect(button).toHaveAttribute("aria-expanded", "true");
      expect((await block.boundingBox())!.width).toBeGreaterThan(closed.width * 1.8);
      expect(await clipped(block), "nom et heures entiers").toBe(false);
      await expect(name).toHaveText(LONG);
      // Devant son voisin : c'est bien lui qu'on voit au milieu du nom.
      const box = (await name.boundingBox())!;
      const front = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest("[data-testid=bloc-planning]")?.textContent ?? "", [box.x + box.width * 0.75, box.y + 5]);
      expect(front).toContain(LONG);
    };
    const expectClosed = async () => {
      await expect(button).toHaveAttribute("aria-expanded", "false");
      expect((await block.boundingBox())!.width).toBeCloseTo(closed.width, 0);
    };

    await button.click();
    await expectOpen();
    await capture(page, `planning-1280-${locale}-ouvert`);
    expect(await page.evaluate(() => document.documentElement.scrollHeight), "la page ne bouge pas").toBe(pageHeight);
    await page.keyboard.press("Escape");
    await expectClosed();
    await page.keyboard.press("Enter");
    await expectOpen();
    await page.keyboard.press("Tab");
    await expectClosed();
    await button.tap();
    await expectOpen();
    await button.tap();
    await expectClosed();
    await page.context().close();
  });
}
