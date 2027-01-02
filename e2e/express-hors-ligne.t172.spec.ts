// T172 (reprise de T123) — « Diffusion express » dans un vrai navigateur, à
// 360 px et sur ordinateur, en français et en anglais : un écran prêt hors
// ligne n'est pas coché d'office et l'aide « Les écrans hors ligne ne sont pas
// cochés d'office… » est visible ; le cocher cache l'aide en gardant sa place
// (règle T57/T59 : la zone « Écrans » ne change pas de hauteur, la liste ne
// bouge pas sous le doigt) ; le décocher la remontre.
// Données à part : « Le Relais Éteint » (scripts/e2e-hors-ligne.ts). Le
// formulaire n'est jamais envoyé : rien n'est modifié, l'ordre des fichiers ne
// change rien.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3172 npx playwright test e2e/express-hors-ligne.t172.spec.ts
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { DEMO_PASSWORD, WIDTH, expectNoHorizontalScroll, smallTargets } from "./telephone-outils";

const onPhone = (info: TestInfo) => info.project.name === "telephone";
const JARGON = /xibo|widget|playlist|layout|display ?group|schedule|\/api\/|\bhttp\b|\b[45]\d\d\b|tâche|\bjob\b|token/i;

const LANGUES = [
  {
    locale: "fr",
    email: "gerant@relais-eteint.example.com",
    n: 1,
    login: { email: "E-mail", password: "Mot de passe", submit: "Se connecter" },
    title: "Diffusion express",
    help: "Les écrans hors ligne ne sont pas cochés d'office\u00a0: ils n'afficheraient rien tant qu'ils sont éteints.",
    offline: "Hors ligne",
  },
  {
    locale: "en",
    email: "team@relais-eteint.example.com",
    n: 2,
    login: { email: "Email", password: "Password", submit: "Sign in" },
    title: "Express broadcast",
    help: "Offline screens aren't checked by default: they wouldn't show anything while they're switched off.",
    offline: "Offline",
  },
] as const;

type Langue = (typeof LANGUES)[number];

/** Haut d'un élément dans la page (pas dans la fenêtre) : `check()` peut faire défiler la page à 360 px. */
const pageTop = (target: Locator) => target.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);

async function open(browser: Browser, info: TestInfo, l: Langue): Promise<Page> {
  const context = await browser.newContext({
    ...info.project.use,
    viewport: onPhone(info) ? { width: WIDTH, height: 760 } : { width: 1280, height: 800 },
    extraHTTPHeaders: { "x-forwarded-for": `198.51.190.${l.n + (onPhone(info) ? 10 : 0)}` },
  });
  const page = await context.newPage();
  await page.goto("/connexion");
  if (l.locale === "en") await page.getByRole("button", { name: "English", exact: true }).click();
  await page.getByLabel(l.login.email).fill(l.email);
  await page.getByLabel(l.login.password).fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: l.login.submit, exact: true }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  await page.goto("/diffusion-express");
  await page.waitForLoadState("networkidle");
  return page;
}

for (const l of LANGUES) {
  test(`écran prêt hors ligne (${l.locale}) : pas coché d'office, aide visible ; le cocher la cache sans rien déplacer`, async ({ browser }, info) => {
    test.setTimeout(120_000);
    const page = await open(browser, info, l);
    await expect(page.getByRole("heading", { level: 1, name: l.title })).toBeVisible();

    const allumee = page.getByRole("checkbox", { name: /^Lanterne allumée/ });
    const eteinte = page.getByRole("checkbox", { name: /^Pergola éteinte/ });
    // L'état écrit de l'écran éteint est dans la langue de la personne.
    await expect(page.locator('[data-testid="ecran-choix"][data-ecran="Pergola éteinte"] [data-testid="etat-ecran"]')).toHaveText(l.offline);
    await expect(allumee).toBeChecked();
    await expect(eteinte).not.toBeChecked();

    // Une seule aide, visible.
    const help = page.getByText(l.help, { exact: true });
    await expect(help).toHaveCount(1);
    await expect(help).toBeVisible();

    // Zone « 2. Sur quels écrans ? » entière (aide, cases, compteur).
    const zone = page.getByRole("region", { name: /^2\. / });
    const choice = page.locator('[data-ecran="Pergola éteinte"]');
    const before = { zone: await zone.boundingBox(), help: await help.boundingBox(), helpTop: await pageTop(help), boxTop: await pageTop(choice) };
    expect(before.zone && before.help).toBeTruthy();

    if (onPhone(info)) {
      await expectNoHorizontalScroll(page, "à l'ouverture");
      expect(await smallTargets(page), "zones cliquables trop petites").toEqual([]);
    }
    expect(await page.locator("main").innerText()).not.toMatch(JARGON);

    // Cocher l'écran hors ligne : l'aide est cachée mais garde sa place.
    await eteinte.check();
    await expect(eteinte).toBeChecked();
    await expect(allumee).toBeChecked();
    await expect(help).toBeHidden();
    await expect(help).toHaveCount(1);
    expect(await help.evaluate((el) => getComputedStyle(el).visibility)).toBe("hidden");
    const after = { zone: await zone.boundingBox(), help: await help.boundingBox(), boxTop: await pageTop(choice) };
    expect(after.zone!.height, "hauteur de la zone « Écrans »").toBe(before.zone!.height);
    expect(after.help!.height, "place de l'aide").toBe(before.help!.height);
    expect(after.boxTop, "la case ne bouge pas sous le doigt").toBe(before.boxTop);
    if (onPhone(info)) await expectNoHorizontalScroll(page, "après avoir coché l'écran hors ligne");

    // Le décocher : l'aide revient, toujours au même endroit.
    await eteinte.uncheck();
    await expect(eteinte).not.toBeChecked();
    await expect(help).toBeVisible();
    expect((await zone.boundingBox())!.height).toBe(before.zone!.height);
    expect(await pageTop(help)).toBe(before.helpTop);

    await page.context().close();
  });
}
