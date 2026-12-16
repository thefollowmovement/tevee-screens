// QA T52 — « Nouveau mot de passe initial » dans un vrai navigateur (ordinateur,
// puis 360 px) :
// - fenêtre au clavier, Échap, Annuler : rien n'est envoyé ; français et
//   anglais, noms très longs, emojis et balises affichées comme du texte ;
// - double clic sur « Oui » : une seule demande, rien d'autre n'est touché
//   derrière la fenêtre ;
// - deux onglets, utilisateur ou client désactivé entre-temps ;
// - mot de passe ni dans l'adresse, ni dans un cookie, ni gardé par le navigateur.
// Données : chaque parcours crée son client et ses utilisateurs.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3252 npx playwright test e2e/qa-mot-de-passe.spec.ts
import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { translate } from "../src/i18n";
import { translateAdmin } from "../src/i18n/admin";
import { longWord } from "./qa-noms-longs";
import { DEMO_PASSWORD, expectNoHorizontalScroll, expectTargetsBigEnough, MIN_TARGET, WIDTH } from "./telephone-outils";

const onPhone = (info: TestInfo) => info.project.name === "telephone";
/** Adresse d'e-mail propre au format et à la répétition du parcours. */
const mail = (info: TestInfo, who: string) => `${who}.${info.project.name}${info.repeatEachIndex}@qa-t52.example.com`;
let visitor = 0;

async function signIn(browser: Browser, info: TestInfo, email: string, password = DEMO_PASSWORD, locale: "fr" | "en" = "fr"): Promise<Page> {
  visitor = (visitor + 1) % 100;
  const context = await browser.newContext({
    ...info.project.use,
    ...(onPhone(info) ? { viewport: { width: WIDTH, height: 640 } } : {}),
    extraHTTPHeaders: { "x-forwarded-for": `198.51.180.${visitor + (onPhone(info) ? 100 : 0)}` },
  });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByRole("button", { name: locale === "en" ? "English" : "Français", exact: true }).click();
  await page.getByLabel(translate(locale, "login.email")).fill(email);
  await page.getByLabel(translate(locale, "login.password")).fill(password);
  await page.getByRole("button", { name: translate(locale, "login.submit"), exact: true }).click();
  return page;
}
/** Le mot de passe ouvre-t-il l'espace du commerçant ? */
async function opens(browser: Browser, info: TestInfo, email: string, password: string): Promise<boolean> {
  const page = await signIn(browser, info, email, password);
  const refused = page.locator("main").getByRole("alert");
  await expect(refused.or(page.getByRole("navigation").first())).toBeVisible();
  const ok = /\/ecrans$/.test(page.url());
  await page.context().close();
  return ok;
}

/** Nouveau client (équipe Tevee en français) ; rend l'adresse de sa fiche. */
async function createClient(admin: Page, name: string): Promise<string> {
  // Connexion terminée d'abord : partir plus tôt annulerait l'envoi du formulaire.
  await expect(admin).toHaveURL(/\/admin(\/|$)/);
  await admin.goto("/admin/clients");
  const form = admin.getByRole("form", { name: "Nouveau client" });
  await form.getByLabel("Nom du commerce").fill(name);
  await form.getByRole("button", { name: "Créer le client" }).click();
  await expect(admin).toHaveURL(/\/admin\/clients\/[^/?]+\?client=cree$/);
  return admin.url().split("?")[0]!;
}
async function createUser(admin: Page, name: string, email: string): Promise<string> {
  const form = admin.getByRole("form", { name: /^Nouvel utilisateur pour/ });
  await form.getByLabel("Nom").fill(name);
  await form.getByLabel("E-mail").fill(email);
  await form.getByRole("button", { name: "Créer l'utilisateur" }).click();
  const notice = admin.getByTestId("mot-de-passe-initial").filter({ hasText: email });
  await expect(notice).toBeVisible();
  return (await notice.locator("code").innerText()).trim();
}
const row = (page: Page, email: string) => page.getByTestId("utilisateur").filter({ hasText: email });
const openButton = (page: Page, email: string) => row(page, email).getByRole("button", { name: /^(Nouveau mot de passe initial|New initial password)/ });
const shown = async (page: Page, email: string) =>
  (await row(page, email).getByTestId("mot-de-passe-initial").locator("code").innerText()).trim();

