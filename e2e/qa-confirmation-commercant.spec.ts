// QA T55 — fenêtres de confirmation du commerçant, gestes difficiles : triple
// appui, réponse arrivée avant le second clic, Échap pendant l'envoi puis ligne
// voisine, clic suivant légitime (doigt, clavier, autre page), refus puis nouvel
// essai (identifiant d'un autre client), gérant d'un seul restaurant, anglais,
// 360 px, barre « Annuler / Publier » et ce qui se trouve derrière elle.
// Données : « Atelier Trois Appuis » (scripts/e2e-qa-confirmations.ts), un client
// par format d'écran, une ligne par parcours qui change son état.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npx playwright test e2e/qa-confirmation-commercant.spec.ts
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { DEMO_PASSWORD, expectNoHorizontalScroll, expectTargetsBigEnough, WIDTH } from "./telephone-outils";

const onPhone = (info: TestInfo) => info.project.name === "telephone";
const isAction = (r: { method(): string; headers(): Record<string, string> }) => r.method() === "POST" && r.headers()["next-action"] !== undefined;

const PAGES = [
  { path: "/campagnes", line: "campagne", opener: /^Supprimer/, confirm: "Oui, supprimer", name: "Promo", field: "campaignId", foreign: "e2e-campaign-double-zinc-ordinateur-3", refused: "introuvable", done: "En cours de suppression" },
  { path: "/mediatheque", line: "carte-media", opener: /^Supprimer/, confirm: "Oui, supprimer", name: "Photo", field: "mediaId", foreign: "0e2e0000-0000-4000-8000-0000000000f3", refused: "introuvable", done: "Suppression en cours" },
  { path: "/diffusion-express", line: "diffusion", opener: /^Arrêter/, confirm: "Oui, arrêter", name: "Flash", field: "id", foreign: "e2e-express-double-zinc-ordinateur-0", refused: "introuvable", done: "Arrêt en cours" },
] as const;
type Case = (typeof PAGES)[number];

async function open(browser: Browser, info: TestInfo, who: "tout" | "nord" | "english", path: string, n: number, width = 1280): Promise<Page> {
  const context = await browser.newContext({
    ...info.project.use,
    viewport: onPhone(info) ? { width: WIDTH, height: 760 } : { width, height: 768 },
    extraHTTPHeaders: { "x-forwarded-for": `198.51.184.${n + (onPhone(info) ? 100 : 0)}` },
  });
  const page = await context.newPage();
  // Compte les écouteurs « click » et « mousedown » encore posés sur la fenêtre du navigateur.
  await page.addInitScript(() => {
    const set = new Set<unknown>();
    const [add, remove] = [window.addEventListener.bind(window), window.removeEventListener.bind(window)];
    const watched = (type: string, capture: unknown) => (type === "click" || type === "mousedown") && capture === true;
    Object.assign(window, {
      blockers: set,
      addEventListener: (type: string, fn: EventListener, o?: boolean) => (watched(type, o) && set.add(fn), add(type, fn, o)),
      removeEventListener: (type: string, fn: EventListener, o?: boolean) => (watched(type, o) && set.delete(fn), remove(type, fn, o)),
    });
  });
  await page.goto("/connexion");
  await page.getByLabel(/^E-?mail/i).fill(`${who}.${info.project.name}@trois-appuis.example.com`);
  await page.getByLabel(/^(Mot de passe|Password)/).fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: /^(Se connecter|Sign in|Log in)/ }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  await page.goto(path);
  return page;
}

const blockers = (page: Page) => page.evaluate(() => (window as unknown as { blockers: Set<unknown> }).blockers.size);
const line = (page: Page, c: Case, name: string) => page.getByTestId(c.line).filter({ has: page.getByRole("heading", { name, exact: true }) });
const openerOf = (page: Page, c: Case, name: string) => line(page, c, name).getByRole("button", { name: c.opener });
const inside = (page: Page, name: string) => page.getByRole("dialog").getByRole("button", { name, exact: true });
const center = async (target: Locator) => {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};
function countActions(page: Page): () => number {
  let n = 0;
  page.on("request", (r) => {
    if (isAction(r)) n++;
  });
  return () => n;
}
/** Un appui, de rang `rank` dans la série (au doigt, le navigateur compte lui-même). */
async function tap(page: Page, info: TestInfo, at: { x: number; y: number }, rank = 1) {
  if (onPhone(info)) return page.touchscreen.tap(at.x, at.y);
  await page.mouse.move(at.x, at.y);
  await page.mouse.down({ clickCount: rank });
  await page.mouse.up({ clickCount: rank });
}
/** Place un bouton de la page sous un point de l'écran. */
async function moveUnder(button: Locator, at: { x: number; y: number }) {
  const from = await center(button);
  await button.evaluate((el, [x, y]) => Object.assign((el as HTMLElement).style, { position: "relative", zIndex: "5", left: `${x}px`, top: `${y}px` }), [at.x - from.x, at.y - from.y] as const);
}

