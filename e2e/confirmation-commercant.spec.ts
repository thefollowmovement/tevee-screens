// T55 — fenêtres de confirmation du commerçant (supprimer une campagne, arrêter
// une diffusion express, supprimer un visuel) dans un vrai navigateur, à la
// souris et au doigt : double clic sur « Oui », double clic sur le bouton
// d'ouverture, clavier, réponse lente, refus, coupure du réseau.
// Avant T55, avec la mise en page réelle (sans rien déplacer) : le second clic
// sur « Oui, supprimer » mettait une campagne en pause ou renvoyait un visuel,
// et un double clic sur « Supprimer » supprimait sans que rien n'ait été lu.
// Données : « Le Double Zinc », un client par format d'écran, une ligne par
// parcours (scripts/e2e-confirmations.ts).
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npx playwright test e2e/confirmation-commercant.spec.ts
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { DEMO_PASSWORD, expectNoHorizontalScroll, expectTargetsBigEnough, WIDTH } from "./telephone-outils";

const onPhone = (info: TestInfo) => info.project.name === "telephone";
const actionOf = (r: { method(): string; headers(): Record<string, string> }) => r.method() === "POST" && r.headers()["next-action"] !== undefined;

const PAGES = [
  {
    path: "/campagnes",
    line: "campagne",
    opener: /^Supprimer/,
    confirm: "Oui, supprimer",
    /** Lignes : double clic sur « Oui », double clic à l'ouverture, réponse lente. */
    names: { double: "Brunch", opening: "Goûter", slow: "Apéro" },
    /** Bouton à effet immédiat qui se trouve derrière « Oui ». */
    behind: (page: Page) => page.getByRole("button", { name: "Pause « Brunch »", includeHidden: true }),
    done: "En cours de suppression",
    /** Largeur d'ordinateur où « Oui » s'affiche de lui-même sur « Supprimer ». */
    openingWidth: 1280,
  },
  {
    path: "/mediatheque",
    line: "carte-media",
    opener: /^Supprimer/,
    confirm: "Oui, supprimer",
    names: { double: "Vin nouveau", opening: "Tarte maison", slow: "Soupe du soir" },
    behind: (page: Page) => page.getByRole("button", { name: /^Envoyer vers les écrans/, includeHidden: true }),
    done: "Suppression en cours",
    openingWidth: 1024,
  },
  {
    path: "/diffusion-express",
    line: "diffusion",
    opener: /^Arrêter/,
    confirm: "Oui, arrêter",
    names: { double: "Café minute", opening: "Cidre minute", slow: "Crêpe minute" },
    behind: (page: Page) => page.getByRole("button", { name: /^Réessayer l'arrêt/, includeHidden: true }),
    done: "Arrêt en cours",
    openingWidth: 1280,
  },
] as const;
type Case = (typeof PAGES)[number];

async function open(browser: Browser, info: TestInfo, path: string, n: number, width = 1024): Promise<Page> {
  const context = await browser.newContext({
    ...info.project.use,
    viewport: onPhone(info) ? { width: WIDTH, height: 760 } : { width, height: 768 },
    extraHTTPHeaders: { "x-forwarded-for": `198.51.183.${n + (onPhone(info) ? 100 : 0)}` },
  });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(`${info.project.name}@double-zinc.example.com`);
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  await page.goto(path);
  return page;
}

const line = (page: Page, c: Case, name: string) => page.getByTestId(c.line).filter({ has: page.getByRole("heading", { name, exact: true }) });
const openerOf = (page: Page, c: Case, name: string) => line(page, c, name).getByRole("button", { name: c.opener });

function countActions(page: Page): () => number {
  let n = 0;
  page.on("request", (r) => {
    if (actionOf(r)) n++;
  });
  return () => n;
}

/**
 * Amène `target` (bouton de la page) là où s'affiche `confirm` : en faisant
 * défiler la page, puis, si la mise en page ne suffit pas, en le déplaçant.
 * Rend le point commun aux deux boutons ; la fenêtre est ouverte puis refermée.
 */
async function alignWithConfirm(page: Page, opener: Locator, target: Locator, confirm: string) {
  await opener.scrollIntoViewIfNeeded();
  await opener.click();
  const yes = (await page.getByRole("dialog").getByRole("button", { name: confirm, exact: true }).boundingBox())!;
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  return target.evaluate((el: HTMLElement, box) => {
    const middle = box.y + box.height / 2;
    const rect = () => el.getBoundingClientRect();
    window.scrollBy(0, rect().top + rect().height / 2 - middle);
    const overlap = () => [Math.max(rect().left, box.x), Math.min(rect().right, box.x + box.width)] as const;
    const aligned = Math.abs(rect().top + rect().height / 2 - middle) < 10 && overlap()[1] - overlap()[0] > 10;
    if (!aligned) {
      const from = rect();
      Object.assign(el.style, {
        position: "relative",
        zIndex: "5",
        left: `${box.x + box.width / 2 - (from.left + from.width / 2)}px`,
        top: `${middle - (from.top + from.height / 2)}px`,
      });
    }
    return { x: (overlap()[0] + overlap()[1]) / 2, y: middle };
  }, yes);
}

/** Deux appuis rapides au même endroit : au doigt sur téléphone, sinon à la souris. */
async function pressTwice(page: Page, info: TestInfo, at: { x: number; y: number }) {
  if (onPhone(info)) {
    await page.touchscreen.tap(at.x, at.y);
    await page.touchscreen.tap(at.x, at.y);
    return;
  }
  await page.mouse.dblclick(at.x, at.y);
}

for (const [i, c] of PAGES.entries()) {
  test(`T55 ${c.path} : double appui sur « ${c.confirm} » — une seule demande, rien pour le bouton placé derrière`, async ({ browser }, info) => {
    const page = await open(browser, info, c.path, 10 + i);
    const opener = openerOf(page, c, c.names.double);
    const at = await alignWithConfirm(page, opener, c.behind(page), c.confirm);
    const sent = countActions(page);
    // Au clavier : la page ne défile pas, et « Oui » est jugé sur ses seuls deux appuis.
    await opener.evaluate((el: HTMLElement) => el.focus({ preventScroll: true }));
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await pressTwice(page, info, at);
    await expect(line(page, c, c.names.double)).toContainText(c.done);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.waitForLoadState("networkidle");
    expect(sent()).toBe(1);
    await page.context().close();
  });

  test(`T55 ${c.path} : double appui à l'ouverture — rien n'est confirmé ; clavier : « Annuler » a le focus`, async ({ browser }, info) => {
    const page = await open(browser, info, c.path, 20 + i, c.openingWidth);
    const opener = openerOf(page, c, c.names.opening);
    const at = await alignWithConfirm(page, opener, opener, c.confirm);
    const sent = countActions(page);
    await pressTwice(page, info, at);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: c.confirm, exact: true })).toBeEnabled();
    await page.waitForLoadState("networkidle");
    await expect(dialog).toBeVisible();
    expect(sent()).toBe(0);
    if (onPhone(info)) {
      await expectNoHorizontalScroll(page, "confirmation");
      await expectTargetsBigEnough(page, "confirmation");
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("button", { name: "Annuler", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    expect(sent()).toBe(0);
    await page.reload();
    await expect(opener).toBeEnabled();
    await page.context().close();
  });

  test(`T55 ${c.path} : réponse lente — fenêtre ouverte et inactive, Échap ne permet pas un second envoi`, async ({ browser }, info) => {
    const page = await open(browser, info, c.path, 30 + i);
    const sent = countActions(page);
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route(`**${c.path}`, async (route) => {
      if (actionOf(route.request())) await gate;
      await route.fallback();
    });
    const opener = openerOf(page, c, c.names.slow);
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: c.confirm, exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("button", { name: c.confirm, exact: true })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Annuler", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeDisabled();
    release();
    await expect(line(page, c, c.names.slow)).toContainText(c.done);
    await expect(dialog).toHaveCount(0);
    expect(sent()).toBe(1);
    await page.context().close();
  });
}

test("T55 médiathèque : suppression refusée (visuel utilisé) — fenêtre fermée, raison affichée, la fenêtre resservira", async ({ browser }, info) => {
  const page = await open(browser, info, "/mediatheque", 40);
  const opener = openerOf(page, PAGES[1], "Ardoise du jour");
  const dialog = page.getByRole("dialog");
  for (let i = 0; i < 2; i++) {
    await opener.click();
    await dialog.getByRole("button", { name: "Oui, supprimer" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(line(page, PAGES[1], "Ardoise du jour").getByRole("alert")).toContainText("encore utilisé");
    await expect(opener).toBeEnabled();
  }
  await page.context().close();
});

test("T55 campagnes : coupure du réseau pendant l'envoi — aucune fenêtre bloquée, rien n'est supprimé", async ({ browser }, info) => {
  const page = await open(browser, info, "/campagnes", 41);
  await page.route("**/campagnes", (route) => (actionOf(route.request()) ? route.abort() : route.fallback()));
  await openerOf(page, PAGES[0], "Dîner").click();
  await page.getByRole("dialog").getByRole("button", { name: "Oui, supprimer" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.unrouteAll();
  await page.goto("/campagnes");
  await expect(openerOf(page, PAGES[0], "Dîner")).toBeEnabled();
  await page.context().close();
});

// Même défaut, sans fenêtre : dans la barre du bas de « Modifier l'écran »,
// « Annuler » et sa question prennent la même place. Sur un téléphone de 360 px,
// le second appui tombait sur « Oui, annuler les modifications » (liste perdue)
// ou, après « Non », sur « Publier sur l'écran ». Depuis T74 (barre compacte), c'est
// « Non » qui arrive sous « Annuler » : la question doit rester ouverte.
test("T55 modifier l'écran : double appui sur « Annuler » puis sur « Non » — rien n'est annulé ni publié", async ({ browser }, info) => {
  const page = await open(browser, info, `/ecrans/e2e-screen-double-zinc-${info.project.name}`, 42, WIDTH);
  const bar = page.getByRole("region", { name: "Publication", exact: true });
  const button = (name: string) => bar.getByRole("button", { name, exact: true });
  await page.getByRole("button", { name: /Ajouter/ }).first().click();
  await expect(button("Annuler")).toBeVisible();
  await page.waitForLoadState("networkidle");

  // Points communs aux deux boutons qui se succèdent au même endroit.
  const box = async (name: string) => (await button(name).boundingBox())!;
  type Box = Awaited<ReturnType<typeof box>>;
  const common = (a: Box, b: Box) => {
    const [left, right] = [Math.max(a.x, b.x), Math.min(a.x + a.width, b.x + b.width)];
    const [top, bottom] = [Math.max(a.y, b.y), Math.min(a.y + a.height, b.y + b.height)];
    expect(Math.min(right - left, bottom - top), "les deux boutons ne se recouvrent plus").toBeGreaterThan(2);
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  };
  const [cancel, publish] = [await box("Annuler"), await box("Publier sur l'écran")];
  await button("Annuler").click();
  const no = await box("Non, garder mes modifications");
  await button("Non, garder mes modifications").click();
  await expect(button("Annuler")).toBeFocused();

  const sent = countActions(page);
  await pressTwice(page, info, common(cancel, no));
  await page.waitForLoadState("networkidle");
  expect(sent()).toBe(0);
  await expect(button("Oui, annuler les modifications")).toBeEnabled();
  await pressTwice(page, info, common(no, publish));
  await page.waitForLoadState("networkidle");
  expect(sent()).toBe(0);
  await expect(button("Annuler")).toBeEnabled();

  // Un vrai appui ensuite annule bien les modifications.
  await button("Annuler").click();
  await button("Oui, annuler les modifications").click();
  await expect(button("Annuler")).toHaveCount(0);
  expect(sent()).toBe(1);
  await page.context().close();
});