/** Envois d'actions serveur (formulaires) depuis cette page. */
function countActions(page: Page): () => number {
  let n = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.headers()["next-action"] !== undefined) n++;
  });
  return () => n;
}

test("QA T52 : fenêtre au clavier, Échap et Annuler n'envoient rien, noms longs et balises, français et anglais", async ({ browser }, info) => {
  const setup = await signIn(browser, info, "parcours-admin@example.com");
  const url = await createClient(setup, `QA T52 clavier ${info.project.name}${info.repeatEachIndex}`);
  const long = mail(info, longWord("zoe", 64).toLowerCase());
  const users = [
    { email: long, name: longWord("<b>Zoé</b>&amp;\u{1F469}\u200d\u{1F373}", 100) },
    { email: mail(info, "jean+caisse.o'neil"), name: `<img src=x onerror="document.title='pirate'"> {email} $& \u{1F950}` },
  ];
  for (const user of users) await createUser(setup, user.name, user.email);
  await setup.context().close();

  for (const locale of ["fr", "en"] as const) {
    const a = (key: Parameters<typeof translateAdmin>[1], params?: Record<string, string>) => translateAdmin(locale, key, params as never);
    const admin = await signIn(browser, info, `qa-longs-admin-${locale}@example.com`, DEMO_PASSWORD, locale);
    await expect(admin).toHaveURL(/\/admin$/);
    await admin.goto(url);
    const sent = countActions(admin);
    for (const { name, email } of users) {
      const step = `${locale} ${email.slice(0, 12)}`;
      const open = openButton(admin, email);
      const dialog = admin.getByRole("dialog");
      const cancel = dialog.getByRole("button", { name: a("admin.newPassword.cancel"), exact: true });
      await open.focus();
      await admin.keyboard.press("Enter");
      await expect(dialog).toHaveAccessibleName(a("admin.newPassword.title", { name }));
      await expect(dialog).toHaveAccessibleDescription(a("admin.newPassword.text", { email }));
      // Le focus entre dans la fenêtre sur le choix sans risque.
      await expect(cancel, step).toBeFocused();
      const viewport = admin.viewportSize()!;
      const box = (await dialog.boundingBox())!;
      expect(box.x, step).toBeGreaterThanOrEqual(0);
      expect(box.y, step).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, step).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height, step).toBeLessThanOrEqual(viewport.height);
      const inner = await dialog.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      expect(inner.scroll, step).toBeLessThanOrEqual(inner.client);
      for (const button of await dialog.getByRole("button").all()) {
        await expect(button).toBeInViewport({ ratio: 1 });
        expect((await button.boundingBox())!.height, step).toBeGreaterThanOrEqual(MIN_TARGET);
      }
      if (onPhone(info)) {
        await expectNoHorizontalScroll(admin, step);
        await expectTargetsBigEnough(admin, step);
      }
      await admin.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(open, step).toBeFocused();
      await admin.keyboard.press("Space");
      await expect(cancel).toBeFocused();
      await admin.keyboard.press("Enter");
      await expect(dialog).toBeHidden();
      await expect(open, step).toBeFocused();
    }
    expect(sent(), `${locale} : rien n'est envoyé sans « Oui »`).toBe(0);

    // Confirmé au clavier : encadré lisible, nom et e-mail comme du texte.
    for (const { name, email } of users) {
      await openButton(admin, email).focus();
      await admin.keyboard.press("Enter");
      await admin.keyboard.press("Tab");
      await admin.keyboard.press("Enter");
      const notice = row(admin, email).getByTestId("mot-de-passe-initial");
      await expect(notice).toContainText(a("admin.newPassword.done", { name, email }));
      if (onPhone(info)) await expectNoHorizontalScroll(admin, `${locale} encadré`);
    }
    expect(sent()).toBe(users.length);
    await expect(admin.locator("main img[src=x], main li b")).toHaveCount(0);
    expect(await admin.title()).not.toContain("pirate");
    await admin.context().close();
  }
});