for (const [i, c] of PAGES.entries()) {
  test(`QA T55 ${c.path} : triple appui partout — rien derrière, puis le premier vrai appui marche`, async ({ browser }, info) => {
    const page = await open(browser, info, "tout", c.path, 10 + i);
    const opener = openerOf(page, c, `${c.name} un`);
    const neighbour = openerOf(page, c, `${c.name} deux`);
    const sent = countActions(page);
    const dialog = page.getByRole("dialog");
    await opener.scrollIntoViewIfNeeded();

    // Triple appui à l'ouverture, « Oui » juste dessous.
    await opener.click();
    const yes = await center(inside(page, c.confirm));
    const no = await center(inside(page, "Annuler"));
    await page.keyboard.press("Escape");
    await moveUnder(opener, yes);
    for (const rank of [1, 2, 3]) await tap(page, info, yes, rank);
    await expect(inside(page, c.confirm)).toBeEnabled();
    expect(sent()).toBe(0);

    // Triple appui sur « Annuler », le bouton d'ouverture de la ligne voisine derrière.
    await page.waitForTimeout(700);
    await neighbour.evaluate((el) => el.setAttribute("data-voisin", "1"));
    await page.keyboard.press("Escape");
    await moveUnder(page.locator("[data-voisin]"), no);
    await opener.evaluate((el: HTMLElement) => {
      el.removeAttribute("style");
      el.focus({ preventScroll: true });
    });
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    for (const rank of [1, 2, 3]) await tap(page, info, no, rank);
    await expect(dialog).toHaveCount(0);
    // Le vrai appui suivant, au même endroit, ouvre bien la fenêtre de la voisine.
    await page.waitForTimeout(700);
    await tap(page, info, no);
    await expect(dialog).toHaveAccessibleName(new RegExp(`${c.name} deux`));
    await page.keyboard.press("Escape");

    // Réponse déjà arrivée (fenêtre fermée) quand viennent les 2e et 3e appuis sur « Oui ».
    await moveUnder(page.locator("[data-voisin]"), yes);
    await opener.evaluate((el: HTMLElement) => el.focus({ preventScroll: true }));
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveAccessibleName(new RegExp(`${c.name} un`));
    if (!onPhone(info)) {
      await tap(page, info, yes, 1);
      await expect(dialog).toHaveCount(0);
      await tap(page, info, yes, 2);
      await tap(page, info, yes, 3);
    } else for (const rank of [1, 2, 3]) await tap(page, info, yes, rank);
    await expect(line(page, c, `${c.name} un`)).toContainText(c.done);
    await expect(dialog).toHaveCount(0);
    expect(sent()).toBe(1);
    await page.context().close();
  });

  test(`QA T55 ${c.path} : Échap pendant l'envoi, puis ligne voisine — chacune sa demande, sa fenêtre reste ouverte`, async ({ browser }, info) => {
    const page = await open(browser, info, "tout", c.path, 20 + i);
    const bodies: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route(`**${c.path}`, async (route) => {
      if (!isAction(route.request())) return route.fallback();
      bodies.push(route.request().postData() ?? "");
      if (bodies.length === 1) await gate;
      await route.fallback();
    });
    const dialog = page.getByRole("dialog");
    const id = (name: string) => line(page, c, name).locator(`dialog input[name=${c.field}]`).inputValue();
    const [two, three] = [await id(`${c.name} deux`), await id(`${c.name} trois`)];
    await openerOf(page, c, `${c.name} deux`).click();
    await inside(page, c.confirm).click();
    await expect(inside(page, c.confirm)).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    await openerOf(page, c, `${c.name} trois`).click();
    await expect(dialog).toHaveAccessibleName(new RegExp(`${c.name} trois`));
    await expect(inside(page, c.confirm)).toBeEnabled();
    release();
    await expect(line(page, c, `${c.name} deux`)).toContainText(c.done);
    // La réponse de la première ligne ne ferme pas la fenêtre de la seconde.
    await expect(dialog).toHaveAccessibleName(new RegExp(`${c.name} trois`));
    await page.waitForTimeout(700);
    await inside(page, c.confirm).click();
    await expect(line(page, c, `${c.name} trois`)).toContainText(c.done);
    await expect(dialog).toHaveCount(0);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toContain(two);
    expect(bodies[0]).not.toContain(three);
    expect(bodies[1]).toContain(three);
    await page.context().close();
  });

  test(`QA T55 ${c.path} : ligne d'un autre client refusée, fenêtre fermée, puis nouvel essai réussi`, async ({ browser }, info) => {
    const page = await open(browser, info, "tout", c.path, 30 + i);
    const target = line(page, c, `${c.name} quatre`);
    const field = target.locator(`dialog input[name=${c.field}]`);
    const own = await field.inputValue();
    await field.evaluate((el: HTMLInputElement, v) => (el.value = v), c.foreign);
    await openerOf(page, c, `${c.name} quatre`).click();
    await inside(page, c.confirm).click();
    await expect(target.getByRole("alert")).toContainText(new RegExp(c.refused));
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(openerOf(page, c, `${c.name} quatre`)).toBeEnabled();
    await field.evaluate((el: HTMLInputElement, v) => (el.value = v), own);
    await openerOf(page, c, `${c.name} quatre`).click();
    await inside(page, c.confirm).click();
    await expect(target).toContainText(c.done);
    await page.context().close();
  });

  test(`QA T55 ${c.path} : après un double appui ignoré, aucun écouteur bloquant (doigt, clavier, autre page)`, async ({ browser }, info) => {
    const page = await open(browser, info, "nord", c.path, 40 + i);
    const opener = openerOf(page, c, `${c.name} cinq`);
    const dialog = page.getByRole("dialog");
    await opener.scrollIntoViewIfNeeded();
    const at = await center(opener);
    await tap(page, info, at, 1);
    await tap(page, info, at, 2);
    await expect(dialog).toBeVisible();
    // Clavier juste après (Échap, puis Entrée sur le bouton d'ouverture, qui a repris le focus).
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    // Autre page au clavier (composant démonté sans appui de souris) : le premier vrai appui marche.
    const menu = page.getByRole("link", { name: "Planning" }).first();
    if (await menu.isVisible()) {
      await menu.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\/planning$/);
      await page.waitForTimeout(700);
      await tap(page, info, await center(page.getByRole("link", { name: "Semaine suivante →" })));
      await expect(page).toHaveURL(/semaine=/);
      expect(await blockers(page), "écouteurs restés sur la fenêtre").toBe(0);
      await page.goto(c.path);
    }
    // Vrai double appui ailleurs (lien) : le premier suffit et n'est pas ignoré.
    await opener.click();
    await inside(page, "Annuler").click();
    await page.waitForTimeout(700);
    await opener.click();
    await inside(page, c.confirm).click();
    await expect(line(page, c, `${c.name} cinq`)).toContainText(c.done);
    await page.context().close();
  });
}

