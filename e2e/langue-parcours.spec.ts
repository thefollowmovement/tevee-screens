// T16b3 — parcours complet en anglais dans un vrai navigateur, contre
// `next start` et un client à part, « Bistrot Babel » (scripts/e2e-langue.ts,
// T14q : 2 restaurants, écrans pas encore préparés, visuels pas encore
// envoyés : chaque action est refusée avec un message lisible, jamais « c'est
// publié » ; « Patio » hors ligne avec une capture datée et une alerte
// ouverte). À part parce que d'autres parcours ajoutent des médias au
// Comptoir pendant le même lancement.
// Connexion → Réglages (English) → Mes écrans → publier → campagne →
// diffusion express → planning ; puis retour au français.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3163 npx playwright test e2e/langue-parcours.spec.ts
import { expect, test, type Page } from "@playwright/test";
import { en } from "../src/i18n/en";

const DEMO_PASSWORD = "demo-tevee-2026";
const EMAIL = "gerant@bistrot-babel.example.com";
const ARDOISE = "/ecrans/e2e-screen-bistrot-babel-ardoise";
/** Jargon technique ou code HTTP : jamais visible du commerçant. */
const JARGON = /xibo|widget|playlist|layout|display ?group|\/api\/|\bhttp\b|\b[45]\d\d\b|\bjob\b|token/i;
/** Mots français de l'interface (les noms saisis, eux, ne sont jamais traduits). */
const FRENCH = /\b(Écrans?|Mes écrans|Diffuser|Diffusion|Campagnes?|Semaine|Légende|Planning|Publier|Enregistrer|Choisissez|Aucune?|Réglages|Médiathèque|jusqu'à|Maintenant|Arrêter)\b/;
/** Noms saisis des données de démonstration (retirés avant de chercher des lettres françaises). */
const NAMES = [/Gérant[^\n]*/g, /Formule déjeuner[^\n]*/g, /Pâtisserie[^\n]*/g];

async function mainText(page: Page): Promise<string> {
  let text = await page.locator("main").innerText();
  for (const name of NAMES) text = text.replace(name, "");
  return text;
}

async function expectEnglish(page: Page, step: string) {
  expect(await page.locator("html").getAttribute("lang"), step).toBe("en");
  const text = await mainText(page);
  expect(text, step).not.toMatch(FRENCH);
  expect(text, step).not.toMatch(JARGON);
  expect(text.match(/[àâçéèêëîïôûùüÿœ«»]/gi) ?? [], `${step} : lettres françaises`).toEqual([]);
  // Rien des autres clients (Boulangerie Martin, Le Comptoir).
  expect(text, step).not.toMatch(/Boulangerie Martin|Croissants du jour|Caisse|Le Comptoir|Vitrine|Terrasse/);
}

const ip = (project: string) => `198.51.${project === "telephone" ? 164 : 163}.7`;

test("parcours complet en anglais : connexion, Mes écrans, publier, campagne, diffusion express, planning", async ({ browser }, info) => {
  // Six pages rendues par `next start` sur une petite machine : plus long que le délai par défaut.
  test.setTimeout(180_000);
  const context = await browser.newContext({ ...info.project.use, extraHTTPHeaders: { "x-forwarded-for": ip(info.project.name) } });
  const page = await context.newPage();

  // Connexion en anglais (page de connexion), puis la langue du compte passe à « English ».
  await page.goto("/connexion");
  await page.getByRole("button", { name: "English", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  await page.goto("/reglages");
  await page.getByRole("button", { name: "English", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign out" }).first()).toBeVisible();

  try {
    // Mes écrans.
    await page.goto("/ecrans");
    await expect(page.getByRole("heading", { level: 1, name: "My screens" })).toBeVisible();
    // Capture de « Patio » (il y a 3 jours) : date et heure écrites en anglais.
    const patio = page.getByTestId("carte-ecran").filter({ hasText: "Patio" });
    await expect(patio.getByRole("img", { name: en["capture.imageAlt"].replace("{name}", "Patio") })).toBeVisible();
    await expect(patio.locator("figcaption")).toHaveText(/^Snapshot from [A-Z][a-z]{2} \d{1,2} at \d{1,2}:\d{2}\s[AP]M$/);
    // Résumé des alertes ouvertes (« Patio » hors ligne), en anglais.
    const summary = page.getByTestId("resume-alertes");
    await expect(summary).toBeVisible();
    await expect(summary).toContainText(en["screens.openAlerts.one"].replace("{count}", "1"));
    await expect(summary.getByRole("link", { name: en["screens.seeAlerts"] })).toBeVisible();
    await expectEnglish(page, "My screens");

    // Publier : refus lisible en anglais (écran pas encore préparé), jamais « Published ».
    await page.goto(ARDOISE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Edit screen “Ardoise”");
    await page.getByRole("button", { name: "Publish to screen" }).click();
    const publishing = page.getByRole("region", { name: "Publishing" });
    await expect(publishing.getByRole("status")).not.toBeEmpty();
    await expect(publishing.getByRole("status")).not.toContainText(/^Published|Publish requested/);
    // Le refus attendu, en toutes lettres (écran des données de démonstration pas encore préparé).
    await expect(publishing.getByRole("status")).toHaveText(en["publication.screenNotReady"]);
    await expectEnglish(page, "Publish");

    // Campagne : formulaire en anglais ; envoi vide → refus par champ en anglais.
    await page.goto("/campagnes");
    await expect(page.getByRole("heading", { level: 1, name: "Campaigns" })).toBeVisible();
    await expectEnglish(page, "Campaigns");
    await page.getByRole("link", { name: "New campaign" }).first().click();
    await expect(page).toHaveURL(/\/campagnes\/nouvelle$/);
    await page.getByRole("button", { name: "Create the campaign" }).click();
    await expect(page.getByTestId("erreur-formulaire")).toHaveText("Check the fields marked below.");
    await expectEnglish(page, "New campaign");

    // Diffusion express : formulaire, « Until closing », récapitulatif ; envoi vide → refus en anglais.
    await page.goto("/diffusion-express");
    await expect(page.getByRole("heading", { level: 1, name: "Express broadcast" })).toBeVisible();
    await expect(page.getByRole("radio", { name: "1 hour" })).toBeChecked();
    await expect(page.getByText("Until closing", { exact: false }).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "Summary" })).toBeVisible();
    await expect(page.getByTestId("recap-fin")).toHaveText("for 1 hour");
    await expectEnglish(page, "Express broadcast");
    await page.getByRole("button", { name: "Broadcast now" }).click();
    await expect(page.getByTestId("erreur-formulaire")).toHaveText("Check the fields marked in the form.");
    await expect(page.getByTestId("erreur-champ-mediaId")).toHaveText("Choose the design to broadcast.");
    await expectEnglish(page, "Express broadcast (refused)");

    // Planning : semaine en anglais, navigation entre semaines.
    await page.goto("/planning");
    await expect(page.getByRole("heading", { level: 1, name: "Schedule" })).toBeVisible();
    await expect(page.getByTestId("titre-semaine")).toHaveText(/^Week of [A-Z][a-z]+ \d{1,2}, \d{4}$/);
    const firstTitle = await page.getByTestId("titre-semaine").innerText();
    await expectEnglish(page, "Schedule");
    await page.getByRole("link", { name: "Next week →" }).click();
    await expect(page.getByTestId("titre-semaine")).not.toHaveText(firstTitle);
    await expect(page.getByRole("link", { name: "This week" })).toBeVisible();
    await expectEnglish(page, "Schedule (next week)");
  } finally {
    // Retour au français : le compte de démonstration reste comme avant
    // (sans masquer l'erreur du parcours si la page est déjà fermée).
    if (!page.isClosed()) {
      await page.goto("/reglages");
      await page.getByRole("button", { name: "Français", exact: true }).click();
      await expect(page.getByRole("button", { name: "Se déconnecter" }).first()).toBeVisible();
    }
    await context.close();
  }
});
