// T57 — double appui sur les boutons qui changent ce qui se trouve sous le
// doigt : « Retirer », « Ajouter », « Descendre » puis « Monter » (« Modifier
// l'écran » et formulaire de campagne, chacun essayé), « Pause / Reprendre »,
// « Réessayer la mise à jour », « Dupliquer ». Vrai navigateur, à la souris et au doigt, rien n'est
// déplacé : avant T57, le second appui retirait l'élément suivant, relançait
// l'action inverse ou mettait la campagne en pause.
// Données à part depuis T127 : « Café du Double Clic », un client par format
// d'écran (scripts/e2e-double-clic.ts) ; l'écran est remis en état à la fin, le
// formulaire n'est jamais envoyé. Aucun autre parcours ne touche ces clients :
// l'ordre des fichiers ne change rien.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npx playwright test e2e/double-clic-voisins.spec.ts
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { DEMO_PASSWORD, WIDTH } from "./telephone-outils";

const onPhone = (info: TestInfo) => info.project.name === "telephone";

async function open(browser: Browser, info: TestInfo, email: string, path: string, n: number): Promise<Page> {
  const context = await browser.newContext({
    ...info.project.use,
    viewport: onPhone(info) ? { width: WIDTH, height: 760 } : { width: 1280, height: 768 },
    extraHTTPHeaders: { "x-forwarded-for": `198.51.157.${n + (onPhone(info) ? 100 : 0)}` },
  });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  await page.goto(path);
  await page.waitForLoadState("networkidle");
  return page;
}

/** Demandes envoyées par les boutons (pas la relecture automatique de la page, qui n'envoie aucune donnée). */
function countActions(page: Page): () => number {
  let n = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.headers()["next-action"] !== undefined && r.postData() !== "[]") n++;
  });
  return () => n;
}

/** Un appui, de rang `rank` dans la série (au doigt, le navigateur compte lui-même). */
async function tap(page: Page, info: TestInfo, at: { x: number; y: number }, rank: number) {
  if (onPhone(info)) return page.touchscreen.tap(at.x, at.y);
  await page.mouse.move(at.x, at.y);
  await page.mouse.down({ clickCount: rank });
  await page.mouse.up({ clickCount: rank });
}

/**
 * Double appui au milieu du bouton (ou à l'endroit `spot`, de 0 à 1). `between` : ce qui doit être affiché avant
 * le second appui à la souris (réponse du serveur arrivée), avec le point visé ; au doigt, 200 ms.
 */
async function pressTwice(
  page: Page,
  info: TestInfo,
  target: Locator,
  between?: (at: { x: number; y: number }) => Promise<void>,
  spot = { x: 0.5, y: 0.5 },
) {
  // Nouvelle série, même juste après un autre appui.
  await page.waitForTimeout(700);
  await target.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const box = (await target.boundingBox())!;
  const at = { x: box.x + box.width * spot.x, y: box.y + box.height * spot.y };
  await tap(page, info, at, 1);
  if (between) await (onPhone(info) ? page.waitForTimeout(200) : between(at));
  await tap(page, info, at, 2);
  await page.waitForTimeout(700);
  await page.waitForLoadState("networkidle");
}

const account = (info: TestInfo) => `${info.project.name}@double-clic.example.com`;