test("QA T55 gérant d'un seul restaurant : la campagne partagée n'a ni bouton ni fenêtre de suppression", async ({ browser }, info) => {
  const page = await open(browser, info, "nord", "/campagnes", 50);
  const shared = line(page, PAGES[0], "Promo partagée");
  await expect(shared.getByRole("button", { name: /^Dupliquer/ })).toBeVisible();
  await expect(shared.getByRole("button", { name: /^Supprimer/ })).toHaveCount(0);
  await shared.locator("dialog").evaluateAll((all) => all.forEach((d) => (d as HTMLDialogElement).showModal()));
  if ((await page.getByRole("dialog").count()) > 0) {
    // Fenêtre forcée à la main dans le navigateur : le serveur refuse, la campagne reste.
    await inside(page, "Oui, supprimer").click();
    await expect(shared.getByRole("alert")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  await page.reload();
  await expect(shared).not.toContainText("En cours de suppression");
  await page.context().close();
});

test("QA T55 anglais : fenêtres en anglais, largeur 28rem (ou l'écran moins 2rem), double appui sans effet", async ({ browser }, info) => {
  const page = await open(browser, info, "english", "/campagnes", 51);
  const sent = countActions(page);
  for (const [path, opener, title, cancel, confirm] of [
    ["/campagnes", "Delete “Promo partagée”", "Delete the campaign “Promo partagée”?", "Cancel", "Yes, delete"],
    ["/mediatheque", /^Delete “Affiche fixe”$/, "Delete “Affiche fixe”?", "Cancel", "Yes, delete"],
    ["/diffusion-express", "Stop “Flash fixe”", "Stop the broadcast “Flash fixe”?", "Keep it", "Yes, stop it"],
  ] as const) {
    await page.goto(path);
    const button = page.getByRole("button", { name: opener }).first();
    await button.scrollIntoViewIfNeeded();
    const at = await center(button);
    await tap(page, info, at, 1);
    await tap(page, info, at, 2);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName(title);
    await expect(inside(page, confirm)).toBeEnabled();
    expect((await dialog.boundingBox())!.width).toBeCloseTo(onPhone(info) ? WIDTH - 38 : 448, 0);
    await expect(dialog).not.toContainText(/Supprimer|Annuler|Arrêter|Oui/);
    if (onPhone(info)) {
      await expectNoHorizontalScroll(page, path);
      await expectTargetsBigEnough(page, path);
    }
    await page.waitForTimeout(700);
    await inside(page, cancel).click();
    await expect(dialog).toHaveCount(0);
  }
  expect(sent()).toBe(0);
  await page.context().close();
});

test("QA T55 modifier l'écran : double appui sur « Non » puis sur « Oui » (360 et 768 px) — la liste ne change pas, rien n'est publié", async ({ browser }, info) => {
  const page = await open(browser, info, "tout", `/ecrans/e2e-screen-0-trois-appuis-${info.project.name}`, 60, WIDTH);
  const button = (name: string) => page.getByRole("region", { name: "Publication", exact: true }).getByRole("button", { name, exact: true });
  const [yes, no, publish] = ["Oui, annuler les modifications", "Non, garder mes modifications", "Publier sur l'écran"];
  const items = page.getByTestId("element-ecran");
  const sent = countActions(page);
  await expect(items).toHaveCount(4);
  for (const [step, width] of [WIDTH, 768].entries()) {
    await page.setViewportSize({ width, height: 760 });
    if (step > 0) {
      await page.getByRole("button", { name: /^Ajouter/ }).first().click();
      await expect(items).toHaveCount(1);
    }
    await expect(button("Annuler")).toBeEnabled();
    await page.waitForLoadState("networkidle");
    const already = sent();
    const count = await items.count();
    await button("Annuler").click();
    await page.waitForTimeout(700);
    const onNo = await center(button(no));
    for (const rank of [1, 2, 3]) await tap(page, info, onNo, rank);
    await expect(button(publish)).toBeEnabled();
    await page.waitForTimeout(700);
    expect(sent(), `${width} px : « Non » n'envoie rien`).toBe(already);
    await expect(items).toHaveCount(count);

    await button("Annuler").click();
    await page.waitForTimeout(700);
    const onYes = await center(button(yes));
    await tap(page, info, onYes, 1);
    // À la souris : la réponse est déjà arrivée quand vient le second clic.
    if (!onPhone(info)) await expect(button(publish)).toBeEnabled();
    await tap(page, info, onYes, 2);
    await expect(items).toHaveCount(0);
    await expect(button(publish)).toBeEnabled();
    await page.waitForLoadState("networkidle");
    expect(sent(), `${width} px : une seule demande, l'annulation`).toBe(already + 1);
  }
  await page.context().close();
});

// La barre du bas est plus haute quand elle pose la question : en se refermant,
// elle découvre la liste (« Monter », « Descendre »… partent tout de suite).
// Rien n'est déplacé ici : la personne a seulement fait défiler la page.
for (const width of [390, 768]) {
  test(`QA T55 modifier l'écran (${width} px) : second appui sur « Oui » après la réponse — « Descendre », découvert par la barre, ne part pas`, async ({ browser }, info) => {
    const page = await open(browser, info, "tout", `/ecrans/e2e-screen-1-trois-appuis-${info.project.name}`, width === 390 ? 61 : 62, width);
    await page.setViewportSize({ width, height: 760 });
    const bar = page.getByRole("region", { name: "Publication", exact: true });
    const button = (name: string) => bar.getByRole("button", { name, exact: true });
    const yes = "Oui, annuler les modifications";
    const down = (n: number) => page.getByTestId("element-ecran").nth(n).getByRole("button", { name: /^Descendre/ });
    const changeThenAsk = async () => {
      await down(0).click();
      await button("Annuler").click();
      await expect(button(yes)).toBeEnabled();
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(700);
    };
    // Une première annulation normale : son message reste affiché dans la barre.
    await changeThenAsk();
    await button(yes).click();
    await expect(bar.getByRole("status")).toContainText("Modifications annulées");

    await changeThenAsk();
    const at = await center(button(yes));
    await page.evaluate((dy) => window.scrollBy(0, dy), (await center(down(2))).y - at.y);
    const [a, b] = [(await button(yes).boundingBox())!, (await down(2).boundingBox())!];
    const [left, right] = [Math.max(a.x, b.x), Math.min(a.x + a.width, b.x + b.width)];
    expect(right - left, "« Oui » et « Descendre » ne se recouvrent plus").toBeGreaterThan(20);
    expect(Math.abs(a.y - b.y), "« Oui » et « Descendre » ne sont pas à la même hauteur").toBeLessThan(10);
    const sent = countActions(page);
    const point = { x: (left + right) / 2, y: at.y };
    await tap(page, info, point, 1);
    await page.waitForTimeout(200);
    await tap(page, info, point, 2);
    await page.waitForTimeout(500);
    await page.waitForLoadState("networkidle");
    expect(sent(), "une seule demande : l'annulation").toBe(1);
    await expect(bar.getByTestId("compteur-modifications")).toHaveText("Aucune modification à publier");
    await page.context().close();
  });
}

// Tour 2 : après un double appui ignoré, rien ne doit rester bloqué.
test("QA T55 modifier l'écran : après un double appui ignoré, « Descendre », « Monter », « Retirer », le clavier et le glisser-déposer marchent du premier coup", async ({ browser }, info) => {
  const page = await open(browser, info, "tout", `/ecrans/e2e-screen-1-trois-appuis-${info.project.name}`, 63);
  const bar = page.getByRole("region", { name: "Publication", exact: true });
  const button = (name: string) => bar.getByRole("button", { name, exact: true });
  const [yes, no] = ["Oui, annuler les modifications", "Non, garder mes modifications"];
  const items = page.getByTestId("element-ecran");
  const inList = (n: number, name: RegExp) => items.nth(n).getByRole("button", { name });
  await inList(0, /^Descendre/).click();
  await expect(button("Annuler")).toBeEnabled();
  await page.waitForLoadState("networkidle");
  const sent = countActions(page);
  let expected = 0;
  /** Question ouverte, puis double appui sur « Non » : rien ne part. */
  const doubleNo = async () => {
    await page.waitForTimeout(700);
    await button("Annuler").click();
    const at = await center(button(no));
    await page.waitForTimeout(700);
    await tap(page, info, at, 1);
    await tap(page, info, at, 2);
  };
  // Appui tout de suite après, ailleurs : c'est une nouvelle série, elle compte.
  for (const [n, name] of [[1, /^Descendre/], [1, /^Monter/], [3, /^Retirer/]] as const) {
    await inList(n, name).evaluate((el) => el.scrollIntoView({ block: "center" }));
    await doubleNo();
    await tap(page, info, await center(inList(n, name)), 1);
    await expect.poll(sent, { message: `${name} du premier coup` }).toBe(++expected);
    await page.waitForLoadState("networkidle");
  }
  await expect(items).toHaveCount(3);

  // Clavier juste après la souris : Entrée ouvre la question, Espace sur « Non » la referme, Entrée déplace.
  // (à la souris, le second clic tombe à côté des boutons : le navigateur retire le focus)
  await doubleNo();
  await button("Annuler").focus();
  await page.keyboard.press("Enter");
  await expect(button(yes)).toBeEnabled();
  await button(no).focus();
  await page.keyboard.press("Space");
  await expect(button("Annuler")).toBeFocused();
  expect(sent()).toBe(expected);
  await inList(0, /^Descendre/).focus();
  await page.keyboard.press("Enter");
  await expect.poll(sent).toBe(++expected);
  await page.waitForLoadState("networkidle");

  if (!onPhone(info)) {
    const handle = (n: number) => items.nth(n).locator("[draggable=true]");
    // En haut de la page : la place d'arrivée ne doit pas être cachée par la barre.
    await handle(0).evaluate((el) => el.scrollIntoView({ block: "start" }));
    await doubleNo();
    await handle(0).dragTo(handle(2));
    await expect.poll(sent, { message: "glisser-déposer du premier coup" }).toBe(++expected);
    await expect(page.getByText(/position 3 sur 3/)).toBeVisible();
    await page.waitForLoadState("networkidle");
  }

  // Remise en état : un seul appui suffit.
  await page.waitForTimeout(700);
  await button("Annuler").click();
  await button(yes).click();
  await expect(items).toHaveCount(4);
  await expect(bar.getByTestId("compteur-modifications")).toHaveText("Aucune modification à publier");
  expect(sent()).toBe(expected + 1);
  await page.context().close();
});

test("QA T55 modifier l'écran : double appui sur « Publier » — une seule demande ; l'appui suivant en envoie une autre", async ({ browser }, info) => {
  const page = await open(browser, info, "tout", `/ecrans/e2e-screen-0-trois-appuis-${info.project.name}`, 64);
  const bar = page.getByRole("region", { name: "Publication", exact: true });
  const publish = bar.getByRole("button", { name: "Publier sur l'écran", exact: true });
  await page.getByRole("button", { name: /^Ajouter/ }).first().click();
  await expect(bar.getByRole("button", { name: "Annuler", exact: true })).toBeEnabled();
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(700);
  const sent = countActions(page);
  for (const round of [1, 2]) {
    const at = await center(publish);
    await tap(page, info, at, 1);
    // À la souris : la réponse est déjà arrivée quand vient le second clic.
    if (!onPhone(info)) {
      await expect(bar.getByRole("status")).not.toBeEmpty();
      await expect(publish).toBeEnabled();
    }
    await tap(page, info, at, 2);
    await page.waitForTimeout(700);
    await page.waitForLoadState("networkidle");
    await expect(publish).toBeEnabled();
    expect(sent(), `double appui n° ${round}`).toBe(round);
  }
  await page.context().close();
});

// À 390 px, la première modification faisait grandir la barre (« Annuler » apparaît,
// le compteur passait sur plus de lignes) : « Publier » venait recouvrir le bas du
// bouton de la liste que la personne est en train de toucher. Depuis T74, la barre
// garde sa hauteur : le bouton touché n'est plus recouvert. Le double appui, juste
// au-dessus de la barre, ne doit toujours envoyer qu'une demande.
for (const [n, name] of [/^Retirer/, /^Ajouter/].entries()) {
  test(`QA T55 modifier l'écran (390 px) : double appui sur « ${name.source.slice(1)} » — la barre ne vient pas dessous, rien n'est envoyé à l'écran`, async ({ browser }, info) => {
    const page = await open(browser, info, "tout", `/ecrans/e2e-screen-1-trois-appuis-${info.project.name}`, 65 + n, 390);
    await page.setViewportSize({ width: 390, height: 760 });
    const bar = page.getByRole("region", { name: "Publication", exact: true });
    const publish = bar.getByRole("button", { name: "Publier sur l'écran", exact: true });
    // Dernier élément de la liste : il est assez bas pour toucher la barre.
    const all = page.getByRole("button", { name });
    const target = n === 0 ? all.last() : all.first();
    await expect(bar.getByTestId("compteur-modifications")).toHaveText("Aucune modification à publier");
    await page.waitForLoadState("networkidle");
    const top = (await bar.boundingBox())!.y;
    const at = { x: (await center(target)).x, y: top - 5 };
    await page.evaluate((dy) => window.scrollBy(0, dy), (await center(target)).y + 8 - at.y);
    const under = (await target.boundingBox())!;
    expect(at.y > under.y && at.y < under.y + under.height, "le bouton de la liste est sous le doigt").toBe(true);
    const sent = countActions(page);
    await tap(page, info, at, 1);
    await page.waitForTimeout(200);
    await tap(page, info, at, 2);
    await page.waitForTimeout(700);
    await page.waitForLoadState("networkidle");
    await expect(publish).toBeVisible();
    expect((await bar.boundingBox())!.y, "la barre garde sa place (T74)").toBeGreaterThan(at.y);
    await expect(bar.getByRole("status")).toBeEmpty();
    expect(sent(), "une seule demande : la modification de la liste").toBe(1);
    await bar.getByRole("button", { name: "Annuler", exact: true }).click();
    await bar.getByRole("button", { name: "Oui, annuler les modifications", exact: true }).click();
    await expect(bar.getByTestId("compteur-modifications")).toHaveText("Aucune modification à publier");
    await page.context().close();
  });
}
