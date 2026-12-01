// QA T16c2 — téléphone 360 px, ÉTATS D'ERREUR en anglais (le test du ticket
// ne vérifie que les pages au repos) : mauvais mot de passe, envoi vide du
// formulaire de campagne et de diffusion express, refus « écran pas prêt » ;
// puis un admin réglé en anglais dans l'espace d'un client francophone
// (Boulangerie Martin) : bandeau en anglais, chaque page sans débordement.
// Contre `next start` et les données de démonstration ; le gérant est celui
// du client à part « Bistrot Babel » (scripts/e2e-langue.ts, T14q : d'autres
// parcours ajoutent des médias au Comptoir pendant le même lancement) ;
// comptes remis en français à la fin.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3177 npx playwright test e2e/qa-telephone-360-erreurs.spec.ts --project=telephone
import { expect, test, type Page } from "@playwright/test";
import { adminEn } from "../src/i18n/admin/en";
import { en } from "../src/i18n/en";

const DEMO_PASSWORD = "demo-tevee-2026";
const WIDTH = 360;
const FRENCH = /[àâçéèêëîïôûùüÿœ«»]|\b(Écrans?|Campagnes?|Enregistrer|Choisissez|Aucune?|Réglages|Vérifiez)\b/;

async function expectFits(page: Page, step: string) {
  await expect(page.locator("main").first(), step).toBeVisible();
  const overflow = await page.evaluate((width) => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll("body *"))) {
      const r = el.getBoundingClientRect();
      if (r.right > width + 0.5 && r.width > 0) out.push(`${el.tagName} « ${(el.textContent ?? "").slice(0, 40)} »`);
    }
    return { scroll: document.documentElement.scrollWidth, wide: out.slice(0, 6) };
  }, WIDTH);
  expect(overflow.scroll, `${step} : défilement horizontal (${overflow.wide.join(" | ")})`).toBeLessThanOrEqual(WIDTH);
}

async function expectVisibleInside(page: Page, step: string, testId: string) {
  const el = page.getByTestId(testId).first();
  await expect(el, `${step} : ${testId}`).toBeVisible();
  await el.scrollIntoViewIfNeeded();
  const box = (await el.boundingBox())!;
  expect(box.x, `${step} : ${testId} coupé à gauche`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `${step} : ${testId} coupé à droite`).toBeLessThanOrEqual(WIDTH + 0.5);
}

async function expectNoFrench(page: Page, step: string, removeNames: RegExp[] = []) {
  let text = await page.locator("main").innerText();
  for (const r of removeNames) text = text.replace(r, "");
  expect(text, step).not.toMatch(FRENCH);
}