test("T57 modifier l'écran : double appui sur « Retirer », « Ajouter », « Descendre », « Monter » — une seule modification ; deux appuis séparés en font deux", async ({ browser }, info) => {
  const page = await open(browser, info, account(info), `/ecrans/e2e-screen-double-clic-${info.project.name}`, 10);
  const bar = page.getByRole("region", { name: "Publication", exact: true });
  const items = page.getByTestId("element-ecran");
  const inList = (n: number, name: RegExp) => items.nth(n).getByRole("button", { name });
  const sent = countActions(page);
  await expect(items).toHaveCount(4);

  await pressTwice(page, info, inList(0, /^Retirer/));
  await expect.soft(items, "double appui sur « Retirer »").toHaveCount(3);
  expect.soft(sent(), "« Retirer » : une demande").toBe(1);
  let [before, count] = [sent(), await items.count()];

  // Réponse déjà arrivée quand vient le second appui.
  await pressTwice(page, info, inList(0, /^Retirer/), () => expect(page.getByText(/retiré/).first()).toBeVisible());
  await expect.soft(items, "double appui lent sur « Retirer »").toHaveCount(count - 1);
  expect.soft(sent() - before, "« Retirer » (lent) : une demande").toBe(1);

  // « Ajouter » : remet des éléments, un par double appui.
  for (const n of [1, 2]) {
    [before, count] = [sent(), await items.count()];
    await pressTwice(page, info, page.getByTestId("mini-media").nth(n).getByRole("button", { name: /^Ajouter/ }), () => expect(items).toHaveCount(count + 1));
    await expect.soft(items, `double appui sur « Ajouter » (ligne ${n + 1})`).toHaveCount(count + 1);
    expect.soft(sent() - before, "« Ajouter » : une demande").toBe(1);
  }

  // « Descendre » : l'élément reste descendu, le second appui ne le remonte pas.
  const names = () => items.getByRole("heading").allTextContents();
  const last = (await items.count()) - 2;
  const [a, b] = (await names()).slice(last);
  before = sent();
  await pressTwice(page, info, inList(last, /^Descendre/));
  expect.soft((await names()).slice(last), "double appui sur « Descendre »").toEqual([b, a]);
  expect.soft(sent() - before, "« Descendre » : une demande").toBe(1);

  // « Monter » (dernier élément) : il monte d'une place et d'une seule, le second appui ne remonte pas son voisin.
  const bottom = (await items.count()) - 1;
  const order = await names();
  before = sent();
  await pressTwice(page, info, inList(bottom, /^Monter/));
  expect.soft(await names(), "double appui sur « Monter »").toEqual([...order.slice(0, bottom - 1), order[bottom], order[bottom - 1]]);
  expect.soft(sent() - before, "« Monter » : une demande").toBe(1);

  // Deux appuis séparés (deux séries), puis le clavier : chacun compte.
  count = await items.count();
  for (const left of [count - 1, count - 2]) {
    await page.waitForTimeout(700);
    await inList(0, /^Retirer/).click();
    await expect(items).toHaveCount(left);
  }
  await inList(0, /^Retirer/).focus();
  await page.keyboard.press("Enter");
  await expect(items).toHaveCount(count - 3);
  await page.waitForLoadState("networkidle");

  // Remise en état.
  await page.waitForTimeout(700);
  await bar.getByRole("button", { name: "Annuler", exact: true }).click();
  await page.waitForTimeout(700);
  await bar.getByRole("button", { name: "Oui, annuler les modifications", exact: true }).click();
  await expect(items).toHaveCount(4);
  await expect(bar.getByTestId("compteur-modifications")).toHaveText("Aucune modification à publier");
  await page.context().close();
});

test("T57 formulaire de campagne : double appui sur « Ajouter », « ↓ », « ↑ », « Retirer » — un seul design change ; deux appuis séparés en changent deux", async ({ browser }, info) => {
  const page = await open(browser, info, account(info), "/campagnes/nouvelle", 11);
  const chosen = page.getByTestId("design-choisi");
  const names = () => chosen.locator("span.flex-1").allTextContents();
  const addable = page.getByRole("list", { name: "Ma médiathèque" }).getByRole("button", { name: /^Ajouter/ });

  for (const n of [1, 2, 3, 4]) {
    await pressTwice(page, info, addable.nth(3));
    await expect.soft(chosen, `double appui n° ${n} sur « Ajouter »`).toHaveCount(n);
  }
  const start = await names();
  const at = (n: number, name: RegExp) => chosen.nth(n).getByRole("button", { name });

  await pressTwice(page, info, at(0, /^Descendre/));
  expect.soft(await names(), "double appui sur « ↓ »").toEqual([start[1], start[0], ...start.slice(2)]);
  // « ↑ » (troisième design) : une seule place, le second appui ne remonte pas son voisin.
  const down = await names();
  await pressTwice(page, info, at(2, /^Monter/));
  expect.soft(await names(), "double appui sur « ↑ »").toEqual([down[0], down[2], down[1], ...down.slice(3)]);
  const moved = await names();
  await pressTwice(page, info, at(0, /^Retirer/));
  expect.soft(await names(), "double appui sur « Retirer »").toEqual(moved.slice(1));

  // Deux appuis séparés, au même endroit, puis le clavier.
  const rest = await names();
  for (const n of [1, 2]) {
    await page.waitForTimeout(700);
    await at(0, /^Retirer/).click();
    expect(await names()).toEqual(rest.slice(n));
  }
  await addable.first().focus();
  await page.keyboard.press("Enter");
  await expect(chosen).toHaveCount(rest.length - 1);
  await page.context().close();
});