test("QA T52 : double clic sur « Oui » — un seul envoi, le compte désactivé derrière la fenêtre n'est pas réactivé", async ({ browser }, info) => {
  const admin = await signIn(browser, info, "parcours-admin@example.com");
  const url = await createClient(admin, `QA T52 double ${info.project.name}${info.repeatEachIndex}`);
  const [active, gone] = [mail(info, "active"), mail(info, "parti")];
  await createUser(admin, "Alice QA", active);
  await createUser(admin, "Bruno QA", gone);
  await row(admin, gone).getByRole("button", { name: /^Désactiver/ }).click();
  await admin.getByRole("dialog").getByRole("button", { name: "Oui, désactiver" }).click();
  await expect(admin).toHaveURL(/\?utilisateur=desactive$/);
  await admin.goto(url);

  const sent = countActions(admin);
  await openButton(admin, active).click();
  const confirm = admin.getByRole("dialog").getByRole("button", { name: "Oui, changer le mot de passe", exact: true });
  const reactivate = row(admin, gone).getByRole("button", { name: /^Réactiver/, includeHidden: true });
  // Page défilée ou plus ou moins longue : « Réactiver » peut se trouver juste derrière « Oui ».
  // Une marge (de la page, pas du code testé) le place à cet endroit quel que soit le format.
  const target = (await confirm.boundingBox())!;
  const under = (await reactivate.boundingBox())!;
  const x = target.x + target.width / 2;
  const y = target.y + target.height / 2;
  await reactivate.evaluate(
    (el, [dx, dy]) => {
      el.style.position = "relative";
      el.style.left = `${dx}px`;
      el.style.top = `${dy}px`;
    },
    [x - (under.x + under.width / 2), y - (under.y + under.height / 2)] as const,
  );
  await admin.mouse.dblclick(x, y);

  await expect(row(admin, active).getByTestId("mot-de-passe-initial")).toBeVisible();
  expect(sent(), "un double clic n'envoie qu'une demande").toBe(1);
  await admin.goto(url);
  await expect(row(admin, gone)).toContainText("désactivé");
  await expect(row(admin, gone).getByRole("button", { name: /^Réactiver/ })).toBeVisible();
  await admin.context().close();
});

