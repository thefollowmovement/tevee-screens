// T48 — campagnes : (1) encadré de conseil et avertissements doux du formulaire
// (T24), en français et en anglais, sur ordinateur et sur téléphone (360 px) :
// ils apparaissent, disparaissent quand on corrige, et n'empêchent jamais
// d'enregistrer ; (2) campagne en pause : « Enregistrer la campagne » la laisse
// en pause, « Enregistrer et diffuser » la remet en diffusion (T26).
//
// Données : « La Verrière » (scripts/e2e-parcours.ts), client à part. Pas de
// worker ici : la mise à jour des écrans reste « en cours » (jamais de faux
// succès), on ne l'attend pas.
//
// Heure : l'horloge du NAVIGATEUR est fixée au 15 juin de l'an prochain, 10:00
// à Paris ; les avertissements, calculés dans le navigateur, ne dépendent donc
// pas de l'heure du lancement. Pour le serveur (vraie heure), ces dates sont
// toujours à venir.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npx playwright test e2e/campagne-formulaire.spec.ts
import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { DEMO_PASSWORD, expectNoHorizontalScroll, expectTargetsBigEnough, WIDTH } from "./telephone-outils";

const YEAR = new Date().getUTCFullYear() + 1;
const DAY = `${YEAR}-06-15`;
/** 10:00 à Paris (heure d'été, UTC+2, toujours en vigueur le 15 juin). */
const NOW = new Date(`${DAY}T08:00:00Z`);

/** Dernier dimanche de mars (passage à l'heure d'été). */
function springChange(year: number): string {
  const d = new Date(Date.UTC(year, 2, 31));
  d.setUTCDate(31 - d.getUTCDay());
  return d.toISOString().slice(0, 10);
}

const TEXTS = {
  fr: {
    email: "gerant@laverriere.example.com",
    ip: "198.51.175",
    langue: "Français",
    login: { email: "E-mail", password: "Mot de passe", submit: "Se connecter" },
    advice:
      "Conseil : Vos écrans vérifient les nouveautés toutes les 5 minutes. Pour être sûr que votre campagne passe : programmez-la au moins 5 minutes avant son début, et prévoyez au moins 1 heure de diffusion.",
    soon: "Votre campagne commence très bientôt : vos écrans risquent de la recevoir avec quelques minutes de retard.",
    short: "Diffusion courte : une campagne de moins d'1 heure risque de passer presque inaperçue.",
    name: "Nom de la campagne",
    add: "Ajouter « Brunch du dimanche » à la campagne",
    once: "Une seule fois",
    day: "Jour de début",
    start: "Heure de début",
    end: "Heure de fin",
    create: "Créer la campagne",
    save: "Enregistrer la campagne",
    created: "Campagne créée. Suivez ci-dessous la mise à jour de vos écrans.",
    updated: "Campagne enregistrée. Suivez ci-dessous la mise à jour de vos écrans.",
    edit: (name: string) => `Modifier « ${name} »`,
    next: /^Prochaine\u00a0: /,
  },
  en: {
    email: "manager@laverriere.example.com",
    ip: "198.51.176",
    langue: "English",
    login: { email: "Email", password: "Password", submit: "Sign in" },
    advice:
      "Tip: Your screens check for updates every 5 minutes. To make sure your campaign plays: set it up at least 5 minutes before it starts, and plan at least 1 hour of airtime.",
    soon: "Your campaign starts very soon: your screens may receive it a few minutes late.",
    short: "Short airtime: a campaign shorter than 1 hour may go almost unnoticed.",
    name: "Campaign name",
    add: "Add “Brunch du dimanche” to the campaign",
    once: "Just once",
    day: "Start day",
    start: "Start time",
    end: "End time",
    create: "Create the campaign",
    save: "Save the campaign",
    created: "Campaign created. Follow the update of your screens below.",
    updated: "Campaign saved. Follow the update of your screens below.",
    edit: (name: string) => `Edit “${name}”`,
    next: /^Next: /,
  },
} as const;
type Texts = (typeof TEXTS)[keyof typeof TEXTS];

const onPhone = (info: TestInfo) => info.project.name === "telephone";

async function open(browser: Browser, info: TestInfo, t: Texts, n: number): Promise<Page> {
  const context = await browser.newContext({
    ...info.project.use,
    ...(onPhone(info) ? { viewport: { width: WIDTH, height: 760 } } : {}),
    extraHTTPHeaders: { "x-forwarded-for": `${t.ip}.${n + (onPhone(info) ? 10 : 0)}` },
  });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByRole("button", { name: t.langue, exact: true }).click();
  await page.getByLabel(t.login.email).fill(t.email);
  await page.getByLabel(t.login.password).fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: t.login.submit, exact: true }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  return page;
}

