// T16c2 — mise en page téléphone à 360 px de large, en anglais ET en français :
// chaque page principale du commerçant (et la page de connexion) s'affiche sans
// défilement horizontal, et ses boutons principaux restent visibles en entier.
// Contre `next start` et les données de démonstration. Compte anglais : le
// gérant du Comptoir (passé en English dans Réglages, remis en français à la
// fin) ; compte français : la Boulangerie Martin.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3165 npx playwright test e2e/telephone-360.spec.ts --project=telephone
import { expect, test, type Page } from "@playwright/test";
import { en } from "../src/i18n/en";
import { fr } from "../src/i18n/fr";

const DEMO_PASSWORD = "demo-tevee-2026";
const WIDTH = 360;

type Dict = Record<keyof typeof fr, string>;
/** Page → libellés des boutons / liens principaux (texte exact du dictionnaire de la langue). */
const PAGES = (
  screenId: string,
): { path: string; buttons: (d: Dict) => string[] }[] => [
  { path: "/ecrans", buttons: (d) => [d["screens.edit"]] },
  { path: `/ecrans/${screenId}`, buttons: (d) => [d["editor.publish"]] },
  { path: "/mediatheque", buttons: (d) => [d["import.choose"]] },
  { path: "/campagnes", buttons: (d) => [d["campaigns.new"]] },
  { path: "/campagnes/nouvelle", buttons: (d) => [d["campaignForm.create"]] },
  { path: "/diffusion-express", buttons: (d) => [d["express.submit"]] },
  { path: "/planning", buttons: (d) => [d["planning.next"]] },
  { path: "/alertes", buttons: (d) => [d["alerts.back"]] },
  { path: "/reglages", buttons: (d) => [d["restaurantForm.save"]] },
];

async function expectFits(page: Page, step: string, labels: string[]) {
  await expect(page.locator("main").first(), step).toBeVisible();
  const scrollWidth = await page.evaluate(
    () => document.documentElement.scrollWidth,
  );
  if (scrollWidth > WIDTH) {
    // Aide au diagnostic : les éléments qui dépassent à droite.
    const wide = await page.evaluate((width) => {
      const out: string[] = [];
      for (const el of Array.from(document.querySelectorAll("body *"))) {
        const r = el.getBoundingClientRect();
        if (r.right > width + 0.5 && r.width > 0)
          out.push(
            `${el.tagName}.${el.className} → ${Math.round(r.right)} « ${(el.textContent ?? "").slice(0, 40)} »`,
          );
      }
      return out.slice(0, 8);
    }, WIDTH);
    expect(
      scrollWidth,
      `${step} : défilement horizontal (${wide.join(" | ")})`,
    ).toBeLessThanOrEqual(WIDTH);
  }
  for (const label of labels) {
    // Nom accessible qui commence par le libellé (certains boutons ajoutent « : nom du restaurant » pour les lecteurs d'écran).
    const name = new RegExp(
      `^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[\\s:])`,
    );
    const button = page
      .getByRole("button", { name })
      .or(page.getByRole("link", { name }))
      .first();
    await expect(button, `${step} : « ${label} » visible`).toBeVisible();
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    expect(box, `${step} : « ${label} »`).not.toBeNull();
    expect(
      box!.x,
      `${step} : « ${label} » coupé à gauche`,
    ).toBeGreaterThanOrEqual(0);
    expect(
      box!.x + box!.width,
      `${step} : « ${label} » coupé à droite`,
    ).toBeLessThanOrEqual(WIDTH + 0.5);
  }
}

async function signIn(page: Page, email: string, loginLabel: string) {
  await page
    .getByLabel(
      loginLabel === en["login.submit"] ? en["login.email"] : fr["login.email"],
    )
    .fill(email);
  await page
    .getByLabel(
      loginLabel === en["login.submit"]
        ? en["login.password"]
        : fr["login.password"],
    )
    .fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: loginLabel, exact: true }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
}

const accounts = [
  {
    locale: "en" as const,
    email: "gerant@lecomptoir.example.com",
    screenId: "demo-screen-comptoir-vitrine",
    ip: "198.51.165.7",
  },
  {
    locale: "fr" as const,
    email: "contact@boulangerie-martin.example.com",
    screenId: "demo-screen-martin-caisse",
    ip: "198.51.165.8",
  },
];

for (const account of accounts) {
  test(`téléphone 360 px, compte en ${account.locale} : aucune page ne déborde, boutons principaux visibles`, async ({
    browser,
  }, info) => {
    test.skip(
      info.project.name !== "telephone",
      "Vérification téléphone seulement",
    );
    test.setTimeout(240_000);
    const d = account.locale === "en" ? en : fr;
    const context = await browser.newContext({
      ...info.project.use,
      viewport: { width: WIDTH, height: 760 },
      extraHTTPHeaders: { "x-forwarded-for": account.ip },
    });
    const page = await context.newPage();
    // Page de connexion dans la langue du compte (sélecteur avant connexion).
    await page.goto("/connexion");
    await page
      .getByRole("button", {
        name: account.locale === "en" ? "English" : "Français",
        exact: true,
      })
      .click();
    await expect(
      page.getByRole("heading", { level: 1, name: d["login.heading"] }),
    ).toBeVisible();
    await expectFits(page, "connexion", [d["login.submit"]]);
    await signIn(page, account.email, d["login.submit"]);
    if (account.locale === "en") {
      await page.goto("/reglages");
      await page.getByRole("button", { name: "English", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
    }
    try {
      for (const { path, buttons } of PAGES(account.screenId)) {
        await page.goto(path);
        await expect(page.locator("html"), path).toHaveAttribute(
          "lang",
          account.locale,
        );
        await expectFits(page, `${account.locale} ${path}`, buttons(d));
      }
    } finally {
      if (account.locale === "en" && !page.isClosed()) {
        await page.goto("/reglages");
        await page
          .getByRole("button", { name: "Français", exact: true })
          .click();
        await expect(page.locator("html")).toHaveAttribute("lang", "fr");
      }
      await context.close();
    }
  });
}
