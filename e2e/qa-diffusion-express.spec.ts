// QA T10b2a — « Diffusion express » dans un vrai navigateur à 375 px, contre
// `next start` et les données de démonstration (Le Comptoir : 2 restaurants,
// visuels pas encore envoyés sur les écrans, écrans pas encore préparés).
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3127 npx playwright test e2e/qa-diffusion-express.spec.ts --project telephone
import { expect, test, type Browser, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";
const JARGON = /xibo|widget|playlist|layout|display ?group|schedule|\/api\/|\bhttp\b|\b[45]\d\d\b|tâche|\bjob\b|token/i;

async function loginComptoir(browser: Browser, net: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, extraHTTPHeaders: { "x-forwarded-for": net } });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill("gerant@lecomptoir.example.com");
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  return page;
}

const ip = (project: string, n: number) => `198.51.${project === "telephone" ? 4 : 3}.${n}`;

test("375 px : pas de défilement horizontal, zones ≥ 44 px, rien d'un autre client, aucun jargon ; envoi vide → erreurs sous les champs", async ({ browser }, info) => {
  const page = await loginComptoir(browser, ip(info.project.name, 21));
  await page.goto("/diffusion-express");
  await expect(page.getByRole("heading", { level: 1, name: "Diffusion express" })).toBeVisible();

  const noOverflow = async () =>
    page.evaluate(() => document.documentElement.scrollWidth <= 375 && [...document.querySelectorAll("main *")].every((el) => el.getBoundingClientRect().right <= 376));
  expect(await noOverflow()).toBe(true);

  // Toutes les zones cliquables visibles de la page (formulaire et liste) : ≥ 44 px de haut.
  const form = page.locator("main form").first();
  const targets = form.locator("label:has(input), button, a");
  const count = await targets.count();
  expect(count).toBeGreaterThan(3);
  for (let i = 0; i < count; i++) {
    const box = await targets.nth(i).boundingBox();
    if (box) expect(box.height, await targets.nth(i).innerText()).toBeGreaterThanOrEqual(44);
  }

  // Rien de la Boulangerie Martin, aucun jargon.
  const text = await page.locator("main").innerText();
  expect(text).not.toMatch(/Croissants du jour|Boulangerie Martin|Caisse/);
  expect(text).not.toMatch(JARGON);
  // T10b2b a ajouté l'option « Jusqu'à la fermeture » (avec l'heure entre parenthèses
  // quand elle est connue) : seul ce libellé précis est accepté (T16c2), aucun autre « fermeture ».
  expect(text.replace(/Jusqu'à la fermeture(?: \(\d{2}:\d{2}\))?/g, "")).not.toMatch(/fermeture/i);

  // « 1 heure » par défaut ; envoi sans visuel ni écran : erreurs sous les champs, rien de « diffusé ».
  await expect(page.getByRole("radio", { name: "1 heure" })).toBeChecked();
  await page.getByRole("button", { name: "Diffuser maintenant" }).click();
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(page.getByTestId("erreur-champ-screenIds")).toBeVisible();
  expect(await page.locator("main").innerText()).not.toMatch(/est diffusée|c'est diffusé/i);
  expect(await noOverflow(), "après les erreurs").toBe(true);

  // Saisie conservée : on choisit « Jusqu'à une heure », on renvoie, le choix reste.
  await page.getByText("Jusqu'à une heure", { exact: true }).click();
  await page.getByRole("button", { name: "Diffuser maintenant" }).click();
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(page.getByRole("radio", { name: "Jusqu'à une heure" })).toBeChecked();
  await expect(page.getByLabel("Heure de fin")).toBeVisible();

  // Nom de visuel / d'écran très long sans espace : la page ne déborde pas.
  // (le nom de l'écran, et le texte du nom du restaurant devant « Tout le restaurant »).
  const replaced = await page.evaluate((name) => {
    const names = document.querySelectorAll('[data-testid="ecran-choix"] span.break-words');
    for (const el of names) el.textContent = name;
    for (const span of document.querySelectorAll('[data-testid="restaurant"] > label > span.break-words')) {
      const first = span.firstChild;
      if (first && first.nodeType === Node.TEXT_NODE) first.textContent = name;
    }
    return names.length;
  }, "E".repeat(120));
  expect(replaced).toBeGreaterThan(0);
  const overflowing = await page.evaluate(() =>
    [...document.querySelectorAll("main *")]
      .filter((el) => el.getBoundingClientRect().right > 376)
      .map((el) => `${el.tagName}.${el.className}`.slice(0, 120)),
  );
  expect(overflowing, "nom très long").toEqual([]);
  await page.context().close();
});