/** Les deux copies de l'encadré (sous « Quand ? » et dans le récapitulatif) montrent exactement ces avertissements. */
async function expectWarnings(page: Page, t: Texts, expected: { soon: boolean; short: boolean }) {
  const lines = [...(expected.soon ? [t.soon] : []), ...(expected.short ? [t.short] : [])];
  for (const where of ["quand", "recap"]) {
    const box = page.getByTestId(`conseil-${where}`);
    const items = box.getByRole("listitem");
    await expect(items).toHaveText(lines);
    for (let i = 0; i < lines.length; i++) await expect(items.nth(i)).toBeVisible();
    // Le conseil permanent, lui, ne disparaît jamais.
    await expect(box.locator("p")).toHaveText(t.advice);
    await expect(box.locator("p")).toBeVisible();
  }
}

async function checkLayout(page: Page, info: TestInfo, step: string) {
  if (onPhone(info)) {
    await expectNoHorizontalScroll(page, step);
    await expectTargetsBigEnough(page, step);
    return;
  }
  const { scroll, width } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    width: document.documentElement.clientWidth,
  }));
  expect(scroll, `${step} : défilement horizontal`).toBeLessThanOrEqual(width);
}

const row = (page: Page, name: string) =>
  page.getByTestId("campagne").filter({ has: page.getByRole("heading", { name, exact: true }) });

for (const locale of ["fr", "en"] as const) {
  test(`T24 : conseil et avertissements du formulaire de campagne, jamais bloquants (${locale})`, async ({ browser }, info) => {
    const t: Texts = TEXTS[locale];
    const name = `Brunch ${locale} ${info.project.name}`;
    const page = await open(browser, info, t, 1);
    await page.clock.setFixedTime(NOW);
    await page.goto("/campagnes/nouvelle");
    await expect(page.locator("html")).toHaveAttribute("lang", locale);

    // Formulaire encore vide : le conseil est là, sans avertissement.
    await expectWarnings(page, t, { soon: false, short: false });
    await checkLayout(page, info, "formulaire vide");

    // Commence dans 2 minutes, pour 30 minutes : les deux avertissements.
    await page.getByLabel(t.name).fill(name);
    await page.getByRole("button", { name: t.add, exact: true }).click();
    await page.getByRole("radio", { name: t.once }).check();
    const start = page.getByLabel(t.start, { exact: true });
    const end = page.getByLabel(t.end, { exact: true });
    await page.getByLabel(t.day, { exact: true }).fill(DAY);
    await start.fill("10:02");
    await end.fill("10:32");
    await expectWarnings(page, t, { soon: true, short: true });
    await checkLayout(page, info, "avertissements affichés");

    // Chacun disparaît quand on corrige ce qu'il signale (bornes : 5 minutes avant, 1 heure).
    await end.fill("11:02");
    await expectWarnings(page, t, { soon: true, short: false });
    await start.fill("10:05");
    await expectWarnings(page, t, { soon: false, short: true });
    await end.fill("11:05");
    await expectWarnings(page, t, { soon: false, short: false });

    // Passage à l'heure d'été : 01:30 → 03:20 ne dure que 50 minutes, 01:30 → 03:30 une heure.
    await page.getByLabel(t.day, { exact: true }).fill(springChange(YEAR + 1));
    await start.fill("01:30");
    await end.fill("03:20");
    await expectWarnings(page, t, { soon: false, short: true });
    await end.fill("03:30");
    await expectWarnings(page, t, { soon: false, short: false });

    // Les avertissements n'empêchent pas d'enregistrer : campagne créée telle quelle.
    await page.getByLabel(t.day, { exact: true }).fill(DAY);
    await start.fill("10:02");
    await end.fill("10:32");
    await expectWarnings(page, t, { soon: true, short: true });
    await page.getByRole("button", { name: t.create, exact: true }).click();
    await expect(page).toHaveURL(/\/campagnes\?enregistree=creee$/);
    await expect(page.getByTestId("campagne-enregistree")).toHaveText(t.created);
    await expect(row(page, name)).toHaveCount(1);
    await expect(row(page, name).getByTestId("etat-campagne")).toHaveText(t.next);
    await expect(row(page, name).getByTestId("maj-ecrans")).toHaveAttribute("data-etat", "running");

    // Modification : la saisie est gardée, les avertissements reviennent, et on enregistre encore.
    await row(page, name).getByRole("link", { name: t.edit(name), exact: true }).click();
    await expect(page).toHaveURL(/\/campagnes\/[^/]+\/modifier$/);
    await expect(start).toHaveValue("10:02");
    await expect(end).toHaveValue("10:32");
    await expectWarnings(page, t, { soon: true, short: true });
    await checkLayout(page, info, "modification avec avertissements");
    await end.fill("10:42");
    await expectWarnings(page, t, { soon: true, short: true });
    await page.getByRole("button", { name: t.save, exact: true }).click();
    await expect(page).toHaveURL(/\/campagnes\?enregistree=modifiee$/);
    await expect(page.getByTestId("campagne-enregistree")).toHaveText(t.updated);
    await expect(row(page, name)).toHaveCount(1);

    // Formulaire rouvert : la nouvelle heure de fin a bien été enregistrée, le reste n'a pas bougé.
    await row(page, name).getByRole("link", { name: t.edit(name), exact: true }).click();
    await expect(page).toHaveURL(/\/campagnes\/[^/]+\/modifier$/);
    await expect(page.getByLabel(t.day, { exact: true })).toHaveValue(DAY);
    await expect(start).toHaveValue("10:02");
    await expect(end).toHaveValue("10:42");
    await page.context().close();
  });
}

