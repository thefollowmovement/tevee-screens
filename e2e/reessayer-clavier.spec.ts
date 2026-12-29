// T115 : page d'erreur imprévue au clavier, dans un vrai navigateur contre
// `next start`. Mesure de départ (2026-12-25, Chrome, ordinateur et téléphone) :
// après un essai raté (Tab jusqu'à « Réessayer », Entrée, panne qui dure),
// le focus retombait sur `<body>` : Next remplace la page d'erreur par une
// neuve et le bouton qui avait le focus disparaît avec l'ancienne.
// Même panne provoquée que e2e/qa-reessayer.spec.ts : l'affichage du menu
// échoue tant que `panne` est dans sessionStorage.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3151 npx playwright test e2e/reessayer-clavier.spec.ts
import { expect, test, type Page, type Route } from "@playwright/test";
import { DEMO_PASSWORD, WIDTH } from "./telephone-outils";

const LANGUAGES = [
  { name: "FR", email: "gerant@lecomptoir.example.com", heading: "Cette page n'a pas pu s'afficher", retry: "Réessayer", retrying: "Nouvel essai…", menu: "Planning", elsewhere: "Campagnes", mainMenu: "Menu principal" },
  { name: "EN", email: "manager@petitzinc.example.com", heading: "This page couldn't be displayed", retry: "Try again", retrying: "Trying again…", menu: "Schedule", elsewhere: "Campaigns", mainMenu: "Main menu" },
] as const;
type Language = (typeof LANGUAGES)[number];

async function login(page: Page, email: string) {
  await page.goto("/connexion");
  await page.locator("input[type=email]").fill(email);
  await page.locator("input[type=password]").fill(DEMO_PASSWORD);
  await page.locator("form button[type=submit]").last().click();
  await page.waitForURL(/\/ecrans$/);
}

const setBroken = (page: Page, broken: boolean) =>
  page.evaluate((on) => (on ? sessionStorage.setItem("panne", "1") : sessionStorage.removeItem("panne")), broken);

/** Panne provoquée : l'affichage du menu échoue tant que `panne` est dans sessionStorage. */
const installBreakdown = (page: Page) =>
  page.addInitScript(() => {
    const original = String.prototype.startsWith;
    String.prototype.startsWith = function (search: string, position?: number) {
      if (search === "/planning/" && sessionStorage.getItem("panne")) throw new Error("secret ECONNREFUSED 10.0.0.1");
      return original.call(this, search, position);
    };
  });

/** Ouvre « Mes écrans » en panne (rechargement : première ouverture de la page d'erreur). */
async function openBroken(page: Page, t: Language) {
  await installBreakdown(page);
  await login(page, t.email);
  await setBroken(page, true);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.heading);
}