test("QA T52 : deux onglets — le dernier mot de passe affiché marche ; désactivé entre-temps : refus clair", async ({ browser }, info) => {
  const admin = await signIn(browser, info, "parcours-admin@example.com");
  const url = await createClient(admin, `QA T52 onglets ${info.project.name}${info.repeatEachIndex}`);
  const [lea, max] = [mail(info, "lea"), mail(info, "max")];
  const initial = await createUser(admin, "Léa QA", lea);
  const maxPassword = await createUser(admin, "Max QA", max);
  const maxDevice = await signIn(browser, info, max, maxPassword);
  await expect(maxDevice).toHaveURL(/\/ecrans$/);
  await admin.goto(url);
  const other = await admin.context().newPage();
  await other.goto(url);

  const ask = async (page: Page) => {
    await openButton(page, lea).click();
    await page.getByRole("dialog").getByRole("button", { name: "Oui, changer le mot de passe", exact: true }).click();
  };
  await ask(admin);
  const first = await shown(admin, lea);
  await ask(other);
  const second = await shown(other, lea);
  expect(new Set([initial, first, second]).size).toBe(3);
  expect(await opens(browser, info, lea, first)).toBe(false);
  expect(await opens(browser, info, lea, second)).toBe(true);

  // En même temps dans les deux onglets : exactement un des deux marche.
  await other.reload();
  await admin.reload();
  await Promise.all([ask(admin), ask(other)]);
  const both = [await shown(admin, lea), await shown(other, lea)];
  const working = [];
  for (const password of both) working.push(await opens(browser, info, lea, password));
  expect(working.filter(Boolean)).toHaveLength(1);

  // Max n'a rien remarqué.
  await maxDevice.goto("/ecrans");
  await expect(maxDevice).toHaveURL(/\/ecrans$/);
  await maxDevice.context().close();

  // Léa désactivée dans un onglet : l'autre onglet, périmé, reçoit un refus et ne montre plus l'ancien mot de passe.
  await row(admin, lea).getByRole("button", { name: /^Désactiver/ }).click();
  await admin.getByRole("dialog").getByRole("button", { name: "Oui, désactiver" }).click();
  await expect(admin).toHaveURL(/\?utilisateur=desactive$/);
  await expect(openButton(admin, lea)).toHaveCount(0);
  await expect(openButton(admin, max)).toBeVisible();
  await ask(other);
  await expect(other.getByText("Cet utilisateur est désactivé. Réactivez d'abord son compte, puis changez le mot de passe.")).toBeVisible();
  await expect(other.getByTestId("mot-de-passe-initial")).toHaveCount(0);
  await admin.context().close();
});

test("QA T52 : le mot de passe n'est ni gardé par le navigateur, ni dans l'adresse, un cookie ou une autre requête", async ({ browser }, info) => {
  const admin = await signIn(browser, info, "parcours-admin@example.com");
  const url = await createClient(admin, `QA T52 secret ${info.project.name}${info.repeatEachIndex}`);
  const email = mail(info, "secret");
  await createUser(admin, "Secret QA", email);
  await admin.goto(url);
  const cookies = (await admin.context().cookies()).map((c) => `${c.name}=${c.value}`).sort();
  const requests: string[] = [];
  admin.on("request", (r) => requests.push(`${r.url()} ${JSON.stringify(r.headers())} ${r.postData() ?? ""}`));
  const consoleLines: string[] = [];
  admin.on("console", (m) => consoleLines.push(m.text()));

  await openButton(admin, email).click();
  const answer = admin.waitForResponse((r) => r.request().method() === "POST" && r.request().headers()["next-action"] !== undefined);
  await admin.getByRole("dialog").getByRole("button", { name: "Oui, changer le mot de passe", exact: true }).click();
  const response = await answer;
  expect(response.headers()["cache-control"]).toContain("no-store");
  expect(response.headers()["set-cookie"] ?? "").toBe("");
  const password = await shown(admin, email);
  expect(admin.url()).toBe(url);

  // Autre page par un lien, puis « Précédent », puis rechargement : il ne revient pas.
  await admin.getByRole("link", { name: "← Tous les clients" }).click();
  await expect(admin).toHaveURL(/\/admin\/clients$/);
  await admin.goBack();
  await expect(openButton(admin, email)).toBeVisible();
  await expect(admin.getByTestId("mot-de-passe-initial")).toHaveCount(0);
  await admin.reload();
  await expect(openButton(admin, email)).toBeVisible();
  expect(await admin.content()).not.toContain(password);
  // Journal de l'équipe Tevee.
  await admin.goto("/admin/journal");
  await expect(admin.locator("main")).toContainText("Mot de passe changé");
  expect(await admin.content()).not.toContain(password);

  expect((await admin.context().cookies()).map((c) => `${c.name}=${c.value}`).sort()).toEqual(cookies);
  expect(JSON.stringify(await admin.context().storageState())).not.toContain(password);
  expect(await admin.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain(password);
  expect(requests.join("\n")).not.toContain(password);
  expect(consoleLines.join("\n")).not.toContain(password);
  await admin.context().close();
});