test("T57 campagnes : double appui sur « Réessayer la mise à jour » — rien sur le bouton qui prend sa place", async ({ browser }, info) => {
  const page = await open(browser, info, account(info), "/campagnes", 12);
  const button = (name: string) => page.getByRole("button", { name: `${name} « Dîner »`, exact: true });
  const retry = button("Réessayer la mise à jour de");
  const sent = countActions(page);
  // À la souris, partie droite du bouton : « Pause » y arrive quand il disparaît.
  await pressTwice(page, info, retry, () => expect(retry).toHaveCount(0), onPhone(info) ? undefined : { x: 0.75, y: 0.25 });
  await expect(page).toHaveURL(/\/campagnes$/);
  await expect(retry).toHaveCount(0);
  await expect(button("Pause")).toBeVisible();
  expect(sent()).toBe(1);
  await page.context().close();
});

test("T57 campagnes : double appui sur « Pause », puis sur « Reprendre » — une seule demande à chaque fois ; deux appuis séparés en font deux", async ({ browser }, info) => {
  const page = await open(browser, info, account(info), "/campagnes", 13);
  const button = (name: string) => page.getByRole("button", { name: `${name} « Dîner »`, exact: true });
  const sent = countActions(page);
  for (const [name, other] of [["Pause", "Reprendre"], ["Reprendre", "Pause"], ["Pause", "Reprendre"], ["Reprendre", "Pause"]] as const) {
    const before = sent();
    await pressTwice(page, info, button(name), () => expect(button(other)).toBeEnabled());
    await expect.soft(button(other), `après un double appui sur « ${name} »`).toBeVisible();
    expect.soft(sent() - before, `« ${name} » : une demande`).toBe(1);
    // Sans protection, la campagne est revenue à son état d'avant : on avance quand même.
    if (await button(name).isVisible()) {
      await page.waitForTimeout(700);
      await button(name).click();
      await expect(button(other)).toBeEnabled();
    }
  }
  // Deux appuis séparés, puis le clavier.
  for (const [name, other] of [["Pause", "Reprendre"], ["Reprendre", "Pause"]] as const) {
    await page.waitForTimeout(700);
    await button(name).click();
    await expect(button(other)).toBeEnabled();
  }
  for (const [name, other] of [["Pause", "Reprendre"], ["Reprendre", "Pause"]] as const) {
    await button(name).focus();
    await page.keyboard.press("Enter");
    await expect(button(other)).toBeEnabled();
  }
  await page.context().close();
});

test("T57 campagnes : double appui sur « Dupliquer » — une seule copie", async ({ browser }, info) => {
  const page = await open(browser, info, account(info), "/campagnes", 14);
  const lines = page.getByTestId("campagne");
  const count = await lines.count();
  const sent = countActions(page);
  await pressTwice(page, info, page.getByRole("button", { name: "Dupliquer « Dîner »", exact: true }), async (at) => {
    await expect(lines).toHaveCount(count + 1);
    // La copie est ajoutée : un bouton « Dupliquer » doit encore se trouver sous le second appui, sinon ce test ne
    // pourrait plus voir une seconde copie (il échoue alors ici, voir scripts/e2e-double-clic.ts).
    const under = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.getAttribute("aria-label") ?? "", at);
    expect(under, "bouton sous le second appui, une fois la copie ajoutée (sinon : ajouter des campagnes au-dessus de « Dîner », OTHER_NAMES dans scripts/e2e-double-clic.ts)").toMatch(/^Dupliquer « /);
  });
  await expect(lines).toHaveCount(count + 1);
  expect(sent()).toBe(1);
  await page.context().close();
});