/** Retient les demandes de page du routeur (`_rsc`) jusqu'à `release()`. */
async function holdServer(page: Page) {
  const held: Route[] = [];
  await page.route(/[?&]_rsc=/, (route) => {
    if (route.request().headers()["next-router-prefetch"]) return route.continue();
    held.push(route);
  });
  return {
    release: async () => {
      for (const route of held.splice(0)) await route.continue().catch(() => undefined);
    },
  };
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
/** Élément qui a le focus : balise et texte. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const active = document.activeElement;
    return active ? `${active.tagName} ${active.tagName === "BODY" ? "" : (active as HTMLElement).innerText}`.trim() : "";
  });

/** Tab depuis le début de la page jusqu'au bouton « Réessayer ». */
async function tabToRetry(page: Page, t: Language) {
  for (let step = 0; step < 10 && (await focused(page)) !== `BUTTON ${t.retry}`; step++) await page.keyboard.press("Tab");
  expect(await focused(page)).toBe(`BUTTON ${t.retry}`);
}

for (const t of LANGUAGES) {
  test.describe(t.name, () => {
    test.beforeEach(async ({ page }, info) => {
      if (info.project.name === "telephone") await page.setViewportSize({ width: WIDTH, height: 640 });
    });

    test("essai raté au clavier : le focus revient sur le nouveau bouton ; essai réussi puis nouvelle panne : rien ne bouge", async ({ page }) => {
      await openBroken(page, t);
      // Première ouverture : la page ne prend pas le focus (T164 : on laisse le temps à un focus tardif d'arriver).
      await page.waitForTimeout(300);
      expect(await focused(page)).toBe("BODY");
      await tabToRetry(page, t);
      const alert = page.locator("main [role=alert]");
      const server = await holdServer(page);
      for (let attempt = 1; attempt <= 2; attempt++) {
        const before = await alert.elementHandle();
        await page.keyboard.press("Enter");
        await expect(button(page, t.retrying)).toBeFocused();
        await server.release();
        await expect(button(page, t.retry)).toHaveAttribute("aria-disabled", "false");
        // Page neuve : message de nouveau annoncé, focus sur son bouton, jamais désactivé.
        expect(await before!.evaluate((node) => node.isConnected), `essai ${attempt}`).toBe(false);
        await expect(alert).toHaveCount(1);
        await expect(alert).toContainText(t.heading);
        await expect(button(page, t.retry)).toBeFocused();
        await expect(button(page, t.retry)).not.toHaveAttribute("disabled");
      }

      // Panne finie : la page revient, le focus n'est mis sur rien de précis.
      await setBroken(page, false);
      await page.keyboard.press("Enter");
      await expect(button(page, t.retrying)).toBeVisible();
      await server.release();
      const menu = page.getByRole("link", { name: t.menu, exact: true });
      await expect(menu).toBeVisible();
      await expect(alert).toHaveCount(0);
      expect(await focused(page)).toBe("BODY");

      // Nouvelle panne quelques instants après, par une navigation (le menu ne casse pas sur « Planning » même) :
      // première ouverture, rien ne bouge.
      await setBroken(page, true);
      await page.unroute(/[?&]_rsc=/);
      await page.getByRole("navigation", { name: t.mainMenu }).getByRole("link", { name: t.elsewhere, exact: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.heading);
      await page.waitForTimeout(300);
      await expect(button(page, t.retry)).not.toBeFocused();
    });

    test("retour du navigateur pendant un essai en attente, vers une autre page en panne : rien ne bouge (T164)", async ({ page }) => {
      await installBreakdown(page);
      await login(page, t.email);
      // Panne ouverte par une navigation dans la même page : le retour du navigateur restera dans la même page.
      await setBroken(page, true);
      await page.getByRole("navigation", { name: t.mainMenu }).getByRole("link", { name: t.elsewhere, exact: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.heading);
      await expect(page).toHaveURL(/\/campagnes$/);
      await page.evaluate(() => Object.assign(window, { memePage: true }));
      await tabToRetry(page, t);
      const server = await holdServer(page);
      await page.keyboard.press("Enter");
      await expect(button(page, t.retrying)).toBeFocused();
      const before = await page.locator("main [role=alert]").elementHandle();
      // Essai en attente : retour vers « Mes écrans », en panne aussi (le menu casse partout).
      await page.goBack({ waitUntil: "commit" });
      await expect(page).toHaveURL(/\/ecrans$/);
      await page.waitForTimeout(300);
      await server.release();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.heading);
      await expect(button(page, t.retry)).toHaveAttribute("aria-disabled", "false");
      await expect.poll(() => before!.evaluate((node) => node.isConnected)).toBe(false);
      // Toujours la même page (pas de vrai rechargement, qui aurait effacé l'essai retenu de lui-même).
      expect(await page.evaluate(() => (window as unknown as { memePage?: boolean }).memePage)).toBe(true);
      await page.waitForTimeout(300);
      await server.release();
      expect(await focused(page)).toBe("BODY");
      await expect(button(page, t.retry)).not.toBeFocused();
    });

    test("essai perdu (serveur muet) puis vrai rechargement : la page rechargée ne prend pas le focus", async ({ page }) => {
      test.setTimeout(90_000);
      await openBroken(page, t);
      await tabToRetry(page, t);
      await holdServer(page);
      await page.keyboard.press("Enter");
      await expect(button(page, t.retrying)).toBeVisible();
      await expect(button(page, t.retry)).toBeVisible({ timeout: 20_000 });
      await expect(button(page, t.retry)).toBeFocused();
      const reloaded = page.waitForEvent("load");
      await page.keyboard.press("Enter");
      await reloaded;
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.heading);
      await page.waitForTimeout(300);
      expect(await focused(page)).toBe("BODY");
    });
  });
}