test("T26 : campagne en pause, « Enregistrer » la laisse en pause, « Enregistrer et diffuser » la remet en diffusion", async ({ browser }, info) => {
  const page = await open(browser, info, TEXTS.fr, 2);
  const before = `Goûter ${info.project.name}`;
  const renamed = `Goûter maison ${info.project.name}`;
  const note = page.getByTestId("campagne-en-pause");
  const both = page.getByRole("button", { name: "Enregistrer et diffuser", exact: true });

  await page.goto("/campagnes");
  await expect(row(page, before)).toHaveAttribute("data-etat", "paused");
  await expect(row(page, before).getByTestId("etat-campagne")).toHaveText("En pause");
  await row(page, before).getByRole("link", { name: `Modifier « ${before} »`, exact: true }).click();

  // « Enregistrer la campagne » : modification gardée, toujours en pause, et on le dit.
  await expect(note).toHaveText(
    "Cette campagne est en pause : elle ne passera pas sur vos écrans tant que vous n'aurez pas cliqué sur « Reprendre ».",
  );
  await expect(both).toBeVisible();
  await checkLayout(page, info, "campagne en pause");
  await page.getByLabel("Nom de la campagne").fill(renamed);
  await page.getByRole("button", { name: "Enregistrer la campagne", exact: true }).click();
  await expect(page).toHaveURL(/\/campagnes\?enregistree=modifiee-en-pause$/);
  await expect(page.getByTestId("campagne-enregistree")).toHaveText(
    "Campagne enregistrée. Elle est toujours en pause : cliquez sur « Reprendre » pour la diffuser.",
  );
  await expect(row(page, renamed)).toHaveAttribute("data-etat", "paused");
  await expect(row(page, renamed).getByRole("button", { name: `Reprendre « ${renamed} »`, exact: true })).toBeVisible();

  // « Enregistrer et diffuser » : enregistrée ET remise en diffusion.
  await row(page, renamed).getByRole("link", { name: `Modifier « ${renamed} »`, exact: true }).click();
  await expect(note).toBeVisible();
  await page.getByLabel("Nom de la campagne").fill(before);
  await both.click();
  await expect(page).toHaveURL(/\/campagnes\?enregistree=modifiee-diffusee$/);
  await expect(page.getByTestId("campagne-enregistree")).toHaveText(
    "Campagne enregistrée et remise en diffusion. Suivez ci-dessous la mise à jour de vos écrans.",
  );
  await expect(row(page, renamed)).toHaveCount(0);

  // État cohérent partout : la liste, l'onglet « En diffusion », les boutons, le formulaire.
  await page.goto("/campagnes?onglet=en-diffusion");
  const live = row(page, before);
  await expect(live).toHaveAttribute("data-etat", "live");
  await expect(live.getByTestId("etat-campagne")).toHaveText("En diffusion maintenant");
  await expect(live.getByTestId("maj-ecrans")).toHaveAttribute("data-etat", "running");
  await expect(live.getByRole("button", { name: `Pause « ${before} »`, exact: true })).toBeVisible();
  await expect(live.getByRole("button", { name: `Reprendre « ${before} »`, exact: true })).toHaveCount(0);
  await live.getByRole("link", { name: `Modifier « ${before} »`, exact: true }).click();
  await expect(page.getByRole("button", { name: "Enregistrer la campagne", exact: true })).toBeVisible();
  await expect(note).toHaveCount(0);
  await expect(both).toHaveCount(0);
  await page.context().close();
});