test.describe("QA T16c2 : téléphone 360 px, états d'erreur en anglais", () => {
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== "telephone", "Vérification téléphone seulement");
  });

  test("gérant en anglais : mauvais mot de passe, campagne et diffusion express envoyées vides, écran pas prêt", async ({ browser }, info) => {
    test.setTimeout(240_000);
    const context = await browser.newContext({
      ...info.project.use,
      viewport: { width: WIDTH, height: 760 },
      extraHTTPHeaders: { "x-forwarded-for": "198.51.166.7" },
    });
    const page = await context.newPage();
    await page.goto("/connexion");
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByLabel(en["login.email"]).fill("equipe@bistrot-babel.example.com");
    await page.getByLabel(en["login.password"]).fill("not-the-password");
    await page.getByRole("button", { name: en["login.submit"], exact: true }).click();
    await expect(page.getByText(en["error.login.invalid"])).toBeVisible();
    await expectFits(page, "connexion refusée");

    await page.getByLabel(en["login.password"]).fill(DEMO_PASSWORD);
    await page.getByRole("button", { name: en["login.submit"], exact: true }).click();
    await expect(page).toHaveURL(/\/ecrans$/);
    await page.goto("/reglages");
    await page.getByRole("button", { name: "English", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    try {
      await page.goto("/campagnes/nouvelle");
      await page.getByRole("button", { name: en["campaignForm.create"] }).click();
      await expect(page.getByTestId("erreur-formulaire")).toHaveText(en["campaignActions.formInvalid"]);
      await expectFits(page, "campagne refusée");
      await expectVisibleInside(page, "campagne refusée", "erreur-formulaire");
      await expectNoFrench(page, "campagne refusée", [/Café \+ croissant 3 €/g, /Formule déjeuner[^\n]*/g, /Pâtisserie[^\n]*/g]);

      await page.goto("/diffusion-express");
      await page.getByRole("button", { name: en["express.submit"] }).click();
      await expect(page.getByTestId("erreur-formulaire")).toHaveText(en["expressAction.formInvalid"]);
      await expectFits(page, "diffusion express refusée");
      await expectVisibleInside(page, "diffusion express refusée", "erreur-champ-mediaId");

      await page.goto("/ecrans/e2e-screen-bistrot-babel-ardoise");
      await page.getByRole("button", { name: en["editor.publish"] }).click();
      const status = page.getByRole("region", { name: "Publishing" }).getByRole("status");
      await expect(status).toHaveText(en["publication.screenNotReady"]);
      await expectFits(page, "publication refusée");
    } finally {
      if (!page.isClosed()) {
        await page.goto("/reglages");
        await page.getByRole("button", { name: "Français", exact: true }).click();
        await expect(page.locator("html")).toHaveAttribute("lang", "fr");
      }
      await context.close();
    }
  });

  test("admin en anglais dans l'espace d'un client francophone : bandeau anglais, pages sans débordement", async ({ browser }, info) => {
    test.setTimeout(240_000);
    const context = await browser.newContext({
      ...info.project.use,
      viewport: { width: WIDTH, height: 760 },
      extraHTTPHeaders: { "x-forwarded-for": "198.51.166.8" },
    });
    const page = await context.newPage();
    await page.goto("/connexion");
    await page.getByLabel("E-mail").fill("admin@example.com");
    await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
    await page.getByRole("button", { name: "Se connecter", exact: true }).click();
    await expect(page).toHaveURL(/\/admin$/);
    await page.getByRole("button", { name: "English", exact: true }).first().click();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    try {
      await expectFits(page, "admin vue d'ensemble");
      await page.getByRole("button", { name: new RegExp(`${adminEn["admin.openSpace"]}.*Boulangerie Martin`) }).click();
      await expect(page).toHaveURL(/\/ecrans$/);
      const banner = page.getByTestId("bandeau-espace");
      await expect(banner).toContainText("You are in the space of Boulangerie Martin");
      for (const path of ["/ecrans", "/ecrans/demo-screen-martin-caisse", "/mediatheque", "/campagnes", "/campagnes/nouvelle", "/diffusion-express", "/planning", "/alertes", "/reglages"]) {
        await page.goto(path);
        await expect(page.locator("html"), path).toHaveAttribute("lang", "en");
        await expect(banner, path).toBeVisible();
        await expectFits(page, `admin espace ${path}`);
        await expectNoFrench(page, `admin espace ${path}`, [/Boulangerie Martin/g, /Petit-déjeuner/g, /Français/g, /Croissants du jour[^\n]*/g, /Caisse/g, /Pâtisserie[^\n]*/g, /Café \+ croissant 3 €/g]);
        if (path === "/campagnes") {
          // Reprise C : « from » une seule fois dans « In plain words » (campagne de démonstration « Petit-déjeuner »).
          const plain = (await page.locator("main").innerText()).match(/In plain words: [^\n]*/g) ?? [];
          expect(plain.length, "phrase « In plain words » affichée").toBeGreaterThan(0);
          for (const sentence of plain) expect(sentence.match(/\bfrom\b/g)?.length ?? 0, sentence).toBeLessThanOrEqual(1);
        }
      }
      await banner.getByRole("button", { name: en["banner.leave"] }).click();
      await expect(page).toHaveURL(/\/admin$/);
    } finally {
      if (!page.isClosed()) {
        const leave = page.getByTestId("bandeau-espace").getByRole("button", { name: en["banner.leave"] });
        if (await leave.isVisible()) await leave.click();
        await page.goto("/admin");
        await page.getByRole("button", { name: "Français", exact: true }).first().click({ timeout: 10_000 });
        await expect(page.locator("html")).toHaveAttribute("lang", "fr");
      }
      await context.close();
    }
  });
});
